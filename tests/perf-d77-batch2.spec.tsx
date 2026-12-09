// @vitest-environment jsdom
/**
 * D77 Batch 2 performance regressions & measurements:
 * - Item 5a: `partitionTurnTimeline` `useMemo` + `memo(TurnProcessTimeline)` keeps
 *   focal-turn `TurnBlocks` from re-rendering when `EarlierHistory` toggles.
 * - Item 5b: `memo(PromptBrief)`, `memo(PlanPanel)`, `memo(UsageBar)` + stable
 *   `LiveViewport` `plan`/`usage` skip unchanged 150ms live frames.
 * - Item 5c: `cleanPreviewResult` LRU cache skips redundant Markdown AST parses.
 * - Item 6a: `ChatDetailTitleText` does not subscribe/poll while `tab.visible === false`.
 * - Item 6b: `BackendStatusSource` and `WorkflowsSource` back off to 30s idle (D21).
 * @module dsh-acp-resume/tests/perf-d77-batch2.spec
 */

import { type ReactNode } from 'react'
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BackendStatusSource } from '../src/client/backend-status-source.ts'
import { ChatDetail, ChatDetailTitle } from '../src/client/ChatDetail.tsx'
import { IDLE_POLL_INTERVAL_MS, POLL_INTERVAL_MS, type PanelRpc } from '../src/client/chats-source.ts'
import { ChatDetailSource } from '../src/client/detail-source.ts'
import { cleanPreview, clearCleanPreviewCache } from '../src/client/panel-chrome.tsx'
import { PromptBrief } from '../src/client/prompt-brief.tsx'
import { PlanPanel, UsageBar } from '../src/client/turn-status.tsx'
import { WorkflowsSource } from '../src/client/workflows-source.ts'
import type { LiveFrame } from '../src/live-buffer.ts'
import type { FollowTurn } from '../src/client/live-source.ts'
import type {
  DetailSnapshot, DetailSource, FeatureStore, FullEntry,
  PanelChat, RunningItem, TabInfoHook, TurnItem,
} from '../src/client/face.ts'
import { zh, type PanelCopyKey, type PanelTranslate } from '../src/client/locales.ts'

const spies = vi.hoisted(() => ({
  markdownRenders: 0,
  clipboardCalls: 0,
  extractPlainCalls: 0,
}))

vi.mock('@deepseek-ai/dsh-client-ui-primitives', () => ({
  Button: ({ children, variant: _v, size: _s, icon, ...rest }: Record<string, unknown> & { children?: ReactNode; icon?: ReactNode }) =>
    <button type="button" {...rest}>{icon}{children}</button>,
  Input: ({ icon: _i, ...rest }: Record<string, unknown> & { icon?: ReactNode }) => <input {...rest} />,
  Switch: ({ checked, onChange, label }: { checked: boolean; onChange: (n: boolean) => void; label: string }) =>
    <button type="button" role="switch" aria-checked={checked} aria-label={label} onClick={() => onChange(!checked)} />,
  IconArchiveOutlineRegular: () => <svg aria-hidden="true" />,
  IconChevronDownOutlineRegular: () => <svg aria-hidden="true" />,
  IconChevronUpOutlineRegular: () => <svg aria-hidden="true" />,
  IconEllipsisOutlineRegular: () => <svg aria-hidden="true" />,
  IconRefreshOutlineRegular: () => <svg aria-hidden="true" />,
  IconSettingsOutlineRegular: () => <svg aria-hidden="true" />,
  IconSlidersTwoOutlineRegular: () => <svg aria-hidden="true" />,
  IconStopFillRegular: () => <svg aria-hidden="true" />,
  IconWarningOutlineRegular: () => <svg aria-hidden="true" />,
  IconThinkOutlineRegular: () => <svg aria-hidden="true" />,
  IconBrowseOutlineRegular: () => <svg aria-hidden="true" />,
  IconSearchOutlineRegular: () => <svg aria-hidden="true" />,
  IconEditOutlineRegular: () => <svg aria-hidden="true" />,
  IconApiOutlineRegular: () => <svg aria-hidden="true" />,
  IconGlobeOutlineRegular: () => <svg aria-hidden="true" />,
  IconSparkleRegular: () => <svg aria-hidden="true" />,
  JsonTree: ({ data }: { data: unknown }) => <div>{JSON.stringify(data)}</div>,
  DEFAULT_DIFF_MAX_LINES: 16,
  DEFAULT_TERMINAL_MAX_LINES: 16,
  DiffBlock: () => <div />,
  TerminalBlock: () => <div />,
  ImageLightbox: () => null,
  CodeBlock: ({ code }: { code: string }) => <pre>{code}</pre>,
  CommandText: ({ text }: { text: string }) => <span>{text}</span>,
  FileTypeIcon: () => <svg aria-hidden="true" />,
  UserMessageBubble: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  PathLabel: ({ path }: { path: string }) => <span>{path}</span>,
  languageForPath: () => undefined,
  DisclosureRow: ({ icon, title, open, onToggle, running, keepContentWhenOpen, collapsedContent, headerAccessory, children }: {
    icon?: ReactNode; title: string; open: boolean; onToggle: () => void;
    running?: boolean; keepContentWhenOpen?: boolean; collapsedContent?: ReactNode; headerAccessory?: ReactNode; children?: ReactNode;
  }) => (
    <div data-disclosure-root="" data-open={open || undefined}>
      <div data-disclosure-row="" role="button" onClick={onToggle}>
        <span>{icon}</span>
        <span data-shimmer={running || undefined}>
          <span>{title}</span>
          {(keepContentWhenOpen || !open) && collapsedContent}
        </span>
      </div>
      {headerAccessory}
      {open && children}
    </div>
  ),
  MarkdownText: ({ text }: { text: string }) => {
    spies.markdownRenders += 1
    return <div data-md="">{text}</div>
  },
  Menu: ({ anchor }: { anchor: ReactNode }) => <div>{anchor}</div>,
  Modal: () => null,
  Pill: ({ children, onClick }: { children?: ReactNode; onClick?: () => void }) => <button type="button" onClick={onClick}>{children}</button>,
  StateDot: ({ state }: { state: string }) => <span data-state-dot="" data-state={state} aria-hidden="true" />,
  Tag: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  TextShimmer: ({ children, active }: { children?: ReactNode; active?: boolean }) => <span data-shimmer={active || undefined}>{children}</span>,
  extractMarkdownPlainText: (text: string) => {
    spies.extractPlainCalls += 1
    return text.replaceAll('**', '').replaceAll('`', '')
  },
  useClipboardCopy: () => {
    spies.clipboardCalls += 1
    return { copied: false, onCopy: () => {} }
  },
}))

const NOW = 1_730_000_000_000
const CHAT_ID = 'chat-b2b2c3d4-0000-4000-8000-000000000002'
const readyFeatures = { status: 'ready' as const, features: { chatToolsEnabled: true, rolesEnabled: true, workflowEnabled: true, startToolName: 'acp_chat_start' } }
const features: FeatureStore = {
  getSnapshot: () => readyFeatures,
  subscribe: () => () => {},
  refresh: async () => {},
}

const t: PanelTranslate = (key: PanelCopyKey, params?: Readonly<Record<string, string | number>>) => {
  let out = zh[key]
  if (params !== undefined) {
    for (const [k, v] of Object.entries(params)) out = out.replaceAll(`{${k}}`, String(v))
  }
  return out
}

function makeChat(extra: Partial<PanelChat> = {}): PanelChat {
  return {
    chatId: CHAT_ID, remoteSessionId: 'r1', cwd: '/repo', active: true, lastActive: NOW - 1000,
    ownerSessionId: 'session-1', backend: 'codex', ...extra,
  }
}

function makeTurn(seq: number, extra: Partial<TurnItem> = {}): TurnItem {
  return {
    seq, kind: 'turn', startedAt: NOW - 60_000 * (5 - seq), at: NOW - 30_000 * (5 - seq),
    message: `任务 ${seq}`, output: `回复 ${seq}`, messageMore: false, outputMore: false,
    stopReason: 'completed', freshSession: false, ...extra,
  }
}

function makeTabInfo(contentId: string, visible: boolean): TabInfoHook {
  const signal = new AbortController().signal
  const tab = {
    id: 'tab-1', kind: 'acp-resume.chat', contentId, visible, signal,
    actions: { openResource: () => {}, close: () => {} },
  }
  return () => ({ tab })
}

afterEach(() => {
  vi.useRealTimers()
  cleanup()
  clearCleanPreviewCache()
  spies.markdownRenders = 0
  spies.clipboardCalls = 0
  spies.extractPlainCalls = 0
})

describe('D77 Batch 2: memoization, cleanPreview cache, hidden-tab title & D21 polling backoff', () => {
  it('5a: memoizes partitionTurnTimeline + TurnProcessTimeline so toggling EarlierHistory 4 times does not re-render focal TurnBlocks', async () => {
    const fullEntry: FullEntry = {
      seq: 3, kind: 'turn', startedAt: NOW - 20_000, at: NOW - 10_000,
      message: '主任务', output: '最终结论', stopReason: 'completed', freshSession: false,
      blocks: [
        { kind: 'tool', toolCallId: 't1', status: 'completed', toolKind: 'read', startedAt: 1, endedAt: 2 },
        { kind: 'text', text: '阶段回复一' },
        { kind: 'tool', toolCallId: 't2', status: 'completed', toolKind: 'search', startedAt: 3, endedAt: 4 },
        { kind: 'text', text: '阶段回复二' },
        { kind: 'tool', toolCallId: 't3', status: 'completed', toolKind: 'edit', startedAt: 5, endedAt: 6 },
        { kind: 'text', text: '最终结论' },
      ],
    }
    const snap: DetailSnapshot = {
      status: 'ready',
      chat: makeChat(),
      entries: [makeTurn(1), makeTurn(2), makeTurn(3, { blockCount: 6 })],
      total: 3,
      fetchedAt: NOW,
    }
    const src: DetailSource = {
      getSnapshot: () => snap,
      subscribe: () => () => {},
      refresh: async () => {},
      loadMore: async () => {},
      loadEntry: async () => fullEntry,
    }

    let processTimelineRenders = 0
    const trackedT: PanelTranslate = (key, params) => {
      if (key === 'turnProcessTools') processTimelineRenders += 1
      return t(key, params)
    }

    const { container } = render(
      <ChatDetail
        features={features}
        sourceFor={() => src}
        useTabInfo={makeTabInfo(`dsh-resource://acp-resume-chat/${CHAT_ID}`, true)}
        close={async () => {}}
        purge={async () => ({})}
        t={trackedT}
      />,
    )
    // Wait for focal turn loadFull to resolve.
    await act(async () => { await Promise.resolve() })
    expect(container.querySelectorAll('[data-stage-reply]')).toHaveLength(3)

    const beforeToggles = spies.markdownRenders
    const beforeProcess = processTimelineRenders
    const earlierRow = container.querySelector('[data-earlier] [data-disclosure-row]') as HTMLElement
    for (let i = 0; i < 4; i += 1) {
      fireEvent.click(earlierRow)
    }
    // 4 toggles of EarlierHistory cause 0 extra TurnProcessTimeline / MarkdownText renders inside the focal turn (vs 4 process-timeline / 12 TurnBlocks renders before).
    expect(processTimelineRenders - beforeProcess).toBe(0)
    expect(spies.markdownRenders - beforeToggles).toBe(0)
  })

  it('5b: memoizes PromptBrief, PlanPanel, and UsageBar across unchanged parent re-renders and 10 live frames', () => {
    const plan = { type: 'items' as const, entries: [{ content: '第一步', status: 'in_progress' as const }] }
    const usage = { used: 20_000, size: 100_000 }
    let promptRenders = 0
    let planRenders = 0
    let usageRenders = 0
    const trackedT: PanelTranslate = (key, params) => {
      if (key === 'detailPrompt') promptRenders += 1
      if (key === 'turnPlanHeading') planRenders += 1
      if (key === 'turnUsageLabel') usageRenders += 1
      return t(key, params)
    }
    const onToggle = () => {}

    const view = render(
      <div>
        <PromptBrief text="写个补丁" open={false} collapsible onToggle={onToggle} mode="running" t={trackedT} />
        <PlanPanel plan={plan} t={trackedT} />
        <UsageBar usage={usage} t={trackedT} />
      </div>,
    )
    for (let i = 0; i < 5; i += 1) {
      view.rerender(
        <div>
          <PromptBrief text="写个补丁" open={false} collapsible onToggle={onToggle} mode="running" t={trackedT} />
          <PlanPanel plan={plan} t={trackedT} />
          <UsageBar usage={usage} t={trackedT} />
        </div>,
      )
    }
    expect([promptRenders, planRenders, usageRenders]).toEqual([1, 1, 1])

    // In RunningWorkspace, 10 Gateway-deserialized frames with unchanged prompt/plan/usage skip PromptBrief, PlanPanel & UsageBar.
    promptRenders = 0
    planRenders = 0
    usageRenders = 0
    spies.clipboardCalls = 0
    const running: RunningItem = { kind: 'running', startedAt: NOW - 5_000, message: '流式任务' }
    let push!: (frame: LiveFrame) => void
    const follow: FollowTurn = (_id, _at, listener) => { push = listener; return () => {} }
    const snap: DetailSnapshot = { status: 'ready', chat: makeChat({ inFlight: { chatId: CHAT_ID, message: '流式任务', startedAt: NOW - 5_000 } }), entries: [running], total: 0, fetchedAt: NOW }
    const src: DetailSource = { getSnapshot: () => snap, subscribe: () => () => {}, refresh: async () => {}, loadMore: async () => {}, loadEntry: async () => { throw new Error('unused') } }
    render(
      <ChatDetail
        features={features}
        sourceFor={() => src}
        useTabInfo={makeTabInfo(`dsh-resource://acp-resume-chat/${CHAT_ID}`, true)}
        followTurn={follow}
        close={async () => {}}
        purge={async () => ({})}
        t={trackedT}
      />,
    )
    const clipsAfterMount = spies.clipboardCalls
    for (let seq = 1; seq <= 10; seq += 1) {
      act(() => {
        push(JSON.parse(JSON.stringify({
          kind: 'snapshot', seq, text: `out-${seq}`, truncated: false,
          blocks: [{ kind: 'text', text: `out-${seq}` }],
          plan, usage,
        })) as LiveFrame)
      })
    }
    expect(spies.clipboardCalls).toBe(clipsAfterMount)
    expect([promptRenders, planRenders, usageRenders]).toEqual([1, 1, 1])
  })

  it('5c: caches cleanPreview by (text, options) so 500 repeated calls invoke extractMarkdownPlainText only 5 times', () => {
    clearCleanPreviewCache()
    spies.extractPlainCalls = 0
    const inputs = ['**任务 A** `foo.ts`', '**任务 B** `bar.ts`', '普通文本 C', '**结论 D**', '**总结 E**']
    for (let round = 0; round < 100; round += 1) {
      for (const text of inputs) {
        expect(cleanPreview(text, { maxLines: 1, maxChars: 120 })).toBeTruthy()
      }
    }
    expect(spies.extractPlainCalls).toBe(5)
    // Different options miss the cache and compute independently.
    expect(cleanPreview(inputs[0]!, { maxLines: 1, maxChars: 4 })).toBe('任务 A…')
    expect(spies.extractPlainCalls).toBe(6)
  })

  it('6a: ChatDetailTitleText does not subscribe or poll ChatDetailSource while tab.visible === false, keeping cached label', async () => {
    vi.useFakeTimers()
    const call = vi.fn<PanelRpc['call']>(async () => ({
      ok: true,
      value: { chat: makeChat({ label: '审阅' }), entries: [makeTurn(1)], total: 1 },
    }))
    const source = new ChatDetailSource({ call }, CHAT_ID, () => NOW)
    const renderTitle = (visible: boolean) => (
      <ChatDetailTitle
        features={features}
        sourceFor={() => source}
        useTabInfo={makeTabInfo(`dsh-resource://acp-resume-chat/${CHAT_ID}`, visible)}
      />
    )

    // Starts hidden: 0 RPCs even across 60s; displays short id fallback.
    const view = render(renderTitle(false))
    await vi.advanceTimersByTimeAsync(60_000)
    expect(call).toHaveBeenCalledTimes(0)
    expect(view.container.textContent).toBe('chat-b2b2c3d4')

    // Becomes visible: subscribes, fetches label, displays it.
    view.rerender(renderTitle(true))
    await vi.advanceTimersByTimeAsync(0)
    expect(call).toHaveBeenCalledTimes(1)
    expect(view.container.textContent).toBe('审阅')

    // Hidden again: unsubscribes & stops polling while preserving cached label.
    view.rerender(renderTitle(false))
    const callsWhenHidden = call.mock.calls.length
    await vi.advanceTimersByTimeAsync(60_000)
    expect(call).toHaveBeenCalledTimes(callsWhenHidden)
    expect(view.container.textContent).toBe('审阅')
    source.dispose()
  })

  it('6b-1: BackendStatusSource backs off from 5s to 30s after 3 quiet idle polls (6 polls vs 19 over 90s), staying fast while checking', async () => {
    vi.useFakeTimers()
    const readySnap = { checking: false, dispatchEnabled: true, backends: [] }
    let payload = readySnap
    const call = vi.fn<PanelRpc['call']>(async () => ({ ok: true, value: structuredClone(payload) }))
    const source = new BackendStatusSource({ call }, POLL_INTERVAL_MS, IDLE_POLL_INTERVAL_MS)
    const stop = source.subscribe(() => {})

    await vi.advanceTimersByTimeAsync(0) // initial (loading -> ready)
    expect(call).toHaveBeenCalledTimes(1)
    // 3 quiet polls at 5s, 10s, 15s -> backs off to 30s; next polls at 45s and 75s (over 90s total = 6 polls vs 19 before).
    await vi.advanceTimersByTimeAsync(90_000)
    expect(call).toHaveBeenCalledTimes(6)

    // When checking resumes, switches back to fast 5s cadence and stays fast without backing off.
    payload = { ...readySnap, checking: true }
    await vi.advanceTimersByTimeAsync(IDLE_POLL_INTERVAL_MS)
    const afterChange = call.mock.calls.length
    await vi.advanceTimersByTimeAsync(20_000)
    expect(call.mock.calls.length - afterChange).toBe(4)

    stop()
    source.dispose()
  })

  it('6b-2: WorkflowsSource backs off from 5s to 30s after 3 quiet idle polls (6 polls vs 19 over 90s), staying fast while a workflow runs', async () => {
    vi.useFakeTimers()
    let running: unknown[] = []
    const call = vi.fn<PanelRpc['call']>(async () => ({ ok: true, value: { running, recent: [] } }))
    const source = new WorkflowsSource({ call }, 'session-1', true, () => NOW, POLL_INTERVAL_MS, IDLE_POLL_INTERVAL_MS)
    const stop = source.subscribe(() => {})

    await vi.advanceTimersByTimeAsync(0)
    expect(call).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(90_000)
    expect(call).toHaveBeenCalledTimes(6)

    // Active workflow switches back to 5s fast cadence and does not back off (D49).
    running = [{ runId: 'r1', template: 't', startedAt: NOW, steps: [] }]
    await vi.advanceTimersByTimeAsync(IDLE_POLL_INTERVAL_MS)
    const afterRunning = call.mock.calls.length
    await vi.advanceTimersByTimeAsync(20_000)
    expect(call.mock.calls.length - afterRunning).toBe(4)

    stop()
    source.dispose()
  })
})
