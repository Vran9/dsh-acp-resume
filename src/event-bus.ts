/**
 * Process-local lifecycle event bus for ACP chats and workflows. Every event
 * carries a monotonic `seq`, an idempotency `eventId`, and the same envelope
 * shape for single sends and workflow members, so external consumers do not
 * need to know which ACP tool produced it. The bus never throws into a caller:
 * a failing listener is ignored and the event remains readable from the ring.
 *
 * @module dsh-acp-resume/event-bus
 */

import { randomUUID } from 'node:crypto'

export type AcpEventType =
  | 'workflow.started'
  | 'workflow.step.started'
  | 'workflow.member.started'
  | 'workflow.member.finished'
  | 'workflow.step.finished'
  | 'workflow.blocked'
  | 'workflow.suspended'
  | 'workflow.resumed'
  | 'workflow.rework'
  | 'workflow.call.started'
  | 'workflow.call.finished'
  | 'workflow.selection'
  | 'workflow.card'
  | 'workflow.action'
  | 'workflow.finished'
  | 'turn.started'
  | 'turn.heartbeat'
  | 'turn.activity'
  | 'turn.finished'
  | 'sink.test'

/** One standard lifecycle event. `data` is intentionally open-ended. */
export interface AcpEvent {
  readonly schemaVersion: 1
  readonly eventId: string
  readonly seq: number
  readonly at: number
  readonly type: AcpEventType
  readonly ownerSessionId?: string
  readonly runId?: string
  readonly template?: string
  readonly stepId?: string
  readonly role?: string
  readonly chatId?: string
  readonly turnSeq?: number
  readonly meta?: Readonly<Record<string, unknown>>
  readonly data: Readonly<Record<string, unknown>>
}

export interface AcpEventInput {
  readonly type: AcpEventType
  readonly ownerSessionId?: string
  readonly runId?: string
  readonly template?: string
  readonly stepId?: string
  readonly role?: string
  readonly chatId?: string
  readonly turnSeq?: number
  readonly meta?: Readonly<Record<string, unknown>>
  readonly data?: Readonly<Record<string, unknown>>
  readonly at?: number
}

export interface AcpEventFilter {
  readonly ownerSessionId?: string
  readonly runId?: string
  /** Exact event types or a trailing wildcard (`workflow.*`). */
  readonly types?: readonly string[]
}

/** Whether an event matches a filter; an absent field or list means "any". */
export function eventMatches(event: AcpEvent, filter: AcpEventFilter = {}): boolean {
  if (filter.ownerSessionId !== undefined && event.ownerSessionId !== filter.ownerSessionId) return false
  if (filter.runId !== undefined && event.runId !== filter.runId) return false
  if (filter.types !== undefined && filter.types.length > 0 && !filter.types.some(pattern => typeMatches(event.type, pattern))) return false
  return true
}

function typeMatches(type: string, pattern: string): boolean {
  if (pattern === '*') return true
  if (pattern.endsWith('.*')) return type.startsWith(pattern.slice(0, -1))
  return type === pattern
}

/**
 * Bounded, process-local event bus. The ring keeps the newest
 * {@link CAPACITY} events for late subscribers; `watch` first replays the
 * matching snapshot and then streams new events.
 */
export class AcpEventBus {
  static readonly CAPACITY = 1000

  private seq = 0
  private readonly ring: AcpEvent[] = []
  private readonly listeners = new Set<(event: AcpEvent) => void>()

  emit(input: AcpEventInput): AcpEvent {
    const event: AcpEvent = {
      schemaVersion: 1,
      eventId: randomUUID(),
      seq: ++this.seq,
      at: input.at ?? Date.now(),
      type: input.type,
      ...(input.ownerSessionId === undefined ? {} : { ownerSessionId: input.ownerSessionId }),
      ...(input.runId === undefined ? {} : { runId: input.runId }),
      ...(input.template === undefined ? {} : { template: input.template }),
      ...(input.stepId === undefined ? {} : { stepId: input.stepId }),
      ...(input.role === undefined ? {} : { role: input.role }),
      ...(input.chatId === undefined ? {} : { chatId: input.chatId }),
      ...(input.turnSeq === undefined ? {} : { turnSeq: input.turnSeq }),
      ...(input.meta === undefined ? {} : { meta: input.meta }),
      data: input.data ?? {},
    }
    this.ring.push(event)
    if (this.ring.length > AcpEventBus.CAPACITY) this.ring.shift()
    for (const listener of [...this.listeners]) {
      try {
        listener(event)
      } catch {
        /* a listener cannot break the producer */
      }
    }
    return event
  }

  subscribe(listener: (event: AcpEvent) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  snapshot(filter: AcpEventFilter = {}): readonly AcpEvent[] {
    return this.ring.filter(event => eventMatches(event, filter))
  }

  /**
   * Replay the matching snapshot, then yield new matching events until
   * `signal` aborts. No event is yielded twice.
   */
  async *watch(filter: AcpEventFilter, signal: AbortSignal): AsyncIterable<AcpEvent> {
    const pending: AcpEvent[] = []
    let wake: (() => void) | undefined
    const stop = () => {
      wake?.()
      wake = undefined
    }
    const unsubscribe = this.subscribe(event => {
      if (!eventMatches(event, filter)) return
      pending.push(event)
      stop()
    })
    signal.addEventListener('abort', stop, { once: true })
    const seen = new Set<string>()
    try {
      for (const event of this.snapshot(filter)) {
        seen.add(event.eventId)
        yield event
      }
      while (!signal.aborted) {
        while (pending.length > 0) {
          const event = pending.shift() as AcpEvent
          if (seen.has(event.eventId)) continue
          seen.add(event.eventId)
          yield event
        }
        if (signal.aborted) break
        await new Promise<void>(resolve => {
          wake = resolve
          if (signal.aborted) resolve()
        })
      }
    } finally {
      signal.removeEventListener('abort', stop)
      unsubscribe()
    }
  }
}
