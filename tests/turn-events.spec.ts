/**
 * Structured turn events (D58 Step 1): the ACP `session/update` → protocol-
 * agnostic {@link TurnEvent} mapping for every SDK 1.4.0 variant, and the
 * {@link TurnTimeline} fold — in-place tool merging by `toolCallId` with the
 * three-state patch and whole-collection replacement, tool start/end
 * stamps, the 16K tool-content cap, ordered text/thought blocks, the memory
 * bounds, and snapshot isolation. Pure; no subprocess.
 *
 * @module dsh-acp-resume/tests/turn-events.spec
 */

import { describe, expect, it, vi } from 'vitest'
import type { SessionUpdate } from '@agentclientprotocol/sdk'
import { acpTurnEvent } from '../src/connection.ts'
import {
  ERROR_NOTE_MAX,
  BODY_BUDGET_CHARS,
  ELIDED_INPUT_MAX_BYTES,
  HEAVY_BLOCK_MAX,
  RAW_STRING_MAX,
  RAW_VALUE_MAX_BYTES,
  TEXT_BLOCK_MAX,
  TOOL_CONTENT_MAX,
  TurnTimeline,
  capRawValue,
  type ToolContent,
  type TurnEvent,
} from '../src/turn-events.ts'

const map = (update: Record<string, unknown>, seq = 1): TurnEvent | undefined => acpTurnEvent(update as SessionUpdate, seq)
const PNG = 'iVBORw0KGgo='

describe('acpTurnEvent: every SDK 1.4.0 sessionUpdate', () => {
  it('maps the three message streams by source, splitting text from non-text items', () => {
    expect(map({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '答' } }, 3)).toEqual({ kind: 'text', seq: 3, text: '答' })
    expect(map({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '想' } })).toEqual({ kind: 'thought', seq: 1, text: '想' })
    expect(map({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: '问' } })).toEqual({ kind: 'user_text', seq: 1, text: '问' })
    expect(map({ sessionUpdate: 'agent_message_chunk', content: { type: 'image', mimeType: 'image/png', data: PNG, annotations: { priority: 1 } } }))
      .toEqual({ kind: 'content', seq: 1, source: 'agent', block: { type: 'image', mimeType: 'image/png', data: PNG } })
    expect(map({ sessionUpdate: 'user_message_chunk', content: { type: 'resource_link', uri: 'file:///a.md', name: 'a.md', size: 12 } }))
      .toEqual({ kind: 'content', seq: 1, source: 'user', block: { type: 'resource_link', uri: 'file:///a.md', name: 'a.md', size: 12 } })
    expect(map({ sessionUpdate: 'agent_thought_chunk', content: { type: 'resource', resource: { uri: 'mem://x', text: 'body', mimeType: 'text/plain' } } }))
      .toEqual({ kind: 'content', seq: 1, source: 'thought', block: { type: 'resource', uri: 'mem://x', mimeType: 'text/plain', text: 'body' } })
  })

  it('maps tool_call: status defaults to pending, kind becomes toolKind, content and locations get our own shapes', () => {
    expect(map({
      sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Edit a.ts', kind: 'edit', name: null, rawInput: { path: 'a.ts' },
      content: [
        { type: 'diff', path: '/w/a.ts', newText: 'new' },
        { type: 'diff', path: '/w/b.ts', oldText: 'old', newText: 'new' },
        { type: 'terminal', terminalId: 'term-1' },
        { type: 'content', content: { type: 'text', text: 'ok' } },
      ],
      locations: [{ path: '/w/a.ts', line: 3 }, { path: '/w/b.ts', line: null }],
    })).toEqual({
      kind: 'tool_call', seq: 1, toolCallId: 't1', status: 'pending', title: 'Edit a.ts', toolKind: 'edit', rawInput: { path: 'a.ts' },
      content: [
        { type: 'diff', path: '/w/a.ts', oldText: null, newText: 'new' },
        { type: 'diff', path: '/w/b.ts', oldText: 'old', newText: 'new' },
        { type: 'terminal', terminalId: 'term-1' },
        { type: 'content', block: { type: 'text', text: 'ok' } },
      ],
      locations: [{ path: '/w/a.ts', line: 3 }, { path: '/w/b.ts' }],
    })
  })

  it('maps tool_call_update to a patch holding only reported fields: ACP v1 null means "not reported", never "clear"', () => {
    expect(map({
      sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed', title: null, kind: null, name: null,
      rawInput: null, rawOutput: { ok: true }, content: [{ type: 'content', content: { type: 'text', text: 'done' } }], locations: null,
    })).toEqual({
      kind: 'tool_update', seq: 1, toolCallId: 't1',
      patch: { status: 'completed', rawOutput: { ok: true }, content: [{ type: 'content', block: { type: 'text', text: 'done' } }] },
    })
    expect(map({ sessionUpdate: 'tool_call_update', toolCallId: 't2' })).toEqual({ kind: 'tool_update', seq: 1, toolCallId: 't2', patch: {} })
  })

  it('maps the plan family, usage, compaction, and session info; drops connection metadata', () => {
    const entry = { content: '写测试', status: 'in_progress', priority: 'high' }
    expect(map({ sessionUpdate: 'plan', entries: [entry] })).toEqual({ kind: 'plan', seq: 1, plan: { type: 'items', entries: [entry] } })
    expect(map({ sessionUpdate: 'plan_update', plan: { type: 'items', planId: 'p', entries: [entry] } })).toEqual({ kind: 'plan', seq: 1, plan: { type: 'items', planId: 'p', entries: [entry] } })
    expect(map({ sessionUpdate: 'plan_update', plan: { type: 'markdown', planId: 'p', content: '# 计划' } })).toEqual({ kind: 'plan', seq: 1, plan: { type: 'markdown', planId: 'p', content: '# 计划' } })
    expect(map({ sessionUpdate: 'plan_update', plan: { type: 'file', planId: 'p', uri: 'file:///plan.md' } })).toEqual({ kind: 'plan', seq: 1, plan: { type: 'file', planId: 'p', uri: 'file:///plan.md' } })
    expect(map({ sessionUpdate: 'plan_removed', planId: 'p' })).toEqual({ kind: 'plan', seq: 1, plan: { type: 'removed', planId: 'p' } })
    expect(map({ sessionUpdate: 'usage_update', used: 10, size: 100, cost: null })).toEqual({ kind: 'usage', seq: 1, usage: { kind: 'tokens', used: 10, size: 100 } })
    expect(map({ sessionUpdate: 'usage_update', used: 10, size: 100, cost: { amount: 0.5, currency: 'USD' } })).toEqual({ kind: 'usage', seq: 1, usage: { kind: 'tokens', used: 10, size: 100, cost: { amount: 0.5, currency: 'USD' } } })
    expect(map({ sessionUpdate: 'compaction_update', compactionId: 'c', status: 'failed', error: 'too long' })).toEqual({ kind: 'compaction', seq: 1, compactionId: 'c', status: 'failed', error: 'too long' })
    expect(map({ sessionUpdate: 'compaction_summary_chunk', compactionId: 'c', content: { type: 'text', text: '摘要' } })).toEqual({ kind: 'compaction', seq: 1, compactionId: 'c', text: '摘要' })
    expect(map({ sessionUpdate: 'session_info_update', title: '标题', updatedAt: null })).toEqual({ kind: 'info', seq: 1, title: '标题' })
    // D87: Kiro private _meta.kiro context_usage maps to raw percent usage; other _meta.kiro stays info.
    expect(map({
      sessionUpdate: 'session_info_update',
      _meta: { kiro: { kind: 'context_usage', contextUsage: { usagePercentage: 1.3926, summarizationThreshold: 80 } } },
    })).toEqual({ kind: 'usage', seq: 1, usage: { kind: 'percent', usedPercent: 1.3926, threshold: 80 } })
    expect(map({
      sessionUpdate: 'session_info_update',
      _meta: { kiro: { kind: 'context_usage', usagePercentage: 12.5 } },
    })).toEqual({ kind: 'usage', seq: 1, usage: { kind: 'percent', usedPercent: 12.5 } })
    expect(map({
      sessionUpdate: 'session_info_update', title: '保留标题',
      _meta: { kiro: { kind: 'other_event', usagePercentage: 50 } },
    })).toEqual({ kind: 'info', seq: 1, title: '保留标题' })
    expect(map({ sessionUpdate: 'available_commands_update', availableCommands: [] })).toBeUndefined()
    expect(map({ sessionUpdate: 'current_mode_update', currentModeId: 'code' })).toBeUndefined()
    expect(map({ sessionUpdate: 'config_option_update', configOptions: [] })).toBeUndefined()
  })
})

describe('TurnTimeline', () => {
  let seq = 0
  const ev = (event: Record<string, unknown>): TurnEvent => ({ seq: ++seq, ...event }) as TurnEvent
  /** The fold's clock; a test moves `now` between events. */
  let now = 0
  const clock = (): number => now

  it('merges a tool update into its call in place: absent keeps, value overwrites, null clears, content is replaced not appended', () => {
    now = 100
    const t = new TurnTimeline(clock)
    t.apply(ev({ kind: 'thought', text: '先读' }))
    t.apply(ev({ kind: 'tool_call', toolCallId: 't1', status: 'pending', title: 'Read a.ts', toolKind: 'read', rawInput: { path: 'a.ts' },
      content: [{ type: 'content', block: { type: 'text', text: 'v1' } }], locations: [{ path: 'a.ts' }] }))
    t.apply(ev({ kind: 'text', text: '读到了' }))
    t.apply(ev({ kind: 'tool_update', toolCallId: 't1', patch: { status: 'in_progress', content: [{ type: 'content', block: { type: 'text', text: 'v2' } }] } }))
    t.apply(ev({ kind: 'tool_update', toolCallId: 't1', patch: { status: 'completed', title: null, rawOutput: 'out', locations: null } }))
    const { blocks, truncated } = t.snapshot()
    expect(truncated).toBe(false)
    expect(blocks).toEqual([
      { kind: 'thought', text: '先读', startedAt: 100, endedAt: 100 },
      { kind: 'tool', toolCallId: 't1', status: 'completed', startedAt: 100, endedAt: 100, toolKind: 'read', rawInput: { path: 'a.ts' }, rawOutput: 'out',
        content: [{ type: 'content', block: { type: 'text', text: 'v2' } }] },
      { kind: 'text', text: '读到了' },
    ])
  })

  it('keeps one block per tool call across repeated updates, and gives an update for an unknown id its own block', () => {
    now = 1
    const t = new TurnTimeline(clock)
    t.apply(ev({ kind: 'tool_call', toolCallId: 'a', status: 'pending', title: 'A' }))
    for (let i = 0; i < 5; ++i) t.apply(ev({ kind: 'tool_update', toolCallId: 'a', patch: { status: 'in_progress' } }))
    now = 2
    t.apply(ev({ kind: 'tool_update', toolCallId: 'b', patch: { status: 'failed' } }))
    now = 3
    t.apply(ev({ kind: 'tool_call', toolCallId: 'a', status: 'completed', title: 'A again' }))
    expect(t.snapshot().blocks).toEqual([
      { kind: 'tool', toolCallId: 'a', status: 'completed', startedAt: 1, endedAt: 3, title: 'A again' },
      { kind: 'tool', toolCallId: 'b', status: 'failed', startedAt: 2, endedAt: 2 },
    ])
  })

  it('stamps startedAt at a call\'s first arrival and endedAt once it turns completed or failed, epoch ms from the clock', () => {
    now = 1_000
    const t = new TurnTimeline(clock)
    t.apply(ev({ kind: 'tool_call', toolCallId: 'run', status: 'pending', title: 'npm test' }))
    now = 1_500
    t.apply(ev({ kind: 'tool_update', toolCallId: 'run', patch: { status: 'in_progress' } }))
    expect(t.snapshot().blocks[0]).toEqual({ kind: 'tool', toolCallId: 'run', status: 'in_progress', startedAt: 1_000, title: 'npm test' })
    now = 4_200
    t.apply(ev({ kind: 'tool_update', toolCallId: 'run', patch: { status: 'completed' } }))
    now = 9_999
    // A later terminal report and a content update keep the first end time.
    t.apply(ev({ kind: 'tool_update', toolCallId: 'run', patch: { status: 'failed', rawOutput: 'exit 1' } }))
    t.apply(ev({ kind: 'tool_call', toolCallId: 'done', status: 'completed' }))
    expect(t.snapshot().blocks).toEqual([
      { kind: 'tool', toolCallId: 'run', status: 'failed', startedAt: 1_000, endedAt: 4_200, title: 'npm test', rawOutput: 'exit 1' },
      { kind: 'tool', toolCallId: 'done', status: 'completed', startedAt: 9_999, endedAt: 9_999 },
    ])
  })

  it(`caps a tool call's content at ${TOOL_CONTENT_MAX} text characters from the end, keeping each string's tail and splitting a diff between new and old`, () => {
    const t = new TurnTimeline(clock)
    const big = (n: number, mark: string): string => `${'头'.repeat(n)}${mark}`
    const image = { type: 'content', block: { type: 'image', mimeType: 'image/png', data: 'A'.repeat(40_000) } } as const
    t.apply(ev({ kind: 'tool_call', toolCallId: 'read', status: 'completed', content: [
      { type: 'content', block: { type: 'text', text: big(20_000, '早') } },
      image,
      { type: 'content', block: { type: 'text', text: big(10_000, '晚') } },
    ] }))
    t.apply(ev({ kind: 'tool_call', toolCallId: 'edit', status: 'completed', content: [
      { type: 'diff', path: '/w/a.ts', oldText: big(30_000, '旧'), newText: big(30_000, '新') },
    ] }))
    t.apply(ev({ kind: 'tool_call', toolCallId: 'small', status: 'completed', content: [{ type: 'terminal', terminalId: 'x', output: 'ok' }] }))
    const [read, edit, small] = t.snapshot().blocks as unknown as { content: ToolContent[]; truncated?: true }[]
    const texts = read!.content.map(item => item.type === 'content' && item.block.type === 'text' ? item.block.text : undefined)
    // The last item spends first: it keeps all 10 001 characters, the earlier one gets the rest from its tail.
    expect(texts[2]).toBe(big(10_000, '晚'))
    expect(texts[0]).toHaveLength(TOOL_CONTENT_MAX - 10_001)
    expect(texts[0]!.endsWith('早')).toBe(true)
    expect(read!.content[1]).toBe(image)
    expect(read!.truncated).toBe(true)
    const diff = edit!.content[0] as Extract<ToolContent, { type: 'diff' }>
    expect([diff.newText.length, diff.oldText?.length]).toEqual([TOOL_CONTENT_MAX / 2, TOOL_CONTENT_MAX / 2])
    expect([diff.newText.endsWith('新'), diff.oldText?.endsWith('旧'), diff.path]).toEqual([true, true, '/w/a.ts'])
    expect(edit!.truncated).toBe(true)
    expect(small!.truncated).toBeUndefined()
    expect(t.snapshot().truncated).toBe(true)
    // Replacing the content with a small one clears the flag.
    t.apply(ev({ kind: 'tool_update', toolCallId: 'read', patch: { content: [{ type: 'content', block: { type: 'text', text: 'short' } }] } }))
    expect((t.snapshot().blocks[0] as { truncated?: true }).truncated).toBeUndefined()
  })

  it('merges adjacent text and adjacent thought, keeps their interleaving order, and skips the user echo and session info', () => {
    now = 3
    const t = new TurnTimeline(clock)
    for (const event of [
      { kind: 'user_text', text: '提示词回显' }, { kind: 'thought', text: '想' }, { kind: 'thought', text: '一下' },
      { kind: 'text', text: '先' }, { kind: 'text', text: '答' }, { kind: 'info', title: 't' }, { kind: 'thought', text: '再想' },
      { kind: 'content', source: 'user', block: { type: 'text', text: 'x' } }, { kind: 'text', text: '' }, { kind: 'text', text: '后答' },
    ]) t.apply(ev(event))
    expect(t.snapshot().blocks).toEqual([
      { kind: 'thought', text: '想一下', startedAt: 3, endedAt: 3 }, { kind: 'text', text: '先答' },
      { kind: 'thought', text: '再想', startedAt: 3, endedAt: 3 }, { kind: 'text', text: '后答' },
    ])
  })

  it('stamps a thought startedAt at its first chunk and endedAt when the next block arrives; later chunks keep the start (D59)', () => {
    now = 100
    const t = new TurnTimeline(clock)
    t.apply(ev({ kind: 'thought', text: '先' }))
    now = 150
    t.apply(ev({ kind: 'thought', text: '想' }))
    // Still the last block of a running turn: no end yet.
    expect(t.snapshot().blocks).toEqual([{ kind: 'thought', text: '先想', startedAt: 100 }])
    now = 200
    t.apply(ev({ kind: 'text', text: '答' }))
    expect(t.snapshot().blocks).toEqual([{ kind: 'thought', text: '先想', startedAt: 100, endedAt: 200 }, { kind: 'text', text: '答' }])
  })

  it('gives thought → tool → thought two separate time ranges, and events that add no block leave a thought open (D59)', () => {
    now = 10
    const t = new TurnTimeline(clock)
    t.apply(ev({ kind: 'thought', text: 'a' }))
    now = 20
    t.apply(ev({ kind: 'tool_call', toolCallId: 'r', status: 'in_progress' }))
    now = 30
    t.apply(ev({ kind: 'thought', text: 'b' }))
    now = 40
    for (const event of [
      { kind: 'usage', usage: { kind: 'tokens', used: 1, size: 2 } }, { kind: 'plan', plan: { type: 'items', entries: [] } }, { kind: 'info', title: 't' },
      { kind: 'user_text', text: 'echo' }, { kind: 'tool_update', toolCallId: 'r', patch: { status: 'completed' } }, { kind: 'text', text: '' },
    ]) t.apply(ev(event))
    now = 50
    t.apply(ev({ kind: 'thought', text: 'c' }))
    now = 60
    t.apply(ev({ kind: 'compaction', compactionId: 'k', summary: 's' }))
    const blocks = t.snapshot().blocks
    expect(blocks.map(block => block.kind)).toEqual(['thought', 'tool', 'thought', 'compaction'])
    expect(blocks[0]).toEqual({ kind: 'thought', text: 'a', startedAt: 10, endedAt: 20 })
    expect(blocks[1]).toMatchObject({ kind: 'tool', startedAt: 20, endedAt: 40 })
    // Usage, plan, info, the echo, an earlier call's update and empty text did not end it; the compaction block did.
    expect(blocks[2]).toEqual({ kind: 'thought', text: 'bc', startedAt: 30, endedAt: 60 })
  })

  it('ends a thought still open at settle with the settle time, once; an ended thought keeps its end (D59)', () => {
    now = 5
    const open = new TurnTimeline(clock)
    open.apply(ev({ kind: 'thought', text: 'x' }))
    open.settle(25)
    open.settle(99)
    expect(open.snapshot().blocks).toEqual([{ kind: 'thought', text: 'x', startedAt: 5, endedAt: 25 }])
    // Without an argument settle reads the fold's clock.
    const byClock = new TurnTimeline(clock)
    byClock.apply(ev({ kind: 'thought', text: 'y' }))
    now = 8
    byClock.settle()
    expect(byClock.snapshot().blocks).toEqual([{ kind: 'thought', text: 'y', startedAt: 5, endedAt: 8 }])
    // A thought already ended by a later block is not moved; settle after text changes nothing.
    const ended = new TurnTimeline(clock)
    ended.apply(ev({ kind: 'thought', text: 'z' }))
    now = 9
    ended.apply(ev({ kind: 'text', text: 'done' }))
    ended.settle(50)
    expect(ended.snapshot().blocks).toEqual([{ kind: 'thought', text: 'z', startedAt: 8, endedAt: 9 }, { kind: 'text', text: 'done' }])
  })

  it('takes every thought stamp from the injected clock, never Date.now (D59)', () => {
    const spy = vi.spyOn(Date, 'now')
    try {
      const t = new TurnTimeline(() => 42)
      t.apply(ev({ kind: 'thought', text: 'p' }))
      t.apply(ev({ kind: 'tool_call', toolCallId: 'q', status: 'pending' }))
      t.apply(ev({ kind: 'thought', text: 'r' }))
      t.settle()
      expect(t.snapshot().blocks).toEqual([
        { kind: 'thought', text: 'p', startedAt: 42, endedAt: 42 },
        { kind: 'tool', toolCallId: 'q', status: 'pending', startedAt: 42 },
        { kind: 'thought', text: 'r', startedAt: 42, endedAt: 42 },
      ])
      expect(spy).not.toHaveBeenCalled()
    } finally { spy.mockRestore() }
  })

  it('keeps the latest plan and usage beside the blocks, and folds compaction chunks into one block per id', () => {
    const t = new TurnTimeline()
    t.apply(ev({ kind: 'plan', plan: { type: 'items', entries: [{ content: 'a', status: 'pending' }] } }))
    t.apply(ev({ kind: 'plan', plan: { type: 'items', entries: [{ content: 'a', status: 'completed' }] } }))
    t.apply(ev({ kind: 'usage', usage: { kind: 'tokens', used: 1, size: 9 } }))
    t.apply(ev({ kind: 'usage', usage: { kind: 'tokens', used: 5, size: 9 } }))
    t.apply(ev({ kind: 'compaction', compactionId: 'c', status: 'in_progress' }))
    t.apply(ev({ kind: 'compaction', compactionId: 'c', text: '摘' }))
    t.apply(ev({ kind: 'compaction', compactionId: 'c', text: '要', status: 'completed' }))
    expect(t.snapshot()).toEqual({
      blocks: [{ kind: 'compaction', compactionId: 'c', summary: '摘要', status: 'completed' }],
      truncated: false,
      plan: { type: 'items', entries: [{ content: 'a', status: 'completed' }] },
      usage: { kind: 'tokens', used: 5, size: 9 },
    })
  })

  it('bounds tool and content blocks: the oldest is dropped, text survives, and updates to a dropped call are ignored', () => {
    const t = new TurnTimeline()
    t.apply(ev({ kind: 'text', text: '开头' }))
    for (let i = 0; i <= HEAVY_BLOCK_MAX; ++i) t.apply(ev({ kind: 'tool_call', toolCallId: `t${i}`, status: 'pending' }))
    // D75: the drop is counted for the turn-level notice.
    expect(t.snapshot().omitted).toEqual({ dropped: 1, elided: 0 })
    expect(t.apply(ev({ kind: 'tool_update', toolCallId: 't0', patch: { status: 'completed' } }))).toBe(false)
    const { blocks, truncated } = t.snapshot()
    expect(truncated).toBe(true)
    expect(blocks).toHaveLength(HEAVY_BLOCK_MAX + 1)
    expect(blocks[0]).toEqual({ kind: 'text', text: '开头' })
    expect(blocks[1]).toMatchObject({ toolCallId: 't1' })
    expect(blocks.some(block => block.kind === 'tool' && block.toolCallId === 't0')).toBe(false)
  })

  it('keeps a long text block to its newest characters without a lone surrogate, and flags it truncated: tail', () => {
    const t = new TurnTimeline()
    t.apply(ev({ kind: 'text', text: 'x' }))
    // An odd unit count after the cut lands the boundary inside a surrogate pair.
    t.apply(ev({ kind: 'text', text: `${'🙂'.repeat(TEXT_BLOCK_MAX)}y` }))
    const [block] = t.snapshot().blocks
    expect(block).toMatchObject({ kind: 'text', truncated: 'tail' })
    const text = (block as { text: string }).text
    expect(text.length).toBe(TEXT_BLOCK_MAX - 1)
    expect(text.charCodeAt(0)).toBe(0xd83d)
    expect(text.endsWith('🙂y')).toBe(true)
  })

  it('hands an unchanged block to the next snapshot by reference and copies only what changed; earlier snapshots stay as they were (D62)', () => {
    now = 1
    const t = new TurnTimeline(clock)
    t.apply(ev({ kind: 'thought', text: '想' }))
    t.apply(ev({ kind: 'tool_call', toolCallId: 'a', status: 'in_progress', content: [{ type: 'content', block: { type: 'text', text: 'v1' } }] }))
    t.apply(ev({ kind: 'tool_call', toolCallId: 'b', status: 'pending' }))
    t.apply(ev({ kind: 'compaction', compactionId: 'k', summary: 's' }))
    t.apply(ev({ kind: 'content', source: 'agent', block: { type: 'text', text: 'c' } }))
    t.apply(ev({ kind: 'text', text: '答' }))
    const first = t.snapshot().blocks
    const again = t.snapshot().blocks
    expect(again).not.toBe(first)
    again.forEach((block, index) => { expect(block).toBe(first[index]) })

    now = 2
    t.apply(ev({ kind: 'tool_update', toolCallId: 'b', patch: { status: 'completed' } }))
    t.apply(ev({ kind: 'text', text: '复' }))
    const third = t.snapshot().blocks
    expect([0, 1, 3, 4].map(index => third[index] === first[index])).toEqual([true, true, true, true])
    expect(third[2]).not.toBe(first[2])
    expect(third[5]).not.toBe(first[5])
    expect(third[2]).toMatchObject({ toolCallId: 'b', status: 'completed', endedAt: 2 })
    expect(third[5]).toEqual({ kind: 'text', text: '答复' })
    // The earlier snapshot is untouched by the later events.
    expect(first[2]).toEqual({ kind: 'tool', toolCallId: 'b', status: 'pending', startedAt: 1 })
    expect(first[5]).toEqual({ kind: 'text', text: '答' })

    // A field that goes away (endedAt when a call runs again) makes a new copy too.
    t.apply(ev({ kind: 'tool_update', toolCallId: 'b', patch: { status: 'in_progress' } }))
    const fourth = t.snapshot().blocks
    expect(fourth[2]).not.toBe(third[2])
    expect(fourth[2]).not.toHaveProperty('endedAt')
    expect(fourth[1]).toBe(first[1])
  })

  describe('memory budget (D75)', () => {
    const READ = 'x'.repeat(16 * 1024)
    const readCall = (i: number): TurnEvent => ev({
      kind: 'tool_call', toolCallId: `r${i}`, status: 'completed', title: `Read f${i}.ts`, toolKind: 'read',
      rawInput: { path: `f${i}.ts`, note: 'n'.repeat(600) }, content: [{ type: 'content', block: { type: 'text', text: READ } }],
    })
    /** Serialized body size of one readCall, as the budget measures it. */
    const bodyOf = (i: number): number => {
      const e = readCall(i) as Extract<TurnEvent, { kind: 'tool_call' }>
      return JSON.stringify(e.content).length + JSON.stringify(e.rawInput).length
    }
    type Tool = Extract<ReturnType<TurnTimeline['snapshot']>['blocks'][number], { kind: 'tool' }>

    it('keeps every call as a header and elides the oldest outputs once the bodies pass the budget; the newest stay whole', () => {
      const t = new TurnTimeline(() => 1)
      t.apply(ev({ kind: 'thought', text: '开始' }))
      const calls = 200
      for (let i = 0; i < calls; ++i) t.apply(readCall(i))
      const { blocks, truncated, omitted } = t.snapshot()
      const tools = blocks.filter((block): block is Tool => block.kind === 'tool')
      // Every call is still listed, in order.
      expect(tools.map(tool => tool.toolCallId)).toEqual(Array.from({ length: calls }, (_, i) => `r${i}`))
      const whole = Math.floor(BODY_BUDGET_CHARS / bodyOf(0))
      expect(tools.filter(tool => tool.elided !== true)).toHaveLength(whole)
      // The elided ones are exactly the oldest: header kept, outputs gone, input shortened.
      const elided = tools.slice(0, calls - whole)
      expect(elided.every(tool => tool.elided === true && tool.content === undefined && tool.rawOutput === undefined)).toBe(true)
      expect(elided[0]).toMatchObject({ toolCallId: 'r0', title: 'Read f0.ts', toolKind: 'read', status: 'completed', startedAt: 1, endedAt: 1 })
      expect(Buffer.byteLength(JSON.stringify(elided[0]!.rawInput))).toBeLessThanOrEqual(ELIDED_INPUT_MAX_BYTES)
      expect((elided[0]!.rawInput as { path: string }).path).toBe('f0.ts')
      expect(tools.at(-1)).toMatchObject({ toolCallId: `r${calls - 1}`, content: [{ type: 'content', block: { type: 'text', text: READ } }] })
      expect(tools.at(-1)!.elided).toBeUndefined()
      expect(truncated).toBe(true)
      expect(omitted).toEqual({ dropped: 0, elided: calls - whole })
      // Text is never part of the budget.
      expect(blocks[0]).toMatchObject({ kind: 'thought', text: '开始' })
    })

    it('elides by when a body last changed: a long call whose output lands late is whole again, and an older one gives way', () => {
      const t = new TurnTimeline(() => 1)
      t.apply(ev({ kind: 'tool_call', toolCallId: 'build', status: 'in_progress', title: 'pnpm build', toolKind: 'execute', rawInput: { command: 'pnpm build' } }))
      const calls = Math.floor(BODY_BUDGET_CHARS / bodyOf(0)) + 3
      for (let i = 0; i < calls; ++i) t.apply(readCall(i))
      const tool = (id: string): Tool => t.snapshot().blocks.find((block): block is Tool => block.kind === 'tool' && block.toolCallId === id)!
      // The build call's tiny input is nothing to elide: it is never marked.
      expect(tool('build').elided).toBeUndefined()
      expect(tool('r0').elided).toBe(true)
      const before = t.snapshot().omitted!.elided
      t.apply(ev({ kind: 'tool_update', toolCallId: 'r0', patch: { status: 'completed', content: [{ type: 'terminal', terminalId: 'x', output: 'late output' }] } }))
      expect(tool('r0').elided).toBeUndefined()
      expect(tool('r0').content).toEqual([{ type: 'terminal', terminalId: 'x', output: 'late output' }])
      // Only a status change does not bring a call back.
      t.apply(ev({ kind: 'tool_update', toolCallId: 'r1', patch: { status: 'failed' } }))
      expect(tool('r1')).toMatchObject({ elided: true, status: 'failed' })
      expect(t.snapshot().omitted!.elided).toBe(before - 1)
    })

    it('drops the oldest content blocks (images included) when they pass the budget, keeps the newest even alone over it, and counts them', () => {
      const t = new TurnTimeline(() => 1)
      const image = (n: number): TurnEvent => ev({ kind: 'content', source: 'agent', block: { type: 'image', mimeType: 'image/png', data: `${n}`.repeat(BODY_BUDGET_CHARS / 2) } })
      t.apply(image(1))
      t.apply(image(2))
      t.apply(image(3))
      t.apply(ev({ kind: 'content', source: 'agent', block: { type: 'image', mimeType: 'image/png', data: '9'.repeat(BODY_BUDGET_CHARS + 10) } }))
      const { blocks, omitted } = t.snapshot()
      expect(blocks).toHaveLength(1)
      expect((blocks[0] as { block: { data: string } }).block.data[0]).toBe('9')
      expect(omitted).toEqual({ dropped: 3, elided: 0 })
    })

    it('reports nothing omitted while the turn is within its bounds', () => {
      const t = new TurnTimeline(() => 1)
      for (let i = 0; i < 10; ++i) t.apply(readCall(i))
      expect(t.snapshot().omitted).toBeUndefined()
      expect(t.snapshot().truncated).toBe(false)
    })
  })

  it('returns snapshots later events do not change', () => {
    now = 7
    const t = new TurnTimeline(clock)
    t.apply(ev({ kind: 'text', text: 'a' }))
    t.apply(ev({ kind: 'tool_call', toolCallId: 't', status: 'pending' }))
    const before = t.snapshot()
    t.apply(ev({ kind: 'tool_update', toolCallId: 't', patch: { status: 'completed' } }))
    t.apply(ev({ kind: 'text', text: 'b' }))
    expect(before.blocks).toEqual([{ kind: 'text', text: 'a' }, { kind: 'tool', toolCallId: 't', status: 'pending', startedAt: 7 }])
  })

  it('replaces plan whole on plan updates, handles plan_removed by planId, and isolates plan snapshots (D58 Step 4)', () => {
    const t = new TurnTimeline()
    t.apply(ev({ kind: 'plan', plan: { type: 'items', planId: 'p1', entries: [
      { content: 'step 1', status: 'pending', priority: 'low' },
      { content: 'step 2', status: 'in_progress', priority: 'high' },
    ] } }))
    const first = t.snapshot().plan
    // Whole replacement: previous entries are replaced, never appended.
    t.apply(ev({ kind: 'plan', plan: { type: 'items', planId: 'p1', entries: [
      { content: 'step 3', status: 'completed', priority: 'medium' },
    ] } }))
    expect(first).toEqual({ type: 'items', planId: 'p1', entries: [
      { content: 'step 1', status: 'pending', priority: 'low' },
      { content: 'step 2', status: 'in_progress', priority: 'high' },
    ] })
    expect(t.snapshot().plan).toEqual({ type: 'items', planId: 'p1', entries: [
      { content: 'step 3', status: 'completed', priority: 'medium' },
    ] })
    // Removing a different planId leaves the active plan intact.
    expect(t.apply(ev({ kind: 'plan', plan: { type: 'removed', planId: 'other' } }))).toBe(false)
    expect(t.snapshot().plan).toEqual({ type: 'items', planId: 'p1', entries: [
      { content: 'step 3', status: 'completed', priority: 'medium' },
    ] })
    // Removing the matching planId marks it removed.
    expect(t.apply(ev({ kind: 'plan', plan: { type: 'removed', planId: 'p1' } }))).toBe(true)
    expect(t.snapshot().plan).toEqual({ type: 'removed', planId: 'p1' })
  })

  it('keeps only the latest raw usage without converting values, supports compaction replacement summary, and accepts info summary (D58 Step 4 / D87)', () => {
    const t = new TurnTimeline()
    t.apply(ev({ kind: 'usage', usage: { kind: 'tokens', used: 1000, size: 8000, included: 800, remaining: 7000 } }))
    t.apply(ev({ kind: 'usage', usage: { kind: 'tokens', used: 2500, size: 8000, remaining: 5500, cost: { amount: 0.03, currency: 'USD' } } }))
    // Compaction chunks stream then a final compaction_update summary replaces rather than doubles them.
    t.apply(ev({ kind: 'compaction', compactionId: 'c1', status: 'in_progress' }))
    t.apply(ev({ kind: 'compaction', compactionId: 'c1', text: '草稿' }))
    t.apply(ev({ kind: 'compaction', compactionId: 'c1', status: 'completed', summary: '完整压缩摘要' }))
    // info events with title/summary never pollute turn blocks.
    expect(t.apply(ev({ kind: 'info', title: '新标题', summary: '会话摘要' }))).toBe(false)
    expect(t.snapshot()).toEqual({
      blocks: [{ kind: 'compaction', compactionId: 'c1', summary: '完整压缩摘要', status: 'completed' }],
      truncated: false,
      usage: { kind: 'tokens', used: 2500, size: 8000, remaining: 5500, cost: { amount: 0.03, currency: 'USD' } },
    })
    // D87: percent usage also keeps raw latest values without fabricating token counts.
    const kiro = new TurnTimeline()
    kiro.apply(ev({ kind: 'usage', usage: { kind: 'percent', usedPercent: 0.9, threshold: 80 } }))
    kiro.apply(ev({ kind: 'usage', usage: { kind: 'percent', usedPercent: 1.3926, threshold: 80 } }))
    expect(kiro.snapshot().usage).toEqual({ kind: 'percent', usedPercent: 1.3926, threshold: 80 })
    // Wire mapping for compaction_update with summary emits replacement `summary`.
    expect(map({
      sessionUpdate: 'compaction_update', compactionId: 'c2', status: 'completed',
      summary: [{ type: 'text', text: '最终摘要' }],
    })).toEqual({
      kind: 'compaction', seq: 1, compactionId: 'c2', status: 'completed', summary: '最终摘要',
    })
  })

  it('bounds rawInput/rawOutput structurally (4K strings, image/blob refs, 16K serialized cap) without breaking JSON shape (D58 A3)', () => {
    const png = Buffer.alloc(300, 7).toString('base64')
    const blob = Buffer.alloc(90, 9).toString('base64')
    const longCmd = `echo ${'a'.repeat(RAW_STRING_MAX + 500)}`
    const t = new TurnTimeline(clock)
    t.apply(ev({
      kind: 'tool_call', toolCallId: 'raw-1', status: 'in_progress',
      rawInput: { command: longCmd, img: { data: png, mimeType: 'image/png' }, nested: { mimeType: 'application/pdf', blob } },
    }))
    const [first] = t.snapshot().blocks as [{ rawInput: Record<string, unknown>; truncated?: true }]
    expect(first.truncated).toBe(true)
    expect(typeof first.rawInput['command']).toBe('string')
    expect((first.rawInput['command'] as string)).toHaveLength(RAW_STRING_MAX)
    expect((first.rawInput['command'] as string).startsWith('echo a')).toBe(true)
    expect(first.rawInput['img']).toEqual({ 'image-ref': true, mimeType: 'image/png', size: 300 })
    expect((first.rawInput['nested'] as Record<string, unknown>)['blob']).toEqual({ 'image-ref': true, mimeType: 'application/pdf', size: 90 })

    // Whole value over 16K serialized collapses to `{ truncated: true, bytes }`.
    const wide: Record<string, string> = {}
    for (let i = 0; i < 10; i++) wide[`k${i}`] = 'v'.repeat(3000)
    const wideCap = capRawValue(wide)
    expect(wideCap.cut).toBe(true)
    expect(wideCap.value).toMatchObject({ truncated: true })
    expect((wideCap.value as { bytes: number }).bytes).toBeGreaterThan(RAW_VALUE_MAX_BYTES)
    t.apply(ev({ kind: 'tool_update', toolCallId: 'raw-1', patch: { rawOutput: wide, content: [{ type: 'content', block: { type: 'text', text: 'ok' } }] } }))
    const updated = t.snapshot().blocks[0] as { rawOutput: { truncated: boolean; bytes: number }; truncated?: true }
    expect(updated.rawOutput.truncated).toBe(true)
    // Short content update must not erase truncation caused by rawInput/rawOutput.
    expect(updated.truncated).toBe(true)
  })

  it('caps top-level content blocks (text and resource.text) at TOOL_CONTENT_MAX (D58 A4)', () => {
    const t = new TurnTimeline(clock)
    const bigText = `${'x'.repeat(TOOL_CONTENT_MAX + 5000)}TAIL_TEXT`
    const bigRes = `${'y'.repeat(TOOL_CONTENT_MAX + 5000)}TAIL_RES`
    t.apply(ev({ kind: 'content', source: 'agent', block: { type: 'text', text: bigText } }))
    t.apply(ev({ kind: 'content', source: 'agent', block: { type: 'resource', uri: 'file:///big.txt', mimeType: 'text/plain', text: bigRes } }))
    const snap = t.snapshot()
    expect(snap.truncated).toBe(true)
    const [b1, b2] = snap.blocks as Array<{ kind: 'content'; block: { text: string } }>
    expect(b1!.block.text).toHaveLength(TOOL_CONTENT_MAX)
    expect(b1!.block.text.endsWith('TAIL_TEXT')).toBe(true)
    expect(b2!.block.text).toHaveLength(TOOL_CONTENT_MAX)
    expect(b2!.block.text.endsWith('TAIL_RES')).toBe(true)
  })

  it('treats compaction_update summary: null as clearing prior summary and caps compaction.error at 1K (D58 A5/A8)', () => {
    const cleared = map({ sessionUpdate: 'compaction_update', compactionId: 'c-null', status: 'completed', summary: null })
    expect(cleared).toEqual({ kind: 'compaction', seq: 1, compactionId: 'c-null', status: 'completed', summary: '' })
    const t = new TurnTimeline(clock)
    t.apply(ev({ kind: 'compaction', compactionId: 'c-null', text: '旧草稿' }))
    t.apply(cleared!)
    const longErr = `ERR_START_${'e'.repeat(ERROR_NOTE_MAX + 500)}ERR_END`
    t.apply(ev({ kind: 'compaction', compactionId: 'c-err', status: 'failed', error: longErr }))
    const [bNull, bErr] = t.snapshot().blocks as Array<{ kind: 'compaction'; summary: string; error?: string }>
    expect(bNull!.summary).toBe('')
    expect(bErr!.error).toHaveLength(ERROR_NOTE_MAX)
    expect(bErr!.error!.startsWith('ERR_START_')).toBe(true)
    expect(bErr!.error!.endsWith('ERR_END')).toBe(false)
  })
})
