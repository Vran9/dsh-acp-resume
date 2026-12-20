/**
 * Configurable webhook delivery for the lifecycle event bus. Delivery is
 * asynchronous and best-effort: the producer never waits, each sink has its
 * own bounded retry policy, and a ring of recent deliveries is kept for the
 * panel's integration view. `includeOutput: false` replaces the full answer
 * with a stable `outputRef` the receiver can resolve through
 * `acpResume/workflowOutput`.
 *
 * @module dsh-acp-resume/event-sinks
 */

import { randomUUID } from 'node:crypto'
import type { AcpEvent, AcpEventBus } from './event-bus.js'
import { redactDeep } from './redact.js'
import { validateManagedReceipt } from './v3-protocol.js'

export interface EventSinkRetry {
  readonly maxAttempts?: number
  readonly backoffMs?: number
}

export interface EventSinkConfig {
  readonly id: string
  readonly name?: string
  readonly enabled?: boolean
  readonly url: string
  readonly events?: readonly string[]
  readonly headers?: Readonly<Record<string, string>>
  readonly includeOutput?: boolean
  readonly includeTraceBlocks?: boolean
  readonly heartbeatIntervalMs?: number
  readonly timeoutMs?: number
  readonly retry?: EventSinkRetry
  /** 'v3-receipt' (alias 'ad-dispatch-v2' kept for compatibility) enforces JSON business receipt validation. */
  readonly receipt?: 'generic' | 'ad-dispatch-v2' | 'v3-receipt'
}

export interface EventDelivery {
  readonly id: string
  readonly sinkId: string
  readonly eventId: string
  readonly type: string
  readonly status: 'pending' | 'delivered' | 'failed'
  readonly at: number
  readonly statusCode?: number
  readonly durationMs?: number
  readonly attempts?: number
  readonly error?: string
  readonly payload?: unknown
}

export interface EventSinkDispatcherOptions {
  readonly fetch?: typeof fetch
  readonly onWarn?: (message: string) => void
  readonly retainDeliveries?: number
}

interface DeliveryJob {
  readonly sink: EventSinkConfig
  readonly event: AcpEvent
  readonly delivery: EventDelivery
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function matches(type: string, patterns: readonly string[] | undefined): boolean {
  if (patterns === undefined || patterns.length === 0) return true
  return patterns.some(pattern => pattern === '*' || (pattern.endsWith('.*') ? type.startsWith(pattern.slice(0, -1)) : type === pattern))
}

function expand(value: string): string {
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (whole, name: string) => process.env[name] ?? whole)
}

function payloadFor(event: AcpEvent, sink: EventSinkConfig): AcpEvent {
  const includeOutput = sink.includeOutput !== false
  const includeTraceBlocks = sink.includeTraceBlocks !== false
  if (includeOutput && includeTraceBlocks) return redactDeep(event)
  const data = { ...event.data }
  if (!includeOutput) {
    delete data['output']
    if (event.runId !== undefined && event.stepId !== undefined && event.role !== undefined) {
      data['outputRef'] = { runId: event.runId, stepId: event.stepId, role: event.role }
    }
  }
  if (!includeTraceBlocks) {
    delete data['blocks']
    delete data['traceBlocks']
  }
  return redactDeep({ ...event, data })
}

export class EventSinkDispatcher {
  private readonly sinks: readonly EventSinkConfig[]
  private readonly fetchImpl: typeof fetch
  private readonly retainDeliveries: number
  private readonly deliveriesLog: EventDelivery[] = []
  private readonly queues = new Map<string, DeliveryJob[]>()
  private readonly working = new Set<string>()
  private unsubscribe: (() => void) | undefined
  private disposed = false

  constructor(
    sinks: readonly EventSinkConfig[],
    private readonly options: EventSinkDispatcherOptions = {},
  ) {
    this.sinks = sinks.filter(sink => sink.enabled !== false)
    this.fetchImpl = options.fetch ?? fetch
    this.retainDeliveries = options.retainDeliveries ?? 200
  }

  start(bus: AcpEventBus): () => void {
    this.unsubscribe?.()
    this.unsubscribe = bus.subscribe(event => {
      for (const sink of this.sinks) {
        if (!matches(event.type, sink.events)) continue
        this.enqueue(sink, event)
      }
    })
    return () => this.dispose()
  }

  deliveries(limit = 50): readonly EventDelivery[] {
    const count = Number.isSafeInteger(limit) && limit > 0 ? Math.min(limit, this.retainDeliveries) : 50
    return this.deliveriesLog.slice(-count).reverse()
  }

  sinksView(): readonly { id: string; name?: string; enabled: boolean; url: string; events?: readonly string[]; last?: EventDelivery }[] {
    return this.sinks.map(sink => ({
      id: sink.id,
      ...(sink.name === undefined ? {} : { name: sink.name }),
      enabled: sink.enabled !== false,
      url: sink.url,
      ...(sink.events === undefined ? {} : { events: sink.events }),
      ...(this.deliveriesLog.find(delivery => delivery.sinkId === sink.id) === undefined
        ? {}
        : { last: this.deliveriesLog.find(delivery => delivery.sinkId === sink.id) }),
    }))
  }

  async testSink(sinkId: string): Promise<EventDelivery> {
    const sink = this.sinks.find(candidate => candidate.id === sinkId)
    if (sink === undefined) throw new Error(`unknown event sink ${sinkId}`)
    const event: AcpEvent = {
      schemaVersion: 1,
      eventId: randomUUID(),
      seq: 0,
      at: Date.now(),
      type: 'sink.test',
      data: { message: 'dsh-acp-resume event sink test' },
    }
    const delivery: EventDelivery = {
      id: randomUUID(),
      sinkId: sink.id,
      eventId: event.eventId,
      type: event.type,
      status: 'pending',
      at: Date.now(),
      payload: payloadFor(event, sink),
    }
    this.remember(delivery)
    return await this.deliver(sink, event, delivery)
  }

  async retryDelivery(deliveryId: string): Promise<EventDelivery> {
    const prior = this.deliveriesLog.find(delivery => delivery.id === deliveryId)
    if (prior === undefined) throw new Error(`unknown delivery ${deliveryId}`)
    const sink = this.sinks.find(candidate => candidate.id === prior.sinkId)
    if (sink === undefined) throw new Error(`unknown event sink ${prior.sinkId}`)
    const payload = prior.payload
    if (typeof payload !== 'object' || payload === null) throw new Error(`delivery ${deliveryId} has no payload`)
    const event = payload as AcpEvent
    const delivery: EventDelivery = {
      id: randomUUID(),
      sinkId: sink.id,
      eventId: event.eventId,
      type: event.type,
      status: 'pending',
      at: Date.now(),
      payload,
    }
    this.remember(delivery)
    return await this.deliver(sink, event, delivery)
  }

  dispose(): void {
    this.disposed = true
    this.unsubscribe?.()
    this.unsubscribe = undefined
    this.queues.clear()
  }

  private enqueue(sink: EventSinkConfig, event: AcpEvent): void {
    if (this.disposed) return
    const delivery: EventDelivery = {
      id: randomUUID(),
      sinkId: sink.id,
      eventId: event.eventId,
      type: event.type,
      status: 'pending',
      at: Date.now(),
      payload: payloadFor(event, sink),
    }
    this.remember(delivery)
    const queue = this.queues.get(sink.id) ?? []
    queue.push({ sink, event, delivery })
    this.queues.set(sink.id, queue)
    if (!this.working.has(sink.id)) void this.drain(sink.id)
  }

  private async drain(sinkId: string): Promise<void> {
    this.working.add(sinkId)
    try {
      for (;;) {
        const queue = this.queues.get(sinkId)
        const job = queue?.shift()
        if (job === undefined) break
        await this.deliver(job.sink, job.event, job.delivery)
      }
    } finally {
      this.working.delete(sinkId)
    }
  }

  private async deliver(sink: EventSinkConfig, event: AcpEvent, delivery: EventDelivery): Promise<EventDelivery> {
    const attempts = Math.max(1, Math.min(10, Math.trunc(sink.retry?.maxAttempts ?? 3)))
    const backoffMs = Math.max(0, Math.min(60_000, Math.trunc(sink.retry?.backoffMs ?? 1000)))
    const timeoutMs = Math.max(1, Math.min(60_000, Math.trunc(sink.timeoutMs ?? 8000)))
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      ...Object.fromEntries(Object.entries(sink.headers ?? {}).map(([key, value]) => [key, expand(value)])),
    }
    const body = JSON.stringify(payloadFor(event, sink))
    const managed = sink.receipt === 'ad-dispatch-v2' || sink.receipt === 'v3-receipt'
    const eventMeta = (event.meta ?? {}) as Record<string, unknown>
    const platformRunId = typeof eventMeta['control_run_id'] === 'string'
      ? eventMeta['control_run_id']
      : typeof eventMeta['workflow_id'] === 'string' ? eventMeta['workflow_id'] : event.runId
    let lastError: unknown
    let attempted = 0
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      attempted = attempt
      const started = Date.now()
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), timeoutMs)
      try {
        const response = await this.fetchImpl(sink.url, { method: 'POST', headers, body, signal: controller.signal })
        if (managed) {
          const text = await response.text()
          const checked = validateManagedReceipt(response.status, text, {
            ...(platformRunId === undefined ? {} : { runId: platformRunId }),
            eventId: event.eventId,
          })
          if (checked.ok) {
            this.update(delivery.id, { status: 'delivered', statusCode: response.status, durationMs: Date.now() - started, attempts: attempt })
            return this.find(delivery.id) ?? delivery
          }
          lastError = new Error(checked.reason ?? `HTTP ${response.status}`)
          if (!checked.retryable) break
        } else if (response.ok) {
          this.update(delivery.id, { status: 'delivered', statusCode: response.status, durationMs: Date.now() - started, attempts: attempt })
          return this.find(delivery.id) ?? delivery
        } else {
          lastError = new Error(`HTTP ${response.status}`)
          if (response.status >= 400 && response.status < 500 && response.status !== 429) break
        }
      } catch (error: unknown) {
        lastError = error
      } finally {
        clearTimeout(timer)
      }
      if (attempt < attempts) await new Promise(resolve => setTimeout(resolve, backoffMs * attempt))
    }
    const text = message(lastError)
    this.update(delivery.id, { status: 'failed', error: text, durationMs: Date.now() - delivery.at, attempts: attempted })
    try {
      this.options.onWarn?.(`acp-resume: event sink ${sink.id} delivery failed: ${text}`)
    } catch {
      /* a warning sink cannot replace the failure */
    }
    return this.find(delivery.id) ?? delivery
  }

  private remember(delivery: EventDelivery): void {
    this.deliveriesLog.push(delivery)
    if (this.deliveriesLog.length > this.retainDeliveries) this.deliveriesLog.shift()
  }

  private update(id: string, patch: Partial<EventDelivery>): void {
    const index = this.deliveriesLog.findIndex(delivery => delivery.id === id)
    if (index >= 0) this.deliveriesLog[index] = { ...this.deliveriesLog[index]!, ...patch }
  }

  private find(id: string): EventDelivery | undefined {
    return this.deliveriesLog.find(delivery => delivery.id === id)
  }
}
