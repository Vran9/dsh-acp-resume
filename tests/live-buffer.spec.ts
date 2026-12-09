import { afterEach, expect, it, vi } from 'vitest'
import { LiveBuffer } from '../src/live-buffer.ts'
import { TurnTimeline, type TurnEvent } from '../src/turn-events.ts'

afterEach(() => vi.useRealTimers())

let seq = 0
const text = (value: string): TurnEvent => ({ kind: 'text', seq: ++seq, text: value })
/** Feed the timeline the way the pool does: fold, then touch the buffer. */
const feed = (timeline: TurnTimeline, buffer: LiveBuffer, event: TurnEvent): void => { if (timeline.apply(event)) buffer.touch() }

it('keeps a valid UTF-8 suffix within 64 KiB across both wraparound and split surrogate pairs', async () => {
  vi.useFakeTimers()
  const long = 'ab中🙂'.repeat(18000)
  const timeline = new TurnTimeline()
  timeline.apply(text(long))
  const b = new LiveBuffer(timeline, () => {})
  feed(timeline, b, text('\ud83d'))
  feed(timeline, b, text('\ude42'))
  const s = b.subscribe()
  const it = s.frames[Symbol.asyncIterator]()
  const frame = (await it.next()).value
  expect(frame.kind).toBe('snapshot')
  expect(frame.truncated).toBe(true)
  expect(Buffer.byteLength(frame.text)).toBeLessThanOrEqual(65536)
  expect(frame.text).not.toContain('\ufffd')
  expect((long + '🙂').endsWith(frame.text)).toBe(true)
  expect(frame.text.endsWith('🙂')).toBe(true)
  s.close()
})

it('coalesces 100 chunks of 1 KiB at 5ms spacing, with no ordinary frame closer than 150ms', async () => {
  vi.useFakeTimers({ now: 0 })
  const timeline = new TurnTimeline()
  const b = new LiveBuffer(timeline, () => {})
  const s = b.subscribe()
  const frames: { t: number; bytes: number }[] = []
  const read = (async () => {
    for await (const frame of s.frames) {
      if (frame.kind === 'snapshot') frames.push({ t: Date.now(), bytes: Buffer.byteLength(frame.text) })
    }
  })()
  await vi.advanceTimersByTimeAsync(0)
  for (let i = 0; i < 100; ++i) {
    await vi.advanceTimersByTimeAsync(5)
    feed(timeline, b, text('x'.repeat(1024)))
  }
  await vi.advanceTimersByTimeAsync(110)
  b.settle()
  await read
  expect(frames.map(f => f.t)).toEqual([0, 150, 300, 450, 600])
  expect(frames.at(-1)?.bytes).toBe(65536)
  console.log('100 chunks:', JSON.stringify(frames))
  expect(vi.getTimerCount()).toBe(0)
})

it('shares one timer, releases a pending reader on close, and drops the last subscription', async () => {
  vi.useFakeTimers()
  const empty = vi.fn()
  const timeline = new TurnTimeline()
  const b = new LiveBuffer(timeline, empty)
  expect(vi.getTimerCount()).toBe(0)
  const a = b.subscribe(), c = b.subscribe()
  const first = a.frames[Symbol.asyncIterator](), second = c.frames[Symbol.asyncIterator]()
  await first.next(); await second.next()
  const waitA = first.next(), waitC = second.next()
  feed(timeline, b, text('x'))
  expect(vi.getTimerCount()).toBe(1)
  a.close()
  expect((await waitA).done).toBe(true)
  expect(empty).not.toHaveBeenCalled()
  c.close()
  expect((await waitC).done).toBe(true)
  expect(empty).toHaveBeenCalledTimes(1)
  expect(vi.getTimerCount()).toBe(0)
})

it('carries the ordered blocks, plan and usage, and joins every text block into the compatibility text (D58)', async () => {
  const timeline = new TurnTimeline(() => 42)
  for (const event of [
    { kind: 'thought', text: '想' },
    { kind: 'text', text: '先说' },
    { kind: 'tool_call', toolCallId: 't1', status: 'pending', title: 'Read' },
    { kind: 'tool_update', toolCallId: 't1', patch: { status: 'completed' } },
    { kind: 'text', text: '再说' },
    { kind: 'plan', plan: { type: 'items', entries: [{ content: 'a', status: 'in_progress' }] } },
    { kind: 'usage', usage: { kind: 'tokens', used: 3, size: 10 } },
  ]) timeline.apply({ seq: ++seq, ...event } as TurnEvent)
  const s = new LiveBuffer(timeline, () => {}).subscribe()
  const frame = (await s.frames[Symbol.asyncIterator]().next()).value
  expect(frame).toEqual({
    kind: 'snapshot', seq: 0, text: '先说再说', truncated: false,
    blocks: [
      { kind: 'thought', text: '想', startedAt: 42, endedAt: 42 },
      { kind: 'text', text: '先说' },
      { kind: 'tool', toolCallId: 't1', status: 'completed', startedAt: 42, endedAt: 42, title: 'Read' },
      { kind: 'text', text: '再说' },
    ],
    plan: { type: 'items', entries: [{ content: 'a', status: 'in_progress' }] },
    usage: { kind: 'tokens', used: 3, size: 10 },
  })
  s.close()
})

it('never changes a frame already handed out, and allocates no timer while nobody watches', async () => {
  vi.useFakeTimers()
  const timeline = new TurnTimeline(() => 42)
  timeline.apply({ kind: 'tool_call', seq: ++seq, toolCallId: 't', status: 'pending' })
  const b = new LiveBuffer(timeline, () => {})
  b.touch()
  expect(vi.getTimerCount()).toBe(0)
  const s = b.subscribe()
  const it = s.frames[Symbol.asyncIterator]()
  const first = (await it.next()).value
  feed(timeline, b, { kind: 'tool_update', seq: ++seq, toolCallId: 't', patch: { status: 'completed' } })
  const next = it.next()
  await vi.advanceTimersByTimeAsync(150)
  const second = (await next).value
  expect(first.kind === 'snapshot' && first.blocks).toEqual([{ kind: 'tool', toolCallId: 't', status: 'pending', startedAt: 42 }])
  expect(second.kind === 'snapshot' && second.blocks).toEqual([{ kind: 'tool', toolCallId: 't', status: 'completed', startedAt: 42, endedAt: 42 }])
  s.close()
})
