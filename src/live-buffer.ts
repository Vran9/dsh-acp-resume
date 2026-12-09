/**
 * Demand-owned live view of one in-flight turn (D46, D58 Step 1). The pool
 * keeps the turn's structured state in a {@link TurnTimeline} whether or not
 * anyone watches; a LiveBuffer exists only while a viewer does, references
 * that timeline, and turns its changes into snapshot frames: at most one
 * frame per reader per 150 ms, one shared timer, no frame queues (a slow
 * reader skips to the latest revision). A snapshot carries the ordered
 * `blocks` plus the compatibility field `text` — every text block joined,
 * kept to its last 64 KiB of UTF-8 — for consumers that still render plain
 * text (removed in Step 2).
 * @module dsh-acp-resume/live-buffer
 */

import type { BlocksOmitted, TurnBlock, TurnPlan, TurnTimeline, TurnUsage } from './turn-events.js'

/**
 * A live frame. `blocks` is absent only from hosts older than D58, so a
 * consumer falls back to `text`; `truncated` keeps its old meaning (the
 * compatibility text lost its head), `blocksTruncated` reports drops inside `blocks`,
 * and `blocksOmitted` counts what was dropped or elided (D75).
 */
export type LiveFrame =
  | {
    kind: 'snapshot'
    seq: number
    text: string
    truncated: boolean
    blocks?: readonly TurnBlock[]
    blocksTruncated?: true
    /** With `blocksTruncated` (D75): blocks the turn's memory bounds dropped, and tool calls kept without outputs. */
    blocksOmitted?: BlocksOmitted
    plan?: TurnPlan
    usage?: TurnUsage
  }
  | { kind: 'settled'; seq: number }
export interface LiveSubscription { frames: AsyncIterable<LiveFrame>; close(): void }

/** Bytes of UTF-8 the compatibility `text` keeps (its tail). */
const LIMIT = 64 * 1024
const INTERVAL = 150
interface Reader {
  initial?: LiveFrame
  seen: number
  nextAt: number
  wake?: () => void
}

/** The last {@link LIMIT} bytes of `text` as UTF-8, starting on a character boundary. */
function utf8Tail(text: string): { text: string; cut: boolean } {
  // Fewer units than LIMIT/3 cannot exceed LIMIT bytes; skip the encode.
  if (text.length * 3 <= LIMIT) return { text, cut: false }
  const bytes = Buffer.from(text)
  if (bytes.length <= LIMIT) return { text, cut: false }
  let offset = bytes.length - LIMIT
  while (offset < bytes.length && (bytes[offset]! & 0xc0) === 0x80) ++offset
  return { text: bytes.toString('utf8', offset), cut: true }
}

/** One live view over a turn's timeline, shared by all of the turn's readers. */
export class LiveBuffer {
  private seq = 0
  private cached?: LiveFrame
  private readonly readers = new Set<Reader>()
  private timer?: ReturnType<typeof setTimeout>
  private ended = false

  /**
   * @param timeline - the in-flight turn's state; read at each snapshot, never written here.
   * @param onEmpty - called once the last reader leaves.
   */
  constructor(private readonly timeline: TurnTimeline, private readonly onEmpty: () => void) {}

  /** The timeline changed: bump the revision and wake readers no sooner than their next slot. */
  touch(): void {
    if (this.ended) return
    ++this.seq
    this.cached = undefined
    this.schedule()
  }

  private snapshot(): LiveFrame {
    if (this.cached) return this.cached
    const { blocks, truncated, omitted, plan, usage } = this.timeline.snapshot()
    let joined = ''
    let textCut = false
    for (const block of blocks) {
      if (block.kind !== 'text') continue
      joined += block.text
      if (block.truncated !== undefined) textCut = true
    }
    const compat = utf8Tail(joined)
    return this.cached = {
      kind: 'snapshot', seq: this.seq, text: compat.text, truncated: textCut || compat.cut, blocks,
      ...(truncated ? { blocksTruncated: true as const } : {}),
      // D75: counts ride along whenever the flag does (zeros: only text was cut), so a reader can tell new hosts from old.
      ...(truncated ? { blocksOmitted: omitted ?? { dropped: 0, elided: 0 } } : {}),
      ...(plan === undefined ? {} : { plan }),
      ...(usage === undefined ? {} : { usage }),
    }
  }

  private schedule(): void {
    if (this.timer || this.ended) return
    let earliest = Infinity
    for (const reader of this.readers) {
      if (reader.wake && reader.seen !== this.seq) earliest = Math.min(earliest, reader.nextAt)
    }
    if (earliest === Infinity) return
    this.timer = setTimeout(() => {
      this.timer = undefined
      for (const reader of this.readers) reader.wake?.()
    }, Math.max(0, Math.ceil(earliest - performance.now())))
    this.timer.unref?.()
  }

  /** Capture the opening snapshot now and make cancellation safe even between iterator pulls. */
  subscribe(): LiveSubscription {
    const reader: Reader = { initial: this.snapshot(), seen: this.seq, nextAt: 0 }
    this.readers.add(reader)
    const close = () => {
      if (!this.readers.delete(reader)) return
      reader.initial = undefined
      reader.wake?.()
      if (!this.readers.size) {
        clearTimeout(this.timer)
        this.timer = undefined
        this.ended = true
        this.cached = undefined
        this.onEmpty()
      }
    }
    return { frames: this.frames(reader, close), close }
  }

  private async *frames(reader: Reader, close: () => void): AsyncGenerator<LiveFrame> {
    try {
      if (reader.initial) {
        const initial = reader.initial
        reader.initial = undefined
        reader.nextAt = performance.now() + INTERVAL
        yield initial
      }
      while (this.readers.has(reader)) {
        if (this.ended) { yield { kind: 'settled', seq: this.seq }; return }
        const now = performance.now()
        if (reader.seen !== this.seq && now >= reader.nextAt) {
          reader.seen = this.seq
          const frame = this.snapshot()
          reader.nextAt = performance.now() + INTERVAL
          yield frame
        } else {
          const pending = Promise.withResolvers<void>()
          reader.wake = pending.resolve
          this.schedule()
          await pending.promise
          reader.wake = undefined
        }
      }
    } finally { close() }
  }

  /** Wake all readers immediately; the turn log is now authoritative. */
  settle(): void {
    this.ended = true
    ++this.seq
    clearTimeout(this.timer)
    this.timer = undefined
    for (const reader of this.readers) reader.wake?.()
  }
}
