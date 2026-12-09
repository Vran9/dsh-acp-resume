// @vitest-environment jsdom
/**
 * D77 performance regressions & measurements (Batch 1 + Batch 2):
 * - P0-1: explicit `still` (`data-dot-still`) on `ChatDetail` header & `RunningWorkspace`
 *   and `tabVisible` gating on `ChatsPanel` `BackendStatusSection`.
 * - P0-2: `ProcessGroupRow` `hasTail` preserves D62 memoization as later blocks append.
 * - Style singleton: `<MarkdownCompactStyle />` injects one ref-counted `<style>` in
 *   `document.head` with zero `*` universal animation matchers.
 * @module dsh-acp-resume/tests/perf-d77.spec
 */

import { type ReactNode } from 'react'
import { act, cleanup, render } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ChatDetail } from '../src/client/ChatDetail.tsx'
import { ChatsPanel } from '../src/client/ChatsPanel.tsx'
import { COMPACT_STYLE_ATTR, MarkdownCompactStyle } from '../src/client/panel-chrome.tsx'
import { TurnBlocks, type ViewBlock } from '../src/client/turn-blocks.tsx'
import type { LiveFrame } from '../src/live-buffer.ts'
import type { FollowTurn } from '../src/client/live-source.ts'
import type {
  BackendStatusView, ChatsSnapshot, DetailSnapshot, DetailSource,
  FeatureStore, PanelChat, RunningItem, TabInfoHook, TurnItem,
} from '../src/client/face.ts'
import { zh, type PanelCopyKey, type PanelTranslate } from '../src/client/locales.ts'

const spy = vi.hoisted(() => ({
  disclosure: undefined as undefined | ((props: { title: string; running?: boolean }) => void),
}))

vi.mock('@deepseek-ai/dsh-client-ui-primitives', () => ({
  Button: ({ children, variant: _v, size: _s, icon, ...rest }: Record<string, unknown> & { children?: ReactNode; icon?: ReactNode }) =>
    <button type="button" {...rest}>{icon}{children}</button>,
  Input: ({ icon: _i, ...rest }: Record<string, unknown> & { icon?: ReactNode }) => <input {...rest} />,
  Switch: ({ checked, onChange, label }: { checked: boolean; onChange: (n: boolean) => void; label: string }) =>
    <button type="button" role="switch" aria-checked={checked} aria-label={label} onClick={() => onChange(!checked)} />,
  IconArchiveOutlineRegular: () => <svg data-icon="archive" aria-hidden="true" />,
  IconChevronDownOutlineRegular: () => <svg data-icon="chevron-down" aria-hidden="true" />,
  IconChevronUpOutlineRegular: () => <svg data-icon="chevron-up" aria-hidden="true" />,
  IconEllipsisOutlineRegular: () => <svg data-icon="ellipsis" aria-hidden="true" />,
  IconRefreshOutlineRegular: () => <svg data-icon="refresh" aria-hidden="true" />,
  IconSettingsOutlineRegular: () => <svg data-icon="settings" aria-hidden="true" />,
  IconSlidersTwoOutlineRegular: () => <svg data-icon="sliders" aria-hidden="true" />,
  IconStopFillRegular: () => <svg data-icon="stop" aria-hidden="true" />,
  IconWarningOutlineRegular: () => <svg data-icon="warning" aria-hidden="true" />,
  IconThinkOutlineRegular: () => <svg data-icon="think" aria-hidden="true" />,
  IconBrowseOutlineRegular: () => <svg data-icon="browse" aria-hidden="true" />,
  IconSearchOutlineRegular: () => <svg data-icon="search" aria-hidden="true" />,
  IconEditOutlineRegular: () => <svg data-icon="edit" aria-hidden="true" />,
  IconApiOutlineRegular: () => <svg data-icon="api" aria-hidden="true" />,
  IconGlobeOutlineRegular: () => <svg data-icon="globe" aria-hidden="true" />,
  IconSparkleRegular: () => <svg data-icon="sparkle" aria-hidden="true" />,
  JsonTree: ({ data, label }: { data: unknown; label: string }) => <div data-json-tree={label}>{JSON.stringify(data)}</div>,
  DEFAULT_DIFF_MAX_LINES: 16,
  DEFAULT_TERMINAL_MAX_LINES: 16,
  DiffBlock: () => <div data-diff-block="" />,
  TerminalBlock: () => <div data-terminal-block="" />,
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
  }) => {
    spy.disclosure?.({ title, running })
    return (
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
    )
  },
  MarkdownText: ({ text }: { text: string }) => <div data-md="">{text}</div>,
  Menu: ({ anchor }: { anchor: ReactNode }) => <div>{anchor}</div>,
  Modal: () => null,
  Pill: ({ children, onClick }: { children?: ReactNode; onClick?: () => void }) => <button type="button" onClick={onClick}>{children}</button>,
  StateDot: ({ state }: { state: string }) => <span data-state-dot="" data-state={state} aria-hidden="true" />,
  Tag: ({ children, tone }: { children?: ReactNode; tone?: string }) => <span data-tag="" data-tone={tone}>{children}</span>,
  TextShimmer: ({ children, active }: { children?: ReactNode; active?: boolean }) => <span data-shimmer={active || undefined}>{children}</span>,
  extractMarkdownPlainText: (text: string) => text,
  useClipboardCopy: () => ({ copied: false, onCopy: () => {} }),
}))

const NOW = 1_730_000_000_000
const CHAT_ID = 'chat-a1b2c3d4-0000-4000-8000-000000000001'
const readyFeatures = { status: 'ready' as const, features: { chatToolsEnabled: true, rolesEnabled: true, workflowEnabled: false, startToolName: 'acp_chat_start' } }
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

function makeTurn(seq: number): TurnItem {
  return {
    seq, kind: 'turn', startedAt: NOW - 60_000, at: NOW - 30_000,
    message: `q${seq}`, output: `a${seq}`, messageMore: false, outputMore: false,
    stopReason: 'completed', freshSession: false,
  }
}

function detailSource(snapshot: DetailSnapshot): DetailSource {
  return {
    getSnapshot: () => snapshot,
    subscribe: () => () => {},
    refresh: async () => {},
    loadMore: async () => {},
    loadEntry: async () => { throw new Error('unused') },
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
  spy.disclosure = undefined
  cleanup()
  vi.unstubAllGlobals()
})

describe('D77 Batch 1: P0-1 StateDot stilling, P0-2 ProcessGroupRow hasTail, singleton style', () => {
  it('P0-1a: explicitly stills ChatDetail header & RunningWorkspace StateDot when hidden, offscreen, or settling', () => {
    let observerCb: IntersectionObserverCallback | undefined
    class MockIO {
      constructor(cb: IntersectionObserverCallback) { observerCb = cb }
      observe() {}
      unobserve() {}
      disconnect() {}
      takeRecords() { return [] }
      readonly root = null; readonly rootMargin = ''; readonly thresholds = []
    }
    vi.stubGlobal('IntersectionObserver', MockIO)

    const running: RunningItem = { kind: 'running', startedAt: NOW - 5_000, message: '执行任务' }
    let push!: (frame: LiveFrame) => void
    const follow: FollowTurn = (_id, _at, listener) => { push = listener; return () => {} }
    const snap: DetailSnapshot = { status: 'ready', chat: makeChat({ inFlight: { chatId: CHAT_ID, message: '执行任务', startedAt: NOW - 5_000 } }), entries: [running, makeTurn(1)], total: 1, fetchedAt: NOW }
    const src = detailSource(snap)
    const renderDetail = (visible: boolean) => (
      <ChatDetail
        features={features}
        sourceFor={() => src}
        useTabInfo={makeTabInfo(`dsh-resource://acp-resume-chat/${CHAT_ID}`, visible)}
        followTurn={follow}
        close={async () => {}}
        purge={async () => ({})}
        t={t}
      />
    )

    const view = render(renderDetail(true))
    const headerDot = () => view.container.querySelector('header [data-dot="ongoing"]') as HTMLElement
    const liveDot = () => view.container.querySelector('[data-live-section] [data-dot="ongoing"]') as HTMLElement

    // Visible + in view + running: animated (not stilled).
    expect(headerDot().hasAttribute('data-dot-still')).toBe(false)
    expect(liveDot().hasAttribute('data-dot-still')).toBe(false)

    // Scroll RunningWorkspace offscreen: live dot explicitly stilled via data-dot-still, header stays animated.
    act(() => { observerCb?.([{ isIntersecting: false } as IntersectionObserverEntry], {} as IntersectionObserver) })
    expect(liveDot().hasAttribute('data-dot-still')).toBe(true)
    expect(headerDot().hasAttribute('data-dot-still')).toBe(false)

    // Scroll back into view: live dot animates again.
    act(() => { observerCb?.([{ isIntersecting: true } as IntersectionObserverEntry], {} as IntersectionObserver) })
    expect(liveDot().hasAttribute('data-dot-still')).toBe(false)

    // Hide the detail tab: BOTH header and live dots are explicitly stilled.
    view.rerender(renderDetail(false))
    expect(headerDot().hasAttribute('data-dot-still')).toBe(true)
    expect(liveDot().hasAttribute('data-dot-still')).toBe(true)

    // Show tab again, then receive settled frame: live dot stills while settling even when visible.
    view.rerender(renderDetail(true))
    expect(liveDot().hasAttribute('data-dot-still')).toBe(false)
    act(() => { push({ kind: 'settled', seq: 1 }) })
    expect(liveDot().hasAttribute('data-dot-still')).toBe(true)
  })

  it('P0-1b: gates ChatsPanel BackendStatusSection StateDot and TextShimmer on tabVisible', () => {
    const checkingView: BackendStatusView = { status: 'loading', checking: true }
    const backendStatus = { getSnapshot: () => checkingView, subscribe: () => () => {}, check: async () => {} }
    const snap: ChatsSnapshot = { status: 'ready', chats: [], fetchedAt: NOW }
    const renderPanel = (visible: boolean) => (
      <ChatsPanel
        features={features}
        useChats={sel => sel(snap)}
        useTabInfo={makeTabInfo('acp-resume.chats', visible)}
        currentSessionId="session-1"
        backendStatus={backendStatus}
        refresh={async () => {}}
        close={async () => {}}
        purge={async () => ({})}
        t={t}
      />
    )

    const view = render(renderPanel(true))
    const section = () => view.container.querySelector('[data-section="backend"]') as HTMLElement
    expect(section().querySelector('[data-dot="ongoing"]')?.hasAttribute('data-dot-still')).toBe(false)
    expect(section().querySelector('[data-shimmer="true"]')).not.toBeNull()

    view.rerender(renderPanel(false))
    expect(section().querySelector('[data-dot="ongoing"]')?.hasAttribute('data-dot-still')).toBe(true)
    expect(section().querySelector('[data-shimmer="true"]')).toBeNull()
  })

  it('P0-2: keeps all 5 closed ProcessGroupRows memoized across 20 appended trailing blocks (5 renders vs 100 before)', () => {
    const base: ViewBlock[] = []
    for (let g = 0; g < 5; g += 1) {
      base.push(
        { kind: 'tool', toolCallId: `g${g}-a`, status: 'completed', toolKind: 'read', startedAt: g * 10 + 1, endedAt: g * 10 + 2 },
        { kind: 'tool', toolCallId: `g${g}-b`, status: 'completed', toolKind: 'search', startedAt: g * 10 + 3, endedAt: g * 10 + 4 },
        { kind: 'text', text: `阶段 ${g}` },
      )
    }
    const frameOf = (n: number): ViewBlock[] => JSON.parse(JSON.stringify([
      ...base,
      ...Array.from({ length: n + 1 }, (_, k) => ({
        kind: 'tool' as const, toolCallId: `tail-${k}`, status: k === n ? 'in_progress' as const : 'completed' as const,
        toolKind: 'execute' as const, startedAt: 100 + k, ...(k < n ? { endedAt: 101 + k } : {}),
        rawInput: { command: `step ${k}` },
      })),
    ])) as ViewBlock[]

    let closedRenders = 0
    spy.disclosure = ({ title }) => {
      if (title === '已读取文件并搜索代码') closedRenders += 1
    }

    const view = render(<TurnBlocks blocks={frameOf(0)} live active t={t} />)
    expect(closedRenders).toBe(5)
    for (let n = 1; n < 20; n += 1) {
      view.rerender(<TurnBlocks blocks={frameOf(n)} live active t={t} />)
    }
    expect(closedRenders).toBe(5)
  })

  it('Style singleton: shares one <style> in document.head across mounts, removes on last unmount, and has zero global * rules', () => {
    expect(document.head.querySelectorAll(`style[${COMPACT_STYLE_ATTR}]`)).toHaveLength(0)
    const a = render(<MarkdownCompactStyle />)
    const b = render(<MarkdownCompactStyle />)
    const c = render(<MarkdownCompactStyle />)

    expect(a.container.querySelectorAll('style')).toHaveLength(0)
    const styles = document.head.querySelectorAll(`style[${COMPACT_STYLE_ATTR}]`)
    expect(styles).toHaveLength(1)
    const css = styles[0]!.textContent ?? ''
    expect(css).not.toContain('[data-detail-offscreen] *')
    expect(css).not.toContain('[data-dot-still] *')
    expect(css).toContain('[data-detail-offscreen] svg[data-state="ongoing"] > g')
    expect(css).toContain('[data-detail-offscreen] [data-shimmer] > [inert] > span')
    expect(css).toContain('[data-dot-still] svg[data-state="ongoing"] > g')

    a.unmount()
    b.unmount()
    expect(document.head.querySelectorAll(`style[${COMPACT_STYLE_ATTR}]`)).toHaveLength(1)
    c.unmount()
    expect(document.head.querySelectorAll(`style[${COMPACT_STYLE_ATTR}]`)).toHaveLength(0)
  })
})
