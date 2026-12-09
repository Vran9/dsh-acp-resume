// @vitest-environment jsdom
/**
 * Browser-half tests (PANEL-DESIGN §4, §2.6): the panel component fed realistic
 * props (empty state, cards with and without label/title/turnCount, release
 * without confirmation, delete behind a dialog naming the chat, cancel), the
 * data source over a mocked `connection.rpc` (call shape, fetch on open,
 * 5-second polling, refresh after commands, stale answers dropped), and the
 * `apply` wiring under cordis with stub services (tab type, guide entry, body
 * slot, no registration without `connection`, withdrawal). ui-primitives is a
 * shell-shared module, so it is replaced by plain stand-ins here.
 * @module dsh-acp-resume/tests/client.spec
 */

import { useSyncExternalStore, type ReactNode } from 'react'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { configOptions, neon, sonnet, orchestrator } from './fixtures/session-options.ts'
import { readSessionChoices } from '../src/acp-reported-settings.ts'
import type { ChatOptions } from '../src/chat-options.ts'
import { callPanel, panelActionError } from '../src/client/chats-source.ts'
import type { BackendStatusSnapshot } from '../src/backend-status.ts'
import * as client from '../src/client/index.ts'
import type { LiveFrame } from '../src/live-buffer.ts'
import { LiveSource, type FollowTurn, type WatchRemote } from '../src/client/live-source.ts'
import { FeaturesSource } from '../src/client/features-source.ts'
import { BackendStatusSource } from '../src/client/backend-status-source.ts'
import { ChatsPanel, formatDuration, relativeTime, resetChatsPanelViewState, shortChatId, type ChatsPanelProps } from '../src/client/ChatsPanel.tsx'
import { formatHybridTime, formatSettledDuration, formatTurnTime, formatTurnTimeTitle } from '../src/client/panel-time.ts'
import { TurnBlocks, omittedNotice, shortenDisplayPath, summarizeProcessGroup, segmentTurnBlocks, type ViewBlock } from '../src/client/turn-blocks.tsx'
import { COMPACT_STYLE_ATTR, MarkdownCompactStyle, PROMPT_BRIEF_CLASS, shortOwner } from '../src/client/panel-chrome.tsx'
import { PromptBrief, clipAtBoundary, parsePromptBrief } from '../src/client/prompt-brief.tsx'
import { ChatsSource, IDLE_POLL_INTERVAL_MS, POLL_INTERVAL_MS, QUIET_POLLS_BEFORE_BACKOFF, type PanelRpc, type PanelRpcResult } from '../src/client/chats-source.ts'
import { ChatDetail, ChatDetailTitle, cwdName, type ChatDetailProps } from '../src/client/ChatDetail.tsx'
import { CHAT_ADDRESS_PATTERN, chatAddress, parseChatAddress } from '../src/client/chat-address.ts'
import { ChatDetailSource, DETAIL_PAGE } from '../src/client/detail-source.ts'
import { WorkflowsSource } from '../src/client/workflows-source.ts'
import { chatEqual, chatsEqual, detailSnapshotEqual, listSnapshotEqual } from '../src/client/snapshot-equal.ts'
import type {
  BackendStatusView, ChatDetailInjected, ChatsPanelInjected, ChatsSnapshot, DetailSnapshot, DetailSource, EventItem, FullEntry, Observable,
  PanelChat, RunningItem, TabInfoHook, TurnItem, WorkflowsSnapshot,
} from '../src/client/face.ts'
import { en, zh, type PanelCopyKey, type PanelTranslate } from '../src/client/locales.ts'

/** D62: observes every render of the DisclosureRow stand-in, which re-renders exactly when its block view does. */
const disclosureSpy = vi.hoisted(() => ({ calls: undefined as undefined | ((props: { title: string; icon?: unknown; collapsedContent?: unknown }) => void) }))

vi.mock('@deepseek-ai/dsh-client-ui-primitives', () => ({  Button: ({ children, variant: _variant, size: _size, icon, ...rest }: Record<string, unknown> & { children?: ReactNode; icon?: ReactNode }) =>
    <button type="button" {...rest}>{icon}{children}</button>,
  Input: ({ icon: _icon, ...rest }: Record<string, unknown> & { icon?: ReactNode }) =>
    <span><input {...rest} /></span>,
  Switch: ({ checked, onChange, label, disabled, title }: { checked: boolean; onChange: (next: boolean) => void; label: string; disabled?: boolean; title?: string }) =>
    <button type="button" role="switch" aria-checked={checked} aria-label={label} disabled={disabled} title={title} onClick={() => onChange(!checked)} />,
  IconArchiveOutlineRegular: () => <svg data-icon="archive" aria-hidden="true" />,
  IconChevronDownOutlineRegular: () => <svg data-icon="chevron-down" aria-hidden="true" />,
  IconChevronUpOutlineRegular: () => <svg data-icon="chevron-up" aria-hidden="true" />,
  IconEllipsisOutlineRegular: () => <svg data-icon="ellipsis" aria-hidden="true" />,
  IconRefreshOutlineRegular: () => <svg data-icon="refresh" aria-hidden="true" />,
  IconSettingsOutlineRegular: () => <svg data-icon="settings" aria-hidden="true" />,
  IconSlidersTwoOutlineRegular: () => <svg data-icon="sliders" aria-hidden="true" />,
  IconStopFillRegular: () => <svg data-icon="stop" aria-hidden="true" />,
  IconWarningOutlineRegular: () => <svg data-icon="warning" aria-hidden="true" />,
  // D58 turn blocks: tool-kind and thought glyphs, and a JsonTree stand-in that exposes its data.
  IconThinkOutlineRegular: () => <svg data-icon="think" aria-hidden="true" />,
  IconBrowseOutlineRegular: () => <svg data-icon="browse" aria-hidden="true" />,
  IconSearchOutlineRegular: () => <svg data-icon="search" aria-hidden="true" />,
  IconEditOutlineRegular: () => <svg data-icon="edit" aria-hidden="true" />,
  IconApiOutlineRegular: () => <svg data-icon="api" aria-hidden="true" />,
  IconGlobeOutlineRegular: () => <svg data-icon="globe" aria-hidden="true" />,
  IconSparkleRegular: () => <svg data-icon="sparkle" aria-hidden="true" />,
  JsonTree: ({ data, label }: { data: unknown; label: string }) => <div data-json-tree={label}>{JSON.stringify(data)}</div>,
  // D58 Step 3 content primitives: stand-ins exposing the props the viewer passes.
  DEFAULT_DIFF_MAX_LINES: 16,
  DEFAULT_TERMINAL_MAX_LINES: 16,
  DiffBlock: ({ diffs, maxLines }: { diffs: { path: string; oldText: string | null; newText: string }[]; maxLines?: number }) =>
    <div data-diff-block={diffs.map(d => d.path).join(',')} data-max-lines={maxLines}>{diffs.map(d => `${d.oldText ?? '∅'}→${d.newText}`).join('|')}</div>,
  TerminalBlock: ({ command, output, copyText, running, background, runStateDot, maxLines, cwd, exitCode, className }: { command: string; output?: string; copyText?: string; running?: boolean; background?: boolean; runStateDot?: boolean; maxLines?: number; cwd?: string; exitCode?: number | null; className?: string }) =>
    <div data-terminal-block={command} data-copy-text={copyText} className={className} data-running={String(running)} data-background={background ? 'true' : undefined} data-run-dot={String(runStateDot)} data-max-lines={maxLines} data-cwd={cwd} data-exit-code={exitCode === undefined ? undefined : String(exitCode)}>{output}</div>,
  ImageLightbox: ({ src, labels, onClose }: { src: string; labels: { dialog: string; close: string }; onClose: () => void }) =>
    <div role="dialog" aria-label={labels.dialog} data-lightbox={src}><button type="button" onClick={onClose}>{labels.close}</button></div>,
  CodeBlock: ({ code, lang }: { code: string; lang?: string }) => <pre data-code-block={lang ?? ''}>{code}</pre>,
  CommandText: ({ text, label }: { text: string; label: string }) => <span data-command-text={label}>{text}</span>,
  FileTypeIcon: ({ path, kind }: { path?: string; kind?: string }) => <svg data-file-type-icon={path ?? kind ?? ''} aria-hidden="true" />,
  UserMessageBubble: ({ children, ...rest }: Record<string, unknown> & { children?: ReactNode }) => <div data-user-bubble="" {...rest}>{children}</div>,
  PathLabel: ({ path }: { path: string }) => <span data-path-label={path}>{path}</span>,
  languageForPath: (path: string) => path.endsWith('.ts') ? 'typescript' : undefined,
  DisclosureRow: ({ icon, title, titleClassName, open, expandable, onToggle, running, expandOnRowClick, keepContentWhenOpen, collapsedContent, headerAccessory, children }: {
    icon?: ReactNode; title: string; titleClassName?: string; open: boolean; expandable: boolean; onToggle: () => void;
    running?: boolean; expandOnRowClick?: boolean; keepContentWhenOpen?: boolean;
    collapsedContent?: ReactNode; headerAccessory?: ReactNode; children?: ReactNode;
  }) => {
    disclosureSpy.calls?.({ title, icon, collapsedContent })
    const rowExpands = Boolean(expandable && expandOnRowClick)
    return (
      <div data-disclosure-root="" data-open={open || undefined}>
        <div data-disclosure-header="" data-has-accessory={headerAccessory ? '' : undefined}>
          <div
            data-disclosure-row=""
            data-expandable={rowExpands || undefined}
            role={rowExpands ? 'button' : undefined}
            tabIndex={rowExpands ? 0 : undefined}
            aria-expanded={rowExpands ? open : undefined}
            onClick={rowExpands ? onToggle : undefined}
            onKeyDown={rowExpands ? (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onToggle() } } : undefined}
          >
            {expandable && !rowExpands ? (
              <button type="button" aria-label={title} aria-expanded={open} onClick={(e) => { e.stopPropagation(); onToggle() }}>
                {icon}
              </button>
            ) : (
              <span>{icon}</span>
            )}
            <span data-shimmer={running || undefined}>
              <span data-disclosure-title="" className={titleClassName}>{title}</span>
              {(keepContentWhenOpen || !open) && collapsedContent}
            </span>
          </div>
          {headerAccessory}
        </div>
        {open ? children : null}
      </div>
    )
  },
  MarkdownText: ({ text, omitHtml, streaming, variant }: { text: string; omitHtml: boolean; streaming: boolean; variant: string }) =>
    <div data-md={variant} data-omit-html={String(omitHtml)} data-streaming={String(streaming)}>{omitHtml ? text.replace(/<[^>]+>/g, '') : text}</div>,
  Pill: ({ onClick, children }: { onClick(): void; children: ReactNode }) => <button onClick={onClick}>{children}</button>,
  TextShimmer: ({ children, active }: { children: ReactNode; active?: boolean }) => <span data-shimmer={active || undefined}>{children}</span>,
  extractMarkdownPlainText: (text: string) => text
    .replace(/^\s*#{1,6}\s+/gm, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1'),
  useClipboardCopy: () => ({ copied: false, onCopy: () => {} }),
  Modal: ({ open, title, description, footer, tone }: { open: boolean; title: string; description?: string; footer?: ReactNode; tone?: string }) =>
    open ? <div role="dialog" aria-label={title} data-tone={tone}><h3>{title}</h3><p>{description}</p>{footer}</div> : null,
  // Read-only badge and status dot: stand-ins that expose tone/state for assertions.
  Tag: ({ children, tone }: { children?: ReactNode; tone?: string }) => <span data-tag data-tone={tone}>{children}</span>,
  StateDot: ({ state }: { state: string }) => <span data-state-dot data-state={state} aria-hidden="true" />,
  // Menu stand-in: the anchor, then (while open) a menu of item buttons; a separator renders as <hr>.
  Menu: ({ open, anchor, items = [], onSelect, selectedId }: { open: boolean; anchor: ReactNode; items?: readonly { id: string; type?: string; label?: ReactNode; disabled?: boolean; danger?: boolean }[]; onSelect?: (id: string) => void; selectedId?: string }) => (
    <>
      {anchor}
      {open ? (
        <div role="menu">
          {items.map(item => item.type === 'separator'
            ? <hr key={item.id} data-separator />
            : <button key={item.id} type="button" role="menuitem" disabled={item.disabled} data-selected={item.id === selectedId ? '' : undefined} data-danger={item.danger ? '' : undefined} onClick={() => { onSelect?.(item.id) }}>{item.label}</button>)}
        </div>
      ) : null}
    </>
  ),

}))

afterEach(() => {
  cleanup()
  resetChatsPanelViewState()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

/** The zh dictionary with `{name}` interpolation, as the locale seat renders it. */
const translator = (dict: Record<PanelCopyKey, string>): PanelTranslate => (key, params) =>
  dict[key].replace(/\{(\w+)\}/g, (_, name: string) => String(params?.[name] ?? `{${name}}`))
const t = translator(zh)

const NOW = 1_800_000_000_000
const UUID_A = 'a1b2c3d4-0000-4000-8000-000000000001'
const UUID_B = 'e5f6a7b8-0000-4000-8000-000000000002'
const TEST_SESSION = 'test-session-0001'

function chat(overrides: Partial<PanelChat> = {}): PanelChat {
  return {
    chatId: `chat-${UUID_A}`,
    remoteSessionId: '4fb07582-1111-4111-8111-111111111111',
    cwd: '/tmp',
    active: true,
    lastActive: NOW - 3 * 60_000,
    ownerSessionId: TEST_SESSION,
    ...overrides,
  }
}

/** A plain stub for the renderer-bound selector hook. */
function staticHook(snapshot: ChatsSnapshot): ChatsPanelProps['useChats'] {
  return selector => selector(snapshot)
}

/** A tab-info stub whose tab sits at `contentId` and records opens and closes. */
function tabInfo(contentId = 'sidebar://acp-resume.chats'): { hook: TabInfoHook; openResource: ReturnType<typeof vi.fn>; closeTab: ReturnType<typeof vi.fn> } {
  const openResource = vi.fn()
  const closeTab = vi.fn()
  return { hook: () => ({ tab: { contentId, actions: { openResource, close: closeTab } } }), openResource, closeTab }
}

const defaultFeatureView = { status: 'ready', features: {
  chatToolsEnabled: true, workflowEnabled: true, startToolName: 'acp_chat_start',
} } as const
const defaultFeatureStore = {
  getSnapshot: () => defaultFeatureView, subscribe: () => () => {}, refresh: async () => {},
}

function props(snapshot: ChatsSnapshot, overrides: Partial<ChatsPanelProps> = {}): ChatsPanelProps {
  return {
    features: defaultFeatureStore,
    useChats: staticHook(snapshot),
    useTabInfo: tabInfo().hook,
    currentSessionId: TEST_SESSION,
    refresh: vi.fn(),
    close: vi.fn(async () => {}),
    purge: vi.fn(async () => ({})),
    t,
    ...overrides,
  }
}

const ready = (chats: readonly PanelChat[]): ChatsSnapshot => ({ status: 'ready', chats, fetchedAt: NOW })

const backendFixture: BackendStatusSnapshot = {
  checking: false, dispatchEnabled: true, defaultBackend: 'codex',
  backends: [
    { id: 'codex', label: 'Codex', configured: true, version: '0.170.0', range: '>=0.100.0 <1', compatibility: 'supported', readiness: 'ready' },
    { id: 'kiro', label: 'Kiro', configured: true, version: '2.0.0', compatibility: 'unverified-version', readiness: 'unverified', reason: 'unsupported-version' },
    { id: 'agy', label: 'Antigravity', configured: false, compatibility: 'not-found', readiness: 'unavailable', reason: 'missing-executable' },
    { id: 'review', label: 'Review', configured: true, compatibility: 'custom', readiness: 'unverified', reason: 'custom-unverified' },
    { id: 'other', label: 'Other', configured: true, compatibility: 'unknown', readiness: 'needs-login', reason: 'login-required' },
  ],
}

describe('backend readiness', () => {
  it('shows CLI versions, compatibility, readiness, selected default and remediation above an empty chat list', () => {
    const backendStatus = {
      getSnapshot: () => view,
      subscribe: () => () => {},
      check: vi.fn(async () => {}),
    }
    const view = { status: 'ready', checking: false, data: backendFixture } as const
    render(<ChatsPanel {...props(ready([]), { currentSessionId: undefined, backendStatus, t: translator(en) })} />)
    const region = screen.getByRole('region', { name: 'Backend status' })
    const toggle = within(region).getByRole('button', { name: 'Backend status Codex ready' })
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(within(region).queryByRole('list')).toBeNull()
    const recheck = within(region).getByRole('button', { name: 'Recheck backends' })
    expect(toggle.contains(recheck)).toBe(false)
    fireEvent.click(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    const rows = within(region).getAllByRole('listitem')
    expect(region.compareDocumentPosition(screen.getByText('No ACP chats')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(within(region).getByText('Default for new chats: Codex')).toBeTruthy()
    expect(within(rows[0]!).getByText('CLI version: 0.170.0')).toBeTruthy()
    expect(within(rows[0]!).getByText('Supported range: >=0.100.0 <1')).toBeTruthy()
    expect(within(rows[0]!).getByText('Compatibility: Supported')).toBeTruthy()
    expect(within(rows[0]!).getByText('Readiness: Ready')).toBeTruthy()
    expect(within(rows[1]!).getByText('Compatibility: Unverified version')).toBeTruthy()
    expect(within(rows[1]!).getByText('This version is outside the verified range; you can still try the configured backend.')).toBeTruthy()
    expect(within(rows[2]!).getByText('Compatibility: CLI not found')).toBeTruthy()
    expect(within(rows[2]!).getByText('Not configured')).toBeTruthy()
    expect(within(rows[2]!).getByText('No CLI version detected')).toBeTruthy()
    expect(within(rows[3]!).getByText('Compatibility: Custom')).toBeTruthy()
    expect(within(rows[3]!).getByText('Readiness: Unverified')).toBeTruthy()
    expect(within(rows[4]!).getByText('Compatibility: Unknown')).toBeTruthy()
    expect(within(rows[4]!).getByText('Readiness: Needs sign-in')).toBeTruthy()
    expect(within(rows[4]!).getByText('Sign in through the CLI, then check again.')).toBeTruthy()
    fireEvent.click(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(within(region).queryByRole('list')).toBeNull()
    expect(within(region).getByRole('button', { name: 'Recheck backends' })).toBe(recheck)
    expect(backendStatus.check).not.toHaveBeenCalled()
  })

  it.each([['zh', zh], ['en', en]] as const)('renders reported values, mismatches and missing fields in %s', (language, dictionary) => {
    const chinese = language === 'zh'
    const row = { id: 'agy', label: 'Antigravity CLI (agy)', configured: true, compatibility: 'supported', readiness: 'ready' } as const
    const data: BackendStatusSnapshot = { checking: false, dispatchEnabled: true, backends: [
      { ...row, configuredModel: 'gemini-4-neon', configuredEffort: 'high',
        report: { source: 'session', chatId: 'chat-d41', at: 0, model: 'gemini-4-neon', modelName: 'Gemini 4 Neon', effort: 'high' } },
      { ...row, id: 'codex', label: 'Codex', configuredModel: 'requested', configuredEffort: 'high',
        report: { source: 'probe', model: 'backend-default', effort: 'low' } },
      { ...row, id: 'default', label: 'kiro-cli', sessionReporting: true, configuredModel: 'invisible', configuredEffort: 'invisible' },
    ] }
    const backendStatus = { subscribe: () => () => {}, getSnapshot: () => view, check: async () => {} }
    const view = { status: 'ready', checking: false, data } as const
    const tr = translator(dictionary)
    const expectedTime = formatHybridTime(tr, 0, NOW)
    const panelProps = props(ready([chat({ chatId: 'chat-d41' })]), { backendStatus, t: tr })
    const mounted = render(<ChatsPanel {...panelProps} />)
    const toggle = screen.getByRole('button', { expanded: false, name: chinese ? /^后端状态/ : /^Backend status/ })
    fireEvent.click(toggle)
    const region = screen.getByRole('region', { name: chinese ? '后端状态' : 'Backend status' })
    const rows = within(region).getAllByRole('listitem')
    expect(within(rows[0]!).getByText(chinese ? '模型：gemini-4-neon (Gemini 4 Neon)' : 'Model: gemini-4-neon (Gemini 4 Neon)')).toBeTruthy()
    expect(within(rows[0]!).getByText(chinese ? '思考强度：high' : 'Reasoning effort: high')).toBeTruthy()
    expect(within(rows[0]!).getByText(new RegExp(`chat-d41 · ${expectedTime}`))).toBeTruthy()
    expect(mounted.container.textContent).not.toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/)
    expect(within(rows[1]!).getByText(chinese ? '模型：配置 requested，实际 backend-default' : 'Model: configured requested, actual backend-default')).toBeTruthy()
    expect(within(rows[1]!).getByText(chinese ? '思考强度：配置 high，实际 low' : 'Reasoning effort: configured high, actual low')).toBeTruthy()
    expect(within(rows[1]!).getByText(chinese ? '无会话检测：后端报告的默认值' : 'Session-free check: backend defaults')).toBeTruthy()
    expect(within(rows[2]!).getByText(chinese ? '模型：未报告' : 'Model: Not reported')).toBeTruthy()
    expect(within(rows[2]!).getByText(chinese ? '思考强度：未报告' : 'Reasoning effort: Not reported')).toBeTruthy()
    expect(within(rows[2]!).getByText(chinese ? '派工后可见会话报告' : 'Session reports are available after dispatch')).toBeTruthy()
    expect(screen.queryByText(/invisible/)).toBeNull()
    mounted.rerender(<ChatsPanel {...panelProps} currentSessionId="another-owner" />)
    expect(screen.queryByText(/chat-d41/)).toBeNull()
    expect(screen.getByText(chinese ? `最近活跃会话报告 · ${expectedTime}` : `Latest active session report · ${expectedTime}`)).toBeTruthy()
    expect(mounted.container.textContent).not.toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/)
  })

  it.each([['zh', zh], ['en', en]] as const)('distinguishes timed out, auto-discovered and failed connections in %s', (locale, dictionary) => {
    const base = { label: 'CLI', configured: true, compatibility: 'supported' } as const
    const data: BackendStatusSnapshot = { checking: false, dispatchEnabled: true, defaultBackend: 'slow', backends: [
      { ...base, id: 'slow', readiness: 'unverified', reason: 'probe-timeout' },
      { ...base, id: 'auto', configured: false, automatic: true, readiness: 'unverified', reason: 'probe-timeout' },
      { ...base, id: 'failed', readiness: 'unavailable', reason: 'handshake-failed' },
    ] }
    const view = { status: 'ready', checking: false, checkCompleted: true, data } as const
    const source = { getSnapshot: () => view, subscribe: () => () => {}, check: vi.fn() }
    render(<ChatsPanel {...props(ready([]), { backendStatus: source, t: translator(dictionary) })} />)
    const chinese = locale === 'zh'
    fireEvent.click(screen.getByRole('button', { expanded: false, name: chinese ? /检测超时/ : /check timed out/ }))
    const rows = screen.getAllByRole('listitem')
    expect(within(rows[0]!).getByText(chinese ? '检测超时。可点「重新检测后端」重试；该后端仍可派工。'
      : 'Detection timed out. Select Recheck backends to try again. You can still dispatch to this backend.')).toBeTruthy()
    expect(within(rows[1]!).getByText(chinese ? '检测超时。可点「重新检测后端」重试。'
      : 'Detection timed out. Select Recheck backends to try again.')).toBeTruthy()
    expect(within(rows[2]!).getByText(chinese ? '连接失败。确认 CLI 及其启动模式是否正确，然后重新检查。'
      : 'Connection failed. Verify the CLI and its launch mode, then check again.')).toBeTruthy()
  })

  it('shows automatic startup without offering a setup click, then presents the discovered ready backend', () => {
    const pending = {
      data: { ...backendFixture, checking: true, dispatchEnabled: false, backends: [] },
      status: 'ready', checking: false,
    } as const
    const found = {
      ...backendFixture,
      backends: [{ ...backendFixture.backends[0]!, configured: false, automatic: true as const }],
    }
    const source = (view: BackendStatusView) => ({ getSnapshot: () => view, subscribe: () => () => {}, check: vi.fn(async () => {}) })
    const first = render(<ChatsPanel {...props(ready([]), { backendStatus: source(pending), t: translator(en) })} />)
    expect(screen.getByRole('button', { name: 'Backend status Checking…' }).getAttribute('aria-expanded')).toBe('false')
    expect(screen.queryByRole('button', { name: 'Recheck backends' })).toBeNull()
    expect(screen.queryByText(/acp_chat_start|Expand Backend status/)).toBeNull()
    first.rerender(<ChatsPanel {...props(ready([]), { backendStatus: source({ status: 'ready', checking: false, data: found }), t: translator(en) })} />)
    fireEvent.click(screen.getByRole('button', { name: 'Backend status Codex ready' }))
    expect(screen.getByText('Auto-discovered')).toBeTruthy()
    expect(screen.getByText('Default for new chats: Codex')).toBeTruthy()
    expect(screen.getByText(/Uses your existing Codex account/)).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Recheck backends' })).toBeTruthy()
    const agy = { ...found.backends[0]!, id: 'agy', label: 'Antigravity CLI (agy)' }
    first.rerender(<ChatsPanel {...props(ready([]), { backendStatus: source({ status: 'ready', checking: false, data: { ...found, defaultBackend: 'agy', backends: [agy] } }), t: translator(en) })} />)
    expect(screen.getByRole('button', { name: 'Backend status agy handshake passed; sign-in not checked' })).toBeTruthy()
    expect(screen.getByText(/Uses agy model settings.*Sign-in checked when opening a chat/)).toBeTruthy()
    expect(screen.queryByText(/Uses your existing Codex account/)).toBeNull()
  })

  it('distinguishes named configurations for the same CLI and explains an unselected default', () => {
    const view = { status: 'ready', checking: false, data: {
      checking: false, dispatchEnabled: true,
      backends: [
        { id: 'default', label: 'Codex', configured: true, compatibility: 'supported', readiness: 'ready' },
        { id: 'review', label: 'Codex', configured: true, compatibility: 'supported', readiness: 'ready' },
      ],
    } } as const
    const backendStatus = { getSnapshot: () => view, subscribe: () => () => {}, check: async () => {} }
    render(<ChatsPanel {...props(ready([]), { backendStatus, t: translator(en) })} />)
    fireEvent.click(screen.getByRole('button', { name: 'Backend status 2 backends ready' }))
    expect(screen.getByText('Codex (default)')).toBeTruthy()
    expect(screen.getByText('Codex (review)')).toBeTruthy()
    expect(screen.getByText('No default backend selected')).toBeTruthy()
    expect(screen.getByText('Choose a ready backend explicitly when dispatching.')).toBeTruthy()
  })

  it('checks only on its own button, keeps rows visible in flight, and announces the new state', async () => {
    let resolveCheck!: (r: PanelRpcResult) => void
    const call = vi.fn(async (_channel: string, endpoint: string): Promise<PanelRpcResult> => endpoint === 'acpResume/backends'
      ? { ok: true, value: backendFixture }
      : new Promise(resolve => { resolveCheck = resolve }))
    const backendStatus = new BackendStatusSource({ call })
    const refresh = vi.fn()
    render(<ChatsPanel {...props(ready([]), { backendStatus, refresh })} />)
    fireEvent.click(await screen.findByRole('button', { name: '后端状态 Codex 就绪' }))
    await screen.findByText('新会话默认后端：Codex')
    const check = screen.getByRole('button', { name: '重新检测后端' }) as HTMLButtonElement
    expect(check.disabled).toBe(false)
    expect(screen.getByText(/无需重启 DSH。不会删除会话、退出登录或修改配置/).id).toBe(check.getAttribute('aria-describedby'))
    fireEvent.click(screen.getByRole('button', { name: '刷新会话' }))
    expect(refresh).toHaveBeenCalledOnce()
    expect(call.mock.calls.map(([, endpoint]) => endpoint)).toEqual(['acpResume/backends'])
    fireEvent.click(check)
    expect(screen.getByRole('button', { name: '正在检测后端…' }).getAttribute('aria-disabled')).toBe('true')
    expect(screen.getByText('新会话默认后端：Codex')).toBeTruthy()
    expect(call).toHaveBeenLastCalledWith('/api', 'acpResume/checkBackends', { args: {} })
    const { defaultBackend: _old, ...withoutDefault } = backendFixture
    const backends = withoutDefault.backends.map(backend => backend.id === 'codex'
      ? { ...backend, readiness: 'needs-login', reason: 'login-required' } : backend)
    await act(async () => { resolveCheck({ ok: true, value: { ...withoutDefault, backends, dispatchEnabled: false } }) })
    expect(screen.getByText('未选定默认后端')).toBeTruthy()
    expect(screen.getByText('没有可用的后端。仍可查看历史；要继续派工，请先准备好一个受支持的后端。')).toBeTruthy()
    expect(screen.getByRole('status').textContent).toBe('检测完成，暂无就绪的后端。')
    expect(screen.getByText('展开「后端状态」查看无法派工的原因。')).toBeTruthy()
    expect(screen.queryByText(/acp_chat_start/)).toBeNull()
  })

  it('names the ready backend when a recheck restores dispatch', async () => {
    const call: PanelRpc['call'] = async (_channel, endpoint) => endpoint === 'acpResume/backends'
      ? { ok: true, value: { checking: false, dispatchEnabled: false, backends: [] } }
      : { ok: true, value: backendFixture }
    render(<ChatsPanel {...props(ready([]), { backendStatus: new BackendStatusSource({ call }), t: translator(en) })} />)
    const collapsed = await screen.findByRole('button', { name: 'Backend status No backends ready' })
    const recheck = screen.getByRole('button', { name: 'Recheck backends' }) as HTMLButtonElement
    fireEvent.click(recheck)
    expect(collapsed.getAttribute('aria-expanded')).toBe('false')
    expect(recheck.getAttribute('aria-disabled')).toBe('true')
    expect(recheck.disabled).toBe(false)
    expect(screen.queryByText('No backend status yet. Check backends or review the plugin settings.')).toBeNull()
    const summary = await screen.findByRole('button', { name: 'Backend status Codex ready' })
    expect(summary.getAttribute('aria-expanded')).toBe('false')
    expect(screen.getByRole('status').textContent).toBe('Codex is ready for dispatch.')
  })

  it('announces a failed explicit check without exposing error text and leaves a retry available', async () => {
    const call: PanelRpc['call'] = async (_channel, endpoint) => endpoint === 'acpResume/backends'
      ? { ok: true, value: backendFixture }
      : { ok: false, error: { code: 'gateway/internal', message: 'private path or stderr' } }
    render(<ChatsPanel {...props(ready([]), { backendStatus: new BackendStatusSource({ call }), t: translator(en) })} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Backend status Codex ready' }))
    const button = screen.getByRole('button', { name: 'Recheck backends' }) as HTMLButtonElement
    fireEvent.click(button)
    expect(await screen.findByText('Backend check failed. Any results below are from the previous check.')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Backend status Recheck failed' })).toBeTruthy()
    expect(screen.queryByText(/private path or stderr/)).toBeNull()
    expect(screen.getByText('Default for new chats: Codex')).toBeTruthy()
    expect(button.disabled).toBe(false)
  })

  it('keeps chat discovery useful when an older Host has no readiness Remote', async () => {
    const call: PanelRpc['call'] = async () => ({ ok: false, error: { code: 'gateway/invocation-unavailable', message: 'No such method' } })
    render(<ChatsPanel {...props(ready([]), { backendStatus: new BackendStatusSource({ call }), t: translator(en) })} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Backend status Status unavailable' }))
    expect(screen.getByText('This host does not provide backend status.')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Recheck backends' })).toBeNull()
    expect(screen.getByText(/Ask the model to call acp_chat_start/)).toBeTruthy()
  })

  it('uses DisclosureRow, three-layer PanelCard rows with rails/tags, and nests usage in the backend card footer (D47 Step 3)', () => {
    const view = { status: 'ready', checking: false, data: backendFixture } as const
    const backendStatus = { getSnapshot: () => view, subscribe: () => () => {}, check: vi.fn(async () => {}) }
    const usage = [
      { backend: 'codex', protocol: 'codex' as const, status: 'ok' as const, plan: 'prolite', usedPercent: 17, windowMins: 10080, resetsAt: Math.floor((NOW + 3_600_000) / 1000), fetchedAt: NOW },
    ]
    render(<ChatsPanel {...props({ ...ready([]), usage }, { backendStatus })} />)
    const region = screen.getByRole('region', { name: zh.backendStatusHeading })
    expect(region.querySelector('[data-disclosure-row]')).toBeTruthy()
    // Usage stays visible inside the backend section card even while collapsed (D28 copy + D88 MetaDot).
    const codexUsage = region.querySelector('[data-usage-backend="codex"]') as HTMLElement
    expect(codexUsage.textContent).not.toContain('·')
    expect([...codexUsage.querySelectorAll('[data-usage-part]')].map(el => el.textContent)).toEqual(['codex', 'prolite', '剩 83%'])
    expect(codexUsage.querySelectorAll('[data-usage-sep][data-shimmer-decoration]')).toHaveLength(2)
    expect(region.querySelector('[data-usage-backend="codex"]')?.getAttribute('title')).not.toMatch(/\d{4}-\d{2}-\d{2}T/)

    fireEvent.click(within(region).getByRole('button', { name: '后端状态 Codex 就绪' }))
    const cards = [...region.querySelectorAll('[data-backend-id]')] as HTMLElement[]
    expect(cards.map(c => [c.getAttribute('data-backend-id'), c.querySelector('[data-dot]')?.getAttribute('data-dot')])).toEqual([
      ['codex', 'done'],
      ['kiro', 'warning'],
      ['agy', 'error'],
      ['review', 'warning'],
      ['other', 'warning'],
    ])
    expect(cards.every(c => !c.style.borderLeft.includes('3px'))).toBe(true)
    expect(cards[0]?.querySelector('[data-state-dot]')?.getAttribute('data-state')).toBe('done')
    expect(within(cards[0]!).getByText(zh.backendReady).closest('[data-tag]')?.getAttribute('data-tone')).toBe('success')
    expect(cards[2]?.querySelector('[data-state-dot]')?.getAttribute('data-state')).toBe('error')
    expect(within(cards[2]!).getByText(zh.backendUnavailable).closest('[data-tag]')?.getAttribute('data-tone')).toBe('danger')
    expect(cards[4]?.querySelector('[data-state-dot]')?.getAttribute('data-state')).toBe('warning')
    expect(within(cards[4]!).getByText(zh.backendNeedsLogin).closest('[data-tag]')?.getAttribute('data-tone')).toBe('warning')
    expect(backendStatus.check).not.toHaveBeenCalled()
  })

  it('shows the conditional alert bar only when dispatchEnabled is false or check fails, and expands Backend status on click (D47 Step 3)', () => {
    const check = vi.fn(async () => {})
    const sourceOf = (view: BackendStatusView) => ({ getSnapshot: () => view, subscribe: () => () => {}, check })

    // Healthy: no alert bar.
    const healthy: BackendStatusView = { status: 'ready', checking: false, data: backendFixture }
    const view = render(<ChatsPanel {...props(ready([]), { backendStatus: sourceOf(healthy) })} />)
    expect(view.container.querySelector('[data-backend-alert]')).toBeNull()

    // Startup checking even with dispatchEnabled: false -> hidden.
    const loading: BackendStatusView = { status: 'ready', checking: false, data: { ...backendFixture, checking: true, dispatchEnabled: false } }
    view.rerender(<ChatsPanel {...props(ready([]), { backendStatus: sourceOf(loading) })} />)
    expect(view.container.querySelector('[data-backend-alert]')).toBeNull()

    // Unavailable legacy host -> hidden.
    view.rerender(<ChatsPanel {...props(ready([]), { backendStatus: sourceOf({ status: 'unavailable', checking: false }) })} />)
    expect(view.container.querySelector('[data-backend-alert]')).toBeNull()

    // Condition 1: dispatchEnabled === false -> shows no-dispatch alert and expands on click without triggering check.
    const noDispatch: BackendStatusView = { status: 'ready', checking: false, data: { ...backendFixture, dispatchEnabled: false } }
    view.rerender(<ChatsPanel {...props(ready([]), { backendStatus: sourceOf(noDispatch) })} />)
    const noDispatchAlert = view.container.querySelector('[data-backend-alert="no-dispatch"]') as HTMLElement
    expect(noDispatchAlert).toBeTruthy()
    expect(noDispatchAlert.textContent).toBe(zh.backendAlertNoDispatch)
    fireEvent.click(noDispatchAlert)
    const region = screen.getByRole('region', { name: zh.backendStatusHeading })
    expect(region.querySelector('[data-disclosure-row]')?.getAttribute('aria-expanded')).toBe('true')
    expect(check).not.toHaveBeenCalled()

    // Condition 2: checkFailed === true -> shows check-failed alert (zh and en).
    const failed: BackendStatusView = { status: 'ready', checking: false, checkFailed: true, data: backendFixture }
    view.rerender(<ChatsPanel {...props(ready([]), { backendStatus: sourceOf(failed) })} />)
    expect(view.container.querySelector('[data-backend-alert="check-failed"]')?.textContent).toBe(zh.backendAlertCheckFailed)
    view.rerender(<ChatsPanel {...props(ready([]), { backendStatus: sourceOf(failed), t: translator(en) })} />)
    expect(view.container.querySelector('[data-backend-alert="check-failed"]')?.textContent).toBe(en.backendAlertCheckFailed)
    view.rerender(<ChatsPanel {...props(ready([]), { backendStatus: sourceOf(noDispatch), t: translator(en) })} />)
    expect(view.container.querySelector('[data-backend-alert="no-dispatch"]')?.textContent).toBe(en.backendAlertNoDispatch)
    expect(check).not.toHaveBeenCalled()
  })
})

describe('BackendStatusSource', () => {
  it('polls only the snapshot while subscribed and preserves equal snapshot references', async () => {
    vi.useFakeTimers()
    let value = backendFixture
    const call = vi.fn(async () => ({ ok: true as const, value: structuredClone(value) }))
    const source = new BackendStatusSource({ call }, 1_000)
    await vi.advanceTimersByTimeAsync(2_000)
    expect(call).not.toHaveBeenCalled()
    const listener = vi.fn()
    const stopFirst = source.subscribe(listener)
    const stopSecond = source.subscribe(() => {})
    await vi.advanceTimersByTimeAsync(0)
    expect(call).toHaveBeenCalledExactlyOnceWith('/api', 'acpResume/backends', { args: {} })
    const first = source.getSnapshot()
    expect(first).toMatchObject({ status: 'ready', data: value })
    await vi.advanceTimersByTimeAsync(1_000)
    expect(source.getSnapshot()).toBe(first)
    expect(listener).toHaveBeenCalledTimes(1)
    value = { ...value, checking: true }
    stopSecond()
    await vi.advanceTimersByTimeAsync(1_000)
    expect(source.getSnapshot().data?.checking).toBe(true)
    stopFirst()
    await vi.advanceTimersByTimeAsync(4_000)
    expect(call.mock.calls).toHaveLength(3)
  })

  it('drops an older pending read after a check, collapses duplicate checks and ignores late answers on disposal', async () => {
    const pending: { endpoint: string; resolve: (result: PanelRpcResult) => void }[] = []
    const call: PanelRpc['call'] = (_channel, endpoint) => new Promise(resolve => { pending.push({ endpoint, resolve }) })
    const source = new BackendStatusSource({ call })
    source.subscribe(() => {})
    const check = source.check()
    await source.check()
    expect(pending.map(p => p.endpoint)).toEqual(['acpResume/backends', 'acpResume/checkBackends'])
    pending[1]?.resolve({ ok: true, value: backendFixture })
    await check
    pending[0]?.resolve({ ok: true, value: { ...backendFixture, dispatchEnabled: false } })
    await Promise.resolve()
    expect(source.getSnapshot().data).toBe(backendFixture)
    const finalCheck = source.check()
    const beforeDispose = source.getSnapshot()
    source.dispose()
    pending[2]?.resolve({ ok: true, value: { ...backendFixture, dispatchEnabled: false } })
    await finalCheck
    expect(source.getSnapshot()).toBe(beforeDispose)
  })
})

describe('ChatsPanel', () => {
  it('shows the empty state with the start tool named', () => {
    render(<ChatsPanel {...props(ready([]))} />)
    expect(screen.getByText('暂无 ACP 会话')).toBeTruthy()
    expect(screen.getByText('让模型调用 acp_chat_start 创建;之后的每一轮对话都在这里可见。')).toBeTruthy()
  })

  it('shows loading before the first answer and the failure text on error', () => {
    const { unmount } = render(<ChatsPanel {...props({ status: 'loading', chats: [] })} />)
    expect(screen.getByText('正在读取…')).toBeTruthy()
    unmount()
    render(<ChatsPanel {...props({ status: 'error', chats: [], error: 'gateway/internal: boom', fetchedAt: NOW })} />)
    expect(screen.getByRole('alert').textContent).toBe('读取失败:gateway/internal: boom')
  })

  it('renders one card per chat: full-width name (label, else title, else short id), clean preview, and release/delete inside the ⋯ menu', () => {
    const labelled = chat({ label: '审阅', title: '**记住暗号P**', turnCount: 12 })
    const titled = chat({ chatId: 'chat-titled', title: '首轮问题', lastActive: NOW - 4 * 60_000 })
    const legacy = chat({ chatId: `chat-${UUID_B}`, remoteSessionId: '9c0d1e2f-2222', cwd: '/work', active: false, lastActive: NOW - 2 * 3_600_000 })
    render(<ChatsPanel {...props(ready([labelled, titled, legacy]))} />)
    fireEvent.click(screen.getByRole('button', { name: '已释放 (1) 展开' }))
    const cards = screen.getAllByRole('listitem') as HTMLElement[]
    expect(cards).toHaveLength(3)
    const name = (card: HTMLElement): string => (card.querySelector('[data-name]') as HTMLElement).textContent ?? ''

    expect(name(cards[0] as HTMLElement)).toBe('审阅')
    expect(cards[0]?.querySelector('[data-preview]')?.textContent).toBe('记住暗号P')
    expect((cards[0] as HTMLElement).getAttribute('title')).toBe('标题:**记住暗号P**\n活跃 · 12 轮 · 3 分钟前\nowner test-ses')
    expect(name(cards[1] as HTMLElement)).toBe('首轮问题')
    expect(name(cards[2] as HTMLElement)).toBe('chat-e5f6a7b8')
    expect((cards[2] as HTMLElement).getAttribute('title')).toBe('已释放(下次发送自动重连) · — 轮 · 2 小时前\nowner test-ses')
    // cwd, remote id, and owner live on the detail tab, not on the row.
    for (const card of cards) {
      expect(card.textContent).not.toMatch(/cwd|远端|归属/)
      expect(card.querySelectorAll('p')).toHaveLength(0)
      expect(card.querySelector('[data-panel-card]')).toBeTruthy()
    }
    // A released chat has nothing to release in its ⋯ menu.
    fireEvent.click(within(cards[2] as HTMLElement).getByRole('button', { name: '更多操作' }))
    expect((within(cards[2] as HTMLElement).getByRole('menuitem', { name: '释放进程' }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('maps panel states onto the official StateDot: ongoing > error > warning > done > idle > released', () => {
    const { container } = render(<ChatsPanel {...props(ready([
      chat({ chatId: 'chat-run', inFlight: { chatId: 'chat-run', message: 'm', startedAt: NOW - 5_000 }, attention: 'error' }),
      chat({ chatId: 'chat-done', active: true, lastCompleted: true }),
      chat({ chatId: 'chat-act', active: true }),
      // Completed but released: the process is gone, so it reads as released, not green.
      chat({ chatId: 'chat-rel-done', active: false, lastCompleted: true }),
      chat({ chatId: 'chat-warn', active: true, attention: 'warning' }),
      // An error turn releases its process; the failure must still show on the released chat.
      chat({ chatId: 'chat-err', active: false, attention: 'error' }),
      chat({ chatId: 'chat-rel', active: false }),
    ]))} />)
    fireEvent.click(screen.getByRole('button', { name: '已释放 (3) 展开' }))
    const dot = (id: string): [string | null, string | null | undefined] => {
      const el = container.querySelector(`[data-chat-id="${id}"] [data-dot]`) as HTMLElement
      return [el.getAttribute('data-dot'), el.querySelector('[data-state-dot]')?.getAttribute('data-state')]
    }
    expect(dot('chat-run')).toEqual(['ongoing', 'ongoing'])
    expect(dot('chat-err')).toEqual(['error', 'error'])
    expect(dot('chat-warn')).toEqual(['warning', 'warning'])
    expect(dot('chat-done')).toEqual(['done', 'done'])
    expect(dot('chat-act')).toEqual(['idle', 'idle'])
    expect(dot('chat-rel')).toEqual(['released', 'idle'])
    expect(dot('chat-rel-done')).toEqual(['released', 'idle'])
  })

  it('orders active chats running first, then idle by newest lastActive', () => {
    const { container } = render(<ChatsPanel {...props(ready([
      chat({ chatId: 'chat-new', lastActive: NOW - 60_000 }),
      chat({ chatId: 'chat-old', lastActive: NOW - 60 * 60_000 }),
      chat({ chatId: 'chat-run', lastActive: NOW - 2 * 60 * 60_000, inFlight: { chatId: 'chat-run', message: 'm', startedAt: NOW - 5_000 } }),
    ]))} />)
    expect([...container.querySelectorAll('[data-chat-id]')].map(el => el.getAttribute('data-chat-id'))).toEqual(['chat-run', 'chat-new', 'chat-old'])
  })

  it('shows one header usage line per ok or failed backend, none for unsupported ones (D28)', () => {
    const usage = [
      { backend: 'default', protocol: 'acp' as const, status: 'unsupported' as const, fetchedAt: NOW },
      { backend: 'codex', protocol: 'codex' as const, status: 'ok' as const, plan: 'prolite', usedPercent: 83.4, windowMins: 10080, resetsAt: 1_800_600_000, fetchedAt: NOW },
      { backend: 'codex2', protocol: 'codex' as const, status: 'error' as const, error: 'usage read timed out after 15000 ms', fetchedAt: NOW },
    ]
    const { container, rerender } = render(<ChatsPanel {...props({ ...ready([chat()]), usage })} />)
    const lines = [...container.querySelectorAll('[data-usage-backend]')] as HTMLElement[]
    expect(lines.every(l => !l.textContent?.includes('·'))).toBe(true)
    expect(lines.map(l => [...l.querySelectorAll('[data-usage-part]')].map(p => p.textContent))).toEqual([
      ['codex', 'prolite', '剩 17%'],
      ['codex2', '额度读取失败'],
    ])
    expect(lines[0]?.querySelectorAll('[data-usage-sep][data-shimmer-decoration]')).toHaveLength(2)
    expect(lines[1]?.querySelectorAll('[data-usage-sep][data-shimmer-decoration]')).toHaveLength(1)
    expect(lines[0]?.getAttribute('title')).toMatch(/^周窗口已用 83% · .+ 重置$/)
    expect(lines[1]?.getAttribute('title')).toBe('usage read timed out after 15000 ms')
    rerender(<ChatsPanel {...props({ ...ready([chat()]), usage: [usage[0]!] })} />)
    expect(container.querySelector('[data-usage]')).toBeNull()
    rerender(<ChatsPanel {...props(ready([chat()]))} />)
    expect(container.querySelector('[data-usage]')).toBeNull()
  })

  it('merges backend usage into the snapshot without holding up the rows or counting as a poll (D28)', async () => {
    let answerUsage!: (value: PanelRpcResult) => void
    const rpc: PanelRpc = {
      call: async (_channel, endpoint) => endpoint === 'acpResume/usage'
        ? new Promise((resolve) => { answerUsage = resolve })
        : { ok: true, value: [chat()] },
    }
    const source = new ChatsSource(rpc, () => NOW)
    await source.refresh()
    expect(source.getSnapshot()).toEqual({ status: 'ready', chats: [chat()], fetchedAt: NOW })
    const usage = [{ backend: 'codex', protocol: 'codex', status: 'ok', usedPercent: 5, fetchedAt: NOW }]
    answerUsage({ ok: true, value: usage })
    await vi.waitFor(() => { expect(source.getSnapshot().usage).toEqual(usage) })
    // An older host without the method: the rows are unaffected.
    const old = new ChatsSource({ call: async (_c, endpoint) => endpoint === 'acpResume/usage' ? { ok: false, error: { code: 'gateway/not-found', message: 'no method' } } : { ok: true, value: [chat()] } }, () => NOW)
    await old.refresh()
    await new Promise(r => setTimeout(r, 0))
    expect(old.getSnapshot()).toEqual({ status: 'ready', chats: [chat()], fetchedAt: NOW })
  })

  describe('workflow block (D29)', () => {
    const staticWorkflows = (snapshot: WorkflowsSnapshot): Observable<WorkflowsSnapshot> => ({ getSnapshot: () => snapshot, subscribe: () => () => {} })
    const steps = [{ id: 'independent', members: [{ role: '审核员A', chatId: `chat-${UUID_A}`, outcome: 'completed' as const }, { role: '审核员B', chatId: `chat-${UUID_B}`, outcome: 'failed' as const }] }, { id: 'done', members: [] }]
    const snapshot: WorkflowsSnapshot = {
      status: 'ready',
      fetchedAt: NOW,
      running: [{ runId: 'run-live', template: 'dual_review', startedAt: NOW - 192_000, currentStep: 'independent', steps: [{ id: 'independent', members: [{ role: '审核员A' }] }] }],
      recent: [
        { runId: 'run-ok', template: 'chain', startedAt: NOW - 30 * 60_000, endedAt: NOW - 20 * 60_000, status: 'completed', steps },
        { runId: 'run-bad', template: 'chain', startedAt: NOW - 3 * 3_600_000, endedAt: NOW - 2 * 3_600_000, status: 'failed', error: 'step independent: every role failed', steps: [] },
        { runId: 'run-cut', template: 'chain', startedAt: NOW - 3 * 86_400_000, status: 'interrupted', steps: [] },
      ],
    }

    it('renders nothing for a session without workflows, pins running workflows at top, and folds recent workflows by default (1.3.0)', () => {
      const { container, rerender } = render(<ChatsPanel {...props(ready([chat()]), { workflowsFor: () => staticWorkflows({ status: 'ready', running: [], recent: [] }) })} />)
      expect(container.querySelector('[data-workflows]')).toBeNull()
      rerender(<ChatsPanel {...props(ready([chat()]), { workflowsFor: () => staticWorkflows(snapshot) })} />)
      // Running workflow is pinned at the very top inside running-pinned (before active chats).
      const pinned = container.querySelector('[data-section="running-pinned"]') as HTMLElement
      const runningRows = [...pinned.querySelectorAll('[data-workflow]')] as HTMLElement[]
      expect(runningRows.map(r => r.getAttribute('data-workflow'))).toEqual(['run-live'])
      expect(runningRows[0]?.querySelector('[data-dot]')?.getAttribute('data-dot')).toBe('ongoing')
      expect((runningRows[0]?.querySelector('[data-panel-card]') as HTMLElement).style.borderLeft).not.toMatch(/3px/)
      expect(runningRows[0]?.textContent).not.toContain('·')
      expect(runningRows[0]?.querySelector('[data-workflow-name]')?.textContent).toBe('dual_reviewindependent')
      expect(runningRows[0]?.querySelector('[data-wf-sep][data-shimmer-decoration]')).not.toBeNull()
      expect(runningRows[0]?.querySelector('[data-elapsed]')?.textContent).toBe('已运行 3分12秒')

      // Finished workflows sit inside the folded "近期工作流 (3)" group until expanded.
      const recentSection = container.querySelector('[data-section="workflows"]') as HTMLElement
      expect(recentSection.querySelectorAll('[data-workflow]')).toHaveLength(0)
      fireEvent.click(within(recentSection).getByRole('button', { name: /近期工作流 \(3\)/ }))
      const recentRows = [...recentSection.querySelectorAll('[data-workflow]')] as HTMLElement[]
      expect(recentRows.map(r => r.getAttribute('data-workflow'))).toEqual(['run-ok', 'run-bad', 'run-cut'])
      expect(recentRows.map(r => r.querySelector('[data-dot]')?.getAttribute('data-dot'))).toEqual(['done', 'error', 'warning'])
      expect(recentRows.every(r => !(r.querySelector('[data-panel-card]') as HTMLElement).style.borderLeft.includes('3px'))).toBe(true)
      expect([...runningRows, ...recentRows].every(r => r.querySelector('[data-icon="chevron-down"]') !== null)).toBe(true)
      expect(recentRows[0]?.textContent).toBe(`chain${formatTurnTime(t, { startedAt: NOW - 30 * 60_000, endedAt: NOW - 20 * 60_000 }, NOW)}`)
      expect(recentRows[0]?.textContent).toContain('10分0秒')
      expect((recentRows[1]?.querySelector('button') as HTMLElement).getAttribute('title')).toBe('失败: step independent: every role failed')
      // Running workflow sits before active chats, recent workflows sit after active chats.
      const order = [...container.querySelectorAll('[data-chat-id], [data-workflows-running], [data-section="workflows"]')].map(el =>
        el.hasAttribute('data-workflows-running') ? 'running-wf' : el.getAttribute('data-section') === 'workflows' ? 'recent-wf' : 'chat',
      )
      expect(order).toEqual(['running-wf', 'chat', 'recent-wf'])
    })

    it('expands a row into steps and members, and a member opens its chat detail tab', () => {
      const info = tabInfo()
      const { container } = render(<ChatsPanel {...props(ready([chat()]), { workflowsFor: () => staticWorkflows(snapshot), useTabInfo: info.hook })} />)
      fireEvent.click(within(container.querySelector('[data-section="workflows"]') as HTMLElement).getByRole('button', { name: /近期工作流 \(3\)/ }))
      fireEvent.click(within(container.querySelector('[data-workflow="run-ok"]') as HTMLElement).getByRole('button', { name: '展开工作流 chain' }))
      const expanded = container.querySelector('[data-workflow="run-ok"] [data-workflow-steps]') as HTMLElement
      expect(expanded.textContent).not.toContain('·')
      expect(expanded.textContent).toBe('independent审核员A chat-a1b2c3d4审核员B chat-e5f6a7b8done交回模型')
      expect(expanded.querySelector('[data-wf-sep][data-shimmer-decoration]')).not.toBeNull()
      expect([...expanded.querySelectorAll('[data-member] [data-dot]')].map(d => d.getAttribute('data-dot'))).toEqual(['done', 'error'])
      fireEvent.click(within(expanded).getByRole('button', { name: '打开 审核员B 的会话' }))
      expect(info.openResource).toHaveBeenCalledWith(chatAddress(`chat-${UUID_B}`))
      fireEvent.click(within(container.querySelector('[data-workflow="run-ok"]') as HTMLElement).getByRole('button', { name: '收起工作流 chain' }))
      expect(container.querySelector('[data-workflow="run-ok"] [data-workflow-steps]')).toBeNull()
    })
  })

  it('WorkflowsSource polls acpResume/workflows for its session only while subscribed, keeping the reference for unchanged content', async () => {
    vi.useFakeTimers()
    const calls: unknown[] = []
    let recent: unknown[] = []
    const rpc: PanelRpc = {
      call: async (_channel, endpoint, payload) => {
        calls.push([endpoint, payload])
        return { ok: true, value: { running: [], recent } }
      },
    }
    const source = new WorkflowsSource(rpc, 'session-x', true, () => NOW)
    const stop = source.subscribe(() => {})
    await vi.advanceTimersByTimeAsync(0)
    expect(calls).toEqual([['acpResume/workflows', { args: { ownerSessionId: 'session-x' } }]])
    const first = source.getSnapshot()
    expect(first).toEqual({ status: 'ready', running: [], recent: [], fetchedAt: NOW })
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS)
    expect(source.getSnapshot()).toBe(first)
    recent = [{ runId: 'r', template: 't', startedAt: 1, status: 'completed', steps: [] }]
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS)
    expect(source.getSnapshot()).not.toBe(first)
    stop()
    const count = calls.length
    await vi.advanceTimersByTimeAsync(3 * POLL_INTERVAL_MS)
    expect(calls).toHaveLength(count)
    source.dispose()
  })

  it('WorkflowsSource keeps the same snapshot reference across unchanged polls while a workflow is running (D49)', async () => {
    vi.useFakeTimers()
    let tick = NOW
    const running = [{ runId: 'run-1', template: 't', startedAt: NOW - 5_000, currentStep: 'plan', steps: [] }]
    const rpc: PanelRpc = { call: async () => ({ ok: true, value: { running, recent: [] } }) }
    const notified: number[] = []
    const source = new WorkflowsSource(rpc, 'session-x', true, () => tick)
    const stop = source.subscribe(() => { notified.push(1) })
    await vi.advanceTimersByTimeAsync(0)
    const first = source.getSnapshot()
    expect(notified).toHaveLength(1)
    tick += POLL_INTERVAL_MS
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS)
    expect(source.getSnapshot()).toBe(first)
    expect(notified).toHaveLength(1)
    stop()
    source.dispose()
  })

  it('refreshIfSubscribed reads history exactly once per manual refresh without starting a timer', async () => {
    vi.useFakeTimers()
    const call = vi.fn<PanelRpc['call']>(async () => ({ ok: true, value: { running: [], recent: [] } }))
    const source = new WorkflowsSource({ call }, TEST_SESSION, false)
    const stop = source.subscribe(() => {})
    expect(call).toHaveBeenCalledTimes(1)
    source.refreshIfSubscribed()
    expect(call).toHaveBeenCalledTimes(2)
    expect(vi.getTimerCount()).toBe(0)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(call).toHaveBeenCalledTimes(2)
    stop()
    source.refreshIfSubscribed()
    expect(call).toHaveBeenCalledTimes(2)
    source.dispose()
  })

  it('counts the session chats by state in the header line', () => {
    const { container } = render(<ChatsPanel {...props(ready([
      chat({ chatId: 'chat-run', inFlight: { chatId: 'chat-run', message: 'm', startedAt: NOW - 5_000 } }),
      chat({ chatId: 'chat-act', active: true }),
      chat({ chatId: 'chat-act2', active: true }),
      chat({ chatId: 'chat-rel', active: false }),
      chat({ chatId: 'chat-foreign', ownerSessionId: 'someone-else' }),
    ]))} />)
    const states = container.querySelector('[data-count="states"]') as HTMLElement
    expect(states.textContent).not.toContain('·')
    expect([...states.querySelectorAll('[data-count-part]')].map(el => el.textContent)).toEqual(['1 进行中', '2 空闲', '1 已释放'])
    expect(states.querySelectorAll('[data-stat-sep][data-shimmer-decoration]')).toHaveLength(2)
    expect(states.style.fontSize).toBe('var(--dsh-content-font-size-secondary, 13px)')
  })

  it('folds active chats only past six, showing five and "show the other N"; the released group is untouched', () => {
    const rows = Array.from({ length: 8 }, (_, i) => chat({ chatId: `chat-act${i}`, active: true }))
    const { container } = render(<ChatsPanel {...props(ready([...rows, chat({ chatId: 'chat-rel', active: false })]))} />)
    const shown = (): number => container.querySelectorAll('[data-chat-id^="chat-act"]').length
    expect(shown()).toBe(5)
    fireEvent.click(screen.getByRole('button', { name: '显示其余 3 个' }))
    expect(shown()).toBe(8)
    fireEvent.click(screen.getByRole('button', { name: '收起' }))
    expect(shown()).toBe(5)
    expect(screen.getByRole('button', { name: '已释放 (1) 展开' })).toBeTruthy()
    cleanup()
    // Six fit without folding: a toggle would cost a row to hide one chat.
    const { container: six } = render(<ChatsPanel {...props(ready(rows.slice(0, 6)))} />)
    expect(six.querySelectorAll('[data-chat-id]').length).toBe(6)
    expect(screen.queryByRole('button', { name: /^显示其余/ })).toBeNull()
  })

  it('keeps the unfolded active group across a remount', () => {
    const rows = Array.from({ length: 7 }, (_, i) => chat({ chatId: `chat-act${i}`, active: true }))
    const { unmount } = render(<ChatsPanel {...props(ready(rows))} />)
    fireEvent.click(screen.getByRole('button', { name: '显示其余 2 个' }))
    unmount()
    const { container } = render(<ChatsPanel {...props(ready(rows))} />)
    expect(container.querySelectorAll('[data-chat-id]').length).toBe(7)
    expect(screen.getByRole('button', { name: '收起' })).toBeTruthy()
  })

  it('formats durations in at most two adjacent units', () => {
    const tEn = translator(en)
    expect([5_000, 192_000, 3_900_000, 2 * 86_400_000 + 3 * 3_600_000 + 59_000].map(ms => formatDuration(t, ms))).toEqual(['5秒', '3分12秒', '1时5分', '2天3时'])
    expect(formatDuration(tEn, 192_000)).toBe('3m 12s')
    expect(formatDuration(t, -1)).toBe('0秒')
  })

  it('ticks the running time once a second only while a turn is in flight', () => {
    vi.useFakeTimers({ now: NOW })
    const running = chat({ inFlight: { chatId: `chat-${UUID_A}`, message: 'm', startedAt: NOW - 5_000 } })
    const { container, rerender } = render(<ChatsPanel {...props(ready([running]))} />)
    const elapsed = (): string | null | undefined => container.querySelector('[data-elapsed]')?.textContent
    expect(elapsed()).toBe('已运行 5秒')
    act(() => { vi.advanceTimersByTime(3_000) })
    expect(elapsed()).toBe('已运行 8秒')
    expect(vi.getTimerCount()).toBe(1)
    rerender(<ChatsPanel {...props(ready([chat()]))} />)
    expect(elapsed()).toBeUndefined()
    // No turn in flight: no clock is left running.
    expect(vi.getTimerCount()).toBe(0)
  })

  it('shows a backend badge only when more than one backend is configured', () => {
    const { rerender, container } = render(<ChatsPanel {...props(ready([chat({ backend: 'review', backendCount: 2 })]))} />)
    expect(within(container.querySelector('[data-chat-id]') as HTMLElement).getByText('后端 review')).toBeTruthy()
    rerender(<ChatsPanel {...props(ready([chat({ backend: 'review', backendCount: 1 })]))} />)
    expect(container.querySelector('[data-tag]')).toBeNull()
  })

  it('labels the backend badge with backendDisplay, falling back to backend for an older host', () => {
    const { rerender, container } = render(<ChatsPanel {...props(ready([chat({ backend: 'default', backendDisplay: 'kiro-cli', backendCount: 2 })]))} />)
    const row = (): HTMLElement => container.querySelector('[data-chat-id]') as HTMLElement
    expect(within(row()).getByText('后端 kiro-cli')).toBeTruthy()
    expect(within(row()).queryByText('后端 default')).toBeNull()
    rerender(<ChatsPanel {...props(ready([chat({ backend: 'review', backendCount: 2 })]))} />)
    expect(within(row()).getByText('后端 review')).toBeTruthy()
  })

  it('puts active chats first and released ones under a collapsed group, both newest first', () => {
    // Snapshot order is newest first across both kinds (ChatsSource sorts).
    const rows = [
      chat({ chatId: 'chat-r1', active: false, lastActive: NOW - 1_000 }),
      chat({ chatId: 'chat-a1', active: true, lastActive: NOW - 2_000 }),
      chat({ chatId: 'chat-r2', active: false, lastActive: NOW - 3_000 }),
      chat({ chatId: 'chat-a2', active: true, lastActive: NOW - 4_000 }),
      chat({ chatId: 'chat-r3', active: false, lastActive: NOW - 5_000 }),
    ]
    const { container } = render(<ChatsPanel {...props(ready(rows))} />)
    const ids = (): (string | null)[] => [...container.querySelectorAll('li')].map(li => li.getAttribute('data-chat-id'))
    expect(ids()).toEqual(['chat-a1', 'chat-a2'])
    const toggle = screen.getByRole('button', { name: '已释放 (3) 展开' })
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(toggle.textContent).not.toContain('·')
    expect(toggle.querySelector('[data-disclosure-title]')?.className).toBe('acp-config-title')
    expect(toggle.querySelector('[data-released-sep][data-shimmer-decoration]')).not.toBeNull()

    fireEvent.click(toggle)
    expect(toggle.textContent).toBe('已释放 (3) 收起')
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect(ids()).toEqual(['chat-a1', 'chat-a2', 'chat-r1', 'chat-r2', 'chat-r3'])
    // The group header sits between the two lists.
    const lists = container.querySelectorAll('ul')
    expect(lists).toHaveLength(2)
    expect(lists[0]?.compareDocumentPosition(toggle) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(toggle.compareDocumentPosition(lists[1] as Node) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()

    fireEvent.click(toggle)
    expect(toggle.textContent).toBe('已释放 (3) 展开')
    expect(ids()).toEqual(['chat-a1', 'chat-a2'])
  })

  it('shows no group header when nothing is released', () => {
    render(<ChatsPanel {...props(ready([chat(), chat({ chatId: `chat-${UUID_B}` })]))} />)
    expect(screen.getAllByRole('listitem')).toHaveLength(2)
    expect(screen.queryByRole('button', { name: /^已释放/ })).toBeNull()
  })

  it('with every chat released shows the group header, not the empty state', () => {
    render(<ChatsPanel {...props(ready([chat({ active: false }), chat({ chatId: `chat-${UUID_B}`, active: false })]))} />)
    expect(screen.queryByText('暂无 ACP 会话')).toBeNull()
    expect(screen.queryAllByRole('listitem')).toHaveLength(0)
    fireEvent.click(screen.getByRole('button', { name: '已释放 (2) 展开' }))
    expect(screen.getAllByRole('listitem')).toHaveLength(2)
  })

  it('has the group copy in both locales', () => {
    for (const key of ['releasedGroup', 'expand', 'collapse'] as const) {
      expect(zh[key]).toBeTruthy()
      expect(en[key]).toBeTruthy()
    }
    expect(Object.keys(en).sort()).toEqual(Object.keys(zh).sort())
    render(<ChatsPanel {...props(ready([chat({ active: false })]), { t: translator(en) })} />)
    fireEvent.click(screen.getByRole('button', { name: 'Released (1) Expand' }))
    expect(screen.getByRole('button', { name: 'Released (1) Collapse' })).toBeTruthy()
  })

  const pickCardAction = (label: string): void => {
    fireEvent.click(screen.getByRole('button', { name: '更多操作' }))
    fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: label }))
  }

  it('releases directly, without a confirmation dialog', async () => {
    const p = props(ready([chat()]))
    render(<ChatsPanel {...p} />)
    fireEvent.click(screen.getByRole('button', { name: '更多操作' }))
    await act(async () => { fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: '释放进程' })) })
    expect(p.close).toHaveBeenCalledWith(`chat-${UUID_A}`)
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('asks before stopping a chat with a turn in flight; cancel keeps it, confirm stops', async () => {
    const p = props(ready([chat({ inFlight: { chatId: `chat-${UUID_A}`, message: 'm', startedAt: NOW - 5_000 } })]))
    render(<ChatsPanel {...p} />)
    pickCardAction('停止本轮')
    const dialog = screen.getByRole('dialog', { name: '停止 chat-a1b2c3d4 的本轮任务?' })
    expect(within(dialog).getByText('将中止正在运行的本轮任务并释放进程(历史记录保留,后续仍可重连)。')).toBeTruthy()
    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(p.close).not.toHaveBeenCalled()

    pickCardAction('停止本轮')
    await act(async () => {
      fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '停止本轮' }))
    })
    expect(p.close).toHaveBeenCalledWith(`chat-${UUID_A}`)
    expect(p.purge).not.toHaveBeenCalled()
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('puts the in-flight message first line in the hover text while running, else the first-turn title', () => {
    const long = `${'长'.repeat(70)}\n第二行`
    const { container, rerender } = render(<ChatsPanel {...props(ready([chat({ title: '首轮标题', inFlight: { chatId: `chat-${UUID_A}`, message: `\n  ${long}`, startedAt: NOW - 5_000 } })]))} />)
    const hint = (): string => ((container.querySelector('[data-chat-id]') as HTMLElement).getAttribute('title') ?? '').split('\n')[0] ?? ''
    expect(hint()).toBe(`当前:${'长'.repeat(60)}…`)
    // The long text stays off the row itself.
    expect((container.querySelector('[data-chat-id]') as HTMLElement).textContent).not.toContain('当前:')
    rerender(<ChatsPanel {...props(ready([chat({ title: '首轮标题', inFlight: { chatId: `chat-${UUID_A}`, message: '短指令', startedAt: NOW - 5_000 } })]))} />)
    expect(hint()).toBe('当前:短指令')
    rerender(<ChatsPanel {...props(ready([chat({ title: '首轮标题' })]))} />)
    expect(hint()).toBe('标题:首轮标题')
  })

  it('offers "delete, including the remote session" only when the backend declared session/delete, and names the backend in the confirm (D54)', async () => {
    // Hidden when the capability is absent (agy, older hosts, stale records).
    const plain = props(ready([chat()]))
    render(<ChatsPanel {...plain} />)
    fireEvent.click(screen.getByRole('button', { name: '更多操作' }))
    expect(screen.queryByRole('menuitem', { name: '删除(含远端会话)' })).toBeNull()
    cleanup()

    const p = props(ready([chat({ remoteDelete: 'supported', backendDisplay: 'kiro-cli' })]), { purge: vi.fn(async () => ({ remote: 'deleted' as const })) })
    render(<ChatsPanel {...p} />)
    // Open the menu and read its items before picking, so a missing item is reported as such.
    fireEvent.click(screen.getByRole('button', { name: '更多操作' }))
    const menu = screen.getByRole('menu')
    expect([...menu.querySelectorAll('[role=menuitem]')].map(el => el.textContent)).toEqual(['释放进程', '删除记录…', '删除(含远端会话)'])
    fireEvent.click(within(menu).getByRole('menuitem', { name: '删除(含远端会话)' }))
    // The remote-delete title names the backend, not the chat id.
    const dialog = screen.getByRole('dialog', { name: '删除会话及其在 kiro-cli 的远端记录?' })
    expect(within(dialog).getByText(/在 kiro-cli 中删除远端会话/)).toBeTruthy()
    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }))
    expect(p.purge).not.toHaveBeenCalled()

    pickCardAction('删除(含远端会话)')
    await act(async () => {
      fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '删除(含远端会话)' }))
    })
    expect(p.purge).toHaveBeenCalledWith(`chat-${UUID_A}`, true)
    // The host's outcome is shown as a notice, not an error.
    expect(screen.getByRole('status').textContent).toBe('已删除,远端会话一并删除')
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('reports "already gone" and a failed remote delete distinctly; a failure keeps the error and never claims success (D54)', async () => {
    const gone = props(ready([chat({ remoteDelete: 'supported' })]), { purge: vi.fn(async () => ({ remote: 'already-gone' as const })) })
    const first = render(<ChatsPanel {...gone} />)
    pickCardAction('删除(含远端会话)')
    await act(async () => {
      fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '删除(含远端会话)' }))
    })
    expect(screen.getByRole('status').textContent).toBe('已删除本地记录;远端会话本来已不存在')
    first.unmount()

    const failing = props(ready([chat({ remoteDelete: 'supported' })]), { purge: vi.fn(async () => { throw new Error('acp-resume: deleting the remote session failed (stage: remote-delete; category: transport); the local record is kept') }) })
    render(<ChatsPanel {...failing} />)
    pickCardAction('删除(含远端会话)')
    await act(async () => {
      fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '删除(含远端会话)' }))
    })
    expect(screen.queryByRole('status')).toBeNull()
    expect(screen.getByRole('alert').textContent).toMatch(/local record is kept/)
  })

  it('asks before deleting, naming the chat; cancel deletes nothing', async () => {
    const p = props(ready([chat()]))
    render(<ChatsPanel {...p} />)
    pickCardAction('删除记录…')
    const dialog = screen.getByRole('dialog', { name: '删除 chat-a1b2c3d4?' })
    expect(within(dialog).getByText('将释放进程并删除本地记录,之后无法重连该会话。')).toBeTruthy()
    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(p.purge).not.toHaveBeenCalled()

    pickCardAction('删除记录…')
    await act(async () => {
      fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '删除' }))
    })
    expect(p.purge).toHaveBeenCalledWith(`chat-${UUID_A}`)
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('shows a failed command and calls refresh from the header button', async () => {
    const p = props(ready([chat()]), { close: vi.fn(async () => { throw new Error('acp-resume/unknown-chat: gone') }) })
    render(<ChatsPanel {...p} />)
    fireEvent.click(screen.getByRole('button', { name: '更多操作' }))
    await act(async () => { fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: '释放进程' })) })
    expect(screen.getByRole('alert').textContent).toBe('操作失败:acp-resume/unknown-chat: gone')
    fireEvent.click(screen.getByRole('button', { name: '刷新会话' }))
    expect(p.refresh).toHaveBeenCalledTimes(1)
  })

  it('orders sections by live priority (header → running-pinned → team → active-chats → workflows → backend → released-chats) and titles standalone chats "活跃会话" (D47 / 1.3.0)', () => {
    const view = { status: 'ready', checking: false, data: backendFixture } as const
    const backendStatus = { getSnapshot: () => view, subscribe: () => () => {}, check: vi.fn(async () => {}) }
    const wfSnapshot: WorkflowsSnapshot = {
      status: 'ready',
      fetchedAt: NOW,
      running: [{ runId: 'r1', template: 'dual_review', startedAt: NOW - 10_000, currentStep: 'review', steps: [] }],
      recent: [{ runId: 'r2', template: 'chain', startedAt: NOW - 30_000, endedAt: NOW - 20_000, status: 'completed', steps: [] }],
    }
    const { container, rerender } = render(<ChatsPanel {...props(ready([
      chat({ chatId: 'chat-active', active: true, inFlight: { chatId: 'chat-active', message: '## Fix `bug` with **care**', startedAt: NOW - 5_000 } }),
      chat({ chatId: 'chat-idle', active: true }),
      chat({ chatId: 'chat-rel', active: false, attention: 'error' }),
    ]), {
      backendStatus,
      workflowsFor: () => ({ getSnapshot: () => wfSnapshot, subscribe: () => () => {} }),
    })} />)
    const sectionOrder = [...container.querySelectorAll('[data-section]')].map(el => el.getAttribute('data-section'))
    expect(sectionOrder).toEqual(['header', 'running-pinned', 'team', 'active-chats', 'workflows', 'backend', 'released-chats'])
    // Without team roles, active section heading reads "活跃会话" (zh) / "Active chats" (en).
    const activeSection = container.querySelector('[data-section="active-chats"]') as HTMLElement
    expect(within(activeSection).getByRole('heading', { level: 3 }).textContent).toBe(zh.activeChatsHeading)
    // Static running dot + cleaned Markdown preview on running chat card (zero 3px left rail, D84).
    const activeCard = container.querySelector('[data-chat-id="chat-active"] [data-panel-card]') as HTMLElement
    expect(activeCard.querySelector('[data-dot]')?.getAttribute('data-dot')).toBe('ongoing')
    expect(activeCard.style.borderLeft).not.toMatch(/3px/)
    expect(activeCard.querySelector('[data-preview]')?.textContent).toBe('Fix bug with care')

    rerender(<ChatsPanel {...props(ready([chat({ chatId: 'chat-active', active: true })]), { t: translator(en) })} />)
    expect(within(container.querySelector('[data-section="active-chats"]') as HTMLElement).getByRole('heading', { level: 3 }).textContent).toBe(en.activeChatsHeading)
  })
})

const MY_SESSION = 'session-mine-0001'
const OTHER_SESSION = 'session-other-0002'

describe('ChatsPanel attribution filter (D20)', () => {
  const rows = (): PanelChat[] => [
    chat({ chatId: 'chat-mine', ownerSessionId: MY_SESSION, lastActive: NOW - 1_000 }),
    chat({ chatId: 'chat-other', ownerSessionId: OTHER_SESSION, lastActive: NOW - 2_000 }),
    chat({ chatId: 'chat-legacy', ownerSessionId: undefined, lastActive: NOW - 3_000 }),
  ]
  const ids = (container: HTMLElement): (string | null)[] => [...container.querySelectorAll('li')].map(li => li.getAttribute('data-chat-id'))

  it('strictly shows only chats owned by the visible session', () => {
    const { container } = render(<ChatsPanel {...props(ready(rows()), { currentSessionId: MY_SESSION })} />)
    expect(ids(container)).toEqual(['chat-mine'])
    expect(container.querySelector('[data-chat-id="chat-other"]')).toBeNull()
    expect(container.querySelector('[data-chat-id="chat-legacy"]')).toBeNull()
  })

  it('has no all-chats scope toggle', () => {
    render(<ChatsPanel {...props(ready(rows()), { currentSessionId: MY_SESSION })} />)
    expect(screen.queryByRole('button', { name: '过滤范围' })).toBeNull()
    expect(screen.queryByText('全部')).toBeNull()
  })

  it('shows a session-empty notice when only foreign or legacy rows exist', () => {
    const { container } = render(<ChatsPanel {...props(ready(rows()), { currentSessionId: 'session-fresh-9999' })} />)
    expect(ids(container)).toEqual([])
    expect(container.querySelector('[data-empty="session"]')?.textContent).toContain('本会话 0 条 / 共 3 条')
    expect(container.querySelector('[data-empty="session"]')?.textContent).toContain('当前会话尚未创建 ACP 会话。')
  })

  it('shows no profile-global rows when the sidebar has no session identity', () => {
    const { container } = render(<ChatsPanel {...props(ready(rows()), { currentSessionId: undefined })} />)
    expect(ids(container)).toEqual([])
    expect(container.querySelector('[data-empty="session"]')).toBeTruthy()
  })

  it('has the session-scope copy in both locales and shows no owner on rows (every row is this session\'s)', () => {
    for (const key of ['countMine', 'emptySessionHint'] as const) {
      expect(zh[key]).toBeTruthy()
      expect(en[key]).toBeTruthy()
    }
    const { container } = render(<ChatsPanel {...props(ready(rows()), { currentSessionId: MY_SESSION, t: translator(en) })} />)
    expect((container.querySelector('[data-chat-id="chat-mine"]') as HTMLElement).textContent).not.toContain('Owner')
  })
})

describe('display helpers', () => {
  it('shortens chat ids and formats coarse relative times', () => {
    expect(shortChatId(`chat-${UUID_A}`)).toBe('chat-a1b2c3d4')
    expect(shortChatId('legacy-identifier')).toBe('legacy-i')
    expect(relativeTime(t, NOW - 10_000, NOW)).toBe('刚刚')
    expect(relativeTime(t, NOW - 59 * 60_000, NOW)).toBe('59 分钟前')
    expect(relativeTime(t, NOW - 5 * 3_600_000, NOW)).toBe('5 小时前')
    expect(relativeTime(t, NOW - 3 * 86_400_000, NOW)).toBe('3 天前')
    expect(relativeTime(t, NOW + 5000, NOW)).toBe('刚刚')
  })
})

/** Mock carrier: answers `acpResume/list` from `rows`, records every call. */
/** A fake carrier. Usage calls (D28) are kept apart in `usageCalls` so the list/command call log stays exact. */
function mockRpc(
  rows: () => unknown = () => [],
  usage: () => PanelRpcResult = () => ({ ok: true, value: [] }),
  teamRoles: () => readonly string[] = () => [],
): PanelRpc & { calls: [string, string, unknown][]; usageCalls: number } {
  const calls: [string, string, unknown][] = []
  const rpc = {
    calls,
    usageCalls: 0,
    call: vi.fn(async (channel: string, endpoint: string, payload: unknown): Promise<PanelRpcResult> => {
      if (endpoint === 'acpResumeInfo/features') return { ok: true, value: defaultFeatureView.features }
      if (endpoint === 'acpResume/usage') {
        rpc.usageCalls += 1
        return usage()
      }
      calls.push([channel, endpoint, payload])
      if (endpoint === 'acpResume/backends') return { ok: true, value: backendFixture }
      if (endpoint === 'acpResume/teamRoles') return { ok: true, value: teamRoles() }
      return endpoint === 'acpResume/list' ? { ok: true, value: rows() } : { ok: true, value: null }
    }),
  }
  return rpc
}

const listCalls = (rpc: { calls: [string, string, unknown][] }): number => rpc.calls.filter(c => c[1] === 'acpResume/list').length

describe('ChatsSource', () => {
  it('fetches on the first subscription, polls every 5 s while subscribed, and stops after the last leaves', async () => {
    vi.useFakeTimers()
    const rpc = mockRpc(() => [chat()])
    const source = new ChatsSource(rpc, () => NOW)
    expect(source.getSnapshot().status).toBe('loading')
    const stopA = source.subscribe(() => {})
    const stopB = source.subscribe(() => {})
    await vi.advanceTimersByTimeAsync(0)
    expect(rpc.calls).toEqual([['/api', 'acpResume/list', { args: {} }]])
    expect(source.getSnapshot()).toEqual({ status: 'ready', chats: [chat()], fetchedAt: NOW, usage: [] })
    const before = source.getSnapshot()
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS)
    expect(listCalls(rpc)).toBe(2)
    // Content unchanged → same snapshot reference (D21), so no re-render pulse.
    expect(source.getSnapshot()).toBe(before)
    stopA()
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS)
    expect(listCalls(rpc)).toBe(3)
    stopB()
    await vi.advanceTimersByTimeAsync(3 * POLL_INTERVAL_MS)
    expect(listCalls(rpc)).toBe(3)
  })

  it('keeps the same snapshot reference across unchanged polls and publishes a new one only on change (D21)', async () => {
    vi.useFakeTimers()
    let rows: PanelChat[] = [chat()]
    const rpc = mockRpc(() => rows)
    const notified: number[] = []
    const source = new ChatsSource(rpc, () => NOW)
    source.subscribe(() => { notified.push(1) })
    await vi.advanceTimersByTimeAsync(0)
    const first = source.getSnapshot()
    expect(notified).toHaveLength(1)
    // Two unchanged polls: no new reference, no listener call.
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS)
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS)
    expect(source.getSnapshot()).toBe(first)
    expect(notified).toHaveLength(1)
    // A content change publishes a new reference and notifies once.
    rows = [chat({ turnCount: 7 })]
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS)
    expect(source.getSnapshot()).not.toBe(first)
    expect(source.getSnapshot().chats[0]?.turnCount).toBe(7)
    expect(notified).toHaveLength(2)
  })

  it('keeps the same snapshot reference across unchanged polls while a turn is in flight, without backing off (D49)', async () => {
    vi.useFakeTimers()
    let tick = NOW
    const inFlightRow = chat({ inFlight: { chatId: `chat-${UUID_A}`, message: 'm', startedAt: NOW - 5_000 } })
    const rpc = mockRpc(() => [inFlightRow])
    const notified: number[] = []
    const source = new ChatsSource(rpc, () => tick, POLL_INTERVAL_MS, IDLE_POLL_INTERVAL_MS)
    source.subscribe(() => { notified.push(1) })
    await vi.advanceTimersByTimeAsync(0)
    const first = source.getSnapshot()
    expect(notified).toHaveLength(1)
    // Past QUIET_POLLS_BEFORE_BACKOFF unchanged polls: same reference, no extra notify, still polling fast.
    for (let i = 0; i < QUIET_POLLS_BEFORE_BACKOFF + 2; i += 1) {
      tick += POLL_INTERVAL_MS
      await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS)
    }
    expect(source.getSnapshot()).toBe(first)
    expect(notified).toHaveLength(1)
    expect(listCalls(rpc)).toBe(QUIET_POLLS_BEFORE_BACKOFF + 3)
  })

  it('backs off to the idle interval after a run of unchanged polls, and resets to fast on a change', async () => {
    vi.useFakeTimers()
    let rows: PanelChat[] = [chat()]
    const rpc = mockRpc(() => rows)
    const source = new ChatsSource(rpc, () => NOW, POLL_INTERVAL_MS, IDLE_POLL_INTERVAL_MS)
    source.subscribe(() => {})
    await vi.advanceTimersByTimeAsync(0)
    // Fast polls until QUIET_POLLS_BEFORE_BACKOFF unchanged ones have passed.
    for (let i = 0; i < QUIET_POLLS_BEFORE_BACKOFF; i += 1) await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS)
    const afterBackoff = listCalls(rpc)
    // Now on the idle cadence: a fast interval no longer triggers a fetch.
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS)
    expect(listCalls(rpc)).toBe(afterBackoff)
    // The idle interval does.
    await vi.advanceTimersByTimeAsync(IDLE_POLL_INTERVAL_MS - POLL_INTERVAL_MS)
    expect(listCalls(rpc)).toBe(afterBackoff + 1)
    // A change resets to the fast cadence.
    rows = [chat({ turnCount: 9 })]
    await vi.advanceTimersByTimeAsync(IDLE_POLL_INTERVAL_MS)
    const afterChange = listCalls(rpc)
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS)
    expect(listCalls(rpc)).toBe(afterChange + 1)
  })

  it('a command resets the poll cadence to fast', async () => {
    vi.useFakeTimers()
    const rpc = mockRpc(() => [chat()])
    const source = new ChatsSource(rpc, () => NOW, POLL_INTERVAL_MS, IDLE_POLL_INTERVAL_MS)
    source.subscribe(() => {})
    await vi.advanceTimersByTimeAsync(0)
    for (let i = 0; i < QUIET_POLLS_BEFORE_BACKOFF; i += 1) await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS)
    // Backed off: a fast tick does nothing on its own.
    const idle = listCalls(rpc)
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS)
    expect(listCalls(rpc)).toBe(idle)
    // A command refreshes now and restores the fast cadence.
    await source.close('chat-x', TEST_SESSION)
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS)
    expect(listCalls(rpc)).toBeGreaterThan(idle + 1)
  })

  it('sorts newest first, sends close/purge with the chatId, and refreshes after each command', async () => {
    const older = chat({ chatId: `chat-${UUID_B}`, lastActive: NOW - 9_000_000 })
    const rpc = mockRpc(() => [older, chat()])
    const source = new ChatsSource(rpc, () => NOW)
    await source.refresh()
    expect(source.getSnapshot().chats.map(c => c.chatId)).toEqual([`chat-${UUID_A}`, `chat-${UUID_B}`])
    await source.close(`chat-${UUID_A}`, TEST_SESSION)
    await source.purge(`chat-${UUID_B}`, TEST_SESSION)
    await vi.waitFor(() => { expect(listCalls(rpc)).toBe(3) })
    expect(rpc.calls.filter(c => c[1] !== 'acpResume/list')).toEqual([
      ['/api', 'acpResume/close', { args: { chatId: `chat-${UUID_A}`, sessionId: TEST_SESSION } }],
      ['/api', 'acpResume/purge', { args: { chatId: `chat-${UUID_B}`, sessionId: TEST_SESSION } }],
    ])
    expect(rpc.calls.map(c => c[1])).toEqual(['acpResume/list', 'acpResume/close', 'acpResume/list', 'acpResume/purge', 'acpResume/list'])
  })

  it('rejects a failed command with its code, still refreshes, and keeps rows when a refresh fails', async () => {
    let failList = false
    const rpc: PanelRpc = {
      call: vi.fn(async (_channel: string, endpoint: string): Promise<PanelRpcResult> => {
        if (endpoint === 'acpResume/usage') return { ok: true, value: [] }
        if (endpoint === 'acpResume/purge') return { ok: false, error: { code: 'acp-resume/unknown-chat', message: 'acp-resume: unknown chat x' } }
        if (failList) throw new Error('transport failure for /api/acpResume/list: HTTP 502')
        return { ok: true, value: [chat()] }
      }),
    }
    const source = new ChatsSource(rpc, () => NOW)
    await source.refresh()
    failList = true
    await expect(source.purge('x', TEST_SESSION)).rejects.toThrow('acp-resume/unknown-chat: acp-resume: unknown chat x')
    await vi.waitFor(() => { expect(source.getSnapshot().status).toBe('error') })
    expect(source.getSnapshot()).toEqual({
      status: 'error', chats: [chat()], fetchedAt: NOW, error: 'transport failure for /api/acpResume/list: HTTP 502', usage: [],
    })
  })

  it('drops an answer older than the latest refresh, and everything after dispose', async () => {
    const answers: ((value: PanelRpcResult) => void)[] = []
    // Usage (D28) answers at once; only list answers are held.
    const rpc: PanelRpc = { call: async (_channel, endpoint) => endpoint === 'acpResume/usage' ? { ok: true, value: [] } : new Promise((resolve) => { answers.push(resolve) }) }
    const source = new ChatsSource(rpc, () => NOW)
    const first = source.refresh()
    const second = source.refresh()
    answers[1]?.({ ok: true, value: [chat({ cwd: '/new' })] })
    answers[0]?.({ ok: true, value: [chat({ cwd: '/old' })] })
    await Promise.all([first, second])
    expect(source.getSnapshot().chats[0]?.cwd).toBe('/new')
    const third = source.refresh()
    source.dispose()
    answers[2]?.({ ok: true, value: [] })
    await third
    expect(source.getSnapshot().chats).toHaveLength(1)
  })
})

/** Stub services for `apply`, recording what registers. */
type RemoteStub = {
  readonly $mount: (contribution: unknown) => Promise<() => void | Promise<void>>
  readonly acpResume?: WatchRemote['acpResume']
}

/** Minimal `remote` for wiring tests: the plugin now injects it at the top level to mount the
 * stream descriptor. The real access guard is covered in tests/live-gateway-consumer.spec.ts. */
const REMOTE_STUB: RemoteStub = { $mount: async () => () => {} }

function provideRemote(ctx: Context, remote: RemoteStub = REMOTE_STUB): void {
  const mounted: RemoteStub = remote.acpResume === undefined ? remote : {
    ...remote,
    $mount: async (contribution) => {
      const unmount = await remote.$mount(contribution)
      const withdraw = ctx.provide('remote.acpResume', remote.acpResume)
      return async () => { withdraw(); await unmount() }
    },
  }
  ctx.provide('remote', mounted as unknown as WatchRemote)
}

function stubServices() {
  const tabs: Record<string, unknown>[] = []
  const bodies: { options: { name: string; key: string; locale?: string; inject: (sessionId?: string) => unknown }; component: unknown }[] = []
  const dictionaries: string[] = []
  return {
    tabs, bodies, dictionaries,
    slots: {
      inject: (_name: string, register: () => () => void) => register(),
      register(options: (typeof bodies)[number]['options'], component: unknown) {
        const entry = { options, component }
        bodies.push(entry)
        return () => { bodies.splice(bodies.indexOf(entry), 1) }
      },
    },
    sidebarRightTabs: {
      register(definition: Record<string, unknown>) {
        tabs.push(definition)
        return () => { tabs.splice(tabs.indexOf(definition), 1) }
      },
    },
    locale: {
      register(namespace: string) {
        dictionaries.push(namespace)
        return () => { dictionaries.splice(dictionaries.indexOf(namespace), 1) }
      },
      bind: () => t,
    },
  }
}

/** Bind the injected `hooks.chats` the way the slot renderer does, then render the registered body. */
function renderBody(injected: ChatsPanelInjected): void {
  const { hooks, ...rest } = injected
  function Body(): ReactNode {
    const useChats: ChatsPanelProps['useChats'] = selector =>
      selector(useSyncExternalStore((hooks.chats as Observable<ChatsSnapshot>).subscribe, hooks.chats.getSnapshot))
    return <ChatsPanel {...rest} useChats={useChats} useTabInfo={tabInfo().hook} t={t} />
  }
  render(<Body />)
}

/** Mount the actual browser plugin with one session seat and a controlled transport. */
async function panelConnection(rpc: PanelRpc, remote: RemoteStub = REMOTE_STUB) {
  const ctx = new Context()
  const services = stubServices()
  ctx.provide('slots', services.slots)
  ctx.provide('sidebarRightTabs', services.sidebarRightTabs)
  ctx.provide('locale', services.locale)
  ctx.provide('connection', { rpc })
  provideRemote(ctx, remote)
  await ctx.plugin(client)
  const list = (services.bodies[0]!.options.inject as (session: string) => ChatsPanelInjected)(TEST_SESSION)
  const detail = (services.bodies[1]!.options.inject as (session: string) => ChatDetailInjected)(TEST_SESSION)
  const title = services.bodies[2]!.options.inject() as ChatDetailInjected
  return { ctx, list, detail, title }
}

describe('D35 capability boundaries', () => {
  it('shares one read across the list, restored detail and title and makes no business calls when disabled', async () => {
    vi.useFakeTimers()
    const call = vi.fn<PanelRpc['call']>(async () => ({ ok: true, value: {
      ...defaultFeatureView.features, chatToolsEnabled: false,
    } }))
    const { ctx, list, detail, title } = await panelConnection({ call })
    expect(call).not.toHaveBeenCalled()
    const useTabInfo = tabInfo(chatAddress('chat-12345678-abcd')).hook
    renderBody(list)
    render(<ChatDetail {...detail} useTabInfo={useTabInfo} t={translator(en)} />)
    render(<ChatDetailTitle {...title} useTabInfo={useTabInfo} />)
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000) })
    expect(screen.getByText('持久会话已关闭。')).toBeTruthy()
    expect(screen.getByText('Persistent chats are disabled.')).toBeTruthy()
    expect(screen.getByText('chat-12345678')).toBeTruthy()
    expect(call.mock.calls).toEqual([['/api', 'acpResumeInfo/features', { args: {} }]])
    cleanup()
    await ctx.fiber.dispose()
  })

  it('renders the configured start tool, then refreshes into and out of the closed state', async () => {
    let enabled = true
    const business = mockRpc()
    const { ctx, list } = await panelConnection({
      call: (channel, endpoint, payload) => endpoint === 'acpResumeInfo/features'
        ? Promise.resolve({ ok: true, value: { chatToolsEnabled: enabled, workflowEnabled: false, startToolName: 'worker_start' } })
        : business.call(channel, endpoint, payload),
    })
    renderBody(list)
    expect(await screen.findByText(/让模型调用 worker_start/)).toBeTruthy()
    enabled = false
    const count = listCalls(business)
    fireEvent.click(screen.getByRole('button', { name: '刷新会话' }))
    expect(await screen.findByText('持久会话已关闭。')).toBeTruthy()
    expect(listCalls(business)).toBe(count)
    enabled = true
    fireEvent.click(screen.getByRole('button', { name: '刷新会话' }))
    expect(await screen.findByText(/让模型调用 worker_start/)).toBeTruthy()
    cleanup()
    await ctx.fiber.dispose()
  })

  it('uses the legacy list and workflow polling but never guesses a tool prefix for a missing method', async () => {
    vi.useFakeTimers()
    let rows: PanelChat[] = []
    const rpc = mockRpc(() => rows)
    const { ctx, list } = await panelConnection({
      call: (ch, endpoint, payload) => endpoint === 'acpResumeInfo/features'
        ? Promise.resolve({ ok: false, error: { code: 'gateway/invocation-unavailable', message: 'missing' } })
        : rpc.call(ch, endpoint, payload),
    })
    renderBody(list)
    await act(async () => {})
    expect(screen.getByText('让模型创建一个持久会话。')).toBeTruthy()
    rows = [chat()]
    await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
    const count = () => rpc.calls.filter(([, endpoint]) => endpoint === 'acpResume/workflows').length
    expect(count()).toBe(1)
    await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
    expect(count()).toBe(2)
    cleanup()
    await ctx.fiber.dispose()
  })

  it.each(['disconnect', 'remote-access/denied'])('retries %s without admitting a legacy panel', async code => {
    let failing = true
    const call = vi.fn<PanelRpc['call']>(async () => {
      if (!failing) return { ok: true, value: defaultFeatureView.features }
      if (code === 'disconnect') throw new Error(code)
      return { ok: false, error: { code, message: 'access denied' } }
    })
    const features = new FeaturesSource({ call })
    const readChats = vi.fn(() => ready([]))
    const useChats: ChatsPanelProps['useChats'] = selector => selector(readChats())
    render(<ChatsPanel {...props(ready([]), { features, useChats })} />)
    expect(await screen.findByText(new RegExp(code))).toBeTruthy()
    expect(readChats).not.toHaveBeenCalled()
    failing = false
    fireEvent.click(screen.getByRole('button', { name: '刷新会话' }))
    expect(await screen.findByText(/让模型调用 acp_chat_start/)).toBeTruthy()
    expect(call).toHaveBeenCalledTimes(2)
  })

  it('invalidates an outstanding feature read on connection/reset even with the same connection service', async () => {
    const replies: ((result: PanelRpcResult) => void)[] = []
    const call = vi.fn<PanelRpc['call']>(() => new Promise(resolve => { replies.push(resolve) }))
    const { ctx, list } = await panelConnection({ call })
    renderBody(list)
    act(() => { ctx.emit('connection/reset') })
    expect(replies).toHaveLength(2)
    await act(async () => { replies[1]!({ ok: true, value: { ...defaultFeatureView.features, chatToolsEnabled: false } }) })
    await act(async () => { replies[0]!({ ok: true, value: defaultFeatureView.features }) })
    expect(screen.getByText('持久会话已关闭。')).toBeTruthy()
    expect(call).toHaveBeenCalledTimes(2)
    cleanup()
    await ctx.fiber.dispose()
  })

  it('reads only recent workflows on opening and explicit refresh when execution is off', async () => {
    vi.useFakeTimers()
    let runs = true
    const business = mockRpc(() => [chat()])
    const history = vi.fn(() => ({ ok: true as const, value: {
      running: [], recent: runs ? [{ runId: 'r', template: 'saved', startedAt: 1, status: 'completed',
        steps: [{ id: 'review', members: [{ role: 'A', chatId: 'chat-1', outcome: 'completed' }] }] }] : [],
    } }))
    const { ctx, list } = await panelConnection({
      call: async (ch, endpoint, payload) => {
        if (endpoint === 'acpResumeInfo/features') return { ok: true, value: { ...defaultFeatureView.features, workflowEnabled: false } }
        if (endpoint === 'acpResume/workflows') return history()
        return business.call(ch, endpoint, payload)
      },
    })
    const info = tabInfo()
    const { hooks, ...rest } = list
    const useChats: ChatsPanelProps['useChats'] = selector => selector(useSyncExternalStore(hooks.chats.subscribe, hooks.chats.getSnapshot))
    const body = <ChatsPanel {...rest} useChats={useChats} useTabInfo={info.hook} t={t} />
    const opened = render(body)
    await act(async () => {})
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000) })
    expect(history).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', { name: /近期工作流 \(1\)/ }))
    fireEvent.click(screen.getByRole('button', { name: '展开工作流 saved' }))
    fireEvent.click(screen.getByRole('button', { name: /打开 A/ }))
    expect(info.openResource).toHaveBeenCalledWith(chatAddress('chat-1'))
    runs = false
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '刷新会话' })) })
    expect(history).toHaveBeenCalledTimes(2)
    expect(opened.container.querySelector('[data-workflows]')).toBeNull()
    opened.unmount()
    render(body)
    await act(async () => {})
    expect(history).toHaveBeenCalledTimes(3)
    cleanup()
    await ctx.fiber.dispose()
  })
})

describe('apply (client wiring)', () => {
  it('exports only apply and inject', () => {
    expect(Object.keys(client).sort()).toEqual(['apply', 'inject'])
    expect(client.inject).toEqual(['slots', 'locale', 'sidebarRightTabs', 'remote'])
  })

  it('registers the tab type, guide entry, copy, and body; the bound body fetches and acts over rpc', async () => {
    const ctx = new Context()
    const services = stubServices()
    ctx.provide('slots', services.slots)
    ctx.provide('sidebarRightTabs', services.sidebarRightTabs)
    ctx.provide('locale', services.locale)
    let rows: PanelChat[] = [chat({ title: '记住暗号P', turnCount: 1 })]
    const rpc = mockRpc(() => rows)
    ctx.provide('connection', { rpc })
    provideRemote(ctx)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const fiber = await ctx.plugin(client)
    expect(warn).not.toHaveBeenCalled()

    expect(services.tabs).toHaveLength(3)
    const tab = services.tabs[0] as { id: string; kind: string; title: () => string; guide: { title: () => string }[]; patterns?: unknown; multiple?: unknown }
    expect(tab).toMatchObject({ id: 'dsh-acp-resume', kind: 'acp-resume.chats' })
    expect(tab.patterns).toBeUndefined()
    expect(tab.multiple).toBeUndefined()
    expect(tab.title()).toBe('ACP 会话')
    expect(tab.guide.map(entry => entry.title())).toEqual(['ACP 会话'])
    expect(services.dictionaries).toEqual(['acpResumePanel'])
    // The list body, the detail body, the detail chip title, direct-chat guide & starter (D89), then bundle config (1.3.2) and main monitor (D65-A).
    expect(services.bodies.map(b => [b.options.name, b.options.key])).toEqual([
      ['sidebar.right.pane.tab', 'dsh-acp-resume'],
      ['sidebar.right.pane.tab', 'dsh-acp-resume/chat'],
      ['sidebar.right.pane.tab.title', 'dsh-acp-resume/chat'],
      ['sidebar.right.tab.guide.entry', 'dsh-acp-resume/direct'],
      ['sidebar.right.pane.tab', 'dsh-acp-resume/direct'],
      ['plugins.bundle.config', 'dsh-acp-resume'],
      ['sidebar.panellist', undefined], // keyed by `id`, not `key`
      ['main', 'acp-monitor'],
    ])
    const body = services.bodies[0] as (typeof services.bodies)[number]
    expect(body.options).toMatchObject({ name: 'sidebar.right.pane.tab', key: 'dsh-acp-resume', locale: 'acpResumePanel' })
    expect(body.component).toBe(ChatsPanel)
    expect(services.bodies[1]?.component).toBe(ChatDetail)
    expect(services.bodies[2]?.component).toBe(ChatDetailTitle)

    const injectPanel = body.options.inject as (sessionId: string) => ChatsPanelInjected
    const injected = injectPanel(TEST_SESSION)
    expect(injected.backendStatus).toBeInstanceOf(BackendStatusSource)
    expect(injectPanel('another-session').backendStatus).toBe(injected.backendStatus)
    expect(rpc.calls).toEqual([])
    renderBody(injected)
    expect(await screen.findByText('记住暗号P')).toBeTruthy()
    expect(await screen.findByRole('button', { name: '后端状态 Codex 就绪' })).toBeTruthy()
    expect(rpc.calls[0]).toEqual(['/api', 'acpResume/list', { args: {} }])
    expect(rpc.calls).toContainEqual(['/api', 'acpResume/backends', { args: {} }])
    expect(rpc.calls.some(([, endpoint]) => endpoint === 'acpResume/checkBackends')).toBe(false)
    rows = []
    fireEvent.click(screen.getByRole('button', { name: '更多操作' }))
    fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: '删除记录…' }))
    await act(async () => { fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '删除' })) })
    expect(await screen.findByText('暂无 ACP 会话')).toBeTruthy()
    expect(rpc.calls).toContainEqual(['/api', 'acpResume/purge', { args: { chatId: `chat-${UUID_A}`, sessionId: TEST_SESSION } }])
    cleanup()

    await fiber.dispose()
    expect(services.tabs).toHaveLength(0)
    expect(services.bodies).toHaveLength(0)
    expect(services.dictionaries).toHaveLength(0)
  })

  it('registers the detail tab type as a resource type: patterns, canOpen, title; no multiple, no guide entry, no provider', async () => {
    const ctx = new Context()
    const services = stubServices()
    ctx.provide('slots', services.slots)
    ctx.provide('sidebarRightTabs', services.sidebarRightTabs)
    ctx.provide('locale', services.locale)
    ctx.provide('connection', { rpc: mockRpc() })
    provideRemote(ctx)
    const fiber = await ctx.plugin(client)
    const detail = services.tabs[1] as { id: string; kind: string; patterns: string[]; canOpen: (a: string) => boolean; title: (a: string) => string; multiple?: unknown; guide?: unknown; priority?: unknown }
    expect(detail).toMatchObject({ id: 'dsh-acp-resume/chat', kind: 'acp-resume.chat', patterns: [CHAT_ADDRESS_PATTERN] })
    expect(CHAT_ADDRESS_PATTERN).toBe('dsh-resource://acp-resume-chat/**')
    expect(detail.multiple).toBeUndefined()
    expect(detail.guide).toBeUndefined()
    expect(detail.canOpen(chatAddress(`chat-${UUID_A}`))).toBe(true)
    expect(detail.canOpen('dsh-resource://file/session/x/a.txt')).toBe(false)
    expect(detail.canOpen('dsh-resource://acp-resume-chat/')).toBe(false)
    expect(detail.title(chatAddress(`chat-${UUID_A}`))).toBe('chat-a1b2c3d4')
    // Both detail registrations hand out one source per chat, shared by body and title.
    const bodyFace = services.bodies[1]?.options.inject() as ChatDetailInjected
    const titleFace = services.bodies[2]?.options.inject() as ChatDetailInjected
    expect(bodyFace.sourceFor('chat-x')).toBe(titleFace.sourceFor('chat-x'))
    expect(bodyFace.sourceFor('chat-x')).not.toBe(bodyFace.sourceFor('chat-y'))
    await fiber.dispose()
    expect(services.tabs).toHaveLength(0)
  })

  it('without a connection service registers nothing and warns once; a later connection brings the panel in', async () => {
    const ctx = new Context()
    const services = stubServices()
    ctx.provide('slots', services.slots)
    ctx.provide('sidebarRightTabs', services.sidebarRightTabs)
    ctx.provide('locale', services.locale)
    provideRemote(ctx)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const fiber = await ctx.plugin(client)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0]?.[0])).toMatch(/no connection service/)
    expect(services.tabs).toHaveLength(0)
    expect(services.bodies).toHaveLength(0)

    ctx.provide('connection', { rpc: mockRpc() })
    await vi.waitFor(() => { expect(services.tabs).toHaveLength(3) })
    expect(services.bodies).toHaveLength(8) // 3 sidebar + 2 direct-chat (D89) + plugins.bundle.config (1.3.2) + sidebar.panellist + main (D65-A)
    expect(warn).toHaveBeenCalledTimes(1)
    await fiber.dispose()
    expect(services.tabs).toHaveLength(0)
  })

  it('aborts a pending live subscription cleanly when $mount hangs, and unmounts late $mount after early dispose', async () => {
    const mountGate = Promise.withResolvers<() => void>()
    const unmount = vi.fn()
    const ctx = new Context()
    const services = stubServices()
    ctx.provide('slots', services.slots)
    ctx.provide('sidebarRightTabs', services.sidebarRightTabs)
    ctx.provide('locale', services.locale)
    ctx.provide('connection', { rpc: mockRpc() })
    provideRemote(ctx, { $mount: () => mountGate.promise })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const fiber = await ctx.plugin(client)
    const detail = services.bodies[1]!.options.inject(TEST_SESSION) as ChatDetailInjected
    const views: unknown[] = []
    const stop = detail.followTurn!('chat-hang', NOW, view => { views.push(view) })
    // Unsubscribing while $mount is hung must exit via abort without emitting an error or warning.
    stop()
    // Disposing before $mount resolves must run the late unmount disposer and not throw INACTIVE_EFFECT.
    await fiber.dispose()
    mountGate.resolve(unmount)
    await vi.waitFor(() => { expect(unmount).toHaveBeenCalledTimes(1) })
    expect(views).toEqual([])
    expect(warn).not.toHaveBeenCalled()
  })
})

describe('ChatsPanel card click (D18)', () => {
  it('opens the detail tab at the chat address when the card is clicked anywhere', () => {
    const info = tabInfo()
    render(<ChatsPanel {...props(ready([chat({ title: '记住暗号P' })]), { useTabInfo: info.hook })} />)
    fireEvent.click(screen.getByText('记住暗号P'))
    expect(info.openResource).toHaveBeenCalledTimes(1)
    expect(info.openResource).toHaveBeenCalledWith(`dsh-resource://acp-resume-chat/chat-${UUID_A}`)
  })

  it('opens once from the name button (the keyboard way in), with an accessible name', () => {
    const info = tabInfo()
    render(<ChatsPanel {...props(ready([chat()]), { useTabInfo: info.hook })} />)
    fireEvent.click(screen.getByRole('button', { name: '查看 chat-a1b2c3d4 详情' }))
    expect(info.openResource).toHaveBeenCalledTimes(1)
  })

  it('release and delete do not open the detail tab, but still act', async () => {
    const info = tabInfo()
    const p = props(ready([chat()]), { useTabInfo: info.hook })
    render(<ChatsPanel {...p} />)
    fireEvent.click(screen.getByRole('button', { name: '更多操作' }))
    await act(async () => {
      fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: '释放进程' }))
    })
    expect(p.close).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', { name: '更多操作' }))
    fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: '删除记录…' }))
    expect(screen.getByRole('dialog')).toBeTruthy()
    expect(info.openResource).not.toHaveBeenCalled()
  })

  it('opens the right chat when several cards exist', () => {
    const info = tabInfo()
    render(<ChatsPanel {...props(ready([chat(), chat({ chatId: `chat-${UUID_B}`, title: '第二个' })]), { useTabInfo: info.hook })} />)
    fireEvent.click(screen.getByText('第二个'))
    expect(info.openResource).toHaveBeenCalledWith(`dsh-resource://acp-resume-chat/chat-${UUID_B}`)
  })
})

describe('chat address', () => {
  it('round-trips ids, including ones that need escaping', () => {
    for (const id of [`chat-${UUID_A}`, 'chat-a/b?c#d', 'chat-空格 x']) {
      expect(parseChatAddress(chatAddress(id))).toBe(id)
    }
    expect(chatAddress('chat-x')).toBe('dsh-resource://acp-resume-chat/chat-x')
  })

  it('rejects other schemes, empty ids, nested paths, and bad escapes', () => {
    for (const address of [
      'dsh-resource://file/session/s/x', 'dsh-resource://acp-resume-chat/', 'dsh-resource://acp-resume-chat/a/b',
      'dsh-resource://acp-resume-chat/a?x=1', 'dsh-resource://acp-resume-chat/%E0%A4%A', 'sidebar://acp-resume.chats', '',
    ]) {
      expect(parseChatAddress(address)).toBeUndefined()
    }
  })
})

const turn = (seq: number, overrides: Partial<TurnItem> = {}): TurnItem => ({
  seq, kind: 'turn', startedAt: NOW - 10 * 60_000, at: NOW - 9 * 60_000,
  message: `问题${seq}`, output: `回答${seq}`, messageMore: false, outputMore: false,
  stopReason: 'completed', freshSession: false, ...overrides,
})

const lostEvent = (seq: number): EventItem => ({ seq, kind: 'event', event: 'session-lost', at: NOW - 5 * 60_000 })

function detailSnapshot(overrides: Partial<DetailSnapshot> = {}): DetailSnapshot {
  const entries = overrides.entries ?? []
  return { status: 'ready', chat: chat({ label: '审阅', title: '记住暗号P', turnCount: 2 }), entries, total: entries.length, fetchedAt: NOW, ...overrides }
}

function fakeSource(snapshot: DetailSnapshot, full: (seq: number) => Promise<FullEntry> = async seq => ({ seq, kind: 'turn', message: `完整问题${seq}`, output: `完整回答${seq}` })) {
  return {
    getSnapshot: () => snapshot,
    subscribe: () => () => {},
    refresh: vi.fn(async () => {}),
    loadMore: vi.fn(async () => {}),
    loadEntry: vi.fn(full),
  } satisfies DetailSource
}

function detailProps(source: DetailSource, overrides: Partial<ChatDetailProps> = {}, info = tabInfo(chatAddress(`chat-${UUID_A}`))) {
  const injected: ChatDetailProps = {
    features: defaultFeatureStore, useTabInfo: info.hook, sourceFor: () => source, close: vi.fn(async () => {}), purge: vi.fn(async () => ({})), t, ...overrides,
  }
  return { injected, info }
}

describe('ChatDetail (D18, D30 density)', () => {
  /** Open the header's "⋯" menu and pick an item. */
  const pick = (label: string): void => {
    fireEvent.click(screen.getByRole('button', { name: '更多操作' }))
    fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: label }))
  }
  const head = (container: HTMLElement, seq: number): HTMLElement => container.querySelector(`[data-seq="${seq}"] [data-turn-head]`) as HTMLElement

  it('uses the same five-state dot as the panel: a running entry is ongoing, attention outranks liveness', () => {
    const state = (snapshot: DetailSnapshot): string | null | undefined => {
      const { container, unmount } = render(<ChatDetail {...detailProps(fakeSource(snapshot)).injected} />)
      const value = container.querySelector('[data-dot]')?.getAttribute('data-dot')
      unmount()
      return value
    }
    expect(state(detailSnapshot({ entries: [{ kind: 'running', message: 'm', startedAt: NOW - 1_000 }] }))).toBe('ongoing')
    expect(state(detailSnapshot({ chat: chat({ active: false, attention: 'error' }) }))).toBe('error')
    expect(state(detailSnapshot({ chat: chat({ attention: 'warning' }) }))).toBe('warning')
    expect(state(detailSnapshot({ chat: chat({ active: false }) }))).toBe('released')
  })

  it('shows one identity line and one meta line; ids, cwd, and state move into the name\'s hover text; no refresh button', () => {
    const { injected } = detailProps(fakeSource(detailSnapshot({ entries: [turn(1)] })))
    const { container } = render(<ChatDetail {...injected} />)
    const heading = screen.getByRole('heading', { level: 2 })
    expect(heading.textContent).toBe('审阅')
    expect(heading.getAttribute('title')).toBe(`chat-${UUID_A}\nowner test-ses\ncwd /tmp\n远端 4fb07582-1111-4111-8111-111111111111\n活跃`)
    expect([...container.querySelectorAll('[data-meta] [data-meta-item]')].map(n => n.textContent)).toEqual(['2 轮', formatTurnTime(t, { at: chat().lastActive }, NOW), 'tmp'])
    expect(container.querySelectorAll('[data-meta] [data-meta-sep]')).toHaveLength(2)
    // Gone from the body: cwd, remote id, first-turn line, the section's turn count, the refresh button, and legacy "轮次记录" heading (1.3.1).
    expect(container.textContent).not.toMatch(/cwd|远端|首轮/)
    expect(screen.queryByRole('button', { name: '刷新会话' })).toBeNull()
    expect(screen.queryByRole('heading', { level: 3, name: zh.turnsHeading })).toBeNull()
  })

  it('names the chat like the list (label, then title, then short id) and names the backend only with several', () => {
    const name = (row: PanelChat): string => {
      const { unmount } = render(<ChatDetail {...detailProps(fakeSource(detailSnapshot({ chat: row }))).injected} />)
      const text = screen.getByRole('heading', { level: 2 }).textContent ?? ''
      unmount()
      return text
    }
    expect(name(chat({ title: '首轮问题' }))).toBe('首轮问题')
    expect(name(chat())).toBe('chat-a1b2c3d4')
    const { container } = render(<ChatDetail {...detailProps(fakeSource(detailSnapshot({ chat: chat({ turnCount: 4, backend: 'review', backendDisplay: 'review', backendCount: 2 }) }))).injected} />)
    expect([...container.querySelectorAll('[data-meta] [data-meta-item]')].map(n => n.textContent)).toEqual(['review', '4 轮', formatTurnTime(t, { at: chat().lastActive }, NOW), 'tmp'])
    expect(container.querySelectorAll('[data-meta] [data-meta-sep]')).toHaveLength(3)
  })

  it('shows the newest settled turn as the focal expanded card below a collapsed top earlier-history bar (1.3.1)', () => {
    const entries = [turn(1), lostEvent(2), turn(3, { stopReason: 'aborted', freshSession: true, message: '再问一次', output: '' })]
    const { injected } = detailProps(fakeSource(detailSnapshot({ entries })))
    const { container } = render(<ChatDetail {...injected} />)
    // Top earlier history is collapsed by default; focal turn #3 sits below it expanded in-place.
    const earlier = container.querySelector('[data-earlier]') as HTMLElement
    const row3 = container.querySelector('[data-focal-turn][data-seq="3"]') as HTMLElement
    expect(earlier).not.toBeNull()
    expect(row3).not.toBeNull()
    expect(earlier.compareDocumentPosition(row3) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(within(row3).getByText('已取消').closest('[data-tag]')?.getAttribute('data-tone')).toBe('neutral')
    expect(within(row3).getByText('新会话').closest('[data-tag]')?.getAttribute('data-tone')).toBe('info')
    expect(within(row3).getByText(formatTurnTime(t, turn(3), NOW))).toBeTruthy()
    expect(row3.querySelector('[data-full="output"]')?.textContent).toBe('(无回答文本)')
    expect(within(row3).getByText('#3')).toBeTruthy()
    // D79 / D84: focal turn flows directly on `bg-base` without a PanelCard shell or 3px left rail.
    expect(row3.querySelector('[data-panel-card]')).toBeNull()
    expect(row3.querySelector('[data-rail]')).toBeNull()
    expect((row3.querySelector('[data-focal-body]') as HTMLElement).style.background).toBe('transparent')
    const header = container.querySelector('header') as HTMLElement
    const scrollBody = container.querySelector('[data-detail-scroll]') as HTMLElement
    expect(header.style.position).not.toBe('sticky')
    expect(scrollBody.contains(header)).toBe(false)
    expect(scrollBody.contains(row3)).toBe(true)

    // Expanding top earlier history reveals #2 (event) and slim collapsed #1.
    fireEvent.click(within(earlier).getByRole('button', { name: /更早的 2 条记录/ }))
    expect([...earlier.querySelectorAll('li')].map(li => li.getAttribute('data-seq'))).toEqual(['2', '1'])
    const row1 = container.querySelector('li[data-seq="1"]') as HTMLElement
    expect(row1.querySelector('[data-tag]')).toBeNull()
    expect(row1.querySelector('[data-prompt-brief]')).toBeNull()
    expect(row1.querySelector('[data-question]')?.textContent).toBe('↗ 问题1')
    expect(row1.querySelector('[data-answer]')?.textContent).toBe('回答1')
    const event = container.querySelector('[data-event="session-lost"]') as HTMLElement
    expect(event.querySelector('[data-tag]')).toBeNull()
    expect(event.textContent).toBe('远端会话已丢失,已新开会话' + formatTurnTime(t, lostEvent(2), NOW))
    expect(event.querySelector('[data-panel-card]')).toBeNull()
    expect(event.querySelector('[data-rail]')).toBeNull()
    expect(event.querySelector('[data-dot="warning"]')).not.toBeNull()
  })

  it('puts a running entry on top with a spinner, its first two lines, and a live timer; the meta line switches to running', async () => {
    const running: RunningItem = { kind: 'running', startedAt: NOW - 80_000, message: `第一行\n第二行\n${'长文本'.repeat(80)}` }
    const source = fakeSource(detailSnapshot({ entries: [running, turn(1)] }))
    const { container } = render(<ChatDetail {...detailProps(source).injected} />)
    const top = container.querySelector('[data-live-section]') as HTMLElement
    expect(top.closest('ul')).toBeNull()
    expect(top.querySelector('[data-rail]')).toBeNull()
    expect((top.querySelector('[data-live-body]') as HTMLElement).style.borderLeft).toBe('')
    expect(top.hasAttribute('data-running')).toBe(true)
    expect(top.querySelector('[data-dot]')?.getAttribute('data-dot')).toBe('ongoing')
    expect(top.querySelector('[data-running-preview]')?.textContent).toBe('第一行\n第二行…')
    expect(within(top).getByText('已运行 1分20秒')).toBeTruthy()
    expect([...container.querySelectorAll('[data-meta] [data-meta-item]')].map(n => n.textContent)).toEqual(['进行中 1分20秒', 'tmp'])
    expect(container.querySelectorAll('[data-meta] [data-meta-sep]')).toHaveLength(1)
    await act(async () => { fireEvent.click(within(top).getByRole('button', { name: zh.liveShowPrompt })) })
    expect(top.querySelector('[data-running-full]')?.textContent).toBe(running.message)
    expect(source.loadEntry).not.toHaveBeenCalled()
  })

  it('ticks the running time each second, and runs no timer without a turn in flight', () => {
    vi.useFakeTimers({ now: NOW })
    const running: RunningItem = { kind: 'running', startedAt: NOW - 80_000, message: 'm' }
    const { container, unmount } = render(<ChatDetail {...detailProps(fakeSource(detailSnapshot({ entries: [running] }))).injected} />)
    act(() => { vi.advanceTimersByTime(3_000) })
    expect([...container.querySelectorAll('[data-meta] [data-meta-item]')].map(n => n.textContent)).toEqual(['进行中 1分23秒', 'tmp'])
    unmount()
    render(<ChatDetail {...detailProps(fakeSource(detailSnapshot({ entries: [turn(1)] }))).injected} />)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('shows a reconnect failure with the unsent message', () => {
    const failed: EventItem = { seq: 1, kind: 'event', event: 'reconnect-failed', at: NOW - 60_000 * 2, message: '继续', error: 'process exited' }
    const { container } = render(<ChatDetail {...detailProps(fakeSource(detailSnapshot({ entries: [failed] }))).injected} />)
    const eventEl = container.querySelector('[data-event="reconnect-failed"]') as HTMLElement
    expect(eventEl.querySelector('[data-event-sep][data-shimmer-decoration]')).not.toBeNull()
    expect(eventEl.textContent).toBe('重连失败:process exited未能发送:继续' + formatTurnTime(t, failed, NOW))
  })

  it('shows one grey line for an empty log, and none while loading', () => {
    const { unmount } = render(<ChatDetail {...detailProps(fakeSource(detailSnapshot())).injected} />)
    expect(screen.getByText('暂无轮次记录')).toBeTruthy()
    unmount()
    render(<ChatDetail {...detailProps(fakeSource({ status: 'loading', entries: [], total: 0 })).injected} />)
    expect(screen.queryByText('暂无轮次记录')).toBeNull()
    expect(screen.getByText('正在读取…')).toBeTruthy()
  })

  it('renders slim 1-line prompt & answer previews on collapsed history cards with no nested PromptBrief or full-hint (1.3.1)', () => {
    const long = turn(1, { message: '问一\n\n问二\n问三', output: '答一\n答二\n答三\n答四' })
    const fits = turn(2, { message: '问一\n问二', output: '答一\n答二\n答三' })
    const { container } = render(<ChatDetail {...detailProps(fakeSource(detailSnapshot({ entries: [long, fits] }))).injected} />)
    fireEvent.click(within(container.querySelector('[data-earlier]') as HTMLElement).getByRole('button', { name: /更早的 1 条记录/ }))
    const row1 = container.querySelector('li[data-seq="1"]') as HTMLElement
    expect(row1.querySelector('[data-prompt-brief]')).toBeNull()
    expect(row1.querySelector('[data-question]')?.textContent).toBe('↗ 问一…')
    expect(row1.querySelector('[data-answer]')?.textContent).toBe('答一…')
    expect(row1.querySelector('[data-full-hint]')).toBeNull()
  })

  it('uses the shared times and hover titles for today, yesterday, earlier dates and a subsecond turn', () => {
    const now = new Date(2026, 10, 26, 17).getTime()
    for (const at of [now, now - 86400000, new Date(2026, 9, 1).getTime(), new Date(2025, 1, 1).getTime()]) {
      const row = turn(1, { at, startedAt: at - 300 })
      const view = render(<ChatDetail {...detailProps(fakeSource(detailSnapshot({ fetchedAt: now, entries: [row] }))).injected} />)
      expect(screen.getByText(formatTurnTime(t, row, now)).getAttribute('title')).toBe(formatTurnTimeTitle(t, row, now))
      view.unmount()
    }
  })

  it('cleans previews and renders focal expanded body with the official HTML omission flag', () => {
    const row = turn(1, { message: '**任务**', output: '检查 <i>结果</i>' })
    const { container } = render(<ChatDetail {...detailProps(fakeSource(detailSnapshot({ entries: [row] }))).injected} />)
    expect(container.querySelector('[data-question]')?.textContent).toBe('任务')
    const body = container.querySelector('[data-full="output"] [data-md="body"]')!
    expect(body.getAttribute('data-omit-html')).toBe('true')
    expect(body.textContent).toBe('检查 结果')
    expect(body.querySelector('i')).toBeNull()
  })

  it('marks turn status with leading StateDot and tags without 3px left rails (D84)', () => {
    const entries = [
      turn(1),
      turn(2, { stopReason: 'error' }),
      turn(3, { stopReason: 'aborted' }),
      turn(4, { stopReason: 'max-tokens' }),
      turn(5, { freshSession: true }),
    ]
    const { container } = render(<ChatDetail {...detailProps(fakeSource(detailSnapshot({ entries }))).injected} />)
    fireEvent.click(screen.getByRole('button', { name: /更早的 4 条记录/ }))
    expect(container.querySelector('[data-rail]')).toBeNull()
    const dotOf = (seq: number): string | null =>
      container.querySelector(`[data-seq="${seq}"] [data-turn-head] [data-dot]`)?.getAttribute('data-dot') ?? null
    expect(dotOf(1)).toBe('done')
    expect(dotOf(2)).toBe('error')
    expect(dotOf(3)).toBe('warning')
    expect(dotOf(4)).toBe('warning')
    expect(dotOf(5)).toBe('done')
  })

  it('ends the meta line with the cwd\'s last segment only', () => {
    expect(cwdName('/Users/me/Developer/dsh-acp-resume')).toBe('dsh-acp-resume')
    expect(cwdName('C:\\work\\repo\\')).toBe('repo')
    expect(cwdName('/')).toBe('/')
    const { container } = render(<ChatDetail {...detailProps(fakeSource(detailSnapshot({ chat: chat({ cwd: '/Users/me/Developer/dsh-acp-resume', turnCount: 12 }) }))).injected} />)
    expect([...container.querySelectorAll('[data-meta] [data-meta-item]')].map(n => n.textContent)).toEqual(['12 轮', formatTurnTime(t, { at: chat().lastActive }, NOW), 'dsh-acp-resume'])
    expect(screen.getByRole('heading', { level: 2 }).getAttribute('title')).toContain('cwd /Users/me/Developer/dsh-acp-resume')
  })

  it('omits legacy full-hint lines on slim collapsed history cards (1.3.1)', () => {
    const entries = [turn(1, { message: '一\n二\n三', messageMore: true }), turn(2, { message: '就一行', output: '也一行' })]
    const { container } = render(<ChatDetail {...detailProps(fakeSource(detailSnapshot({ entries }))).injected} />)
    fireEvent.click(within(container.querySelector('[data-earlier]') as HTMLElement).getByRole('button', { name: /更早的 1 条记录/ }))
    expect(container.querySelector('[data-seq="1"] [data-full-hint]')).toBeNull()
    expect(container.querySelector('[data-seq="2"] [data-full-hint]')).toBeNull()
  })

  it('toggles a history turn from its header (click or Enter) with unified body and no bottom collapse button (1.3.1)', async () => {
    const { container } = render(<ChatDetail {...detailProps(fakeSource(detailSnapshot({ entries: [turn(1, { messageMore: true }), turn(2)] }))).injected} />)
    fireEvent.click(within(container.querySelector('[data-earlier]') as HTMLElement).getByRole('button', { name: /更早的 1 条记录/ }))
    const row = head(container, 1)
    expect(row.getAttribute('role')).toBe('button')
    expect(row.getAttribute('tabindex')).toBe('0')
    expect(row.getAttribute('aria-expanded')).toBe('false')
    await act(async () => { fireEvent.click(row) })
    expect(row.getAttribute('aria-expanded')).toBe('true')
    const reply = container.querySelector('li[data-seq="1"] [data-full="output"]') as HTMLElement
    fireEvent.mouseDown(reply)
    fireEvent.click(reply)
    expect(row.getAttribute('aria-expanded')).toBe('true')
    // No bottom collapse button; header click collapses the turn cleanly.
    expect(screen.queryByRole('button', { name: '收起第 1 条' })).toBeNull()
    await act(async () => { fireEvent.click(row) })
    expect(row.getAttribute('aria-expanded')).toBe('false')
    await act(async () => { fireEvent.keyDown(row, { key: 'Enter' }) })
    expect(row.getAttribute('aria-expanded')).toBe('true')
  })

  it('keeps at most one history turn open inside EarlierHistory: opening another closes the first', async () => {
    const { container } = render(<ChatDetail {...detailProps(fakeSource(detailSnapshot({ entries: [turn(1), turn(2), turn(3)] }))).injected} />)
    fireEvent.click(within(container.querySelector('[data-earlier]') as HTMLElement).getByRole('button', { name: /更早的 2 条记录/ }))
    await act(async () => { fireEvent.click(head(container, 1)) })
    expect(container.querySelectorAll('li[data-open]')).toHaveLength(1)
    await act(async () => { fireEvent.click(head(container, 2)) })
    expect([...container.querySelectorAll('li[data-open]')].map(li => li.getAttribute('data-seq'))).toEqual(['2'])
  })

  it('fetches the full text once when a history turn is cut, and never when it is complete', async () => {
    const source = fakeSource(detailSnapshot({ entries: [turn(1, { message: '问…', output: '答…', messageMore: true, outputMore: true }), turn(2), turn(3)] }))
    const { container } = render(<ChatDetail {...detailProps(source).injected} />)
    expect(source.loadEntry).not.toHaveBeenCalled()
    fireEvent.click(within(container.querySelector('[data-earlier]') as HTMLElement).getByRole('button', { name: /更早的 2 条记录/ }))
    await act(async () => { fireEvent.click(head(container, 1)) })
    expect(source.loadEntry).toHaveBeenCalledWith(1)
    const li1 = container.querySelector('li[data-seq="1"]') as HTMLElement
    expect(li1.querySelector('[data-full="output"]')?.textContent).toBe('完整回答1')
    // PromptBrief starts collapsed in expanded turn; expand it to verify full fetched message.
    fireEvent.click(within(li1).getByRole('button', { name: zh.liveShowPrompt }))
    expect(li1.querySelector('[data-full="message"]')?.textContent).toBe('完整问题1')
    await act(async () => { fireEvent.click(head(container, 1)) })
    await act(async () => { fireEvent.click(head(container, 1)) })
    expect(source.loadEntry).toHaveBeenCalledTimes(1)
    await act(async () => { fireEvent.click(head(container, 2)) })
    expect(source.loadEntry).toHaveBeenCalledTimes(1)
    expect(container.querySelector('li[data-seq="2"] [data-full="output"]')?.textContent).toBe('回答2')
  })

  it('hides the diagnostic behind its own toggle, and tags an error turn', async () => {
    const { container } = render(<ChatDetail {...detailProps(fakeSource(detailSnapshot({ entries: [turn(2, { stopReason: 'error', diagnostic: 'stage: prompt' })] }))).injected} />)
    expect(within(container.querySelector('[data-seq="2"]') as HTMLElement).getByText('出错').closest('[data-tag]')?.getAttribute('data-tone')).toBe('danger')
    expect(container.querySelector('[data-diagnostic]')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '查看诊断' }))
    expect(container.querySelector('[data-diagnostic]')?.textContent).toBe('stage: prompt')
    fireEvent.click(screen.getByRole('button', { name: '隐藏诊断' }))
    expect(container.querySelector('[data-diagnostic]')).toBeNull()
  })

  it('renders a quota-exhausted turn with warning tag, orange rail, zh/en copy, and counts it as warning rather than error (D50)', () => {
    const now = new Date(2026, 10, 26, 12).getTime()
    const day = 86400000
    const entries = [
      turn(1, { stopReason: 'error', failureKind: 'quota', at: now - 2 * day }),
      turn(2, { stopReason: 'error', at: now - day }),
      turn(3, { at: now - 30_000 }),
      turn(4, { at: now - 20_000 }),
      turn(5, { stopReason: 'error', failureKind: 'quota', at: now - 10_000 }),
    ]
    const view = render(<ChatDetail {...detailProps(fakeSource(detailSnapshot({ entries, fetchedAt: now }))).injected} />)

    // Recent quota turn (#5): warning tone tag + warning dot (not danger/red, zero 3px rail).
    const recentQuota = view.container.querySelector('[data-seq="5"]') as HTMLElement
    const zhTag = within(recentQuota.querySelector('[data-turn-head]') as HTMLElement).getByText(zh.stopQuota).closest('[data-tag]') as HTMLElement
    expect(zhTag.textContent).toBe('额度耗尽')
    expect(zhTag.getAttribute('data-tone')).toBe('warning')
    expect(recentQuota.querySelector('[data-rail]')).toBeNull()
    expect(recentQuota.querySelector('[data-turn-head] [data-dot]')?.getAttribute('data-dot')).toBe('warning')

    // Folded earlier history (#1 quota + #2 generic error): 1 failed, 1 need attention (quota counted under warning, not error).
    const earlier = within(view.container.querySelector('[data-earlier]') as HTMLElement)
    expect(earlier.getByText('1 出错')).toBeTruthy()
    expect(earlier.getByText('1 需留意')).toBeTruthy()

    // English copy check.
    view.rerender(<ChatDetail {...detailProps(fakeSource(detailSnapshot({ entries, fetchedAt: now })), { t: translator(en) }).injected} />)
    const enQuota = view.container.querySelector('[data-seq="5"]') as HTMLElement
    const enTag = within(enQuota.querySelector('[data-turn-head]') as HTMLElement).getByText(en.stopQuota).closest('[data-tag]') as HTMLElement
    expect(enTag.textContent).toBe('quota used up')
    expect(enTag.getAttribute('data-tone')).toBe('warning')
    expect(enQuota.querySelector('[data-turn-head] [data-dot]')?.getAttribute('data-dot')).toBe('warning')
    const enEarlier = within(view.container.querySelector('[data-earlier]') as HTMLElement)
    expect(enEarlier.getByText('1 failed')).toBeTruthy()
    expect(enEarlier.getByText('1 need attention')).toBeTruthy()
  })

  it('renders an upstream-unavailable turn with warning tag, warning dot, zh/en copy, and counts it as warning rather than error (D50)', () => {
    const now = new Date(2026, 10, 30, 12).getTime()
    const day = 86400000
    const entries = [
      turn(1, { stopReason: 'error', failureKind: 'upstream-unavailable', at: now - 2 * day }),
      turn(2, { stopReason: 'error', at: now - day }),
      turn(3, { at: now - 30_000 }),
      turn(4, { at: now - 20_000 }),
      turn(5, { stopReason: 'error', failureKind: 'upstream-unavailable', at: now - 10_000 }),
    ]
    const view = render(<ChatDetail {...detailProps(fakeSource(detailSnapshot({ entries, fetchedAt: now }))).injected} />)

    const recent = view.container.querySelector('[data-seq="5"]') as HTMLElement
    const zhTag = within(recent.querySelector('[data-turn-head]') as HTMLElement).getByText(zh.stopUpstream).closest('[data-tag]') as HTMLElement
    expect(zhTag.textContent).toBe('上游暂不可用')
    expect(zhTag.getAttribute('data-tone')).toBe('warning')
    expect(recent.querySelector('[data-rail]')).toBeNull()
    expect(recent.querySelector('[data-turn-head] [data-dot]')?.getAttribute('data-dot')).toBe('warning')

    const earlier = within(view.container.querySelector('[data-earlier]') as HTMLElement)
    expect(earlier.getByText('1 出错')).toBeTruthy()
    expect(earlier.getByText('1 需留意')).toBeTruthy()

    view.rerender(<ChatDetail {...detailProps(fakeSource(detailSnapshot({ entries, fetchedAt: now })), { t: translator(en) }).injected} />)
    const enRecent = view.container.querySelector('[data-seq="5"]') as HTMLElement
    const enTag = within(enRecent.querySelector('[data-turn-head]') as HTMLElement).getByText(en.stopUpstream).closest('[data-tag]') as HTMLElement
    expect(enTag.textContent).toBe('upstream unavailable')
    expect(enTag.getAttribute('data-tone')).toBe('warning')
    expect(enRecent.querySelector('[data-turn-head] [data-dot]')?.getAttribute('data-dot')).toBe('warning')
    expect(Object.keys(en).sort()).toEqual(Object.keys(zh).sort())
  })

  it('shows the failure when the full text cannot be read, keeping the preview', async () => {
    const source = fakeSource(detailSnapshot({ entries: [turn(1, { message: '问…', messageMore: true })] }), async () => { throw new Error('acp-resume/unknown-turn: trimmed') })
    const { container } = render(<ChatDetail {...detailProps(source).injected} />)
    expect((await screen.findByRole('alert')).textContent).toBe('读取全文失败:acp-resume/unknown-turn: trimmed')
    fireEvent.click(screen.getByRole('button', { name: zh.liveShowPrompt }))
    expect(container.querySelector('[data-full="message"]')?.textContent).toBe('问…')
  })

  it('folds all earlier entries above the focal latest turn with day headers, error/event counts, and paging (1.3.1)', () => {
    const now = new Date(2026, 10, 26, 12).getTime()
    const day = 86400000
    const rows = [lostEvent(1), turn(2, { stopReason: 'error' }), turn(3), turn(4), turn(5)]
      .map((item, i) => ({ ...item, at: now - (i === 0 ? 2 : i === 1 ? 1 : 0) * day }))
    const view = render(<ChatDetail {...detailProps(fakeSource(detailSnapshot({ entries: rows.slice(1), fetchedAt: now }))).injected} />)
    // Focal turn #5 sits expanded below the collapsed top "更早的 3 条记录" bar.
    expect(view.container.querySelector('[data-focal-turn][data-seq="5"]')).not.toBeNull()
    expect(view.container.querySelectorAll('li[data-seq]')).toHaveLength(0)
    expect(view.container.querySelector('[data-earlier]')?.textContent).toContain('更早的 3 条记录')

    const source = fakeSource(detailSnapshot({ entries: rows, total: 8, fetchedAt: now }))
    view.rerender(<ChatDetail {...detailProps(source).injected} />)
    const earlier = within(view.container.querySelector('[data-earlier]') as HTMLElement)
    expect(earlier.getByText('1 出错')).toBeTruthy()
    expect(earlier.getByText('1 事件')).toBeTruthy()
    expect(earlier.getByText('+3 条未加载')).toBeTruthy()
    expect(earlier.getByText('11-24 12:00 – 12:00')).toBeTruthy()
    expect(screen.queryByText('加载更早的记录')).toBeNull()
    fireEvent.click(earlier.getByRole('button', { name: /更早的 4 条记录/ }))
    expect(earlier.getAllByRole('heading').map(el => el.textContent)).toEqual(['今天', '昨天', '11-24'])
    fireEvent.click(earlier.getByText('加载更早的记录'))
    expect(source.loadMore).toHaveBeenCalledTimes(1)
  })

  it('offers older entries when the log holds more than is shown', () => {
    const source = fakeSource(detailSnapshot({ entries: [turn(5), turn(6)], total: 6 }))
    const { container } = render(<ChatDetail {...detailProps(source).injected} />)
    fireEvent.click(within(container.querySelector('[data-earlier]') as HTMLElement).getByRole('button', { name: /更早的 1 条记录/ }))
    expect(screen.getByText('显示最近 2 / 共 6 条')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '加载更早的记录' }))
    expect(source.loadMore).toHaveBeenCalledTimes(1)
  })

  it('shows no load-more when everything is shown', () => {
    render(<ChatDetail {...detailProps(fakeSource(detailSnapshot({ entries: [turn(1)], total: 1 }))).injected} />)
    expect(screen.queryByRole('button', { name: '加载更早的记录' })).toBeNull()
  })

  it('shows a load error above the kept data', () => {
    render(<ChatDetail {...detailProps(fakeSource(detailSnapshot({ status: 'error', error: 'HTTP 502', entries: [turn(1)] }))).injected} />)
    expect(screen.getByRole('alert').textContent).toBe('读取失败:HTTP 502')
    expect(screen.getByText('问题1')).toBeTruthy()
  })

  it('offers release, a separator, and delete in the ⋯ menu; release acts at once while idle and is disabled once released', async () => {
    const source = fakeSource(detailSnapshot())
    const { injected } = detailProps(source)
    const { unmount } = render(<ChatDetail {...injected} />)
    fireEvent.click(screen.getByRole('button', { name: '更多操作' }))
    const menu = screen.getByRole('menu')
    expect([...menu.children].map(el => el.hasAttribute('data-separator') ? '—' : el.textContent)).toEqual(['释放进程', '—', '删除记录…'])
    expect(within(menu).getByRole('menuitem', { name: '删除记录…' }).hasAttribute('data-danger')).toBe(true)
    await act(async () => { fireEvent.click(within(menu).getByRole('menuitem', { name: '释放进程' })) })
    expect(injected.close).toHaveBeenCalledWith(`chat-${UUID_A}`)
    expect(source.refresh).toHaveBeenCalled()
    expect(screen.queryByRole('menu')).toBeNull()
    unmount()
    render(<ChatDetail {...detailProps(fakeSource(detailSnapshot({ chat: chat({ active: false }) }))).injected} />)
    fireEvent.click(screen.getByRole('button', { name: '更多操作' }))
    expect((screen.getByRole('menuitem', { name: '释放进程' }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('asks before stopping while a turn is in flight via ⋯ menu; confirm stops without closing the tab', async () => {
    const { injected, info } = detailProps(fakeSource(detailSnapshot({ entries: [{ kind: 'running', message: '长任务', startedAt: NOW - 5_000 }] })))
    render(<ChatDetail {...injected} />)
    pick('停止本轮')
    const dialog = screen.getByRole('dialog', { name: '停止 chat-a1b2c3d4 的本轮任务?' })
    expect(within(dialog).getByText('将中止正在运行的本轮任务并释放进程(历史记录保留,后续仍可重连)。')).toBeTruthy()
    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }))
    expect(injected.close).not.toHaveBeenCalled()
    pick('停止本轮')
    await act(async () => { fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '停止本轮' })) })
    expect(injected.close).toHaveBeenCalledWith(`chat-${UUID_A}`)
    expect(injected.purge).not.toHaveBeenCalled()
    expect(info.closeTab).not.toHaveBeenCalled()
  })

  it('offers remote delete in the detail ⋯ menu only with the capability, and purges with remote=true then closes the tab (D54)', async () => {
    // Without the capability the item is hidden and the plain delete never passes the remote flag.
    const plain = detailProps(fakeSource(detailSnapshot()))
    render(<ChatDetail {...plain.injected} />)
    fireEvent.click(screen.getByRole('button', { name: '更多操作' }))
    expect(screen.queryByRole('menuitem', { name: '删除(含远端会话)' })).toBeNull()
    cleanup()

    const { injected, info } = detailProps(fakeSource(detailSnapshot({ chat: chat({ label: '审阅', remoteDelete: 'supported', backendDisplay: 'kiro-cli' }) })))
    render(<ChatDetail {...injected} />)
    pick('删除(含远端会话)')
    const dialog = screen.getByRole('dialog', { name: '删除会话及其在 kiro-cli 的远端记录?' })
    expect(within(dialog).getByText(/在 kiro-cli 中删除远端会话/)).toBeTruthy()
    await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: '删除(含远端会话)' })) })
    expect(injected.purge).toHaveBeenCalledWith(`chat-${UUID_A}`, true)
    expect(info.closeTab).toHaveBeenCalledTimes(1)
  })

  it('asks before deleting; cancel deletes nothing; confirming purges and closes the tab', async () => {
    const { injected, info } = detailProps(fakeSource(detailSnapshot()))
    render(<ChatDetail {...injected} />)
    pick('删除记录…')
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '取消' }))
    expect(injected.purge).not.toHaveBeenCalled()
    pick('删除记录…')
    await act(async () => { fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '删除' })) })
    expect(injected.purge).toHaveBeenCalledWith(`chat-${UUID_A}`)
    expect(info.closeTab).toHaveBeenCalledTimes(1)
  })

  it('a failed delete keeps the tab open and shows the failure', async () => {
    const { injected, info } = detailProps(fakeSource(detailSnapshot()), { purge: vi.fn(async () => { throw new Error('acp-resume/unknown-chat: x') }) })
    render(<ChatDetail {...injected} />)
    pick('删除记录…')
    await act(async () => { fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '删除' })) })
    expect(screen.getByRole('alert').textContent).toBe('操作失败:acp-resume/unknown-chat: x')
    expect(info.closeTab).not.toHaveBeenCalled()
  })

  it('a chat the host no longer knows shows a gone notice with a close-tab button', () => {
    const { injected, info } = detailProps(fakeSource({ status: 'gone', entries: [], total: 0, error: 'acp-resume/unknown-chat: x' }))
    render(<ChatDetail {...injected} />)
    expect(screen.getByText('该会话已删除')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '关闭页签' }))
    expect(info.closeTab).toHaveBeenCalledTimes(1)
  })

  it('two tabs of different chats keep separate sources and state', async () => {
    const a = fakeSource(detailSnapshot({ entries: [turn(1, { message: '甲…', messageMore: true })] }))
    const b = fakeSource(detailSnapshot({ chat: chat({ chatId: `chat-${UUID_B}`, label: '乙' }), entries: [turn(1, { message: '乙问' })] }))
    const first = detailProps(a, { sourceFor: id => (id === `chat-${UUID_A}` ? a : b) })
    const second = detailProps(b, { sourceFor: id => (id === `chat-${UUID_A}` ? a : b) }, tabInfo(chatAddress(`chat-${UUID_B}`)))
    render(<><ChatDetail {...first.injected} /><ChatDetail {...second.injected} /></>)
    expect(screen.getByText('乙')).toBeTruthy()
    await vi.waitFor(() => expect(a.loadEntry).toHaveBeenCalledTimes(1))
    expect(b.loadEntry).not.toHaveBeenCalled()
  })

  it('renders in English too', () => {
    const { injected } = detailProps(fakeSource(detailSnapshot({ entries: [turn(1, { message: 'a\nb', messageMore: true })] })), { t: translator(en) })
    const { container } = render(<ChatDetail {...injected} />)
    expect([...container.querySelectorAll('[data-meta] [data-meta-item]')].map(n => n.textContent)).toEqual(['2 turns', formatTurnTime(translator(en), { at: chat().lastActive }, NOW), 'tmp'])
    expect(within(container.querySelector('[data-seq="1"]') as HTMLElement).getByText(formatTurnTime(translator(en), turn(1), NOW))).toBeTruthy()
    expect(screen.getByRole('button', { name: 'More actions' })).toBeTruthy()
  })

  it('an address that names no chat shows a notice instead of throwing', () => {
    const { injected } = detailProps(fakeSource(detailSnapshot()), {}, tabInfo('dsh-resource://acp-resume-chat/'))
    render(<ChatDetail {...injected} />)
    expect(screen.getByRole('alert').textContent).toBe('该会话已删除')
  })

  it('splits the fixed header from an isolated scroll container, contains RunningWorkspace, and injects static code-banner and offscreen pause CSS (D49)', () => {
    const running: RunningItem = { kind: 'running', startedAt: NOW - 5_000, message: '执行任务' }
    const { container } = render(<ChatDetail {...detailProps(fakeSource(detailSnapshot({ entries: [running, turn(1)] }))).injected} />)
    const root = container.querySelector('section[data-chat-id]') as HTMLElement
    const header = container.querySelector('header') as HTMLElement
    const scrollBody = container.querySelector('[data-detail-scroll]') as HTMLElement
    const liveSection = container.querySelector('[data-live-section]') as HTMLElement
    const styleEl = document.head.querySelector(`style[${COMPACT_STYLE_ATTR}]`) as HTMLStyleElement

    expect(root.style.overflow).toBe('hidden')
    expect(header.style.position).not.toBe('sticky')
    expect(header.style.flex).toBe('0 0 auto')
    expect(scrollBody.contains(header)).toBe(false)
    expect(scrollBody.contains(styleEl)).toBe(false)
    expect(scrollBody.style.overflowY).toBe('auto')
    expect(scrollBody.style.isolation).toBe('isolate')
    expect(scrollBody.contains(liveSection)).toBe(true)
    expect(liveSection.style.contain).toBe('layout paint')
    expect(styleEl.textContent).toContain('.md-code-block > :has(> [data-code-block-banner]) { position: static; z-index: auto; }')
    expect(styleEl.textContent).toContain('[data-detail-offscreen]')
    expect(styleEl.textContent).toContain('animation-play-state: paused !important')
    expect(styleEl.textContent).not.toContain('[data-detail-offscreen] *')
  })

  it('pauses RunningWorkspace shimmer/animations and offscreen scroll updates via IntersectionObserver and tab visibility (D49)', () => {
    let observerCallback: IntersectionObserverCallback | undefined
    let observedRoot: Element | Document | null | undefined
    const observedTargets: Element[] = []
    const disconnect = vi.fn()
    class MockIntersectionObserver {
      constructor(cb: IntersectionObserverCallback, options?: IntersectionObserverInit) {
        observerCallback = cb
        observedRoot = options?.root
      }
      observe(el: Element) { observedTargets.push(el) }
      unobserve() {}
      disconnect() { disconnect() }
      takeRecords() { return [] }
      readonly root = null
      readonly rootMargin = ''
      readonly thresholds = []
    }
    vi.stubGlobal('IntersectionObserver', MockIntersectionObserver)

    const running: RunningItem = { kind: 'running', startedAt: NOW - 5_000, message: '长任务' }
    let push!: (frame: LiveFrame) => void
    const follow: FollowTurn = (_id, _at, listener) => { push = listener; return () => {} }
    const base = detailProps(fakeSource(detailSnapshot({ entries: [running, turn(1)] })), { followTurn: follow }).injected
    const renderDetail = (visible: boolean) => <ChatDetail {...base} useTabInfo={() => ({ tab: { ...base.useTabInfo().tab, visible } })} />

    const view = render(renderDetail(true))
    const header = view.container.querySelector('header') as HTMLElement
    const scrollBody = view.container.querySelector('[data-detail-scroll]') as HTMLElement
    const liveSection = view.container.querySelector('[data-live-section]') as HTMLElement

    expect(observedRoot).toBe(scrollBody)
    expect(observedTargets).toContain(liveSection)
    expect(header.hasAttribute('data-detail-offscreen')).toBe(false)
    expect(liveSection.hasAttribute('data-detail-offscreen')).toBe(false)
    expect(liveSection.querySelector('[data-shimmer="true"]')?.textContent).toBe(zh.liveRunning)

    // Running turn opens live viewport automatically on detail tab entry (D46 2026-12-04 revision).
    const box = view.container.querySelector('[data-live-output]') as HTMLElement
    expect(box.querySelector('[data-shimmer="true"]')?.textContent).toBe(zh.liveWaiting)
    Object.defineProperties(scrollBody, { scrollHeight: { value: 300, configurable: true }, clientHeight: { value: 100 } })
    scrollBody.scrollTop = 0

    // Scroll RunningWorkspace out of the detail scrollport: animations pause, shimmer unmounts, scrollTop stays untouched.
    act(() => {
      observerCallback?.([{ isIntersecting: false } as IntersectionObserverEntry], {} as IntersectionObserver)
    })
    expect(liveSection.hasAttribute('data-detail-offscreen')).toBe(true)
    expect(liveSection.querySelector('[data-shimmer="true"]')).toBeNull()
    expect(header.hasAttribute('data-detail-offscreen')).toBe(false)
    act(() => { push({ kind: 'snapshot', seq: 1, text: '第一段输出', truncated: false }) })
    expect(scrollBody.scrollTop).toBe(0)

    // Scroll RunningWorkspace back into view: shimmer resumes and main scrollport snaps to bottom.
    act(() => {
      observerCallback?.([{ isIntersecting: true } as IntersectionObserverEntry], {} as IntersectionObserver)
    })
    expect(liveSection.hasAttribute('data-detail-offscreen')).toBe(false)
    expect(liveSection.querySelector('[data-shimmer="true"]')?.textContent).toBe(zh.liveRunning)
    expect(scrollBody.scrollTop).toBe(300)

    // Hide the whole tab: both header and live section mark offscreen so animations pause.
    view.rerender(renderDetail(false))
    expect(header.hasAttribute('data-detail-offscreen')).toBe(true)
    expect(liveSection.hasAttribute('data-detail-offscreen')).toBe(true)
    expect(liveSection.querySelector('[data-shimmer="true"]')).toBeNull()

    view.unmount()
    expect(disconnect).toHaveBeenCalledTimes(1)
  })
})

describe('ChatDetailTitle', () => {
  it('shows the label when there is one, else the short id', () => {
    const labelled = detailProps(fakeSource(detailSnapshot()))
    const { container, unmount } = render(<ChatDetailTitle features={defaultFeatureStore} useTabInfo={labelled.injected.useTabInfo} sourceFor={labelled.injected.sourceFor} />)
    expect(container.textContent).toBe('审阅')
    unmount()
    const bare = detailProps(fakeSource(detailSnapshot({ chat: chat() })))
    const second = render(<ChatDetailTitle features={defaultFeatureStore} useTabInfo={bare.injected.useTabInfo} sourceFor={bare.injected.sourceFor} />)
    expect(second.container.textContent).toBe('chat-a1b2c3d4')
  })
})

/** Mock carrier for the detail source: `acpResume/turns` and `acpResume/turn`. */
function detailRpc(handlers: { turns?: (args: Record<string, unknown>) => PanelRpcResult | Promise<PanelRpcResult>; turn?: (args: Record<string, unknown>) => PanelRpcResult } = {}) {
  const calls: [string, string, { args: Record<string, unknown> }][] = []
  const rpc: PanelRpc & { calls: typeof calls } = {
    calls,
    call: vi.fn(async (channel: string, endpoint: string, payload: unknown): Promise<PanelRpcResult> => {
      if (endpoint === 'acpResumeInfo/features') return { ok: true, value: defaultFeatureView.features }
      const body = payload as { args: Record<string, unknown> }
      calls.push([channel, endpoint, body])
      if (endpoint === 'acpResume/turns') {
        return handlers.turns?.(body.args) ?? { ok: true, value: { chat: chat(), entries: [turn(1)], total: 1 } }
      }
      if (endpoint === 'acpResume/turn') return handlers.turn?.(body.args) ?? { ok: true, value: { seq: 1, kind: 'turn', message: 'm', output: 'o' } }
      return { ok: true, value: null }
    }),
  }
  return rpc
}

describe('ChatDetailSource', () => {
  it('fetches turns for its chat on the first subscription, polls while subscribed, and stops after the last leaves', async () => {
    vi.useFakeTimers()
    const rpc = detailRpc()
    const source = new ChatDetailSource(rpc, `chat-${UUID_A}`, () => NOW)
    expect(source.getSnapshot().status).toBe('loading')
    const stop = source.subscribe(() => {})
    await vi.advanceTimersByTimeAsync(0)
    expect(rpc.calls).toEqual([['/api', 'acpResume/turns', { args: { chatId: `chat-${UUID_A}`, limit: DETAIL_PAGE } }]])
    expect(source.getSnapshot()).toEqual({ status: 'ready', chat: chat(), entries: [turn(1)], total: 1, fetchedAt: NOW })
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS)
    expect(rpc.calls).toHaveLength(2)
    stop()
    await vi.advanceTimersByTimeAsync(3 * POLL_INTERVAL_MS)
    expect(rpc.calls).toHaveLength(2)
  })

  it('does not poll before anyone subscribes', async () => {
    vi.useFakeTimers()
    const rpc = detailRpc()
    new ChatDetailSource(rpc, 'chat-x')
    await vi.advanceTimersByTimeAsync(3 * POLL_INTERVAL_MS)
    expect(rpc.calls).toHaveLength(0)
  })

  it('loadMore raises the limit by a page, up to the host ceiling of 200', async () => {
    const rpc = detailRpc()
    const source = new ChatDetailSource(rpc, 'chat-x', () => NOW)
    await source.loadMore()
    await source.loadMore()
    await source.loadMore()
    await source.loadMore()
    await source.loadMore()
    expect(rpc.calls.map(c => c[2].args.limit)).toEqual([100, 150, 200, 200, 200])
  })

  it('reads one entry in full with the chatId and seq', async () => {
    const rpc = detailRpc({ turn: () => ({ ok: true, value: { seq: 7, kind: 'turn', message: '全文问', output: '全文答' } }) })
    const source = new ChatDetailSource(rpc, 'chat-x')
    await expect(source.loadEntry(7)).resolves.toEqual({ seq: 7, kind: 'turn', message: '全文问', output: '全文答' })
    expect(rpc.calls).toEqual([['/api', 'acpResume/turn', { args: { chatId: 'chat-x', seq: 7 } }]])
  })

  it('rejects a failed entry read with the host code', async () => {
    const rpc = detailRpc({ turn: () => ({ ok: false, error: { code: 'acp-resume/unknown-turn', message: 'gone' } }) })
    await expect(new ChatDetailSource(rpc, 'chat-x').loadEntry(1)).rejects.toThrow('acp-resume/unknown-turn: gone')
  })

  it('publishes gone and stops polling when the host reports the chat unknown', async () => {
    vi.useFakeTimers()
    const rpc = detailRpc({ turns: () => ({ ok: false, error: { code: 'acp-resume/unknown-chat', message: 'acp-resume: unknown chat x' } }) })
    const source = new ChatDetailSource(rpc, 'chat-x')
    source.subscribe(() => {})
    await vi.advanceTimersByTimeAsync(0)
    expect(source.getSnapshot()).toMatchObject({ status: 'gone', entries: [], total: 0 })
    await vi.advanceTimersByTimeAsync(3 * POLL_INTERVAL_MS)
    expect(rpc.calls).toHaveLength(1)
  })

  it('keeps the last good data under an error status when a refresh fails', async () => {
    let fail = false
    const rpc = detailRpc({ turns: () => {
      if (fail) throw new Error('transport failure: HTTP 502')
      return { ok: true, value: { chat: chat(), entries: [turn(1)], total: 1 } }
    } })
    const source = new ChatDetailSource(rpc, 'chat-x', () => NOW)
    await source.refresh()
    fail = true
    await source.refresh()
    expect(source.getSnapshot()).toEqual({
      status: 'error', chat: chat(), entries: [turn(1)], total: 1, fetchedAt: NOW, error: 'transport failure: HTTP 502',
    })
  })

  it('rejects an answer without a chat as an error, and drops stale answers and everything after dispose', async () => {
    const answers: ((value: PanelRpcResult) => void)[] = []
    const rpc: PanelRpc = { call: () => new Promise((resolve) => { answers.push(resolve) }) }
    const source = new ChatDetailSource(rpc, 'chat-x', () => NOW)
    const first = source.refresh()
    const second = source.refresh()
    answers[1]?.({ ok: true, value: { chat: chat({ cwd: '/new' }), entries: [], total: 0 } })
    answers[0]?.({ ok: true, value: { chat: chat({ cwd: '/old' }), entries: [], total: 0 } })
    await Promise.all([first, second])
    expect(source.getSnapshot().chat?.cwd).toBe('/new')
    const third = source.refresh()
    answers[2]?.({ ok: true, value: null })
    await third
    expect(source.getSnapshot()).toMatchObject({ status: 'error', error: 'acpResume/turns returned no detail' })
    const fourth = source.refresh()
    source.dispose()
    answers[3]?.({ ok: true, value: { chat: chat({ cwd: '/late' }), entries: [], total: 0 } })
    await fourth
    expect(source.getSnapshot().chat?.cwd).toBe('/new')
  })
})

describe('ChatDetailSource snapshot stability (D21)', () => {
  it('keeps the same snapshot reference across unchanged polls and publishes a new one on change', async () => {
    vi.useFakeTimers()
    let value: { chat: PanelChat; entries: (TurnItem | EventItem)[]; total: number } = { chat: chat(), entries: [turn(1)], total: 1 }
    const rpc = detailRpc({ turns: () => ({ ok: true, value }) })
    const notified: number[] = []
    const source = new ChatDetailSource(rpc, `chat-${UUID_A}`, () => NOW)
    source.subscribe(() => { notified.push(1) })
    await vi.advanceTimersByTimeAsync(0)
    const first = source.getSnapshot()
    expect(notified).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS)
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS)
    expect(source.getSnapshot()).toBe(first)
    expect(notified).toHaveLength(1)
    // A new turn changes the content → new reference, one notification.
    value = { chat: chat({ turnCount: 2 }), entries: [turn(1), turn(2)], total: 2 }
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS)
    expect(source.getSnapshot()).not.toBe(first)
    expect(source.getSnapshot().entries).toHaveLength(2)
    expect(notified).toHaveLength(2)
  })

  it('backs off to the idle interval after unchanged polls and resets to fast on a change', async () => {
    vi.useFakeTimers()
    let value: { chat: PanelChat; entries: (TurnItem | EventItem)[]; total: number } = { chat: chat(), entries: [turn(1)], total: 1 }
    const rpc = detailRpc({ turns: () => ({ ok: true, value }) })
    const source = new ChatDetailSource(rpc, 'chat-x', () => NOW, POLL_INTERVAL_MS, IDLE_POLL_INTERVAL_MS)
    source.subscribe(() => {})
    await vi.advanceTimersByTimeAsync(0)
    for (let i = 0; i < QUIET_POLLS_BEFORE_BACKOFF; i += 1) await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS)
    const idle = rpc.calls.filter(c => c[1] === 'acpResume/turns').length
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS)
    expect(rpc.calls.filter(c => c[1] === 'acpResume/turns')).toHaveLength(idle)
    await vi.advanceTimersByTimeAsync(IDLE_POLL_INTERVAL_MS - POLL_INTERVAL_MS)
    expect(rpc.calls.filter(c => c[1] === 'acpResume/turns')).toHaveLength(idle + 1)
    // loadMore is a deliberate widen: fast cadence resumes.
    value = { chat: chat(), entries: [turn(1), turn(2)], total: 2 }
    await source.loadMore()
    const afterLoad = rpc.calls.filter(c => c[1] === 'acpResume/turns').length
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS)
    expect(rpc.calls.filter(c => c[1] === 'acpResume/turns')).toHaveLength(afterLoad + 1)
  })

  it('publishes the gone status even though its content differs from a prior ready snapshot', async () => {
    vi.useFakeTimers()
    let gone = false
    const rpc = detailRpc({ turns: () => gone
      ? { ok: false, error: { code: 'acp-resume/unknown-chat', message: 'gone' } }
      : { ok: true, value: { chat: chat(), entries: [turn(1)], total: 1 } } })
    const source = new ChatDetailSource(rpc, 'chat-x', () => NOW)
    source.subscribe(() => {})
    await vi.advanceTimersByTimeAsync(0)
    expect(source.getSnapshot().status).toBe('ready')
    gone = true
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS)
    expect(source.getSnapshot().status).toBe('gone')
  })

  it('keeps the same snapshot reference across unchanged polls while a running entry is present, without backing off (D49)', async () => {
    vi.useFakeTimers()
    let tick = NOW
    const running: RunningItem = { kind: 'running', startedAt: NOW - 5_000, message: '执行中' }
    const rpc = detailRpc({ turns: () => ({ ok: true, value: { chat: chat(), entries: [running, turn(1)], total: 1 } }) })
    const notified: number[] = []
    const source = new ChatDetailSource(rpc, 'chat-x', () => tick, POLL_INTERVAL_MS, IDLE_POLL_INTERVAL_MS)
    source.subscribe(() => { notified.push(1) })
    await vi.advanceTimersByTimeAsync(0)
    const first = source.getSnapshot()
    expect(notified).toHaveLength(1)
    for (let i = 0; i < QUIET_POLLS_BEFORE_BACKOFF + 2; i += 1) {
      tick += POLL_INTERVAL_MS
      await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS)
    }
    expect(source.getSnapshot()).toBe(first)
    expect(notified).toHaveLength(1)
    expect(rpc.calls.filter(c => c[1] === 'acpResume/turns')).toHaveLength(QUIET_POLLS_BEFORE_BACKOFF + 3)
  })
})

describe('snapshot-equal (D21)', () => {
  it('chatEqual compares every rendered field, including ownerSessionId', () => {
    const base = chat({ label: 'x', title: 't', turnCount: 3, ownerSessionId: 's1' })
    expect(chatEqual(base, { ...base })).toBe(true)
    for (const diff of [{ label: 'y' }, { title: 'u' }, { turnCount: 4 }, { active: false }, { lastActive: base.lastActive + 1 }, { cwd: '/z' }, { remoteSessionId: 'r2' }, { ownerSessionId: 's2' }, { backend: 'review' }, { backendCount: 2 }] as Partial<PanelChat>[]) {
      expect(chatEqual(base, { ...base, ...diff })).toBe(false)
    }
  })

  it('chatEqual tracks backend, role and latestTurn', () => {
    const base = chat({
      backend: 'default',
      backendCount: 2,
      role: 'coder',
      latestTurn: { seq: 1, startedAt: NOW - 10_000, at: NOW - 5_000, message: 'm', output: 'o', stopReason: 'completed', freshSession: false },
    })
    expect(chatEqual(base, { ...base, latestTurn: { ...base.latestTurn! } })).toBe(true)
    expect(chatEqual(base, { ...base, backend: 'review' })).toBe(false)
    expect(chatEqual(base, { ...base, backendCount: 1 })).toBe(false)
    expect(chatEqual(base, { ...base, backendDisplay: 'kiro-cli' })).toBe(false)
    expect(chatEqual(base, { ...base, attention: 'error' })).toBe(false)
    expect(chatEqual(base, { ...base, lastCompleted: true })).toBe(false)
    expect(chatEqual(base, { ...base, role: 'reviewer' })).toBe(false)
    expect(chatEqual(base, { ...base, role: undefined })).toBe(false)
    expect(chatEqual(base, { ...base, latestTurn: { ...base.latestTurn!, output: 'changed' } })).toBe(false)
    expect(chatEqual(base, { ...base, latestTurn: undefined })).toBe(false)
  })

  it('chatsEqual is order- and length-sensitive', () => {
    const a = chat({ chatId: 'c1' })
    const b = chat({ chatId: 'c2' })
    expect(chatsEqual([a, b], [a, b])).toBe(true)
    expect(chatsEqual([a, b], [b, a])).toBe(false)
    expect(chatsEqual([a], [a, b])).toBe(false)
  })

  it('listSnapshotEqual ignores fetchedAt but tracks status, error, and rows', () => {
    const rows = [chat()]
    expect(listSnapshotEqual({ status: 'ready', chats: rows, fetchedAt: 1 }, { status: 'ready', chats: [chat()], fetchedAt: 999 })).toBe(true)
    expect(listSnapshotEqual({ status: 'ready', chats: rows }, { status: 'error', chats: rows })).toBe(false)
    expect(listSnapshotEqual({ status: 'error', chats: rows, error: 'a' }, { status: 'error', chats: rows, error: 'b' })).toBe(false)
    expect(listSnapshotEqual({ status: 'ready', chats: [chat()] }, { status: 'ready', chats: [chat({ turnCount: 1 })] })).toBe(false)
  })

  it('detailSnapshotEqual ignores fetchedAt but tracks entries, chat, total, status', () => {
    const base = { status: 'ready' as const, chat: chat(), entries: [turn(1)], total: 1 }
    expect(detailSnapshotEqual({ ...base, fetchedAt: 1 }, { ...base, chat: chat(), entries: [turn(1)], fetchedAt: 2 })).toBe(true)
    expect(detailSnapshotEqual(base, { ...base, total: 2 })).toBe(false)
    expect(detailSnapshotEqual(base, { ...base, entries: [turn(1), turn(2)] })).toBe(false)
    expect(detailSnapshotEqual(base, { ...base, entries: [turn(1, { output: 'changed' })] })).toBe(false)
    expect(detailSnapshotEqual(base, { ...base, entries: [turn(1, { outputLines: 12 })] })).toBe(false)
    expect(detailSnapshotEqual(base, { status: 'ready', entries: [turn(1)], total: 1 })).toBe(false)
  })
})


describe('D44 per-chat controls (in ChatDetail header since 1.3.0)', () => {
  it.each([['zh', zh], ['en', en]] as const)('renders the three reported agy catalogs in ChatDetail and refreshes once per selection in %s', async (_, copy) => {
    let model = neon
    const read = vi.fn(async () => ({ backend: 'agy', supported: true, canChange: true, ...readSessionChoices({ configOptions: configOptions(model) }) }))
    const change = vi.fn(async (_id: string, field: 'model' | 'effort', value: string) => { if (field === 'model') model = value })
    const settings = { read, change }
    const { injected } = detailProps(fakeSource(detailSnapshot({ chat: chat() })), { settings, t: translator(copy) })
    render(<ChatDetail {...injected} />)
    expect(read).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: new RegExp(copy.sessionSettings) }))
    const modelInput = await screen.findByRole('combobox', { name: copy.sessionModel })
    const effortLabels = () => within(screen.getByRole('combobox', { name: copy.sessionEffort })).getAllByRole('option').map(option => option.textContent)
    expect(effortLabels()).toEqual(['Low', 'Medium', 'High', 'Extra'])
    expect((modelInput as HTMLSelectElement).selectedOptions[0]?.text).toBe('Gemini 4 Neon')
    await act(async () => { fireEvent.change(modelInput, { target: { value: sonnet } }) })
    expect((modelInput as HTMLSelectElement).selectedOptions[0]?.text).toBe('Claude Sonnet 5.5')
    expect(effortLabels()).toEqual(['Low', 'Medium', 'High'])
    await act(async () => { fireEvent.change(modelInput, { target: { value: orchestrator } }) })
    expect((modelInput as HTMLSelectElement).selectedOptions[0]?.text).toBe('Orchestrator (Neon)')
    expect(screen.queryByRole('combobox', { name: copy.sessionEffort })).toBeNull()
    const notOffered = document.querySelector('[data-effort-not-offered]') as HTMLElement
    expect(notOffered).not.toBeNull()
    expect(notOffered.textContent).not.toContain('·')
    expect(notOffered.textContent).toContain(copy.sessionEffort)
    expect(notOffered.textContent).toContain(copy.effortNotOffered)
    expect(notOffered.querySelector('[data-hint-sep][data-shimmer-decoration]')).not.toBeNull()
    expect(read).toHaveBeenCalledTimes(3)
    expect(change).toHaveBeenCalledTimes(2)
  })

  it('renders disabled selectors during a turn and explanations for released and Codex chats in ChatDetail', async () => {
    const show = async (data: ChatOptions, active: boolean) => {
      const inFlight = data.reason === 'running' ? { chatId: 'a', startedAt: NOW, message: 'test' } : undefined
      const { injected } = detailProps(fakeSource(detailSnapshot({ chat: chat({ active, inFlight }) })), {
        settings: { read: async () => data, change: vi.fn() },
        t: translator(en),
      })
      render(<ChatDetail {...injected} />)
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Settings for this chat/ })) })
    }
    await show({ ...readSessionChoices({ configOptions: configOptions(neon) }), supported: true, canChange: false, backend: 'agy', reason: 'running' }, true)
    expect(screen.getAllByRole('combobox').every(el => (el as HTMLSelectElement).disabled)).toBe(true)
    expect(screen.getByText(en.switchRunning)).toBeTruthy()
    cleanup()
    await show({ supported: true, canChange: false, backend: 'agy', reason: 'released' }, false)
    expect(screen.getByText(en.switchReleased)).toBeTruthy()
    expect(screen.queryByRole('combobox')).toBeNull()
    cleanup()
    await show({ supported: false, canChange: false, backend: 'codex', reason: 'codex session-level switch is not available yet' }, true)
    expect(screen.getByText(en.switchUnsupported)).toBeTruthy()
    expect(screen.queryByRole('combobox')).toBeNull()
  })

  it('localizes only the old host signature or missing new endpoint and never resends a legacy command', async () => {
    for (const method of ['close', 'purge', 'chatOptions', 'setChatModel', 'setChatEffort'] as const) {
      const failures = [{ code: 'gateway/arguments-invalid', message: 'args fields do not match the descriptor: unexpected "sessionId"' }]
      if (method !== 'close' && method !== 'purge') failures.push({ code: 'gateway/invocation-unavailable', message: 'no active Remote method' })
      for (const error of failures) {
        const call = vi.fn<PanelRpc['call']>(async () => ({ ok: false, error }))
        const cause = await callPanel({ call }, method, { chatId: 'a', sessionId: 'owner' }).catch(e => e)
        expect(panelActionError(cause, translator(zh))).toBe(zh.restartForChatActions)
        expect(panelActionError(cause, translator(en))).toBe(en.restartForChatActions)
        expect(call).toHaveBeenCalledTimes(1)
      }
    }
    const call = vi.fn<PanelRpc['call']>(async () => ({ ok: false, error: { code: 'gateway/arguments-invalid', message: 'unexpected "model"' } }))
    const cause = await callPanel({ call }, 'close', { chatId: 'a', sessionId: 'owner' }).catch(e => e)
    expect(panelActionError(cause, translator(en))).toContain('unexpected "model"')
    await expect(callPanel({ call }, 'purge', { chatId: 'a' })).rejects.toThrow('sessionId is required')
    expect(call).toHaveBeenCalledTimes(1)
  })

  it('updates ChatDetail settings after a confirmed change (keeping list free of ChatSettings) and surfaces the restart hint on a rejected release', async () => {
    let model = neon
    const baseRpc = mockRpc(() => [chat({ currentModel: model, currentEffort: 'high' })])
    const call = vi.fn<PanelRpc['call']>(async (channel, endpoint, payload) => {
      if (endpoint === 'acpResumeInfo/features') return { ok: true, value: defaultFeatureView.features }
      if (endpoint === 'acpResume/turns') return { ok: true, value: { chat: chat({ currentModel: model, currentEffort: 'high' }), entries: [], total: 0 } }
      if (endpoint === 'acpResume/chatOptions') return { ok: true, value: {
        ...readSessionChoices({ configOptions: configOptions(model) }), backend: 'agy', supported: true, canChange: true,
      } }
      if (endpoint === 'acpResume/setChatModel') {
        const { args } = payload as { args: { model: string; sessionId: string } }
        expect(args.sessionId).toBe(TEST_SESSION)
        model = args.model
        return { ok: true, value: null }
      }
      if (endpoint === 'acpResume/close') return { ok: false, error: { code: 'gateway/arguments-invalid', message: 'unexpected "sessionId"' } }
      return baseRpc.call(channel, endpoint, payload)
    })
    const { ctx, list, detail } = await panelConnection({ call })
    try {
      renderBody(list)
      await screen.findByText('chat-a1b2c3d4')
      // 1.3.0: list cards no longer mount per-chat settings.
      expect(document.querySelector('[data-chat-settings]')).toBeNull()
      cleanup()

      const useTabInfo = tabInfo(chatAddress(chat().chatId)).hook
      render(<ChatDetail {...detail} useTabInfo={useTabInfo} t={translator(zh)} />)
      fireEvent.click(await screen.findByRole('button', { name: /仅此会话设置/ }))
      expect(document.querySelector('[data-chat-settings] [data-disclosure-row]')).toBeTruthy()
      expect(document.querySelector('[data-chat-settings] [data-icon="sliders"]')).toBeTruthy()
      expect(document.querySelector('[data-chat-settings]')?.textContent).not.toMatch(/[▾▴]/)
      fireEvent.change(await screen.findByRole('combobox', { name: '模型' }), { target: { value: sonnet } })
      await vi.waitFor(() => {
        expect([...document.querySelectorAll('[data-chat-settings] [data-settings-value]')].map(n => n.textContent)).toEqual([sonnet, 'high'])
      })
      expect(document.querySelectorAll('[data-chat-settings] [data-settings-sep]')).toHaveLength(2)
      fireEvent.click(screen.getByRole('button', { name: '更多操作' }))
      fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: '释放进程' }))
      expect(await screen.findByText(zh.restartForChatActions)).toBeTruthy()
      expect(call.mock.calls.filter(args => args[1] === 'acpResume/close')).toHaveLength(1)
    } finally { cleanup(); await ctx.fiber.dispose() }
  })

  it('renders running, released-editable, choicesUnknown, Codex, and active copy in zh and en (D48)', async () => {
    for (const copy of [zh, en]) {
      const mountDetail = (target: PanelChat, settings: { read: (id: string) => Promise<ChatOptions>; change: (id: string, field: 'model' | 'effort', value: string) => Promise<void> }) => {
        const { injected } = detailProps(fakeSource(detailSnapshot({ chat: target })), { settings, t: translator(copy) })
        render(<ChatDetail {...injected} />)
      }

      // Active idle
      mountDetail(chat({ active: true }), {
        read: async () => ({ ...readSessionChoices({ configOptions: configOptions(neon) }), backend: 'agy', supported: true, canChange: true }),
        change: vi.fn(),
      })
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: new RegExp(copy.sessionSettings) })) })
      expect(screen.getByText(copy.switchLifetime)).toBeTruthy()
      cleanup()

      // Running
      mountDetail(chat({ active: true, inFlight: { chatId: 'a', startedAt: NOW, message: 'work' } }), {
        read: async () => ({ ...readSessionChoices({ configOptions: configOptions(neon) }), backend: 'agy', supported: true, canChange: false, reason: 'running' }),
        change: vi.fn(),
      })
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: new RegExp(copy.sessionSettings) })) })
      expect(screen.getByText(copy.switchRunning)).toBeTruthy()
      expect(screen.getAllByRole('combobox').every(el => (el as HTMLSelectElement).disabled)).toBe(true)
      cleanup()

      // Released (editable): dropdowns enabled, change succeeds, displays "next reconnect" copy
      let selectedModel = neon
      const change = vi.fn(async (_id: string, field: 'model' | 'effort', value: string) => { if (field === 'model') selectedModel = value })
      mountDetail(chat({ active: false }), {
        read: async () => ({ ...readSessionChoices({ configOptions: configOptions(selectedModel) }), backend: 'agy', supported: true, canChange: true, reason: 'released' }),
        change,
      })
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: new RegExp(copy.sessionSettings) })) })
      const modelSelect = screen.getByRole('combobox', { name: copy.sessionModel }) as HTMLSelectElement
      expect(modelSelect.disabled).toBe(false)
      expect(screen.getByText(copy.switchReleased)).toBeTruthy()
      await act(async () => { fireEvent.change(modelSelect, { target: { value: sonnet } }) })
      expect(change).toHaveBeenCalledWith(chat().chatId, 'model', sonnet)
      expect((screen.getByRole('combobox', { name: copy.sessionModel }) as HTMLSelectElement).value).toBe(sonnet)
      expect(screen.getByText(copy.switchReleased)).toBeTruthy()
      cleanup()

      // Released (choicesUnknown): no selects, no error, shows unknown copy
      mountDetail(chat({ active: false }), {
        read: async () => ({ backend: 'agy', supported: true, canChange: true, choicesUnknown: true, reason: 'released' }),
        change: vi.fn(),
      })
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: new RegExp(copy.sessionSettings) })) })
      expect(screen.getByText(copy.switchChoicesUnknown)).toBeTruthy()
      expect(screen.queryByRole('combobox')).toBeNull()
      expect(screen.queryByRole('alert')).toBeNull()
      cleanup()

      // Codex unsupported
      mountDetail(chat({ active: true }), {
        read: async () => ({ backend: 'codex', supported: false, canChange: false, reason: 'codex session-level switch is not available yet' }),
        change: vi.fn(),
      })
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: new RegExp(copy.sessionSettings) })) })
      expect(screen.getByText(copy.switchUnsupported)).toBeTruthy()
      cleanup()
    }
    // Locale key parity check
    expect(Object.keys(en).sort()).toEqual(Object.keys(zh).sort())
    for (const key of Object.keys(zh) as (keyof typeof zh)[]) {
      expect(zh[key].length).toBeGreaterThan(0)
      expect(en[key].length).toBeGreaterThan(0)
    }
  })

  it('wires backendDefaults metadata from BackendStatus into BundleConfig and blocks invalid effort (D48/1.3.2)', async () => {
    const { BundleConfig } = await import('../src/client/ProfileSettings.tsx')
    const mutate = vi.fn(async () => true)
    const form = (value: Record<string, unknown>) => {
      const snap = { status: 'ready', writable: true, revision: 3, value }
      return { getSnapshot: () => snap, subscribe: () => () => {}, mutate }
    }
    const statusSnapshot = {
      status: 'ready' as const,
      checking: false,
      data: {
        checking: false,
        dispatchEnabled: true,
        defaultBackend: 'default',
        backends: [
          { id: 'default', label: 'kiro-cli', configured: true, effortKind: 'kiro' as const, staticModel: 'claude-opus-5.5', compatibility: 'supported' as const, readiness: 'ready' as const },
          { id: 'agy', label: 'Antigravity CLI (agy)', configured: false, automatic: true as const, effortKind: 'agy' as const, compatibility: 'supported' as const, readiness: 'ready' as const },
          { id: 'codex', label: 'Codex', configured: false, automatic: true as const, effortKind: 'codex' as const, compatibility: 'supported' as const, readiness: 'ready' as const },
        ],
      },
    }
    const backendStatus = {
      getSnapshot: () => statusSnapshot,
      subscribe: () => () => {},
      check: async () => {},
    }
    const forms = { main: form({ roles: true, workflow: false, backendDefaults: {} }), dispatcher: form({}) }
    render(<BundleConfig backendStatus={backendStatus} profileForms={() => forms} t={translator(zh)} />)
    fireEvent.click(document.querySelector('[data-config-section="main"] [data-disclosure-row]') as HTMLElement)
    const section = (document.querySelector('[data-backend-defaults-section]') as HTMLElement).closest('section') as HTMLElement
    expect(section).toBeTruthy()
    expect(within(section).getAllByText(zh.backendAutomatic)).toHaveLength(2)
    expect(within(section).getByRole('combobox', { name: 'agy 缺省思考强度' })).toBeTruthy()
    expect(within(section).getByRole('textbox', { name: 'codex 缺省思考强度' })).toBeTruthy()
    const agyEffort = within(section).getByRole('combobox', { name: 'agy 缺省思考强度' }) as HTMLSelectElement
    const invalidOpt = document.createElement('option')
    invalidOpt.value = 'max'
    agyEffort.appendChild(invalidOpt)
    fireEvent.change(agyEffort, { target: { value: 'max' } })
    expect(within(section).getByRole('status').textContent).toContain('is not a valid effort level for agy')
    expect(mutate).not.toHaveBeenCalled()
  })

  it('binds both detail mutations to the viewing seat sessionId', async () => {
    const call = vi.fn<PanelRpc['call']>(async () => ({ ok: true, value: [] }))
    const ctx = new Context()
    const services = stubServices()
    ctx.provide('slots', services.slots)
    ctx.provide('sidebarRightTabs', services.sidebarRightTabs)
    ctx.provide('locale', services.locale)
    ctx.provide('connection', { rpc: { call } })
    provideRemote(ctx)
    try {
      await ctx.plugin(client)
      const view = services.bodies[1]!.options.inject(TEST_SESSION) as ChatDetailInjected
      await view.close('chat-a')
      await view.purge('chat-a')
      for (const method of ['close', 'purge']) expect(call).toHaveBeenCalledWith('/api', 'acpResume/' + method, { args: { chatId: 'chat-a', sessionId: TEST_SESSION } })
    } finally { await ctx.fiber.dispose() }
  })
})

describe('structured turn blocks (D58 Step 2)', () => {
  // Literal shapes, valid both as live and as logged blocks.
  const thought = (text: string) => ({ kind: 'thought' as const, text })
  const text = (value: string) => ({ kind: 'text' as const, text: value })
  const rowOf = (el: Element): HTMLElement => within(el as HTMLElement).getAllByRole('button')[0] as HTMLElement

  it('① a live thought starts collapsed to one streaming summary line (matching DSH ReasoningRow, 1.3.4), folds back when leaving tail, and respects manual toggles once settled; history thoughts start folded', () => {
    const view = render(<TurnBlocks blocks={[thought('先看看配置')]} live t={t} />)
    const thoughts = (): HTMLElement[] => [...view.container.querySelectorAll('[data-block="thought"]')] as HTMLElement[]
    const block = (): HTMLElement => thoughts()[0]!
    // Single live tail step stays ungrouped and starts collapsed with inline summary (no autoOpen).
    expect(view.container.querySelector('[data-process-group]')).toBeNull()
    expect(block().querySelector('[data-thought-body]')).toBeNull()
    expect(block().querySelector('[data-thought-summary]')?.textContent).toBe('先看看配置')
    expect(block().textContent).toContain(zh.turnThinking)
    // Clicking opens the live viewport; arriving tool forms a 2-step process group; opening group shows folded earlier thought.
    fireEvent.click(rowOf(block()))
    expect(block().querySelector('[data-thought-body]')?.textContent).toBe('先看看配置')
    view.rerender(<TurnBlocks blocks={[thought('先看看配置'), { kind: 'tool', toolCallId: 'c1', status: 'in_progress', startedAt: 1 }]} live t={t} />)
    expect(view.container.querySelector('[data-process-group]')).not.toBeNull()
    fireEvent.click(view.container.querySelector('[data-process-group] [data-disclosure-row]') as HTMLElement)
    expect(block().querySelector('[data-thought-body]')).toBeNull()
    expect(block().querySelector('[data-thought-summary]')?.textContent).toBe('先看看配置')
    expect(block().textContent).toContain(zh.turnThought)
    // A second thought at the tail also starts collapsed with inline summary inside the open group.
    view.rerender(<TurnBlocks blocks={[thought('先看看配置'), { kind: 'tool', toolCallId: 'c1', status: 'completed', startedAt: 1, endedAt: 2 }, thought('再核对结果')]} live t={t} />)
    expect(thoughts()[0]!.querySelector('[data-thought-body]')).toBeNull()
    expect(thoughts()[1]!.querySelector('[data-thought-body]')).toBeNull()
    expect(thoughts()[1]!.querySelector('[data-thought-summary]')?.textContent).toBe('再核对结果')
    view.rerender(<TurnBlocks blocks={[thought('先看看配置'), { kind: 'tool', toolCallId: 'c1', status: 'completed', startedAt: 1, endedAt: 2 }, thought('再核对结果'), text('答')]} live t={t} />)
    expect(thoughts()[0]!.querySelector('[data-thought-body]')).toBeNull()
    expect(thoughts()[1]!.querySelector('[data-thought-body]')).toBeNull()
    fireEvent.click(rowOf(block()))
    expect(block().querySelector('[data-thought-body]')?.textContent).toBe('先看看配置')
    // The reader's manual choice on a non-tail thought stands as the turn goes on.
    view.rerender(<TurnBlocks blocks={[thought('先看看配置'), { kind: 'tool', toolCallId: 'c1', status: 'completed', startedAt: 1, endedAt: 2 }, thought('再核对结果'), text('答复完成')]} live t={t} />)
    expect(block().querySelector('[data-thought-body]')).not.toBeNull()
    view.unmount()
    const history = render(<TurnBlocks blocks={[thought('历史思考'), text('答')]} t={t} />)
    expect(history.container.querySelector('[data-thought-body]')).toBeNull()
    expect(history.container.textContent).not.toContain(zh.turnThinking)
  })

  it('shows a thought\'s settled duration at the end of its folded row, never for a thought without both ends or while open (D59)', () => {
    const timed = { kind: 'thought' as const, text: '先看看配置', startedAt: 1_000, endedAt: 4_200 }
    const { container } = render(<TurnBlocks blocks={[
      timed,
      { kind: 'thought', text: '老记录的思考' },
      { kind: 'thought', text: '只有开始', startedAt: 5_000 },
      text('答'),
    ]} t={t} />)
    // 3 consecutive thoughts are grouped; expand group to inspect per-row durations.
    fireEvent.click(container.querySelector('[data-process-group] [data-disclosure-row]') as HTMLElement)
    const [first, legacy, startOnly] = [...container.querySelectorAll('[data-block="thought"]')] as HTMLElement[]
    expect(first!.querySelector('[data-thought-duration]')?.textContent).toBe(formatSettledDuration(t, 3_200))
    // After the one-line preview, inside the row.
    const row = rowOf(first!)
    expect(row.querySelector('[data-thought-summary]')?.textContent).toBe('先看看配置')
    expect(row.querySelector('[data-thought-summary] ~ * [data-thought-duration]')).not.toBeNull()
    expect(legacy!.querySelector('[data-thought-duration]')).toBeNull()
    expect(startOnly!.querySelector('[data-thought-duration]')).toBeNull()
    // Open, the folded row content (preview and duration) gives way to the body.
    fireEvent.click(row)
    expect(first!.querySelector('[data-thought-body]')).not.toBeNull()
    expect(first!.querySelector('[data-thought-duration]')).toBeNull()

    // Live: the running tail thought starts collapsed without duration (no end yet); an earlier, ended thought shows its duration.
    const live = render(<TurnBlocks blocks={[timed, { kind: 'tool', toolCallId: 'c1', status: 'in_progress', startedAt: 4_200 },
      { kind: 'thought', text: '还在想', startedAt: 4_500 }]} live t={t} />)
    fireEvent.click(live.container.querySelector('[data-process-group] [data-disclosure-row]') as HTMLElement)
    const [ended, running] = [...live.container.querySelectorAll('[data-block="thought"]')] as HTMLElement[]
    expect(ended!.querySelector('[data-thought-duration]')?.textContent).toBe(formatSettledDuration(t, 3_200))
    expect(running!.querySelector('[data-thought-body]')).toBeNull()
    expect(running!.querySelector('[data-thought-summary]')?.textContent).toBe('还在想')
    expect(running!.querySelector('[data-thought-duration]')).toBeNull()
  })

  it('re-renders only the changed card when a live frame of 40 tool blocks changes one, every frame freshly parsed JSON as the Gateway delivers it (D62)', () => {
    const tool = (i: number, title: string): ViewBlock => ({
      kind: 'tool', toolCallId: `t${i}`, status: 'completed', title, toolKind: 'read', startedAt: 1_000, endedAt: 2_000,
      rawInput: { path: `f${i}.ts` }, content: [{ type: 'content', block: { type: 'text', text: `body ${i}` } }],
    })
    // Only the last block changes; JSON round trip = new objects for every block, as after the Gateway.
    const frame = (n: number): ViewBlock[] => JSON.parse(JSON.stringify(Array.from({ length: 40 }, (_, i) => tool(i, i === 39 ? `tail step ${n}` : `tool ${i}`)))) as ViewBlock[]
    let renders = 0
    const tail: { icon?: unknown; collapsedContent?: unknown }[] = []
    disclosureSpy.calls = ({ title, icon, collapsedContent }) => {
      renders += 1
      if (title.startsWith('tail step')) tail.push({ icon, collapsedContent })
    }
    try {
      const view = render(<TurnBlocks blocks={frame(0)} live active t={t} />)
      // 40 tools start folded in one ProcessGroupRow; open it to verify inner D62 memoization.
      fireEvent.click(view.container.querySelector('[data-process-group] [data-disclosure-row]') as HTMLElement)
      const mounted = renders
      for (let n = 1; n <= 20; n += 1) view.rerender(<TurnBlocks blocks={frame(n)} live active t={t} />)
      // 20 frames × (1 group header + 1 changed card) = 40, not 20 × 40 = 800.
      expect(renders - mounted).toBe(40)
      expect(view.container.querySelector('[data-tool-id="t39"]')?.textContent).toContain('tail step 20')
      expect(view.container.querySelector('[data-tool-id="t0"]')?.textContent).toContain('tool 0')
      // The re-rendered card hands DisclosureRow the same icon and folded-row nodes on every frame.
      expect(tail).toHaveLength(21)
      expect(tail.every(props => props.icon === tail[0]!.icon && props.collapsedContent === tail[0]!.collapsedContent)).toBe(true)
    } finally { disclosureSpy.calls = undefined }
  })

  it('② a tool card folds to one line — kind icon, title, status, settled duration — and opens to plain formatted JSON in ioCard (D84)', () => {
    const tool: ViewBlock = { kind: 'tool', toolCallId: 'call-123456789', status: 'completed', title: 'Read a.ts', toolKind: 'read', startedAt: 1_000, endedAt: 3_500, rawInput: { path: 'a.ts' }, rawOutput: { lines: 12 } }
    const { container } = render(<TurnBlocks blocks={[tool, { kind: 'tool', toolCallId: 'call-abcdefghij', status: 'failed', startedAt: 1 }]} t={t} />)
    // 2 tools form a process group; open group to inspect individual tool cards.
    fireEvent.click(container.querySelector('[data-process-group] [data-disclosure-row]') as HTMLElement)
    const [card, bare] = [...container.querySelectorAll('[data-block="tool"]')] as HTMLElement[]
    expect(card!.querySelector('[data-icon="browse"]')).not.toBeNull()
    expect(card!.textContent).toContain('Read a.ts')
    // DSH ToolRow parity (1.2.2): completed calls stay silent (zero green tag), failed calls keep their error tag.
    expect(card!.querySelector('[data-tag]')).toBeNull()
    expect(card!.querySelector('[data-tool-duration]')?.textContent).toBe(formatSettledDuration(t, 2_500))
    // Without a title or name the id's first 8 characters stand in; a running call shows no duration.
    expect(bare!.textContent).toContain('call-abc')
    expect(bare!.querySelector('[data-tag]')?.textContent).toBe(zh.turnToolFailed)
    expect(bare!.querySelector('[data-tool-duration]')).toBeNull()
    expect(bare!.querySelector('[data-icon="sparkle"]')).not.toBeNull()
    fireEvent.click(rowOf(card!))
    expect(card!.querySelector('[data-json-tree]')).toBeNull()
    expect(card!.querySelector('[data-tool-input] [data-tool-io-text]')?.textContent).toBe(JSON.stringify({ path: 'a.ts' }, null, 2))
    // No content: the raw output is the fallback.
    expect(card!.querySelector('[data-tool-output] [data-tool-io-text]')?.textContent).toBe(JSON.stringify({ lines: 12 }, null, 2))
    // The header still shows status and duration while open.
    expect(card!.querySelector('[data-tool-duration]')).not.toBeNull()
  })

  it('③ hides the raw output when the call reported content, folds plain text content into ioCard OUT, and marks a cut content (D84)', () => {
    const tool: ViewBlock = { kind: 'tool', toolCallId: 't', status: 'completed', startedAt: 1, endedAt: 2, truncated: true,
      content: [{ type: 'content', block: { type: 'text', text: '文件正文' } }], rawOutput: { raw: 'secret-raw-output' } }
    const { container } = render(<TurnBlocks blocks={[tool]} t={t} />)
    fireEvent.click(rowOf(container.querySelector('[data-block="tool"]')!))
    expect(container.querySelector('[data-tool-output] [data-tool-io-text]')?.textContent).toBe('文件正文')
    expect(container.querySelector('[data-tool-body] [data-md]')).toBeNull()
    expect(container.textContent).not.toContain('secret-raw-output')
    expect(container.querySelector('[data-tool-truncated]')?.textContent).toBe(zh.turnToolTruncated)
  })

  it('⑥ mounts nothing of a folded body: no tool input, content, JsonTree, or thought text in the document', () => {
    const { container } = render(<TurnBlocks blocks={[
      { kind: 'tool', toolCallId: 't', status: 'completed', startedAt: 1, rawInput: { cmd: 'ls' }, content: [{ type: 'content', block: { type: 'text', text: '折叠内容' } }] },
      thought('折叠的思考'),
    ]} t={t} />)
    expect(container.querySelector('[data-tool-body]')).toBeNull()
    expect(container.querySelector('[data-json-tree]')).toBeNull()
    expect(container.querySelector('[data-thought-body]')).toBeNull()
    expect(container.textContent).not.toContain('折叠内容')
    expect(container.textContent).not.toContain('"cmd"')
  })

  it('④ opens a logged turn with blocks into folded DSH process + visible answer (fetched automatically for focal), and keeps an older record on plain text', async () => {
    const logged = { seq: 2, kind: 'turn' as const, message: '问题2', output: '答复', blocks: [
      thought('想一想'), { kind: 'tool' as const, toolCallId: 't1', status: 'completed' as const, title: 'Search', toolKind: 'search' as const, startedAt: 1, endedAt: 2 }, text('答复'),
    ] }
    const loadEntry = vi.fn(async (seq: number): Promise<FullEntry> => seq === 2 ? logged : { seq, kind: 'turn', message: `问题${seq}`, output: `回答${seq}` })
    const source = { ...fakeSource(detailSnapshot({ entries: [turn(1), turn(2, { output: '答复', blockCount: 3 })] })), loadEntry }
    const { container } = render(<ChatDetail {...detailProps(source).injected} />)
    await vi.waitFor(() => expect(loadEntry).toHaveBeenCalledWith(2))
    const row = container.querySelector('[data-focal-turn][data-seq="2"]') as HTMLElement
    await vi.waitFor(() => expect(row.querySelector('[data-full="blocks"] [data-turn-process]')).not.toBeNull())
    // Process auto-folds above the visible final answer on settled completed turns (1.3.1).
    expect(row.querySelector('[data-block="text"]')?.textContent).toBe('答复')
    expect(row.querySelector('[data-block="tool"]')).toBeNull()
    expect(row.querySelector('[data-full="output"]')).toBeNull()
    // Expanding the whole-turn process reveals the secondary process group; opening that group reveals thought + tool (thought still folded).
    fireEvent.click(row.querySelector('[data-turn-process-toggle]') as HTMLElement)
    expect(row.querySelector('[data-process-group]')).not.toBeNull()
    fireEvent.click(row.querySelector('[data-process-group] [data-disclosure-row]') as HTMLElement)
    expect([...row.querySelectorAll('[data-block]')].map(el => el.getAttribute('data-block'))).toEqual(['thought', 'tool', 'text'])
    expect(row.querySelector('[data-thought-body]')).toBeNull()
    // Turn 1 sits in top EarlierHistory with no blocks: no fetch, plain answer on open.
    fireEvent.click(within(container.querySelector('[data-earlier]') as HTMLElement).getByRole('button', { name: /更早的 1 条记录/ }))
    fireEvent.click(screen.getByRole('button', { name: zh.turnToggle.replace('{seq}', '1') }))
    const old = container.querySelector('li[data-seq="1"]') as HTMLElement
    expect(old.querySelector('[data-full="output"]')?.textContent).toBe('回答1')
    expect(old.querySelector('[data-turn-blocks]')).toBeNull()
    expect(loadEntry).toHaveBeenCalledTimes(1)
  })

  it('④b appends the plain answer after a logged timeline that lost its text blocks, and notes the cut', async () => {
    const logged: FullEntry = { seq: 1, kind: 'turn', message: '问题1', output: '最终答复', blocksTruncated: true,
      blocks: [{ kind: 'tool', toolCallId: 't1', status: 'completed', startedAt: 1, endedAt: 2 }] }
    const source = { ...fakeSource(detailSnapshot({ entries: [turn(1, { output: '最终答复', blockCount: 1 })] })), loadEntry: vi.fn(async () => logged) }
    const { container } = render(<ChatDetail {...detailProps(source).injected} />)
    await vi.waitFor(() => expect(container.querySelector('[data-full="blocks"]')).not.toBeNull())
    expect(container.querySelector('[data-full="blocks"]')?.textContent).toContain('最终答复')
    expect(container.querySelector('[data-blocks-truncated]')?.textContent).toBe(zh.turnBlocksTruncated)
  })

  it('heads a logged turn with the counted notice of what its bounds left out (D75)', async () => {
    const logged: FullEntry = { seq: 1, kind: 'turn', message: '合并清单', output: '完成', blocksTruncated: true, blocksOmitted: { dropped: 0, elided: 2 },
      plan: { type: 'items', entries: [{ content: '读文件', status: 'completed' }] },
      blocks: [
        { kind: 'tool', toolCallId: 'r1', status: 'completed', startedAt: 1, endedAt: 2, title: 'Read a.ts', toolKind: 'read', rawInput: { path: 'a.ts' }, elided: true },
        { kind: 'tool', toolCallId: 'r2', status: 'completed', startedAt: 2, endedAt: 3, title: 'Read b.ts', toolKind: 'read', elided: true },
        { kind: 'tool', toolCallId: 'r3', status: 'completed', startedAt: 3, endedAt: 4, title: 'Read c.ts', toolKind: 'read', content: [{ type: 'content', block: { type: 'text', text: 'c 的正文' } }] },
        { kind: 'text', text: '完成' },
      ] }
    const source = { ...fakeSource(detailSnapshot({ entries: [turn(1, { output: '完成', blockCount: 4 })] })), loadEntry: vi.fn(async () => logged) }
    const { container } = render(<ChatDetail {...detailProps(source).injected} />)
    await vi.waitFor(() => expect(container.querySelector('[data-blocks-omitted]')).not.toBeNull())
    const notice = container.querySelector('[data-blocks-omitted]') as HTMLElement
    expect(notice.textContent).toBe(zh.turnOmittedElided.replace('{elided}', '2'))
    // Turn head: before the plan and every block, not beside one of them.
    for (const later of ['[data-turn-plan]', '[data-full="blocks"]']) {
      const node = container.querySelector(later)
      expect(node, later).not.toBeNull()
      expect(notice.compareDocumentPosition(node as Node) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    }
  })

  it('words the notice by what was omitted, and keeps the generic line only for records from before the counts (D75)', () => {
    expect(omittedNotice(true, undefined, t)).toBe(zh.turnBlocksTruncated)
    expect(omittedNotice(false, undefined, t)).toBeUndefined()
    expect(omittedNotice(true, { dropped: 0, elided: 0 }, t)).toBeUndefined()
    expect(omittedNotice(true, { dropped: 3, elided: 0 }, t)).toBe(zh.turnOmittedDropped.replace('{dropped}', '3'))
    expect(omittedNotice(true, { dropped: 0, elided: 12 }, t)).toBe(zh.turnOmittedElided.replace('{elided}', '12'))
    expect(omittedNotice(true, { dropped: 3, elided: 12 }, t)).toBe(zh.turnOmittedBoth.replace('{dropped}', '3').replace('{elided}', '12'))
    expect(zh.turnBlocksTruncated).not.toContain('未保留')
  })

  it('heads the live turn with the counted notice above its plan (D75)', () => {
    const running = { kind: 'running', startedAt: NOW - 1200, message: '合并清单' } as const
    let push!: (frame: LiveFrame) => void
    const follow: FollowTurn = (_id, _start, listener) => { push = listener; return () => {} }
    const { container } = render(<ChatDetail {...detailProps(fakeSource(detailSnapshot({ entries: [running] })), { followTurn: follow }).injected} />)
    act(() => {
      push({ kind: 'snapshot', seq: 1, text: '', truncated: false, blocksTruncated: true, blocksOmitted: { dropped: 0, elided: 5 },
        plan: { type: 'items', entries: [{ content: '读文件', status: 'in_progress' }] },
        blocks: [{ kind: 'thought', text: '先读' }, { kind: 'tool', toolCallId: 'r1', status: 'completed', startedAt: 1, title: 'Read a.ts', elided: true }] })
    })
    const notice = container.querySelector('[data-blocks-omitted]') as HTMLElement
    expect(notice.textContent).toBe(zh.turnOmittedElided.replace('{elided}', '5'))
    for (const later of ['[data-live-plan]', '[data-live-output]']) {
      const node = container.querySelector(later)
      expect(node, later).not.toBeNull()
      expect(notice.compareDocumentPosition(node as Node) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    }
  })

  it('⑤ renders a live frame with blocks as the timeline, and an older host\'s text-only frame as plain text', () => {
    const running = { kind: 'running', startedAt: NOW - 1200, message: '检查改动' } as const
    let push!: (frame: LiveFrame) => void
    const follow: FollowTurn = (_id, _start, listener) => { push = listener; return () => {} }
    const { container } = render(<ChatDetail {...detailProps(fakeSource(detailSnapshot({ entries: [running] })), { followTurn: follow }).injected} />)
    const box = (): HTMLElement => container.querySelector('[data-live-output]') as HTMLElement
    act(() => { push({ kind: 'snapshot', seq: 1, text: '旧宿主文本', truncated: false }) })
    expect(box().querySelector('[data-turn-blocks]')).toBeNull()
    expect(box().textContent).toBe('旧宿主文本')
    act(() => { push({ kind: 'snapshot', seq: 2, text: '答', truncated: false, blocks: [thought('在想'), { kind: 'text', text: '答' }] }) })
    expect([...box().querySelectorAll('[data-block]')].map(el => el.getAttribute('data-block'))).toEqual(['thought', 'text'])
    // The thought already has text after it, so Auto folded it.
    expect(box().querySelector('[data-thought-body]')).toBeNull()
    act(() => { push({ kind: 'snapshot', seq: 3, text: '', truncated: false, blocks: [] }) })
    expect(box().textContent).toBe(zh.liveWaiting)
  })

  it('⑤b keeps waiting in the live box until a block arrives, with the plan above the box and usage below it (D58 review #7)', () => {
    const running = { kind: 'running', startedAt: NOW - 1200, message: '检查改动' } as const
    let push!: (frame: LiveFrame) => void
    const follow: FollowTurn = (_id, _start, listener) => { push = listener; return () => {} }
    const { container } = render(<ChatDetail {...detailProps(fakeSource(detailSnapshot({ entries: [running] })), { followTurn: follow }).injected} />)
    const box = (): HTMLElement => container.querySelector('[data-live-output]') as HTMLElement
    const plan = { type: 'items', planId: 'p1', entries: [{ content: '读文件', priority: 'high', status: 'completed' }, { content: '改文件', priority: 'high', status: 'in_progress' }] } as const
    // A plan before any block: the box still says it is waiting; the plan sits above the box, not in the auto-following scroller.
    act(() => { push({ kind: 'snapshot', seq: 1, text: '', truncated: false, blocks: [], plan }) })
    expect(box().textContent).toBe(zh.liveWaiting)
    const planEl = container.querySelector('[data-live-plan] [data-turn-plan]') as HTMLElement
    // 1.4.0: PlanPanel defaults to 1 collapsed row showing zero-omitting counts + active item; click expands entries.
    expect(planEl.querySelector('[data-plan-active]')?.textContent).toBe('改文件')
    fireEvent.click(planEl.querySelector('[data-plan-toggle]') as HTMLElement)
    expect([...planEl.querySelectorAll('[data-plan-entry]')].map(el => el.textContent)).toEqual(['读文件高', '改文件高'])
    expect(box().contains(planEl)).toBe(false)
    // Text and usage: usage below the box, also outside it.
    act(() => { push({ kind: 'snapshot', seq: 2, text: '答', truncated: false, blocks: [text('答')], plan, usage: { used: 24529, size: 828400 } }) })
    expect(box().querySelector('[data-block="text"]')).not.toBeNull()
    const usageEl = container.querySelector('[data-live-usage] [data-usage-used]') as HTMLElement
    expect(usageEl.textContent).toBe('上下文已用 3%')
    expect(container.querySelector('[data-live-usage] [data-turn-usage]')?.getAttribute('title')).toContain('24,529')
    expect(box().contains(usageEl)).toBe(false)
    const position = (el: Element): number => [...container.querySelectorAll('*')].indexOf(el)
    expect(position(planEl)).toBeLessThan(position(box()))
    expect(position(box())).toBeLessThan(position(usageEl))
    // A removed plan and a zero-size window draw nothing — no empty frames — and the empty box keeps waiting.
    act(() => { push({ kind: 'snapshot', seq: 3, text: '', truncated: false, blocks: [], plan: { type: 'removed', planId: 'p1' }, usage: { used: 1, size: 0 } }) })
    expect(container.querySelector('[data-live-plan]')).toBeNull()
    expect(container.querySelector('[data-live-usage]')).toBeNull()
    expect(box().textContent).toBe(zh.liveWaiting)
  })
})

describe('structured turn content (D58 Step 3)', () => {
  const PNG = 'iVBORw0KGgo='
  const openTool = (blocks: readonly ViewBlock[], live = false): HTMLElement => {
    const { container } = render(<TurnBlocks blocks={blocks} live={live} t={t} />)
    const card = container.querySelector('[data-block="tool"]') as HTMLElement
    fireEvent.click(within(card).getAllByRole('button')[0] as HTMLElement)
    return container
  }

  it('opens an elided call to its kept input and a note that its output was omitted (D75)', () => {
    const container = openTool([{ kind: 'tool', toolCallId: 'r', status: 'completed', toolKind: 'read', title: 'Read a.ts', startedAt: 1, endedAt: 2, rawInput: { path: 'a.ts' }, elided: true }])
    expect(container.querySelector('[data-tool-elided]')?.textContent).toBe(zh.turnToolElided)
    expect(container.querySelector('[data-tool-input] [data-tool-io-text]')?.textContent).toBe(JSON.stringify({ path: 'a.ts' }, null, 2))
    expect(container.querySelector('[data-tool-output]')).toBeNull()
  })

  it('① renders each diff item as its own official DiffBlock with path, old/new text and the default line cap', () => {
    const container = openTool([{ kind: 'tool', toolCallId: 'e', status: 'completed', toolKind: 'edit', title: 'Edit', startedAt: 1, endedAt: 2, content: [
      { type: 'diff', path: '/w/a.ts', oldText: 'old', newText: 'new' },
      { type: 'diff', path: '/w/new.ts', oldText: null, newText: 'created' },
    ] }])
    const diffs = [...container.querySelectorAll('[data-diff-block]')] as HTMLElement[]
    expect(diffs.map(d => d.getAttribute('data-diff-block'))).toEqual(['/w/a.ts', '/w/new.ts'])
    expect(diffs.map(d => d.textContent)).toEqual(['old→new', '∅→created'])
    expect(diffs.map(d => d.getAttribute('data-max-lines'))).toEqual(['16', '16'])
    expect(container.querySelector('[data-diff-truncated]')).toBeNull()
  })

  it('② renders inline terminal output as the official TerminalBlock with the call\'s command, and a hosted-elsewhere terminal as a placeholder', () => {
    const container = openTool([{ kind: 'tool', toolCallId: 'x', status: 'in_progress', toolKind: 'execute', title: 'Run tests', startedAt: 1,
      rawInput: { command: ['npm', 'test'] }, content: [{ type: 'terminal', terminalId: 'term-1', output: 'PASS 3 tests' }, { type: 'terminal', terminalId: 'term-2' }] }], true)
    const terminal = container.querySelector('[data-terminal-block]') as HTMLElement
    expect(terminal.getAttribute('data-terminal-block')).toBe('npm test')
    expect(terminal.textContent).toBe('PASS 3 tests')
    expect([terminal.getAttribute('data-running'), terminal.getAttribute('data-run-dot'), terminal.getAttribute('data-max-lines')]).toEqual(['true', 'false', '16'])
    expect(container.querySelectorAll('[data-terminal-block]')).toHaveLength(1)
    expect(container.querySelector('[data-placeholder="terminal"]')?.textContent).toBe(zh.turnRemoteTerminal.replace('{id}', 'term-2'))
  })

  it('③ shows a live image as a thumbnail that opens and closes the official lightbox; a non-image MIME type is not shown', () => {
    const { container } = render(<TurnBlocks blocks={[
      { kind: 'content', source: 'agent', block: { type: 'image', mimeType: 'image/png', data: PNG } },
      { kind: 'content', source: 'agent', block: { type: 'image', mimeType: 'text/html', data: PNG } },
    ]} t={t} />)
    const images = [...container.querySelectorAll('img')]
    expect(images.map(img => img.getAttribute('src'))).toEqual([`data:image/png;base64,${PNG}`])
    expect(container.querySelector('[data-placeholder="image"]')?.textContent).toBe(zh.turnUnsupported.replace('{type}', 'text/html'))
    expect(screen.queryByRole('dialog')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: zh.turnImageOpen }))
    expect(screen.getByRole('dialog', { name: zh.turnImageDialog }).getAttribute('data-lightbox')).toBe(`data:image/png;base64,${PNG}`)
    fireEvent.click(screen.getByRole('button', { name: zh.turnImageClose }))
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('④ gives audio and unknown item types a placeholder, a text resource a CodeBlock, and a resource link a PathLabel', () => {
    const { container } = render(<TurnBlocks blocks={[
      { kind: 'content', source: 'agent', block: { type: 'audio', mimeType: 'audio/wav', data: 'AAAA' } },
      { kind: 'content', source: 'agent', block: { type: 'audio-ref', mimeType: 'audio/wav', size: 3 } },
      { kind: 'content', source: 'agent', block: { type: 'hologram', data: 'x' } as never },
      { kind: 'content', source: 'agent', block: { type: 'resource', uri: 'file:///w/a.ts', text: 'const a = 1' } },
      { kind: 'content', source: 'thought', block: { type: 'resource_link', uri: 'file:///w/b.md', name: 'b.md' } },
    ]} t={t} />)
    expect([...container.querySelectorAll('[data-placeholder]')].map(el => [el.getAttribute('data-placeholder'), el.textContent])).toEqual([
      ['audio', zh.turnAudioUnsupported], ['audio-ref', zh.turnAudioUnsupported], ['unknown', zh.turnUnsupported.replace('{type}', 'hologram')],
    ])
    expect(container.querySelector('[data-code-block]')?.getAttribute('data-code-block')).toBe('typescript')
    expect(container.querySelector('[data-code-block]')?.textContent).toBe('const a = 1')
    expect([...container.querySelectorAll('[data-path-label]')].map(el => el.getAttribute('data-path-label'))).toEqual(['/w/a.ts', '/w/b.md'])
  })

  it('⑤ shows a logged image reference as "not saved" with its size and requests nothing', () => {
    const fetchSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)
    const container = openTool([{ kind: 'tool', toolCallId: 's', status: 'completed', title: 'Screenshot', startedAt: 1, endedAt: 2, content: [
      { type: 'content', block: { type: 'image-ref', mimeType: 'image/png', size: 3_000, uri: 'file:///shot.png' } },
      { type: 'content', block: { type: 'resource-ref', uri: 'mem://blob', size: 12 } },
    ] }])
    expect(container.querySelector('[data-placeholder="image-ref"]')?.textContent).toBe(zh.turnImageUnsaved.replace('{size}', '3 KB'))
    expect(container.querySelector('[data-placeholder="resource-ref"]')?.textContent).toBe(zh.turnResourceUnsaved.replace('{uri}', 'mem://blob').replace('{size}', '12 B'))
    expect(container.querySelector('img')).toBeNull()
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('⑥ notes above a cut diff that it only shows the end of the file', () => {
    const container = openTool([{ kind: 'tool', toolCallId: 'e', status: 'completed', startedAt: 1, endedAt: 2, truncated: true,
      content: [{ type: 'diff', path: '/w/big.ts', oldText: '…tail', newText: '…tail2' }] }])
    const note = container.querySelector('[data-diff-truncated]') as HTMLElement
    expect(note.textContent).toBe(zh.turnDiffTruncated)
    expect(note.nextElementSibling?.getAttribute('data-diff-block')).toBe('/w/big.ts')
  })

  it('⑦ merges the three parallel steps: a compaction block renders the divider, a Codex whole-turn diff renders as DiffBlocks, and plan/usage render on their own (D58)', () => {
    // Step 4's divider is reached through the block list; before the merge TurnBlocks returned null for it.
    const compacted = render(<TurnBlocks blocks={[{ kind: 'compaction', compactionId: 'c1', summary: '前面的事说完了', status: 'completed' } as never]} t={t} />)
    expect(compacted.container.querySelector('[data-turn-compaction]')).not.toBeNull()
    compacted.unmount()
    // A unified-diff resource renders in the official CodeBlock diff mode, every row verbatim (D58 review #1):
    // the removed `-- note` line, the binary note and the quoted path all survive; no DiffBlock is reconstructed.
    const unified = 'diff --git a/q.sql b/q.sql\n--- a/q.sql\n+++ b/q.sql\n@@ -1,2 +1,1 @@\n--- note\n select 1;\ndiff --git a/logo.png b/logo.png\nBinary files a/logo.png and b/logo.png differ\ndiff --git "a/\\344.md" "b/\\344.md"\n'
    for (const mimeType of ['text/x-diff', 'text/x-patch']) {
      const diffView = render(<TurnBlocks blocks={[{ kind: 'content', source: 'agent', block: { type: 'resource', uri: 'mem://patch', mimeType, text: unified } }]} t={t} />)
      const code = diffView.container.querySelector('[data-code-block]') as HTMLElement
      expect(code.getAttribute('data-code-block')).toBe('diff')
      expect(code.textContent).toBe(unified)
      expect(diffView.container.querySelector('[data-diff-block]')).toBeNull()
      expect((code.parentElement as HTMLElement).style.maxHeight).toBe('')
      diffView.unmount()
    }
  })
})

describe('three-review fixes, rendering (D58 line B)', () => {
  const tool = (over: Record<string, unknown>) => ({ kind: 'tool' as const, toolCallId: 'x1', status: 'completed' as const, startedAt: 1_000, endedAt: 2_000, ...over }) as never
  const openTool = (blocks: readonly ViewBlock[], live = false): HTMLElement => {
    const { container } = render(<TurnBlocks blocks={blocks} live={live} t={t} />)
    fireEvent.click(within(container.querySelector('[data-block="tool"]') as HTMLElement).getAllByRole('button')[0] as HTMLElement)
    return container
  }
  const openTurn = async (entry: FullEntry, item: Partial<TurnItem>) => {
    const loadEntry = vi.fn(async () => entry)
    const source = { ...fakeSource(detailSnapshot({ entries: [turn(1, { output: entry.kind === 'turn' ? entry.output : '', ...item })] })), loadEntry }
    const view = render(<ChatDetail {...detailProps(source).injected} />)
    return { view, loadEntry, row: view.container.querySelector('[data-focal-turn][data-seq="1"]') as HTMLElement }
  }

  it('B3 fetches a turn that carries only a plan or usage and shows them on the plain-answer path', async () => {
    const entry: FullEntry = { seq: 1, kind: 'turn', message: '问题1', output: '纯文本答复',
      plan: { type: 'items', entries: [{ content: '一步', status: 'completed' }] }, usage: { used: 10, size: 100 } }
    const { loadEntry, row } = await openTurn(entry, { hasMeta: true })
    await vi.waitFor(() => expect(loadEntry).toHaveBeenCalledWith(1))
    await vi.waitFor(() => expect(row.querySelector('[data-usage-used]')).not.toBeNull())
    fireEvent.click(row.querySelector('[data-turn-plan] [data-plan-toggle]') as HTMLElement)
    expect(row.querySelector('[data-turn-plan] [data-plan-entry]')?.textContent).toBe('一步')
    expect(row.querySelector('[data-full="output"]')?.textContent).toBe('纯文本答复')
    expect(row.querySelector('[data-turn-blocks]')).toBeNull()
    // hasMeta is part of the snapshot's content.
    expect(detailSnapshotEqual(detailSnapshot({ entries: [turn(1)] }), detailSnapshot({ entries: [turn(1, { hasMeta: true })] }))).toBe(false)
  })

  it('B4 hides the plain answer only when the timeline ends on a whole text block', async () => {
    const cases: [readonly unknown[], boolean][] = [
      [[{ kind: 'thought', text: '想' }, { kind: 'text', text: '完整答复' }], false],
      [[{ kind: 'text', text: '答复开头' , truncated: 'head' }], true],
      [[{ kind: 'text', text: '过渡' }, { kind: 'tool', toolCallId: 't', status: 'completed', startedAt: 1, endedAt: 2 }], true],
    ]
    for (const [blocks, shown] of cases) {
      const { view, row } = await openTurn({ seq: 1, kind: 'turn', message: 'q', output: '整轮答复', blocks: blocks as never }, { blockCount: blocks.length })
      await vi.waitFor(() => expect(row.querySelector('[data-full="blocks"]')).not.toBeNull())
      expect(row.querySelector('[data-full="blocks"] [data-full="output"]') !== null).toBe(shown)
      view.unmount()
    }
  })

  it('B4 deduplicates a head-truncated final answer when no prior text exists, and keeps the timeline block without output when prior text exists', async () => {
    const tool = (id: string) => ({ kind: 'tool', toolCallId: id, status: 'completed', title: id, startedAt: 1, endedAt: 2 })
    const countOf = (haystack: string | null | undefined, needle: string): number => (haystack ?? '').split(needle).length - 1

    // Multi-tool turn with head-truncated final answer and no prior text: drop trailing truncated block, render full output once below folded process.
    const single = await openTurn({
      seq: 1, kind: 'turn', message: 'q', output: '答复开头，后半段完整结论',
      blocks: [tool('t1'), tool('t2'), { kind: 'text', text: '答复开头', truncated: 'head' }] as never,
    }, { blockCount: 3 })
    await vi.waitFor(() => expect(single.row.querySelector('[data-turn-process-toggle]')).not.toBeNull())
    expect(single.row.querySelector('[data-full="blocks"] [data-full="output"]')?.textContent).toBe('答复开头，后半段完整结论')
    fireEvent.click(single.row.querySelector('[data-turn-process-toggle]') as HTMLElement)
    fireEvent.click(single.row.querySelector('[data-process-group] [data-disclosure-row]') as HTMLElement)
    expect([...single.row.querySelectorAll('[data-tool-id]')].map(el => el.getAttribute('data-tool-id'))).toEqual(['t1', 't2'])
    expect(single.row.querySelector('[data-block="text"]')).toBeNull()
    expect(countOf(single.row.textContent, '答复开头')).toBe(1)
    single.view.unmount()

    // Prior text exists before tools + head-truncated final answer: keep timeline truncated block + tail-omitted note below process, do not append output.
    const multi = await openTurn({
      seq: 1, kind: 'turn', message: 'q', output: '先查配置最终开头，完整结论',
      blocks: [{ kind: 'text', text: '先查配置' }, tool('t1'), { kind: 'text', text: '最终开头', truncated: 'head' }] as never,
    }, { blockCount: 3 })
    await vi.waitFor(() => expect(multi.row.querySelector('[data-turn-process-toggle]')).not.toBeNull())
    expect(multi.row.querySelector('[data-tail-omitted]')).not.toBeNull()
    expect(multi.row.querySelector('[data-full="blocks"] [data-full="output"]')).toBeNull()
    fireEvent.click(multi.row.querySelector('[data-turn-process-toggle]') as HTMLElement)
    expect(countOf(multi.row.textContent, '先查配置')).toBe(1)
    expect(countOf(multi.row.textContent, '最终开头')).toBe(1)
    multi.view.unmount()
  })

  it('B4 names the omitted side of a cut text block: earlier text for a kept tail, later text for a kept head', () => {
    const { container } = render(<TurnBlocks blocks={[{ kind: 'text', text: '尾部', truncated: true }, { kind: 'text', text: '开头', truncated: 'head' as never }]} t={t} />)
    const [tail, head] = [...container.querySelectorAll('[data-block="text"]')] as HTMLElement[]
    expect(tail!.querySelector('[data-head-omitted]')?.textContent).toBe(zh.turnHeadOmitted)
    expect(tail!.querySelector('[data-tail-omitted]')).toBeNull()
    expect(head!.querySelector('[data-tail-omitted]')?.textContent).toBe(zh.turnTailOmitted)
    expect(head!.querySelector('[data-head-omitted]')).toBeNull()
    // The note follows the kept head and precedes the kept tail.
    expect(head!.lastElementChild?.hasAttribute('data-tail-omitted')).toBe(true)
    expect(tail!.firstElementChild?.hasAttribute('data-head-omitted')).toBe(true)
  })

  it('B6 marks a settled turn\'s unfinished call 「未结束」 with a terminal not running; a live one stays running', () => {
    const blocks = [tool({ status: 'in_progress', endedAt: undefined, toolKind: 'execute', rawInput: { command: 'sleep 9' }, content: [{ type: 'terminal', terminalId: 'x1', output: 'zz' }] })]
    const history = openTool(blocks)
    expect(history.querySelector('[data-tag]')?.textContent).toBe(zh.turnToolUnfinished)
    expect(history.querySelector('[data-terminal-block]')?.getAttribute('data-running')).toBe('false')
    cleanup()
    const live = openTool(blocks, true)
    expect(live.querySelector('[data-tag]')?.textContent).toBe(zh.turnToolRunning)
    expect(live.querySelector('[data-terminal-block]')?.getAttribute('data-running')).toBe('true')
    // The record itself is untouched: the block still says in_progress.
    expect(live.querySelector('[data-block="tool"]')?.getAttribute('data-tool-status')).toBe('in_progress')
  })

  it('B7 renders compaction dividers with keys (no React key warning)', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    render(<TurnBlocks blocks={[
      { kind: 'compaction', compactionId: 'c1', summary: '一', status: 'completed' },
      { kind: 'compaction', compactionId: 'c2', summary: '二', status: 'completed' },
    ]} t={t} />)
    expect(error.mock.calls.some(call => String(call[0]).includes('unique "key"'))).toBe(false)
    expect(document.querySelectorAll('[data-turn-compaction]')).toHaveLength(2)
  })

  it('B9 passes the call\'s cwd and settled exit code to the terminal, and no exit code while it runs', () => {
    const settled = openTool([tool({ toolKind: 'execute', rawInput: { command: 'false', cwd: '/w' }, rawOutput: { exitCode: 2, durationMs: 5 },
      content: [{ type: 'terminal', terminalId: 'x1', output: 'boom' }] })])
    const terminal = settled.querySelector('[data-terminal-block]') as HTMLElement
    expect([terminal.getAttribute('data-cwd'), terminal.getAttribute('data-exit-code')]).toEqual(['/w', '2'])
    cleanup()
    const running = openTool([tool({ status: 'in_progress', toolKind: 'execute', rawInput: { command: 'x', cwd: '/w' }, rawOutput: { exitCode: 0 },
      content: [{ type: 'terminal', terminalId: 'x1', output: 'o' }] })], true)
    expect(running.querySelector('[data-terminal-block]')?.hasAttribute('data-exit-code')).toBe(false)
  })

  it('B10 joins consecutive diffs of one file into a single DiffBlock, keeps other files apart, and notes a cut once per tool', () => {
    const container = openTool([tool({ toolKind: 'edit', truncated: true, content: [
      { type: 'diff', path: '/w/a.ts', oldText: 'a1', newText: 'A1' },
      { type: 'diff', path: '/w/a.ts', oldText: 'a2', newText: 'A2' },
      { type: 'diff', path: '/w/b.ts', oldText: null, newText: 'b' },
      { type: 'diff', path: '/w/a.ts', oldText: 'a3', newText: 'A3' },
    ] })])
    const diffs = [...container.querySelectorAll('[data-diff-block]')] as HTMLElement[]
    expect(diffs.map(d => [d.getAttribute('data-diff-block'), d.textContent])).toEqual([
      ['/w/a.ts,/w/a.ts', 'a1→A1|a2→A2'], ['/w/b.ts', '∅→b'], ['/w/a.ts', 'a3→A3'],
    ])
    expect(container.querySelectorAll('[data-diff-truncated]')).toHaveLength(1)
    expect(container.querySelector('[data-diff-truncated]')?.nextElementSibling).toBe(diffs[0])
  })
})

describe('D58 1.0.1 de-boxing & official primitives alignment', () => {
  const running = { kind: 'running', startedAt: NOW - 1200, message: '请检查所有修改并跑单测' } as const

  it('① removes vertical maxHeight and inner vertical scrolling from live output, live plan, and expanded prompts', () => {
    let push!: (frame: LiveFrame) => void
    const follow: FollowTurn = (_id, _start, fn) => { push = fn; return () => {} }
    const { container } = render(
      <ChatDetail {...detailProps(fakeSource(detailSnapshot({ entries: [running, turn(1, { message: '历史指令', output: '历史答复' })] })), { followTurn: follow }).injected} />,
    )
    act(() => {
      push({
        kind: 'snapshot', seq: 1, text: '输出', truncated: false,
        plan: { type: 'items', planId: 'p1', entries: [{ content: '第一步', status: 'in_progress' }] },
        usage: { used: 100, size: 1000 },
        blocks: [{ kind: 'thought', text: '思考' }, { kind: 'text', text: '输出' }],
      })
    })
    const liveOutput = container.querySelector('[data-live-output]') as HTMLElement
    const livePlan = container.querySelector('[data-live-plan]') as HTMLElement
    expect(liveOutput.style.maxHeight).toBe('')
    expect(liveOutput.style.overflowY).toBe('')
    expect(livePlan.style.maxHeight).toBe('')
    expect(livePlan.style.overflowY).toBe('')

    fireEvent.click(screen.getByRole('button', { name: zh.liveShowPrompt }))
    const runningFull = container.querySelector('[data-running-full]') as HTMLElement
    // D80: expanded PromptBrief caps overflowing prompts in a bounded viewport instead of a second fold.
    expect(runningFull.style.maxHeight).toBe('min(360px, 45vh)')
    expect(runningFull.style.overflowY).toBe('auto')
    expect(runningFull.style.overscrollBehaviorY).toBe('auto')

    // In 1.2.1/1.3.1, prior history starts folded into [data-earlier]; open turn 1 and expand its PromptBrief (D80 bounded viewport).
    const earlier = container.querySelector('[data-earlier]') as HTMLElement
    fireEvent.click(within(earlier).getByRole('button'))
    fireEvent.click(screen.getByRole('button', { name: zh.turnToggle.replace('{seq}', '1') }))
    const li1 = container.querySelector('li[data-seq="1"]') as HTMLElement
    fireEvent.click(within(li1).getByRole('button', { name: zh.liveShowPrompt }))
    const histMsg = li1.querySelector('[data-full="message"]') as HTMLElement
    expect(histMsg.style.maxHeight).toBe('min(360px, 45vh)')
    expect(histMsg.style.overflowY).toBe('auto')
    expect(histMsg.style.overscrollBehaviorY).toBe('auto')
  })

  it('② auto-opens the live workspace when entering a running chat detail, omits any live toggle button, and aborts on tab hide (1.2.2)', () => {
    const opened = vi.fn(), stop = vi.fn()
    const follow: FollowTurn = (id, start, fn) => {
      opened(id, start)
      fn({ kind: 'snapshot', seq: 1, text: '实时流内容', truncated: false, blocks: [{ kind: 'text', text: '实时流内容' }] })
      return stop
    }
    let snapshot = detailSnapshot({ entries: [running] })
    const source = { ...fakeSource(snapshot), getSnapshot: () => snapshot }
    const base = detailProps(source, { followTurn: follow }).injected
    const renderDetail = (visible: boolean) => <ChatDetail {...base} useTabInfo={() => ({ tab: { ...base.useTabInfo().tab, visible } })} />
    const view = render(renderDetail(true))
    // Open immediately on mount without clicking any expand button, and never renders a "实时输出" toggle button.
    expect(opened).toHaveBeenCalledTimes(1)
    expect(view.container.querySelector('[data-live-output]')?.textContent).toContain('实时流内容')
    expect(screen.queryByText(zh.liveOutput)).toBeNull()
    // Hiding the tab aborts live watch immediately; subsequent poll while hidden does not re-subscribe.
    view.rerender(renderDetail(false))
    expect(stop).toHaveBeenCalledTimes(1)
    snapshot = detailSnapshot({ entries: [{ ...running }], fetchedAt: NOW + 1000 })
    view.rerender(renderDetail(false))
    expect(opened).toHaveBeenCalledTimes(1)
  })

  it('③ auto-follows on the main scrollport when at bottom, pauses on scroll-up with Pill outside scrollport, and resumes on click', () => {
    let push!: (frame: LiveFrame) => void
    const follow: FollowTurn = (_id, _start, fn) => { push = fn; return () => {} }
    const { container } = render(
      <ChatDetail {...detailProps(fakeSource(detailSnapshot({ entries: [running] })), { followTurn: follow }).injected} />,
    )
    const scrollBody = container.querySelector('[data-detail-scroll]') as HTMLElement
    let height = 500
    Object.defineProperties(scrollBody, {
      scrollHeight: { get: () => height, configurable: true },
      clientHeight: { value: 200, configurable: true },
    })
    scrollBody.scrollTop = 300
    act(() => {
      push({ kind: 'snapshot', seq: 1, text: '第一段', truncated: false, blocks: [{ kind: 'text', text: '第一段' }], usage: { used: 50, size: 100 } })
    })
    expect(scrollBody.scrollTop).toBe(500)
    // User scrolls up: auto-follow pauses and Pill mounts outside [data-detail-scroll] so it never covers UsageBar.
    height = 700
    scrollBody.scrollTop = 100
    fireEvent.scroll(scrollBody)
    act(() => {
      push({ kind: 'snapshot', seq: 2, text: '第二段', truncated: false, blocks: [{ kind: 'text', text: '第二段' }], usage: { used: 80, size: 100 } })
    })
    expect(scrollBody.scrollTop).toBe(100)
    const pill = screen.getByRole('button', { name: zh.liveBottom })
    expect(scrollBody.contains(pill)).toBe(false)
    // Clicking Pill jumps to bottom and resumes auto-follow.
    fireEvent.click(pill)
    expect(scrollBody.scrollTop).toBe(700)
    height = 900
    act(() => {
      push({ kind: 'snapshot', seq: 3, text: '第三段', truncated: false, blocks: [{ kind: 'text', text: '第三段' }], usage: { used: 90, size: 100 } })
    })
    expect(scrollBody.scrollTop).toBe(900)
  })

  it('④ folds long diff resources head/tail (8 + 8 lines) without fixed height and expands all lines on click', () => {
    const lines = Array.from({ length: 24 }, (_, i) => `+line-${i + 1}`)
    const { container } = render(
      <TurnBlocks blocks={[{ kind: 'content', source: 'agent', block: { type: 'resource', uri: 'file:///w/patch.diff', mimeType: 'text/x-diff', text: lines.join('\n') } }]} t={t} />,
    )
    const wrap = container.querySelector('[data-diff-resource]') as HTMLElement
    expect(wrap.style.maxHeight).toBe('')
    expect(wrap.style.overflow).toBe('')
    const foldedBlocks = [...container.querySelectorAll('[data-code-block="diff"]')]
    expect(foldedBlocks).toHaveLength(2)
    expect(foldedBlocks[0]?.textContent).toBe(lines.slice(0, 8).join('\n'))
    expect(foldedBlocks[1]?.textContent).toBe(lines.slice(-8).join('\n'))
    expect(container.textContent).not.toContain('+line-12')
    const expandBtn = container.querySelector('[data-fold-toggle]') as HTMLElement
    expect(expandBtn.textContent).toBe(zh.turnLinesExpand.replace('{count}', '8'))
    fireEvent.click(expandBtn)
    const fullBlocks = [...container.querySelectorAll('[data-code-block="diff"]')]
    expect(fullBlocks).toHaveLength(1)
    expect(fullBlocks[0]?.textContent).toContain('+line-12')
    expect(fullBlocks[0]?.textContent).toBe(lines.join('\n'))
  })

  it('⑤ renders long raw text outputs inside DSH-aligned 150px scrollable ioCard OUT without double folding (D84)', () => {
    const lines = Array.from({ length: 22 }, (_, i) => `raw-row-${i + 1}`)
    const { container } = render(
      <TurnBlocks blocks={[{ kind: 'tool', toolCallId: 'r1', status: 'completed', title: 'Raw', startedAt: 1, endedAt: 2, rawOutput: lines.join('\n') }]} t={t} />,
    )
    const card = container.querySelector('[data-block="tool"]') as HTMLElement
    fireEvent.click(within(card).getAllByRole('button')[0] as HTMLElement)
    const outPane = container.querySelector('[data-tool-output]') as HTMLElement
    expect(outPane.className).toBe('acp-io-section')
    expect(outPane.style.maxHeight).toBe('150px')
    expect(outPane.style.overflowY).toBe('auto')
    expect(container.querySelector('[data-raw-head]')).toBeNull()
    expect(outPane.querySelector('[data-tool-io-text]')?.textContent).toBe(lines.join('\n'))
  })

  it('⑥ uses neutral PromptBrief (no UserMessageBubble), unified TerminalBlock for execute calls (D84), FileTypeIcon, and neutral turnToolTruncated copy', () => {
    const { container } = render(
      <ChatDetail {...detailProps(fakeSource(detailSnapshot({ entries: [running, turn(1, { message: '你好', output: '答复' })] })), { followTurn: () => () => {} }).injected} />,
    )
    // Prompt renders in neutral task brief (zero blue UserMessageBubble); collapsed history card stays slim until expanded.
    expect(container.querySelectorAll('[data-user-bubble]')).toHaveLength(0)
    expect(container.querySelectorAll('[data-prompt-brief]')).toHaveLength(1)
    fireEvent.click(within(container.querySelector('[data-earlier]') as HTMLElement).getByRole('button'))
    expect(container.querySelectorAll('[data-prompt-brief]')).toHaveLength(1)
    fireEvent.click(screen.getByRole('button', { name: zh.turnToggle.replace('{seq}', '1') }))
    expect(container.querySelectorAll('[data-prompt-brief]')).toHaveLength(2)
    expect(container.querySelectorAll('[data-user-bubble]')).toHaveLength(0)
    cleanup()

    const blocks: ViewBlock[] = [
      { kind: 'tool', toolCallId: 'cmd1', status: 'completed', toolKind: 'execute', title: 'pnpm test --reporter=verbose', startedAt: 1, endedAt: 2,
        truncated: true, rawInput: { command: 'pnpm test --reporter=verbose' },
        content: [{ type: 'diff', path: '/w/app.ts', oldText: 'a', newText: 'b' }] },
      { kind: 'content', source: 'agent', block: { type: 'resource_link', uri: 'file:///w/notes.md', name: 'notes.md' } },
    ]
    const view = render(<TurnBlocks blocks={blocks} t={t} />)
    // Folded header uses ellipsis preview rather than CommandText; expanding mounts unified TerminalBlock (D84).
    expect(view.container.querySelector('[data-command-text]')).toBeNull()
    expect(view.container.querySelector('[data-command-preview]')?.textContent).toBe('pnpm test --reporter=verbose')
    fireEvent.click(within(view.container.querySelector('[data-block="tool"]') as HTMLElement).getAllByRole('button')[0] as HTMLElement)
    const term = view.container.querySelector('[data-tool-body] [data-terminal-block]') as HTMLElement
    expect(term).not.toBeNull()
    expect(term.getAttribute('data-terminal-block')).toBe('pnpm test --reporter=verbose')
    expect(term.className).toBe('acp-terminal-body')
    expect(view.container.querySelector('[data-tool-command]')).toBeNull()
    expect(view.container.querySelector('[data-tool-io-card]')).toBeNull()
    const icons = [...view.container.querySelectorAll('[data-file-type-icon]')].map(el => el.getAttribute('data-file-type-icon'))
    expect(icons).toEqual(['/w/app.ts', '/w/notes.md'])
    expect(view.container.querySelector('[data-tool-truncated]')?.textContent).toBe('部分输入或输出已截断')
  })

  it('⑦ preserves compact truncation on sidebar list cards (list view stays brief and zero-stream)', () => {
    const longMsg = '第一行摘要内容\n第二行补充说明\n第三行应该在列表卡里被截掉的内容'
    const row = chat({ chatId: `chat-${UUID_A}`, title: '长会话', inFlight: { chatId: `chat-${UUID_A}`, message: longMsg, startedAt: NOW - 1000 } })
    const { container } = render(<ChatsPanel {...props({ status: 'ready', chats: [row], fetchedAt: NOW })} />)
    expect(container.querySelector('[data-user-bubble]')).toBeNull()
    expect(container.querySelector('[data-live-output]')).toBeNull()
    expect(container.textContent).not.toContain('第三行应该在列表卡里被截掉的内容')
  })
})

describe('live detail body (D46)', () => {
  const running = { kind: 'running', startedAt: NOW - 1200, message: '检查改动' } as const

  it.each([zh, en])('auto-opens a visible running row on entry, and cancels on hide and unmount (D46 / 1.2.2)', copy => {
    const opened = vi.fn(), stop = vi.fn()
    const follow: FollowTurn = (id, start, listener) => {
      opened(id, start)
      listener({ kind: 'snapshot', seq: 1, text: '已读取配置', truncated: true })
      return stop
    }
    const props = detailProps(fakeSource(detailSnapshot({ entries: [running] })), { followTurn: follow, t: translator(copy) }).injected
    const renderDetail = (visible: boolean) => <ChatDetail {...props} useTabInfo={() => ({ tab: { ...props.useTabInfo().tab, visible } })} />
    const view = render(renderDetail(false))
    expect(opened).not.toHaveBeenCalled()
    view.rerender(renderDetail(true))
    expect(opened).toHaveBeenCalledTimes(1)
    const truncatedNote = view.container.querySelector('[data-live-truncated]') as HTMLElement
    expect(truncatedNote).not.toBeNull()
    expect(truncatedNote.textContent).not.toContain('·')
    expect(truncatedNote.textContent).toContain(copy.liveOutput)
    expect(truncatedNote.textContent).toContain(copy.liveTail)
    expect(truncatedNote.querySelector('[data-live-sep][data-shimmer-decoration]')).not.toBeNull()
    expect(screen.getByText('已读取配置')).toBeTruthy()
    view.rerender(renderDetail(false))
    expect(stop).toHaveBeenCalledTimes(1)
    view.rerender(renderDetail(true))
    expect(opened).toHaveBeenCalledTimes(2)
    view.unmount()
    expect(stop).toHaveBeenCalledTimes(2)
  })

  it('warns only on unexpected stream failure and renders the localized fallback without the raw cause', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const cause = new Error('fixture transport disconnected')
    let opens = 0
    const live = new LiveSource(async function* (_, __, signal) {
      if (++opens === 1) await new Promise<void>((_, reject) =>
        signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
      throw cause
    }, vi.fn())
    const follow: FollowTurn = (id, start, fn) => live.subscribe(id, TEST_SESSION, start, fn)
    const { injected } = detailProps(fakeSource(detailSnapshot({ entries: [running] })), { followTurn: follow })
    const renderDetail = (visible: boolean) => <ChatDetail {...injected} useTabInfo={() => ({ tab: { ...injected.useTabInfo().tab, visible } })} />
    const view = render(renderDetail(true))
    // Clean abort on tab hide never warns; re-showing triggers the second stream which fails and warns once.
    await act(async () => { view.rerender(renderDetail(false)) })
    expect(warn).not.toHaveBeenCalled()
    view.rerender(renderDetail(true))
    expect(await screen.findByText(zh.liveError)).toBeTruthy()
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalledWith(`dsh-acp-resume: live output stream failed for chat-${UUID_A}`, cause)
    expect(view.container.textContent).not.toContain(cause.message)
  })

  it('pauses following while scrolled up on the main scrollport and replaces the stream with the logged turn on settled', async () => {
    let snapshot = detailSnapshot({ entries: [running] })
    const logReady = Promise.withResolvers<void>()
    const subscribers = new Set<() => void>()
    const source: DetailSource = { ...fakeSource(snapshot), getSnapshot: () => snapshot,
      subscribe(fn) { subscribers.add(fn); return () => { subscribers.delete(fn) } },
      async refresh() {
        await logReady.promise
        snapshot = detailSnapshot({ entries: [turn(1, { startedAt: running.startedAt, message: running.message, output: '配置检查完成' })] })
        for (const fn of subscribers) fn()
      },
    }
    let push!: (frame: LiveFrame) => void
    const live = new LiveSource(async function* (_, __, signal) {
      let next = Promise.withResolvers<LiveFrame>()
      push = frame => next.resolve(frame)
      yield { kind: 'snapshot', seq: 1, text: '已读取配置', truncated: false }
      while (!signal.aborted) {
        const frame = await next.promise
        next = Promise.withResolvers<LiveFrame>()
        yield frame
      }
    }, () => { void source.refresh() })
    const follow: FollowTurn = (id, start, fn) => live.subscribe(id, TEST_SESSION, start, fn)
    const { container } = render(<ChatDetail {...detailProps(source, { followTurn: follow }).injected} />)
    const scrollBody = container.querySelector('[data-detail-scroll]') as HTMLElement
    const box = container.querySelector('[data-live-output]') as HTMLElement
    await vi.waitFor(() => expect(box.querySelector('[data-streaming="true"]')).toBeTruthy())
    Object.defineProperties(scrollBody, { scrollHeight: { value: 400 }, clientHeight: { value: 100 } })
    scrollBody.scrollTop = 40
    fireEvent.scroll(scrollBody)
    await act(async () => push({ kind: 'snapshot', seq: 2, text: '已读取配置，正在核对', truncated: false }))
    expect(scrollBody.scrollTop).toBe(40)
    expect(screen.getByRole('button', { name: zh.liveBottom })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: zh.liveBottom }))
    expect(scrollBody.scrollTop).toBe(400)
    await act(async () => push({ kind: 'snapshot', seq: 3, text: '已核对', truncated: false }))
    expect(scrollBody.scrollTop).toBe(400)
    await act(async () => push({ kind: 'settled', seq: 4 }))
    expect(screen.getByText(zh.liveSettling)).toBeTruthy()
    expect(box.textContent).toBe('已核对')
    expect(box.querySelector('[data-streaming="false"]')).toBeTruthy()
    expect(container.querySelector('li[data-open]')).toBeNull()
    await act(async () => logReady.resolve())
    expect(container.querySelector('[data-running]')).toBeNull()
    expect(container.querySelector('[data-live-output]')).toBeNull()
    // 1.3.1: focal settled turn stays in place with PromptBrief collapsed as before (never auto-explodes open).
    const focal = container.querySelector('[data-focal-turn]') as HTMLElement
    expect(focal).not.toBeNull()
    expect(focal.querySelector('[data-question]')?.textContent).toBe('检查改动')
    expect(screen.getAllByText('配置检查完成')).toHaveLength(1)
  })

  it('retains the settled tail when an unrelated history arrives; the deleted state takes precedence', () => {
    vi.useFakeTimers()
    let snapshot = detailSnapshot({ entries: [running] })
    let push!: (frame: LiveFrame) => void
    const source = { ...fakeSource(snapshot), getSnapshot: () => snapshot }
    const follow: FollowTurn = (_id, _at, fn) => { push = fn; return () => {} }
    const { injected } = detailProps(source, { followTurn: follow })
    const view = render(<ChatDetail {...injected} />)
    act(() => { push({ kind: 'snapshot', seq: 1, text: '末帧', truncated: false }); push({ kind: 'settled', seq: 2 }) })
    snapshot = detailSnapshot({ entries: [turn(7)] })
    view.rerender(<ChatDetail {...injected} />)
    expect(screen.getByText(zh.liveSettling)).toBeTruthy()
    act(() => vi.advanceTimersByTime(3000))
    expect(screen.getByText(zh.liveMissing)).toBeTruthy()
    expect(screen.getByText('末帧')).toBeTruthy()
    expect(view.container.querySelector('li[data-open]')).toBeNull()
    snapshot = { status: 'gone', entries: [], total: 0 }
    view.rerender(<ChatDetail {...injected} />)
    expect(screen.getByText(zh.goneTitle)).toBeTruthy()
    expect(screen.queryByText('末帧')).toBeNull()
  })

  it('aborts live watch when the detail tab becomes hidden and still hands off cleanly when settled (D46 / 1.2.2)', () => {
    const stop = vi.fn()
    let snapshot = detailSnapshot({ entries: [running] })
    const source = { ...fakeSource(snapshot), getSnapshot: () => snapshot }
    const { injected } = detailProps(source, { followTurn: () => stop })
    const renderDetail = (visible: boolean) => <ChatDetail {...injected} useTabInfo={() => ({ tab: { ...injected.useTabInfo().tab, visible } })} />
    const view = render(renderDetail(true))
    view.rerender(renderDetail(false))
    expect(stop).toHaveBeenCalledTimes(1)
    snapshot = detailSnapshot({ entries: [turn(8, { startedAt: running.startedAt })] })
    view.rerender(renderDetail(true))
    expect(view.container.querySelector('[data-running]')).toBeNull()
    expect(view.container.querySelector('[data-seq="8"]')?.hasAttribute('data-open')).toBe(true)
  })

  it('shares one stream per viewer session/chat/turn and aborts only on last unsubscribe', async () => {
    const signals: AbortSignal[] = []
    const source = new LiveSource(async function* (_, __, signal) {
      signals.push(signal)
      await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
    }, vi.fn())
    const first = source.subscribe('chat', 'owner', NOW, vi.fn())
    const second = source.subscribe('chat', 'owner', NOW, vi.fn())
    expect(signals).toHaveLength(1)
    first()
    expect(signals[0]?.aborted).toBe(false)
    second()
    expect(signals[0]?.aborted).toBe(true)
  })

  it('does not open watch for the list or a restored chip title', async () => {
    const watch = vi.fn<WatchRemote['acpResume']['watch']>()
    const { list, title, ctx } = await panelConnection({ call: async (_, endpoint) => {
      if (endpoint.endsWith('/features')) return { ok: true, value: defaultFeatureView.features }
      if (endpoint.endsWith('/turns')) return { ok: true, value: detailSnapshot({ entries: [running] }) }
      if (endpoint.endsWith('/backends')) return { ok: true, value: backendFixture }
      if (!endpoint.endsWith('/list')) return { ok: true, value: [] }
      return { ok: true, value: [chat({ inFlight: { chatId: 'chat', message: running.message, startedAt: NOW } })] }
    } }, { $mount: async () => () => {}, acpResume: { watch } })
    try {
      renderBody(list)
      render(<ChatDetailTitle {...title} useTabInfo={tabInfo(chatAddress('chat-' + UUID_A)).hook} />)
      await screen.findByText('审阅')
      expect(watch).not.toHaveBeenCalled()
    } finally { cleanup(); await ctx.fiber.dispose() }
})
})

describe('ChatsPanel header icons and settings drawer (D47 Step 2)', () => {
  function readyForm(value: Record<string, unknown>) {
    const snapshot = { status: 'ready', writable: true, revision: 1, value }
    return {
      getSnapshot: () => snapshot,
      subscribe: () => () => {},
      mutate: vi.fn(async () => true),
    }
  }

  function settingsForms() {
    return () => ({
      main: readyForm({ roles: true, workflow: false }),
      dispatcher: readyForm({ dispatcherTools: { web: true }, dispatcherPrompt: { extraRules: '', overrideRules: false } }),
    })
  }

  it('renders official refresh icon button, never renders a settings gear, and never mounts inline ProfileSettings (D63-D / 1.2.1)', () => {
    const refresh = vi.fn()
    const { container } = render(<ChatsPanel {...props(ready([]), { refresh, profileForms: settingsForms() })} />)
    const header = container.querySelector('[data-section="header"]') as HTMLElement
    const refreshBtn = screen.getByRole('button', { name: zh.refresh })
    expect(refreshBtn.querySelector('[data-icon="refresh"]')).toBeTruthy()
    expect(within(header).getAllByRole('button')).toHaveLength(1)
    expect(container.querySelector('[data-icon="settings"]')).toBeNull()
    expect(screen.queryByRole('button', { name: zh.profileSettings })).toBeNull()
    expect(screen.queryByRole('button', { name: zh.openPluginSettings })).toBeNull()
    expect(container.querySelector('[data-profile-settings]')).toBeNull()
    expect(container.textContent).not.toContain('⚙')
    fireEvent.click(refreshBtn)
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('keeps zh and en locale dictionaries complete with identical keys and non-empty strings', () => {
    const zhKeys = Object.keys(zh).sort()
    const enKeys = Object.keys(en).sort()
    expect(enKeys).toEqual(zhKeys)
    for (const key of zhKeys as PanelCopyKey[]) {
      expect(zh[key].trim().length).toBeGreaterThan(0)
      expect(en[key].trim().length).toBeGreaterThan(0)
    }
  })
})

describe('owner short id in hover text (D20 2026-12-02)', () => {
  // Host-shaped ids: DSH mints every session id as `session-<uuid>`.
  const OWNER_A = 'session-4b73dbf3-1111-4111-8111-aaaaaaaaaaaa'
  const OWNER_B = 'session-9e01c2d4-2222-4222-8222-bbbbbbbbbbbb'
  const reviewer = (ownerSessionId: string | undefined, chatId: string): PanelChat => chat({ chatId, label: 'reviewer', ownerSessionId })
  const detailHint = (target: PanelChat): string => {
    const view = render(<ChatDetail {...detailProps(fakeSource(detailSnapshot({ chat: target })), {}, tabInfo(chatAddress(target.chatId))).injected} />)
    const hint = within(view.container).getByRole('heading', { level: 2 }).getAttribute('title') ?? ''
    view.unmount()
    return hint
  }
  const cardHint = (target: PanelChat, viewer: string): string => {
    const view = render(<ChatsPanel {...props(ready([target]), { currentSessionId: viewer })} />)
    const hint = (view.container.querySelector(`li[data-chat-id="${target.chatId}"]`) as HTMLElement).getAttribute('title') ?? ''
    view.unmount()
    return hint
  }

  it('① the detail title hover names the owner by the 8 characters after `session-`, so two sessions\' reviewer tabs differ', () => {
    const a = detailHint(reviewer(OWNER_A, `chat-${UUID_A}`))
    const b = detailHint(reviewer(OWNER_B, `chat-${UUID_B}`))
    expect(a.split('\n')).toEqual([`chat-${UUID_A}`, 'owner 4b73dbf3', 'cwd /tmp', '远端 4fb07582-1111-4111-8111-111111111111', '活跃'])
    expect(b.split('\n')[1]).toBe('owner 9e01c2d4')
  })

  it('② the list card hover ends with the same owner line', () => {
    const hint = cardHint(reviewer(OWNER_A, `chat-${UUID_A}`), OWNER_A)
    expect(hint.split('\n').at(-1)).toBe('owner 4b73dbf3')
    expect(hint.split('\n').filter(line => line.startsWith('owner '))).toHaveLength(1)
  })

  it('③ a chat recorded without an owner (or with an empty one) shows no owner line on the detail page', () => {
    for (const owner of [undefined, '']) {
      const lines = detailHint(reviewer(owner, `chat-${UUID_A}`)).split('\n')
      expect(lines).toEqual([`chat-${UUID_A}`, 'cwd /tmp', '远端 4fb07582-1111-4111-8111-111111111111', '活跃'])
    }
  })

  it('④ neither hover carries the full owner id, its uuid, or the `session-` prefix', () => {
    const hints = [detailHint(reviewer(OWNER_A, `chat-${UUID_A}`)), cardHint(reviewer(OWNER_A, `chat-${UUID_A}`), OWNER_A)]
    for (const hint of hints) {
      expect(hint).not.toContain(OWNER_A)
      expect(hint).not.toContain('4b73dbf3-1111')
      expect(hint).not.toContain('session-')
    }
  })

  it('⑤ shortOwner: strips the host prefix, cuts to 8, and gives nothing for a missing owner; en uses the same line', () => {
    expect(shortOwner(undefined)).toBeUndefined()
    expect(shortOwner('')).toBeUndefined()
    expect(shortOwner(OWNER_A)).toBe('4b73dbf3')
    expect(shortOwner('session-1')).toBe('1')
    expect(shortOwner('4b73dbf3-1111-4111-8111-aaaaaaaaaaaa')).toBe('4b73dbf3')
    expect(shortOwner('session-')).toBe('session-')
    expect(translator(en)('owner', { id: '4b73dbf3' })).toBe('owner 4b73dbf3')
  })
})

describe('list and team card animation pause (D55)', () => {
  const running = (chatId: string, extra: Partial<PanelChat> = {}): PanelChat =>
    chat({ chatId, inFlight: { chatId, message: '长任务', startedAt: NOW - 5_000 }, ...extra })
  const workflows: WorkflowsSnapshot = {
    status: 'ready', fetchedAt: NOW, recent: [],
    running: [{ runId: 'run-live', template: 'dual_review', startedAt: NOW - 60_000, currentStep: 'a', steps: [{ id: 'a', members: [{ role: '审核员A' }] }] }],
  }
  const workflowsFor = (): Observable<WorkflowsSnapshot> => ({ getSnapshot: () => workflows, subscribe: () => () => {} })
  /** The panel at tab visibility `visible` (`undefined` leaves the field out, as the shell does before it reports). */
  const panel = (visible: boolean | undefined, chats: readonly PanelChat[]): ReactNode => {
    const info = tabInfo()
    const useTabInfo: TabInfoHook = visible === undefined ? info.hook : () => ({ tab: { ...info.hook().tab, visible } })
    return <ChatsPanel {...props(ready(chats), { useTabInfo, workflowsFor })} />
  }
  const offscreen = (el: Element | null): boolean => {
    expect(el).not.toBeNull()
    return (el as HTMLElement).hasAttribute('data-detail-offscreen')
  }

  it('① marks running and released chat cards and the workflow block offscreen while the panel tab is hidden', () => {
    const { container } = render(panel(false, [running('chat-run'), chat({ chatId: 'chat-gone', active: false })]))
    fireEvent.click(screen.getByRole('button', { name: '已释放 (1) 展开' }))
    expect(container.querySelector('li[data-chat-id="chat-run"] [data-dot="ongoing"]')).not.toBeNull()
    expect(offscreen(container.querySelector('li[data-chat-id="chat-run"]'))).toBe(true)
    expect(offscreen(container.querySelector('li[data-chat-id="chat-gone"]'))).toBe(true)
    expect(offscreen(container.querySelector('[data-workflows]'))).toBe(true)
  })

  it('② leaves the cards and the workflow block unmarked while the tab is visible or has not reported visibility', () => {
    const view = render(panel(true, [running('chat-run'), chat({ chatId: 'chat-gone', active: false })]))
    fireEvent.click(screen.getByRole('button', { name: '已释放 (1) 展开' }))
    const marks = (): boolean[] => ['li[data-chat-id="chat-run"]', 'li[data-chat-id="chat-gone"]', '[data-workflows]']
      .map(selector => offscreen(view.container.querySelector(selector)))
    expect(marks()).toEqual([false, false, false])
    view.rerender(panel(undefined, [running('chat-run'), chat({ chatId: 'chat-gone', active: false })]))
    expect(marks()).toEqual([false, false, false])
  })

  it('③ marks team role cards while the tab is hidden and clears them when it shows again', () => {
    const chats = [running('chat-role-run', { role: 'coder' }), chat({ chatId: 'chat-role-idle', role: 'planner' })]
    const view = render(panel(false, chats))
    const role = (name: string): Element | null => view.container.querySelector(`li[data-team-role="${name}"]`)
    expect(view.container.querySelector('[data-section="running-pinned"] li[data-team-role="coder"]')).not.toBeNull()
    expect(view.container.querySelector('[data-section="team"] li[data-team-role="planner"]')).not.toBeNull()
    expect(role('coder')?.querySelector('[data-dot="ongoing"]')).not.toBeNull()
    expect([offscreen(role('coder')), offscreen(role('planner'))]).toEqual([true, true])
    view.rerender(panel(true, chats))
    expect([offscreen(role('coder')), offscreen(role('planner'))]).toEqual([false, false])
  })

  it('④ marks only the element its own IntersectionObserver reports out of view, and disconnects every observer on unmount', () => {
    interface Observed { readonly callback: IntersectionObserverCallback; readonly options: IntersectionObserverInit | undefined; readonly targets: Element[]; disconnected: boolean }
    const observers: Observed[] = []
    class MockIntersectionObserver {
      private readonly record: Observed
      constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
        this.record = { callback, options, targets: [], disconnected: false }
        observers.push(this.record)
      }
      observe(el: Element) { this.record.targets.push(el) }
      unobserve() {}
      disconnect() { this.record.disconnected = true }
      takeRecords() { return [] }
      readonly root = null
      readonly rootMargin = ''
      readonly thresholds = []
    }
    vi.stubGlobal('IntersectionObserver', MockIntersectionObserver)

    const view = render(panel(true, [running('chat-a'), running('chat-b'), running('chat-role-run', { role: 'coder' })]))
    const find = (selector: string): HTMLElement => view.container.querySelector(selector) as HTMLElement
    const a = find('li[data-chat-id="chat-a"]')
    const b = find('li[data-chat-id="chat-b"]')
    const role = find('li[data-team-role="coder"]')
    const block = find('[data-workflows]')
    const observerOf = (el: Element): Observed | undefined => observers.find(o => o.targets.includes(el))
    expect([a, b, role, block].map(el => observerOf(el) !== undefined)).toEqual([true, true, true, true])
    // No root: the nearest scrolling ancestors clip the target, so the same hook serves every list.
    expect(observers.every(o => o.options?.root === undefined)).toBe(true)
    const report = (el: Element, isIntersecting: boolean): void => {
      act(() => { observerOf(el)?.callback([{ isIntersecting, target: el } as unknown as IntersectionObserverEntry], {} as IntersectionObserver) })
    }

    report(a, false)
    expect([a, b, role, block].map(offscreen)).toEqual([true, false, false, false])
    report(role, false)
    report(block, false)
    expect([a, b, role, block].map(offscreen)).toEqual([true, false, true, true])
    report(a, true)
    report(role, true)
    expect([a, b, role, block].map(offscreen)).toEqual([false, false, false, true])

    const created = observers.length
    view.unmount()
    expect(observers.filter(o => o.disconnected)).toHaveLength(created)
  })

  it('⑤ injects the pause rule itself, so marked cards stop without a detail tab mounted', () => {
    render(panel(true, [running('chat-run')]))
    const css = [...document.head.querySelectorAll(`style[${COMPACT_STYLE_ATTR}]`)].map(el => el.textContent).join('\n')
    expect(css).toContain('[data-detail-offscreen] svg[data-state="ongoing"] > g')
    expect(css).toContain('[data-detail-offscreen] [data-shimmer] > [inert] > span')
    expect(css).toContain('animation-play-state: paused !important')
    expect(css).not.toContain('[data-detail-offscreen] *')
  })
})

describe('still running dots outside the detail page (D56)', () => {
  const running = (chatId: string, extra: Partial<PanelChat> = {}): PanelChat =>
    chat({ chatId, inFlight: { chatId, message: '长任务', startedAt: NOW - 5_000 }, ...extra })
  const workflows: WorkflowsSnapshot = {
    status: 'ready', fetchedAt: NOW, recent: [],
    running: [{ runId: 'run-live', template: 'dual_review', startedAt: NOW - 60_000, currentStep: 'a', steps: [{ id: 'a', members: [{ role: '审核员A' }] }] }],
  }
  const workflowsFor = (): Observable<WorkflowsSnapshot> => ({ getSnapshot: () => workflows, subscribe: () => () => {} })
  const visiblePanel = (chats: readonly PanelChat[]): ReactNode => {
    const info = tabInfo()
    return <ChatsPanel {...props(ready(chats), { useTabInfo: () => ({ tab: { ...info.hook().tab, visible: true } }), workflowsFor })} />
  }
  const still = (el: Element | null): boolean => {
    expect(el).not.toBeNull()
    return (el as HTMLElement).hasAttribute('data-dot-still')
  }

  it('① stills the running dots of list cards and workflow rows and members while the tab is visible and the card is in view', () => {
    const { container } = render(visiblePanel([running('chat-run')]))
    const card = container.querySelector('li[data-chat-id="chat-run"]') as HTMLElement
    // Visible and in view: D55 leaves the card unmarked, D56 still stops the loader.
    expect(card.hasAttribute('data-detail-offscreen')).toBe(false)
    expect(card.querySelector('[data-dot="ongoing"] [data-state-dot]')?.getAttribute('data-state')).toBe('ongoing')
    expect(still(card.querySelector('[data-dot="ongoing"]'))).toBe(true)
    const run = container.querySelector('[data-workflow="run-live"]') as HTMLElement
    fireEvent.click(within(run).getByRole('button', { name: '展开工作流 dual_review' }))
    expect(still(run.querySelector('button [data-dot="ongoing"]'))).toBe(true)
    expect(still(run.querySelector('[data-member] [data-dot="ongoing"]'))).toBe(true)
  })

  it('② stills the running dot of a team role card while the tab is visible and the card is in view', () => {
    const { container } = render(visiblePanel([running('chat-role-run', { role: 'coder' })]))
    const card = container.querySelector('[data-section="running-pinned"] li[data-team-role="coder"]') as HTMLElement
    expect(card.hasAttribute('data-detail-offscreen')).toBe(false)
    expect(card.querySelector('[data-dot="ongoing"] [data-state-dot]')?.getAttribute('data-state')).toBe('ongoing')
    expect(still(card.querySelector('[data-dot="ongoing"]'))).toBe(true)
  })

  it('③ keeps the detail page loaders animated: neither the running workspace nor the header dot is stilled', () => {
    const entry: RunningItem = { kind: 'running', startedAt: NOW - 5_000, message: '长任务' }
    const { container } = render(<ChatDetail {...detailProps(fakeSource(detailSnapshot({ entries: [entry, turn(1)] }))).injected} />)
    expect(still(container.querySelector('[data-live-section] [data-dot="ongoing"]'))).toBe(false)
    expect(still(container.querySelector('header [data-dot="ongoing"]'))).toBe(false)
  })

  it('④ leaves settled dots as before: done, error and released keep their official state', () => {
    const { container } = render(visiblePanel([
      chat({ chatId: 'chat-done', lastCompleted: true }),
      chat({ chatId: 'chat-err', attention: 'error' }),
      chat({ chatId: 'chat-gone', active: false }),
    ]))
    fireEvent.click(screen.getByRole('button', { name: '已释放 (1) 展开' }))
    const dot = (chatId: string): readonly [string | null | undefined, string | null | undefined] => {
      const outer = container.querySelector(`li[data-chat-id="${chatId}"] [data-dot]`)
      return [outer?.getAttribute('data-dot'), outer?.querySelector('[data-state-dot]')?.getAttribute('data-state')]
    }
    expect([dot('chat-done'), dot('chat-err'), dot('chat-gone')]).toEqual([['done', 'done'], ['error', 'error'], ['released', 'idle']])
  })

  it('⑤ removes the animations instead of pausing them, so the loader stops even though StateDot pins its start time on mount', () => {
    render(visiblePanel([running('chat-run')]))
    const css = [...document.head.querySelectorAll(`style[${COMPACT_STYLE_ATTR}]`)].map(el => el.textContent).join('\n')
    expect(css).toContain('[data-dot-still] svg[data-state="ongoing"] > g, [data-dot-still] svg[data-state="ongoing"] > g > circle { animation: none !important; }')
    expect(css).not.toContain('[data-dot-still] *')
    expect(css).not.toMatch(/\[data-dot-still\][^{]*\{[^}]*animation-play-state/)
  })
})

describe('TeamSection & mutual exclusion (D47 Step 5)', () => {
  const fiveStates = (): PanelChat[] => [
    chat({
      chatId: 'chat-role-idle',
      role: 'planner',
      active: true,
      lastActive: NOW - 5 * 60_000,
    }),
    chat({
      chatId: 'chat-role-done',
      role: 'reviewer',
      active: false,
      lastActive: NOW - 2 * 60_000,
      latestTurn: {
        seq: 2,
        startedAt: NOW - 150_000,
        at: NOW - 120_000,
        message: '**审核 D47 改动**',
        output: '结论：`3 处边界` 已核实无误。',
        stopReason: 'completed',
        freshSession: false,
      },
    }),
    chat({
      chatId: 'chat-role-cancel',
      role: 'auditor',
      active: true,
      latestTurn: {
        seq: 1,
        startedAt: NOW - 80_000,
        at: NOW - 60_000,
        message: '检查配置',
        output: '部分完成',
        stopReason: 'aborted',
        freshSession: false,
      },
    }),
    chat({
      chatId: 'chat-role-err',
      role: 'researcher',
      active: false,
      attention: 'error',
      latestTurn: {
        seq: 1,
        startedAt: NOW - 50_000,
        at: NOW - 40_000,
        message: '调研组件',
        output: '',
        stopReason: 'error',
        freshSession: false,
      },
    }),
    chat({
      chatId: 'chat-role-run',
      role: 'coder',
      active: true,
      inFlight: { chatId: 'chat-role-run', message: '## 修复 **超时** 用例', startedAt: NOW - 80_000 },
    }),
  ]

  it('shows unconfigured hint when no roles exist, pins running/error roles at top, keeps active roles in team, and moves released roles to bottom released group (1.3.0)', () => {
    const { container, rerender } = render(<ChatsPanel {...props(ready([chat()]))} />)
    expect(container.querySelector('[data-section="team"]')?.getAttribute('data-team-mode')).toBe('unconfigured')
    expect(within(container.querySelector('[data-section="active-chats"]') as HTMLElement).getByRole('heading', { level: 3 }).textContent).toBe(zh.activeChatsHeading)

    rerender(<ChatsPanel {...props(ready(fiveStates()))} />)
    const pinned = container.querySelector('[data-section="running-pinned"]') as HTMLElement
    const section = container.querySelector('[data-section="team"]') as HTMLElement
    expect(pinned).toBeTruthy()
    expect(section).toBeTruthy()
    expect(within(section).getByRole('heading', { level: 3 }).textContent).toBe(zh.teamHeading)
    // Running (`coder`) and active error (`researcher`) are pinned at top; `auditor` (cancelled) & `planner` (idle) remain in team; released `reviewer` moves to bottom "已释放".
    const pinnedCards = [...pinned.querySelectorAll('[data-team-role]')] as HTMLElement[]
    const teamCards = [...section.querySelectorAll('[data-team-role]')] as HTMLElement[]
    expect(pinnedCards.map(c => [c.getAttribute('data-team-role'), c.getAttribute('data-team-state'), c.querySelector('[data-dot]')?.getAttribute('data-dot')])).toEqual([
      ['coder', 'running', 'ongoing'],
      ['researcher', 'error', 'error'],
    ])
    expect(teamCards.map(c => [c.getAttribute('data-team-role'), c.getAttribute('data-team-state'), c.querySelector('[data-dot]')?.getAttribute('data-dot')])).toEqual([
      ['auditor', 'cancelled', 'warning'],
      ['planner', 'idle', 'idle'],
    ])
    expect([...pinnedCards, ...teamCards].every(c => !(c.querySelector('[data-panel-card]') as HTMLElement).style.borderLeft.includes('3px'))).toBe(true)
    // Verify zh rendered copy (2-line slimmed cards: no standalone teamRunningHint or teamRoleReleased line).
    expect(pinnedCards[0]?.querySelector('[data-team-task]')?.textContent).toBe('↗ 修复 超时 用例')
    expect(pinnedCards[0]?.querySelector('[data-team-hint]')).toBeNull()
    expect(within(pinnedCards[1]!).getByText(zh.stopError)).toBeTruthy()
    expect(pinnedCards[1]?.querySelector('[data-team-reply]')?.textContent).toBe(zh.noAnswer)
    expect(within(teamCards[0]!).getByText(zh.stopAborted)).toBeTruthy()
    expect(teamCards[1]?.querySelector('[data-team-hint]')?.textContent).toBe(zh.teamIdleHint)

    // Released `reviewer` is folded in bottom "已释放 (1)" with a role badge and no standalone released line.
    const releasedToggle = screen.getByRole('button', { name: '已释放 (1) 展开' })
    fireEvent.click(releasedToggle)
    const reviewerRow = container.querySelector('[data-section="released-chats"] li[data-chat-id="chat-role-done"]') as HTMLElement
    expect(reviewerRow).toBeTruthy()
    expect(reviewerRow.querySelector('[data-role-badge="reviewer"]')?.textContent).toBe('reviewer')
    expect(reviewerRow.querySelector('[data-team-released]')).toBeNull()
    expect(reviewerRow.querySelector('[data-preview]')?.textContent).toBe('结论：3 处边界 已核实无误。')

    // Verify en rendered copy across pinned, team, and released.
    rerender(<ChatsPanel {...props(ready(fiveStates()), { t: translator(en) })} />)
    expect(within(container.querySelector('[data-section="team"]') as HTMLElement).getByRole('heading', { level: 3 }).textContent).toBe(en.teamHeading)
    const enPinned = [...container.querySelectorAll('[data-section="running-pinned"] [data-team-role]')] as HTMLElement[]
    const enTeam = [...container.querySelectorAll('[data-section="team"] [data-team-role]')] as HTMLElement[]
    expect(within(enPinned[1]!).getByText(en.stopError)).toBeTruthy()
    expect(enPinned[1]?.querySelector('[data-team-reply]')?.textContent).toBe(en.noAnswer)
    expect(within(enTeam[0]!).getByText(en.stopAborted)).toBeTruthy()
    expect(enTeam[1]?.querySelector('[data-team-hint]')?.textContent).toBe(en.teamIdleHint)
  })

  it('mutually excludes team chats from standalone lists, enforces owner isolation, unifies released roles at bottom, and keeps 1.3.0 section order', () => {
    const view = { status: 'ready', checking: false, data: backendFixture } as const
    const backendStatus = { getSnapshot: () => view, subscribe: () => () => {}, check: vi.fn(async () => {}) }
    const wfSnapshot: WorkflowsSnapshot = {
      status: 'ready',
      fetchedAt: NOW,
      running: [{ runId: 'r1', template: 'dual_review', startedAt: NOW - 10_000, currentStep: 'review', steps: [] }],
      recent: [],
    }
    const rows = [
      chat({ chatId: 'chat-role-live', role: 'coder', active: true }),
      chat({ chatId: 'chat-role-rel', role: 'reviewer', active: false, lastActive: NOW - 1_000 }),
      chat({ chatId: 'chat-free-live', active: true, title: '临时会话' }),
      chat({ chatId: 'chat-free-rel', active: false, title: '旧自由会话', lastActive: NOW - 2_000 }),
      chat({ chatId: 'chat-other-owner', ownerSessionId: OTHER_SESSION, role: 'alien', active: true }),
    ]
    const { container } = render(<ChatsPanel {...props(ready(rows), {
      backendStatus,
      workflowsFor: () => ({ getSnapshot: () => wfSnapshot, subscribe: () => () => {} }),
    })} />)
    // 1.3.0 authoritative DOM order: running-pinned (running workflow) sits above team.
    const order = [...container.querySelectorAll('[data-section]')].map(el => el.getAttribute('data-section'))
    expect(order).toEqual(['header', 'running-pinned', 'team', 'active-chats', 'backend', 'released-chats'])
    // Standalone active section title switches to "其他活跃会话".
    expect(within(container.querySelector('[data-section="active-chats"]') as HTMLElement).getByRole('heading', { level: 3 }).textContent).toBe(zh.otherActiveChatsHeading)

    // Released team role + released standalone chat both sit under bottom "已释放 (2)"; zero duplicate chatIds and cross-owner absent.
    fireEvent.click(screen.getByRole('button', { name: '已释放 (2) 展开' }))
    const allRenderedIds = [...container.querySelectorAll('[data-chat-id]')].map(el => el.getAttribute('data-chat-id'))
    expect(new Set(allRenderedIds).size).toBe(allRenderedIds.length)
    expect(allRenderedIds).toEqual(['chat-role-live', 'chat-free-live', 'chat-role-rel', 'chat-free-rel'])
    expect(container.querySelector('[data-section="released-chats"] [data-role-badge="reviewer"]')?.textContent).toBe('reviewer')
    expect(container.querySelector('[data-chat-id="chat-other-owner"]')).toBeNull()
  })

  it('offers remote delete on a team card only with the capability, and passes remote=true without opening detail (D54)', async () => {
    const info = tabInfo()
    const p = props(ready([chat({ chatId: 'chat-role-remote', role: 'coder', active: true, remoteDelete: 'supported' })]), { useTabInfo: info.hook })
    const { container } = render(<ChatsPanel {...p} />)
    const card = container.querySelector('[data-team-role="coder"]') as HTMLElement
    fireEvent.click(within(card).getByRole('button', { name: zh.moreActions }))
    await act(async () => { fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: zh.remoteDeleteMenu })) })
    await act(async () => { fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: zh.remoteDeleteMenu })) })
    expect(p.purge).toHaveBeenCalledWith('chat-role-remote', true)
    expect(info.openResource).not.toHaveBeenCalled()
  })

  it('tells the user when an idle role card is shadowed by a same-labelled standalone chat, instead of two silent same-named cards (D54)', () => {
    const snapshot = { ...ready([
      chat({ chatId: 'chat-bound', role: 'reviewer', label: 'reviewer' }),
      // Dispatched with the role's NAME as a plain label — no roster binding, so it is a standalone chat.
      chat({ chatId: 'chat-shadow', label: 'impl-storage', active: true, inFlight: { chatId: 'chat-shadow', message: 'go', startedAt: NOW } }),
    ]), teamRoles: ['reviewer', 'impl-storage'] as const }
    const { container } = render(<ChatsPanel {...props(snapshot)} />)
    const card = container.querySelector('[data-team-role="impl-storage"]') as HTMLElement
    expect(card.getAttribute('data-team-shadowed')).toBe('')
    expect(card.querySelector('[data-team-hint]')?.textContent).toBe('角色未派工——下方有一个同名的普通会话,它不是团队成员;要派工请用 send 的 role 参数')
    // The bound role card keeps the ordinary copy.
    expect(container.querySelector('[data-team-role="reviewer"] [data-team-hint]')?.textContent).not.toBe('角色未派工——下方有一个同名的普通会话,它不是团队成员;要派工请用 send 的 role 参数')
  })

  it('opens detail when clicking a team card and executes release/delete from its ⋯ menu without opening detail', async () => {
    const info = tabInfo()
    const p = props(ready([chat({ chatId: 'chat-role-click', role: 'coder', active: true })]), { useTabInfo: info.hook })
    const { container } = render(<ChatsPanel {...p} />)
    const card = container.querySelector('[data-team-role="coder"]') as HTMLElement
    fireEvent.click(card)
    expect(info.openResource).toHaveBeenCalledTimes(1)
    expect(info.openResource).toHaveBeenCalledWith(chatAddress('chat-role-click'))

    fireEvent.click(within(card).getByRole('button', { name: zh.moreActions }))
    await act(async () => { fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: zh.releaseProcess })) })
    expect(p.close).toHaveBeenCalledWith('chat-role-click')
    expect(info.openResource).toHaveBeenCalledTimes(1)
  })

  it('does not increase acpResume/list polling frequency when rendering team chats', async () => {
    vi.useFakeTimers()
    const standaloneRpc = mockRpc(() => [chat({ chatId: 'chat-a', active: true })])
    const teamRpc = mockRpc(() => [
      chat({ chatId: 'chat-a', role: 'coder', active: true, latestTurn: { seq: 1, startedAt: NOW - 2000, at: NOW - 1000, message: 'm', output: 'o', stopReason: 'completed', freshSession: false } }),
      chat({ chatId: 'chat-b', role: 'reviewer', active: true }),
    ])
    const standaloneSource = new ChatsSource(standaloneRpc, () => NOW)
    const teamSource = new ChatsSource(teamRpc, () => NOW)
    const stopA = standaloneSource.subscribe(() => {})
    const stopB = teamSource.subscribe(() => {})
    await vi.advanceTimersByTimeAsync(0)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(listCalls(teamRpc)).toBe(listCalls(standaloneRpc))
    expect(teamRpc.calls.every(([, ep]) => ep === 'acpResume/list')).toBe(true)
    stopA()
    stopB()
    standaloneSource.dispose()
    teamSource.dispose()
  })

  it('groups a quota-exhausted role under error urgency with orange rail and warning stopQuota tag in zh and en (D50)', () => {
    const rows: PanelChat[] = [
      chat({
        chatId: 'chat-role-cancel',
        role: 'auditor',
        active: true,
        latestTurn: { seq: 1, startedAt: NOW - 80_000, at: NOW - 60_000, message: '检查', output: '停', stopReason: 'aborted', freshSession: false },
      }),
      chat({
        chatId: 'chat-role-quota',
        role: 'coder',
        active: false,
        attention: 'warning',
        latestTurn: { seq: 2, startedAt: NOW - 50_000, at: NOW - 40_000, message: '写代码', output: '', stopReason: 'error', failureKind: 'quota', freshSession: false },
      }),
    ]
    const { container, rerender } = render(<ChatsPanel {...props(ready(rows))} />)
    const cards = [...container.querySelectorAll('[data-team-role]')] as HTMLElement[]
    expect(cards.map(c => [c.getAttribute('data-team-role'), c.getAttribute('data-team-state')])).toEqual([
      ['coder', 'error'],
      ['auditor', 'cancelled'],
    ])
    const quotaCard = cards[0] as HTMLElement
    expect((quotaCard.querySelector('[data-panel-card]') as HTMLElement).style.borderLeft).not.toMatch(/3px/)
    expect(quotaCard.querySelector('[data-dot]')?.getAttribute('data-dot')).toBe('warning')
    const zhTag = within(quotaCard).getByText(zh.stopQuota).closest('[data-tag]') as HTMLElement
    expect(zhTag.textContent).toBe('额度耗尽')
    expect(zhTag.getAttribute('data-tone')).toBe('warning')

    rerender(<ChatsPanel {...props(ready(rows), { t: translator(en) })} />)
    const enCard = container.querySelector('[data-team-role="coder"]') as HTMLElement
    const enTag = within(enCard).getByText(en.stopQuota).closest('[data-tag]') as HTMLElement
    expect(enTag.textContent).toBe('quota used up')
    expect(enTag.getAttribute('data-tone')).toBe('warning')
  })

  it('groups an upstream-unavailable role under error urgency with warning dot and stopUpstream tag (zero 3px rail) in zh and en (D50 / D84)', () => {
    const rows: PanelChat[] = [
      chat({
        chatId: 'chat-role-upstream',
        role: 'lingee',
        active: false,
        attention: 'warning',
        latestTurn: { seq: 1, startedAt: NOW - 50_000, at: NOW - 40_000, message: '首测', output: '', stopReason: 'error', failureKind: 'upstream-unavailable', freshSession: false },
      }),
    ]
    const { container, rerender } = render(<ChatsPanel {...props(ready(rows))} />)
    const card = container.querySelector('[data-team-role="lingee"]') as HTMLElement
    expect(card.getAttribute('data-team-state')).toBe('error')
    expect((card.querySelector('[data-panel-card]') as HTMLElement).style.borderLeft).not.toMatch(/3px/)
    expect(card.querySelector('[data-dot]')?.getAttribute('data-dot')).toBe('warning')
    const zhTag = within(card).getByText(zh.stopUpstream).closest('[data-tag]') as HTMLElement
    expect(zhTag.textContent).toBe('上游暂不可用')
    expect(zhTag.getAttribute('data-tone')).toBe('warning')

    rerender(<ChatsPanel {...props(ready(rows), { t: translator(en) })} />)
    const enCard = container.querySelector('[data-team-role="lingee"]') as HTMLElement
    const enTag = within(enCard).getByText(en.stopUpstream).closest('[data-tag]') as HTMLElement
    expect(enTag.textContent).toBe('upstream unavailable')
    expect(enTag.getAttribute('data-tone')).toBe('warning')
  })

  it('renders three discoverable TeamSection states in zh and en: defined idle cards, unconfigured hint with <code>, and hidden when roles is off (0.7.8)', () => {
    const info = tabInfo()

    // State 1a: Workspace defines roles, zero chats yet -> renders TeamSection with non-clickable, menu-less idle cards.
    const unprovisionedSnapshot: ChatsSnapshot = { ...ready([]), teamRoles: ['coder', 'reviewer'] }
    const { container, rerender } = render(<ChatsPanel {...props(unprovisionedSnapshot, { useTabInfo: info.hook })} />)
    const teamZh = container.querySelector('[data-section="team"]') as HTMLElement
    expect(teamZh).toBeTruthy()
    expect(teamZh.getAttribute('data-team-mode')).toBe('roles')
    expect(within(teamZh).getByRole('heading', { level: 3 }).textContent).toBe('团队派工')
    expect(teamZh.textContent).toContain('2 角色')
    const idleCardsZh = [...teamZh.querySelectorAll('[data-team-role]')] as HTMLElement[]
    expect(idleCardsZh.map(c => c.getAttribute('data-team-role'))).toEqual(['coder', 'reviewer'])
    for (const card of idleCardsZh) {
      expect(card.getAttribute('data-team-state')).toBe('idle')
      expect(card.hasAttribute('data-chat-id')).toBe(false)
      expect(card.querySelector('[data-dot]')?.getAttribute('data-dot')).toBe('idle')
      expect(card.querySelector('[data-state-dot]')?.getAttribute('data-state')).toBe('idle')
      expect(card.querySelector('[data-team-hint]')?.textContent).toBe('空闲 · 等待派工')
      expect(within(card).queryByRole('button', { name: zh.moreActions })).toBeNull()
      expect(within(card).queryByText(zh.releaseProcess)).toBeNull()
      expect(within(card).queryByText(zh.deleteRecord)).toBeNull()
      fireEvent.click(card)
    }
    expect(info.openResource).not.toHaveBeenCalled()

    // State 1a in en.
    rerender(<ChatsPanel {...props(unprovisionedSnapshot, { useTabInfo: info.hook, t: translator(en) })} />)
    const teamEn = container.querySelector('[data-section="team"]') as HTMLElement
    expect(within(teamEn).getByRole('heading', { level: 3 }).textContent).toBe('Team dispatch')
    expect(teamEn.textContent).toContain('2 roles')
    expect(teamEn.querySelector('[data-team-role="coder"] [data-team-hint]')?.textContent).toBe('Idle · awaiting task')

    // State 1b: Mixed dispatched + unprovisioned defined roles (no duplicates; dispatched clickable, idle not).
    const mixedSnapshot: ChatsSnapshot = {
      ...ready([chat({ chatId: 'chat-role-coder', role: 'coder', active: true })]),
      teamRoles: ['coder', 'reviewer'],
    }
    rerender(<ChatsPanel {...props(mixedSnapshot, { useTabInfo: info.hook })} />)
    const mixedCards = [...container.querySelectorAll('[data-team-role]')] as HTMLElement[]
    expect(mixedCards.map(c => [c.getAttribute('data-team-role'), c.getAttribute('data-chat-id')])).toEqual([
      ['coder', 'chat-role-coder'],
      ['reviewer', null],
    ])
    expect(within(mixedCards[0]!).getByRole('button', { name: zh.moreActions })).toBeTruthy()
    expect(within(mixedCards[1]!).queryByRole('button', { name: zh.moreActions })).toBeNull()
    fireEvent.click(mixedCards[1]!)
    expect(info.openResource).not.toHaveBeenCalled()
    fireEvent.click(mixedCards[0]!)
    expect(info.openResource).toHaveBeenCalledExactlyOnceWith(chatAddress('chat-role-coder'))

    // State 2: Workspace defines no roles -> renders one-line gray hint with <code>.agents/acp-team.yml</code> in zh and en.
    const unconfiguredSnapshot: ChatsSnapshot = { ...ready([]), teamRoles: [] }
    rerender(<ChatsPanel {...props(unconfiguredSnapshot, { useTabInfo: info.hook })} />)
    const emptyZh = container.querySelector('[data-section="team"]') as HTMLElement
    expect(emptyZh).toBeTruthy()
    expect(emptyZh.getAttribute('data-team-mode')).toBe('unconfigured')
    expect(emptyZh.querySelector('[data-team-empty]')?.textContent).toBe('此工作区未定义角色。创建 .agents/acp-team.yml 后可按角色派工。')
    expect(emptyZh.querySelector('[data-team-empty] code')?.textContent).toBe('.agents/acp-team.yml')

    rerender(<ChatsPanel {...props(unconfiguredSnapshot, { useTabInfo: info.hook, t: translator(en) })} />)
    const emptyEn = container.querySelector('[data-section="team"]') as HTMLElement
    expect(emptyEn.querySelector('[data-team-empty]')?.textContent).toBe('No roles are defined for this workspace. Add .agents/acp-team.yml to dispatch by role.')
    expect(emptyEn.querySelector('[data-team-empty] code')?.textContent).toBe('.agents/acp-team.yml')

    // State 3: Connection-level roles switch is off (D33) -> hides TeamSection completely.
    const rolesOffView = {
      status: 'ready' as const,
      features: { chatToolsEnabled: true, rolesEnabled: false, workflowEnabled: false, startToolName: 'acp_chat_start' },
    }
    const rolesOffStore = { getSnapshot: () => rolesOffView, subscribe: () => () => {}, refresh: async () => {} }
    rerender(<ChatsPanel {...props(unprovisionedSnapshot, { features: rolesOffStore, useTabInfo: info.hook })} />)
    expect(container.querySelector('[data-section="team"]')).toBeNull()
    rerender(<ChatsPanel {...props(unconfiguredSnapshot, { features: rolesOffStore, useTabInfo: info.hook })} />)
    expect(container.querySelector('[data-section="team"]')).toBeNull()
  })

  it('polls acpResume/teamRoles on the exact same cadence as acpResume/list without adding a timer (0.7.8)', async () => {
    vi.useFakeTimers()
    let defined: readonly string[] = ['coder', 'reviewer']
    const rpc = mockRpc(() => [chat()], () => ({ ok: true, value: [] }), () => defined)
    const teamRolesCalls = () => rpc.calls.filter(c => c[1] === 'acpResume/teamRoles').length
    const source = new ChatsSource(rpc, () => NOW, POLL_INTERVAL_MS, IDLE_POLL_INTERVAL_MS)
    const view = source.forSession(TEST_SESSION)
    const notified: number[] = []
    const stop = view.subscribe(() => { notified.push(1) })

    // Initial fetch: 1 list + 1 teamRoles with sessionId.
    await vi.advanceTimersByTimeAsync(0)
    expect(listCalls(rpc)).toBe(1)
    expect(teamRolesCalls()).toBe(1)
    expect(rpc.calls).toContainEqual(['/api', 'acpResume/teamRoles', { args: { sessionId: TEST_SESSION } }])
    const first = view.getSnapshot()
    expect(first.teamRoles).toEqual(['coder', 'reviewer'])
    expect(notified).toHaveLength(1)

    // Unchanged fast polls through backoff: teamRoles call count stays identical to list, snapshot reference stable.
    for (let i = 0; i < QUIET_POLLS_BEFORE_BACKOFF; i += 1) {
      await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS)
    }
    expect(teamRolesCalls()).toBe(listCalls(rpc))
    expect(view.getSnapshot()).toBe(first)
    expect(notified).toHaveLength(1)

    // Backed off to idle interval: a fast tick triggers neither; idle interval triggers one of each.
    const beforeIdle = listCalls(rpc)
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS)
    expect(listCalls(rpc)).toBe(beforeIdle)
    expect(teamRolesCalls()).toBe(beforeIdle)

    defined = ['coder', 'reviewer', 'tester']
    await vi.advanceTimersByTimeAsync(IDLE_POLL_INTERVAL_MS - POLL_INTERVAL_MS)
    expect(listCalls(rpc)).toBe(beforeIdle + 1)
    expect(teamRolesCalls()).toBe(beforeIdle + 1)
    expect(view.getSnapshot()).not.toBe(first)
    expect(view.getSnapshot().teamRoles).toEqual(['coder', 'reviewer', 'tester'])
    expect(notified).toHaveLength(2)

    // Unsubscribe stops both completely.
    stop()
    const afterStop = listCalls(rpc)
    await vi.advanceTimersByTimeAsync(2 * IDLE_POLL_INTERVAL_MS)
    expect(listCalls(rpc)).toBe(afterStop)
    expect(teamRolesCalls()).toBe(afterStop)
    source.dispose()
  })
})

describe('TeamSection multi-team switcher and host fallback (D57)', () => {
  const OWNER = 'session-4b73dbf3-1111-4111-8111-aaaaaaaaaaaa'
  const multiState = (activeTeam: string | undefined, definedRoles: readonly string[], extra?: Partial<NonNullable<ChatsSnapshot['teamState']>>): NonNullable<ChatsSnapshot['teamState']> => ({
    ...(activeTeam === undefined ? {} : { activeTeam }),
    teams: [
      { id: 'default', label: '主队', roleCount: 2, provisionedCount: 1, runningCount: 0 },
      { id: 'perf', label: '性能专项', roleCount: 2, provisionedCount: 1, runningCount: 1 },
    ],
    definedRoles,
    ...extra,
  })

  it('hides the switcher for <2 teams (zero perception on single-team workspaces)', () => {
    const single: ChatsSnapshot = {
      ...ready([chat({ chatId: 'chat-r1', ownerSessionId: OWNER, role: 'reviewer', team: 'default' })]),
      teamState: {
        activeTeam: 'default',
        teams: [{ id: 'default', roleCount: 2, provisionedCount: 1, runningCount: 0 }],
        definedRoles: ['reviewer', 'scout'],
      },
    }
    const { container } = render(<ChatsPanel {...props(single, { currentSessionId: OWNER })} />)
    expect(container.querySelector('[data-team-switcher]')).toBeNull()
    expect(container.querySelector('[data-section="team"]')?.textContent).toContain('2 角色')
  })

  it('renders Menu switcher with provisioned/running counts, filters dispatched + unprovisioned cards to activeTeam only, and keeps non-active team chats out of standalone lists', async () => {
    const defRev = chat({ chatId: 'chat-def-rev', ownerSessionId: OWNER, role: 'reviewer', team: 'default' })
    const perfBench = chat({
      chatId: 'chat-perf-bench',
      ownerSessionId: OWNER,
      role: 'bench',
      team: 'perf',
      inFlight: { chatId: 'chat-perf-bench', message: 'run bench', startedAt: NOW - 5_000 },
    })
    const free = chat({ chatId: 'chat-free', ownerSessionId: OWNER, label: '自由会话' })
    const selectTeam = vi.fn(async () => {})

    const snapDefault: ChatsSnapshot = {
      ...ready([defRev, perfBench, free]),
      teamState: multiState('default', ['reviewer', 'scout'], { errors: [{ id: 'broken', error: 'bad yaml' }] }),
    }
    const { container, rerender } = render(<ChatsPanel {...props(snapDefault, { currentSessionId: OWNER, selectTeam })} />)

    // Switcher visible in SectionHeading aside with static other-team running indicator (no spinning loader).
    const teamSection = container.querySelector('[data-section="team"]') as HTMLElement
    expect(teamSection.querySelector('[data-team-switcher]')).toBeTruthy()
    expect(teamSection.querySelector('[data-team-active-label]')?.textContent).toBe('主队')
    expect(teamSection.querySelector('[data-team-other-running]')?.textContent).toBe('1 进行中')
    // Only `default` team's dispatched (`reviewer`) and unprovisioned (`scout`) cards appear — NOT `perf`'s `bench`.
    expect([...teamSection.querySelectorAll('[data-team-role]')].map(el => el.getAttribute('data-team-role'))).toEqual(['reviewer', 'scout'])
    // Non-active `perf` role chat never leaks into "Other active chats".
    const otherSection = container.querySelector('[data-section="active-chats"]') as HTMLElement
    expect([...otherSection.querySelectorAll('li[data-chat-id]')].map(el => el.getAttribute('data-chat-id'))).toEqual(['chat-free'])
    // Team role card hover names both the team and short owner (D57a ruling 1).
    const revTitle = (teamSection.querySelector('li[data-chat-id="chat-def-rev"]') as HTMLElement).getAttribute('title') ?? ''
    expect(revTitle).toContain('团队 主队')
    expect(revTitle).toContain('owner 4b73dbf3')
    // Invalid sibling team file shows a non-blocking notice.
    expect(teamSection.querySelector('[data-team-errors]')?.textContent).toContain('broken')

    // Open Menu switcher: shows provisionedCount / runningCount per team; selecting `perf` calls selectTeam('perf').
    fireEvent.click(within(teamSection).getByRole('button', { name: zh.teamSwitchLabel }))
    const items = within(teamSection).getAllByRole('menuitem')
    expect(items.every(i => !i.textContent?.includes('·'))).toBe(true)
    expect(items.map(i => [...i.querySelectorAll('[data-team-menu-part]')].map(p => p.textContent))).toEqual([
      ['主队', '2 角色', '1 已派'],
      ['性能专项', '2 角色', '1 已派', '1 进行中'],
    ])
    expect(items[0]?.querySelectorAll('[data-team-menu-sep][data-shimmer-decoration]')).toHaveLength(2)
    expect(items[1]?.querySelectorAll('[data-team-menu-sep][data-shimmer-decoration]')).toHaveLength(3)
    expect(items[0]?.hasAttribute('data-selected')).toBe(true)
    await act(async () => { fireEvent.click(items[1]!) })
    expect(selectTeam).toHaveBeenCalledExactlyOnceWith('perf')

    // After switching to `perf`, `bench` (running) stays pinned at top with `perf` team hover, and `reviewer` (unprovisioned) appears in `team`.
    const snapPerf: ChatsSnapshot = {
      ...ready([defRev, perfBench, free]),
      teamState: multiState('perf', ['reviewer', 'bench']),
    }
    rerender(<ChatsPanel {...props(snapPerf, { currentSessionId: OWNER, selectTeam })} />)
    const perfSection = container.querySelector('[data-section="team"]') as HTMLElement
    expect(perfSection.querySelector('[data-team-active-label]')?.textContent).toBe('性能专项')
    expect([...container.querySelectorAll('[data-team-role]')].map(el => [el.getAttribute('data-team-role'), el.getAttribute('data-chat-id')])).toEqual([
      ['bench', 'chat-perf-bench'],
      ['reviewer', null],
    ])
    expect((container.querySelector('[data-section="running-pinned"] li[data-chat-id="chat-perf-bench"]') as HTMLElement).getAttribute('title')).toContain('团队 性能专项')
  })

  it('forces the switcher when no default team exists and >=2 named teams compete (ruling 1)', () => {
    const selectTeam = vi.fn(async () => {})
    const snap: ChatsSnapshot = {
      ...ready([]),
      teamState: {
        teams: [
          { id: 'alpha', roleCount: 1, provisionedCount: 0, runningCount: 0 },
          { id: 'beta', roleCount: 2, provisionedCount: 0, runningCount: 0 },
        ],
        definedRoles: [],
      },
    }
    const { container } = render(<ChatsPanel {...props(snap, { currentSessionId: OWNER, selectTeam })} />)
    const section = container.querySelector('[data-section="team"]') as HTMLElement
    expect(section.getAttribute('data-team-mode')).toBe('select')
    expect(section.querySelector('[data-team-switcher]')).toBeTruthy()
    expect(section.querySelector('[data-team-active-label]')?.textContent).toBe(zh.teamSelectPlaceholder)
    expect(section.querySelector('[data-team-select-hint]')?.textContent).toBe(zh.teamSelectHint)
    fireEvent.click(within(section).getByRole('button', { name: zh.teamSwitchLabel }))
    fireEvent.click(within(section).getByRole('menuitem', { name: /beta/ }))
    expect(selectTeam).toHaveBeenCalledExactlyOnceWith('beta')
  })

  it('silently falls back to legacy teamRoles when host lacks teamState, and maps missing setTeam to HostReloadRequired', async () => {
    vi.useFakeTimers()
    const calls: string[] = []
    const rpc: PanelRpc = {
      call: vi.fn(async (_ch, endpoint): Promise<PanelRpcResult> => {
        calls.push(endpoint)
        if (endpoint === 'acpResume/teamState' || endpoint === 'acpResume/setTeam') {
          return { ok: false, error: { code: 'gateway/invocation-unavailable', message: 'missing method' } }
        }
        if (endpoint === 'acpResume/teamRoles') return { ok: true, value: ['reviewer'] }
        if (endpoint === 'acpResume/list') return { ok: true, value: [] }
        return { ok: true, value: [] }
      }),
    }
    const source = new ChatsSource(rpc, () => NOW, POLL_INTERVAL_MS, IDLE_POLL_INTERVAL_MS)
    const view = source.forSession(OWNER)
    const stop = view.subscribe(() => {})
    await vi.advanceTimersByTimeAsync(0)
    expect(view.getSnapshot().teamRoles).toEqual(['reviewer'])
    expect(view.getSnapshot().teamState).toBeUndefined()
    // Second poll skips teamState once legacy host is detected.
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS)
    expect(calls.filter(c => c === 'acpResume/teamState')).toHaveLength(1)
    expect(calls.filter(c => c === 'acpResume/teamRoles')).toHaveLength(2)

    // setTeam against legacy host yields HostReloadRequired -> restart hint copy.
    await expect(source.setTeam(OWNER, 'perf').catch(e => panelActionError(e, t))).resolves.toBe(zh.restartForChatActions)
    stop()
    source.dispose()
  })

  it('tracks chat.team and snapshot.teamState in snapshot-equal helpers', () => {
    const a = chat({ role: 'reviewer', team: 'default' })
    const b = chat({ role: 'reviewer', team: 'perf' })
    expect(chatEqual(a, { ...a })).toBe(true)
    expect(chatEqual(a, b)).toBe(false)
    const s1: ChatsSnapshot = { ...ready([a]), teamState: multiState('default', ['reviewer', 'scout']) }
    const s2: ChatsSnapshot = { ...ready([a]), teamState: multiState('default', ['reviewer', 'scout']) }
    const s3: ChatsSnapshot = { ...ready([a]), teamState: multiState('perf', ['reviewer', 'bench']) }
    const s4: ChatsSnapshot = {
      ...ready([a]),
      teamState: { ...multiState('default', ['reviewer', 'scout']), teams: [
        { id: 'default', label: '主队', roleCount: 2, provisionedCount: 1, runningCount: 1 },
        { id: 'perf', label: '性能专项', roleCount: 2, provisionedCount: 1, runningCount: 1 },
      ] },
    }
    expect(listSnapshotEqual(s1, s2)).toBe(true)
    expect(listSnapshotEqual(s1, s3)).toBe(false)
    expect(listSnapshotEqual(s1, s4)).toBe(false)
  })
})

describe('D60 Dispatcher preset fallback banner', () => {
  it('shows warning card with one-click switch when fallenBack and canSwitch, calls restoreDispatcher, and hides once restored or consistent', async () => {
    let currentSnapshot: ChatsSnapshot = {
      ...ready([]),
      presetFallback: {
        fallenBack: true,
        recordedPreset: 'acp-dispatcher',
        actualPreset: 'standard',
        dispatcherAvailable: true,
        canSwitch: true,
      },
    }
    const listeners = new Set<() => void>()
    const useChats = <T,>(select: (s: ChatsSnapshot) => T): T => {
      const snap = useSyncExternalStore(
        cb => { listeners.add(cb); return () => { listeners.delete(cb) } },
        () => currentSnapshot,
      )
      return select(snap)
    }
    const restoreDispatcher = vi.fn(async () => {
      currentSnapshot = {
        ...ready([]),
        presetFallback: {
          fallenBack: false,
          actualPreset: 'acp-dispatcher',
          dispatcherAvailable: true,
          canSwitch: false,
        },
      }
      for (const listener of listeners) listener()
    })

    const { container, rerender } = render(<ChatsPanel {...props(currentSnapshot, { useChats, restoreDispatcher })} />)
    const banner = container.querySelector('[data-preset-fallback]') as HTMLElement
    expect(banner).not.toBeNull()
    expect(banner.textContent).toContain(zh.presetFallbackTag)
    expect(banner.textContent).toContain(zh.presetFallbackBody)
    const switchButton = within(banner).getByRole('button', { name: zh.presetFallbackSwitch })
    await act(async () => { fireEvent.click(switchButton) })
    await vi.waitFor(() => {
      expect(restoreDispatcher).toHaveBeenCalledTimes(1)
      expect(container.querySelector('[data-preset-fallback]')).toBeNull()
    })

    // No banner when presetFallback is absent (normal session or older host).
    currentSnapshot = ready([])
    rerender(<ChatsPanel {...props(currentSnapshot, { useChats, restoreDispatcher })} />)
    expect(container.querySelector('[data-preset-fallback]')).toBeNull()

    // When session already started turns (canSwitch: false), shows locked explanation without switch button.
    currentSnapshot = {
      ...ready([]),
      presetFallback: {
        fallenBack: true,
        recordedPreset: 'acp-dispatcher',
        actualPreset: 'standard',
        dispatcherAvailable: true,
        canSwitch: false,
      },
    }
    act(() => { for (const listener of listeners) listener() })
    await vi.waitFor(() => {
      const locked = container.querySelector('[data-preset-fallback]') as HTMLElement
      expect(locked).not.toBeNull()
      expect(locked.textContent).toContain(zh.presetFallbackLockedBody)
      expect(within(locked).queryByRole('button', { name: zh.presetFallbackSwitch })).toBeNull()
    })
  })
})

describe('D63-B right-sidebar stop turn & D63-D settings migration', () => {
  it('B1: shows "停止本轮" in ⋯ menu for running standalone and team cards, and keeps "释放进程" for settled chats', () => {
    const runningStandalone = chat({ chatId: `chat-${UUID_A}`, label: '独立在途', inFlight: { chatId: `chat-${UUID_A}`, message: '运行中', startedAt: NOW - 4_000 } })
    const idleStandalone = chat({ chatId: `chat-${UUID_B}`, label: '独立空闲' })
    const runningRole = chat({ chatId: 'chat-33333333-3333-4333-8333-333333333333', role: 'reviewer', label: 'reviewer', inFlight: { chatId: 'chat-33333333-3333-4333-8333-333333333333', message: '审查中', startedAt: NOW - 2_000 } })
    const { container } = render(<ChatsPanel {...props({
      ...ready([runningStandalone, idleStandalone, runningRole]),
      teamRoles: ['reviewer'],
    })} />)

    const openMenu = (chatId: string) => {
      const card = container.querySelector(`[data-chat-id="${chatId}"]`) as HTMLElement
      fireEvent.click(within(card).getByRole('button', { name: zh.moreActions }))
      return within(card).getByRole('menu')
    }

    const standaloneRunningMenu = openMenu(runningStandalone.chatId)
    expect(within(standaloneRunningMenu).getByRole('menuitem', { name: zh.stopTurn })).toBeTruthy()
    expect(within(standaloneRunningMenu).queryByRole('menuitem', { name: zh.releaseProcess })).toBeNull()

    const standaloneIdleMenu = openMenu(idleStandalone.chatId)
    expect(within(standaloneIdleMenu).getByRole('menuitem', { name: zh.releaseProcess })).toBeTruthy()
    expect(within(standaloneIdleMenu).queryByRole('menuitem', { name: zh.stopTurn })).toBeNull()

    const teamRunningMenu = openMenu(runningRole.chatId)
    expect(within(teamRunningMenu).getByRole('menuitem', { name: zh.stopTurn })).toBeTruthy()
    expect(within(teamRunningMenu).queryByRole('menuitem', { name: zh.releaseProcess })).toBeNull()
  })

  it('B2: renders two-step stop button in running ChatDetail header (no modal), arms for 3s, stops on second click, and hides when idle', async () => {
    vi.useFakeTimers()
    try {
      const runningSource = fakeSource(detailSnapshot({ entries: [{ kind: 'running', message: '长任务', startedAt: NOW - 3_000 }] }))
      const { injected } = detailProps(runningSource)
      const view = render(<ChatDetail {...injected} />)

      const stopBtn = () => view.container.querySelector('[data-stop-turn]') as HTMLButtonElement
      expect(stopBtn()).not.toBeNull()
      expect(stopBtn().getAttribute('data-stop-turn')).toBe('idle')
      expect(stopBtn().textContent).toBe(zh.stopTurn)

      // First click arms the button without calling close or opening a confirmation modal.
      fireEvent.click(stopBtn())
      expect(stopBtn().getAttribute('data-stop-turn')).toBe('armed')
      expect(stopBtn().textContent).toBe(zh.stopTurnConfirm)
      expect(injected.close).not.toHaveBeenCalled()
      expect(screen.queryByRole('dialog')).toBeNull()

      // Auto-disarms after 3 seconds if the user does not confirm.
      act(() => { vi.advanceTimersByTime(3_000) })
      expect(stopBtn().getAttribute('data-stop-turn')).toBe('idle')
      expect(injected.close).not.toHaveBeenCalled()

      // Arm again and press a second time -> calls close directly without any modal.
      fireEvent.click(stopBtn())
      expect(stopBtn().getAttribute('data-stop-turn')).toBe('armed')
      await act(async () => { fireEvent.click(stopBtn()) })
      expect(injected.close).toHaveBeenCalledTimes(1)
      expect(injected.close).toHaveBeenCalledWith(`chat-${UUID_A}`)
      expect(screen.queryByRole('dialog')).toBeNull()

      // Idle detail page hides the header stop button and keeps "释放进程" in ⋯ menu.
      view.unmount()
      const idleView = render(<ChatDetail {...detailProps(fakeSource(detailSnapshot())).injected} />)
      expect(idleView.container.querySelector('[data-stop-turn]')).toBeNull()
      fireEvent.click(screen.getByRole('button', { name: zh.moreActions }))
      expect(screen.getByRole('menuitem', { name: zh.releaseProcess })).toBeTruthy()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('live-focused detail viewport (1.2.1)', () => {
  const followStub = () => () => {}

  it('① folds prior history into a single row above RunningWorkspace with 0 history cards in DOM while live output is open', () => {
    const runningAt = NOW - 4_000
    const source = fakeSource(detailSnapshot({
      entries: [
        turn(1, { startedAt: NOW - 20 * 60_000, at: NOW - 19 * 60_000 }),
        turn(2, { startedAt: NOW - 10 * 60_000, at: NOW - 9 * 60_000 }),
        { kind: 'running', message: '正在分析', startedAt: runningAt },
      ],
      total: 2,
    }))
    const { container } = render(<ChatDetail {...detailProps(source, { followTurn: followStub }).injected} />)

    // Zero history cards mounted in DOM while live output is focused and the earlier row is collapsed.
    expect(container.querySelectorAll('li[data-seq]')).toHaveLength(0)

    const earlier = container.querySelector('[data-earlier]') as HTMLElement
    const live = container.querySelector('[data-live-section]') as HTMLElement
    expect(earlier).not.toBeNull()
    expect(live).not.toBeNull()
    // Folded history row sits ABOVE RunningWorkspace in DOM order, and nothing sits below RunningWorkspace
    // so scrollHeight equals the live output bottom.
    expect(earlier.compareDocumentPosition(live) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(live.nextElementSibling).toBeNull()
    expect(earlier.textContent).toContain(t('detailEarlier', { count: 2 }))
    expect(screen.queryByRole('heading', { level: 3, name: zh.turnsHeading })).toBeNull()

    // Expanding the folded row mounts the 2 prior turns on demand, and collapsing unmounts them again.
    const earlierToggle = earlier.querySelector('[data-disclosure-row]') as HTMLElement
    fireEvent.click(earlierToggle)
    expect(container.querySelectorAll('li[data-seq]')).toHaveLength(2)
    fireEvent.click(earlierToggle)
    expect(container.querySelectorAll('li[data-seq]')).toHaveLength(0)
  })

  it('② lets the user expand and re-fold prior history on demand without leaving the live workspace', () => {
    const runningAt = NOW - 4_000
    const source = fakeSource(detailSnapshot({
      entries: [
        turn(1, { startedAt: NOW - 20 * 60_000, at: NOW - 19 * 60_000 }),
        turn(2, { startedAt: NOW - 10 * 60_000, at: NOW - 9 * 60_000 }),
        { kind: 'running', message: '正在分析', startedAt: runningAt },
      ],
      total: 2,
    }))
    const { container } = render(<ChatDetail {...detailProps(source, { followTurn: followStub }).injected} />)

    expect(container.querySelectorAll('li[data-seq]')).toHaveLength(0)
    const toggle = container.querySelector('[data-earlier] [data-disclosure-row]') as HTMLElement
    fireEvent.click(toggle)
    const seqs = [...container.querySelectorAll('li[data-seq]')].map(el => el.getAttribute('data-seq'))
    expect(seqs).toEqual(['2', '1'])
    expect(container.querySelector('[data-live-section]')).not.toBeNull()
    fireEvent.click(toggle)
    expect(container.querySelectorAll('li[data-seq]')).toHaveLength(0)
  })

  it('③ settles the running turn in-place into the focal zone while keeping top EarlierHistory fixed (1.2.1 / 1.3.1)', () => {
    const runningAt = NOW - 4_000
    let current = detailSnapshot({
      entries: [
        turn(1, { startedAt: NOW - 20 * 60_000, at: NOW - 19 * 60_000 }),
        { kind: 'running', message: '正在分析', startedAt: runningAt },
      ],
      total: 1,
    })
    const listeners = new Set<() => void>()
    const source: DetailSource = {
      getSnapshot: () => current,
      subscribe: listener => { listeners.add(listener); return () => { listeners.delete(listener) } },
      refresh: vi.fn(async () => {}),
      loadMore: vi.fn(async () => {}),
      loadEntry: vi.fn(async (seq: number): Promise<FullEntry> => ({ seq, kind: 'turn', message: `完整问题${seq}`, output: `完整回答${seq}` })),
    }
    const { container } = render(<ChatDetail {...detailProps(source, { followTurn: followStub }).injected} />)

    expect(container.querySelectorAll('li[data-seq]')).toHaveLength(0)
    expect(container.querySelector('[data-live-section]')).not.toBeNull()
    expect(container.querySelector('[data-earlier]')).not.toBeNull()

    // Turn settles: EarlierHistory stays collapsed at TOP; focal turn #2 settles in-place below it.
    current = detailSnapshot({
      entries: [
        turn(1, { startedAt: NOW - 20 * 60_000, at: NOW - 19 * 60_000 }),
        turn(2, { startedAt: runningAt, at: NOW, message: '正在分析', output: '分析完成' }),
      ],
      total: 2,
    })
    act(() => { for (const listener of listeners) listener() })

    expect(container.querySelector('[data-live-section]')).toBeNull()
    expect(screen.queryByRole('heading', { level: 3, name: zh.turnsHeading })).toBeNull()
    const earlier = container.querySelector('[data-earlier]') as HTMLElement
    const focal = container.querySelector('[data-focal-turn][data-seq="2"]') as HTMLElement
    expect(earlier).not.toBeNull()
    expect(focal).not.toBeNull()
    expect(earlier.compareDocumentPosition(focal) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(container.querySelectorAll('li[data-seq]')).toHaveLength(0)
    expect(focal.hasAttribute('data-open')).toBe(true)
    expect(focal.querySelector('[data-full="output"]')?.textContent).toBe('分析完成')
  })

  it('⑤ folded execute tool card uses tail ellipsis, and expanded body mounts ONE unified TerminalBlock without bare CommandText or duplicate ioCard (D84)', () => {
    const fullCmd = 'grep -on "runSubagentEventsPeer\\|validateACPFrames\\|tc" src/client/turn-blocks.tsx'
    const blocks: ViewBlock[] = [{
      kind: 'tool',
      toolCallId: 'cmd-ellipsis',
      status: 'completed',
      toolKind: 'execute',
      title: fullCmd,
      startedAt: 1,
      endedAt: 2,
      rawInput: { command: fullCmd },
    }]
    const { container } = render(<TurnBlocks blocks={blocks} t={t} />)
    const card = container.querySelector('[data-block="tool"]') as HTMLElement

    // Folded header: NO CommandText (no inline horizontal scrollbar), single-line tail ellipsis + full command in title tooltip.
    expect(card.querySelector('[data-command-text]')).toBeNull()
    const preview = card.querySelector('[data-command-preview]') as HTMLElement
    expect(preview).not.toBeNull()
    expect(preview.textContent).toBe(fullCmd)
    expect(preview.getAttribute('title')).toBe(fullCmd)
    expect(preview.style.overflow).toBe('hidden')
    expect(preview.style.overflowX).not.toBe('auto')
    expect(preview.style.textOverflow).toBe('ellipsis')
    expect(preview.style.whiteSpace).toBe('nowrap')

    // Expanded body: ONE unified TerminalBlock (`acp-terminal-body`), zero bare CommandText, zero duplicate ioCard.
    fireEvent.click(within(card).getAllByRole('button')[0] as HTMLElement)
    const term = card.querySelector('[data-tool-body] [data-terminal-block]') as HTMLElement
    expect(term).not.toBeNull()
    expect(term.getAttribute('data-terminal-block')).toBe(fullCmd)
    expect(term.className).toBe('acp-terminal-body')
    expect(card.querySelector('[data-tool-command]')).toBeNull()
    expect(card.querySelector('[data-command-text]')).toBeNull()
    expect(card.querySelector('[data-tool-io-card]')).toBeNull()
  })
})

describe('1.2.2 settings direct link, task brief, live toggle removal & DSH TurnBlocks parity', () => {
  it('① renders low-weight outbound link 「前往插件设置 ↗」 at the bottom of Backend status (no header gear) and calls openSettingsLink', () => {
    const openSettingsLink = vi.fn()
    const backendView = { status: 'ready' as const, checking: false, data: backendFixture }
    const backendStatus = {
      getSnapshot: () => backendView,
      subscribe: () => () => {},
      check: vi.fn(async () => {}),
    }
    const { container } = render(<ChatsPanel {...props(ready([]), { backendStatus, openSettingsLink })} />)
    // Header still has zero settings gear button.
    const header = container.querySelector('[data-section="header"]') as HTMLElement
    expect(within(header).getAllByRole('button')).toHaveLength(1)
    expect(header.querySelector('[data-icon="settings"]')).toBeNull()

    // Outbound link sits inside the Backend status section footer with ↗ copy and borderless ghost link styling (D86).
    const backendSection = container.querySelector('[data-section="backend"]') as HTMLElement
    expect(backendSection.querySelector('[data-backend-sep][data-shimmer-decoration]')).not.toBeNull()
    const link = backendSection.querySelector('[data-backend-settings-link]') as HTMLElement
    expect(link).not.toBeNull()
    expect(link.textContent).toBe(zh.openPluginSettingsLink)
    expect(link.style.borderStyle).toBe('none')
    expect(link.style.boxShadow).toBe('none')
    fireEvent.click(link)
    expect(openSettingsLink).toHaveBeenCalledTimes(1)
  })

  it('② renders PromptBrief neutrally (no UserMessageBubble), strips grey pill bg on inline code via CSS, and shows full long brief in a bounded viewport without 展开全文 (D80)', () => {
    const longLines = Array.from({ length: 14 }, (_, i) => `步骤 ${i + 1}: 核对 \`commit-${i + 1}\` 变更`).join('\n')
    const { container } = render(
      <div>
        <MarkdownCompactStyle />
        <PromptBrief text={longLines} open={true} copyable mode="running" t={t} />
        <div className={PROMPT_BRIEF_CLASS}>
          <p><code data-inline-code-sample="">54b6084</code></p>
          <pre><code data-fenced-code-sample="">git status</code></pre>
        </div>
      </div>,
    )
    expect(container.querySelector('[data-user-bubble]')).toBeNull()
    expect(container.querySelector('[data-prompt-brief]')).not.toBeNull()
    const body = container.querySelector(`[data-brief-body].${PROMPT_BRIEF_CLASS}`) as HTMLElement
    expect(body).not.toBeNull()

    // Scoped stylesheet clears grey pill background on `:not(pre) > code` inside `.acp-prompt-brief` without touching `<pre><code>`.
    const styleCss = [...document.head.querySelectorAll(`style[${COMPACT_STYLE_ATTR}]`)].map(s => s.textContent).join('\n')
    expect(styleCss).toContain(`.${PROMPT_BRIEF_CLASS} :not(pre) > code`)
    expect(styleCss).toContain('background: transparent !important')
    const inlineCode = container.querySelector('[data-inline-code-sample]') as HTMLElement
    const bg = window.getComputedStyle(inlineCode).backgroundColor
    expect(bg === 'transparent' || bg === 'rgba(0, 0, 0, 0)').toBe(true)

    // D80: expanding reveals every line immediately inside a bounded scroll viewport with no second fold button.
    expect(container.textContent).toContain('commit-14')
    expect(container.querySelector('[data-brief-expand-full]')).toBeNull()
    expect(container.querySelector('[data-brief-collapse-full]')).toBeNull()
    expect(container.textContent).not.toContain(zh.briefExpandFull)
    expect(body.style.maxHeight).toBe('min(360px, 45vh)')
    expect(body.style.overflowY).toBe('auto')
  })

  it('③ parses Dispatcher key-colon briefs into a field list without misclassifying one-liners, and clips summaries at token boundaries', () => {
    const brief = [
      '合入 1.2.1 改动并提 MR',
      '对象: `dsh-acp-resume`',
      '基线: `main` (`54b6084a1b2c3d4e`)',
      '分支: `fix/1.2.2-ux`',
      '门禁: `pnpm test` 全绿',
      'MR 到: `main`',
      '回执: 提交号 + 变异结果',
    ].join('\n')
    const parsed = parsePromptBrief(brief)
    expect(parsed.structured).toBe(true)
    expect(parsed.fields.map(f => f.key)).toEqual(['对象', '基线', '分支', '门禁', 'MR 到', '回执'])

    const structuredView = render(<PromptBrief text={brief} open={true} mode="history" t={t} />)
    const dl = structuredView.container.querySelector('dl[data-brief-fields]') as HTMLElement
    expect(dl).not.toBeNull()
    expect(dl.querySelectorAll('[data-brief-field]')).toHaveLength(6)
    expect(dl.querySelector('[data-brief-field="MR 到"]')?.textContent).toContain('main')
    structuredView.unmount()

    // One-line prompts (even with a path:line or a single colon) never trigger structured field list.
    for (const oneLiner of ['请检查 src/client/ChatDetail.tsx:326 并修复。', '修复: 右侧栏按钮点击无效']) {
      expect(parsePromptBrief(oneLiner).structured).toBe(false)
      const plainView = render(<PromptBrief text={oneLiner} open={true} mode="history" t={t} />)
      expect(plainView.container.querySelector('dl[data-brief-fields]')).toBeNull()
      expect(plainView.container.querySelector('[data-prompt-brief]')?.hasAttribute('data-structured')).toBe(false)
      expect(plainView.container.textContent).toContain(oneLiner)
      plainView.unmount()
    }

    // Boundary clipping never chops a commit hash in half.
    const clipped = clipAtBoundary('trace commit 448278a722abcdef0123456789 descending from main', 22)
    expect(clipped.clipped).toBe(true)
    expect(clipped.text).toBe('trace commit…')
    expect(clipped.text).not.toContain('448278')
  })

  it('④ removes the 「实时输出」 button completely and still aborts watch immediately when tab.visible turns false (D46)', () => {
    const runningAt = NOW - 2_000
    const signals: AbortSignal[] = []
    const live = new LiveSource(async function* (_, __, signal) {
      signals.push(signal)
      yield { kind: 'snapshot', seq: 1, text: '实时内容', truncated: false }
      await new Promise<void>(resolve => { signal.addEventListener('abort', () => resolve(), { once: true }) })
    }, vi.fn())
    const follow: FollowTurn = (id, start, fn) => live.subscribe(id, TEST_SESSION, start, fn)
    const { injected } = detailProps(
      fakeSource(detailSnapshot({ entries: [{ kind: 'running', message: '执行中', startedAt: runningAt }] })),
      { followTurn: follow },
    )
    const renderDetail = (visible: boolean) => <ChatDetail {...injected} useTabInfo={() => ({ tab: { ...injected.useTabInfo().tab, visible } })} />
    const view = render(renderDetail(true))

    // Zero "实时输出" button text or runningCollapse button exists anywhere.
    expect(screen.queryByText(zh.liveOutput)).toBeNull()
    expect(screen.queryByRole('button', { name: zh.runningCollapse })).toBeNull()
    expect(signals).toHaveLength(1)
    expect(signals[0]!.aborted).toBe(false)

    // Hiding the detail tab immediately aborts the underlying watch AbortSignal.
    view.rerender(renderDetail(false))
    expect(signals[0]!.aborted).toBe(true)
    live.dispose()
  })

  it('⑤ aligns TurnBlocks with DSH main conversation: silent completed tools, cwd/~ path shortening, compact thoughts, 2x2 dot sep, and 12px prose breathing gap', () => {
    const longThought = 'I am tracing the overlay commit chain and see that 448278a722 descends from the main branch with over eighty characters in this first line'
    const cwd = '/Users/Tulane/Developer/active-projects/dsh-acp-resume'
    const blocks: ViewBlock[] = [
      { kind: 'thought', text: longThought, startedAt: 1_000, endedAt: 3_000 },
      { kind: 'tool', toolCallId: 't-ok', status: 'completed', toolKind: 'execute', title: 'Run', startedAt: 3_000, endedAt: 4_000,
        rawInput: { command: `git diff ${cwd}/src/client/turn-blocks.tsx /Users/Tulane/notes.md` } },
      { kind: 'tool', toolCallId: 't-fail', status: 'failed', toolKind: 'execute', title: 'Run fail', startedAt: 4_000, endedAt: 5_000,
        rawInput: { command: 'pnpm test' } },
      { kind: 'text', text: '最终结论正文' },
    ]
    const { container } = render(<TurnBlocks blocks={blocks} cwd={cwd} t={t} />)
    // 3 process steps collapse into a secondary ProcessGroupRow; open it to inspect the inner rows.
    fireEvent.click(container.querySelector('[data-process-group] [data-disclosure-row]') as HTMLElement)

    // Thought summary uses 2x2 dot sep and does not hard-chop at 80 characters; expanded body uses official `compact` Markdown variant.
    const thoughtEl = container.querySelector('[data-block="thought"]') as HTMLElement
    expect(thoughtEl.querySelector('[data-row-sep]')).not.toBeNull()
    expect(thoughtEl.querySelector('[data-thought-summary]')?.textContent).toBe(longThought)
    fireEvent.click(within(thoughtEl).getAllByRole('button')[0] as HTMLElement)
    expect(thoughtEl.querySelector('[data-thought-body] [data-md]')?.getAttribute('data-md')).toBe('compact')

    // Completed tool card: zero <Tag>, 2x2 dot sep, workspace cwd relativized and home abbreviated to ~/ while full command stays in title.
    const okTool = container.querySelector('[data-tool-id="t-ok"]') as HTMLElement
    expect(okTool.querySelector('[data-tag]')).toBeNull()
    expect(okTool.querySelector('[data-row-sep]')).not.toBeNull()
    const preview = okTool.querySelector('[data-command-preview]') as HTMLElement
    expect(preview.textContent).toBe('git diff src/client/turn-blocks.tsx ~/notes.md')
    expect(preview.getAttribute('title')).toBe(`git diff ${cwd}/src/client/turn-blocks.tsx /Users/Tulane/notes.md`)
    expect(shortenDisplayPath(`${cwd}/a/b.ts`, cwd)).toBe('a/b.ts')

    // Failed tool card keeps danger tag and error-colored preview.
    const failTool = container.querySelector('[data-tool-id="t-fail"]') as HTMLElement
    expect(failTool.querySelector('[data-tag]')?.textContent).toBe(zh.turnToolFailed)
    expect((failTool.querySelector('[data-command-preview]') as HTMLElement).style.color).toContain('state-error')

    // Prose text block following process blocks receives 8px top margin (+4px flex gap = 12px breathing space).
    const textBlock = container.querySelector('[data-block="text"]') as HTMLElement
    expect(textBlock.style.marginTop).toBe('8px')
  })
})

describe('1.3.0 list & monitor IA overhaul', () => {
  it('① pins running chats and running workflows above all released team roles and folded recent workflows', () => {
    const releasedRoles = ['architect', 'coder', 'reviewer', 'tester', 'ops'].map((role, i) =>
      chat({
        chatId: `chat-rel-role-${i}`,
        role,
        active: false,
        lastActive: NOW - (3 * 86_400_000 + i * 1_000),
        latestTurn: { seq: 1, startedAt: NOW - 3 * 86_400_000, at: NOW - 3 * 86_400_000, message: `任务 ${i}`, output: `结论 ${i}`, stopReason: 'completed', freshSession: false },
      }),
    )
    const liveFree = chat({
      chatId: 'chat-live-now',
      active: true,
      label: '实时修复',
      inFlight: { chatId: 'chat-live-now', message: '跑完测试并提交', startedAt: NOW - 12_000 },
    })
    const wfSnapshot: WorkflowsSnapshot = {
      status: 'ready',
      fetchedAt: NOW,
      running: [{ runId: 'wf-live', template: 'dual_review', startedAt: NOW - 20_000, currentStep: 'review', steps: [] }],
      recent: [
        { runId: 'wf-old-1', template: 'chain', startedAt: NOW - 3 * 86_400_000, endedAt: NOW - 3 * 86_400_000 + 5_000, status: 'completed', steps: [] },
        { runId: 'wf-old-2', template: 'chain', startedAt: NOW - 4 * 86_400_000, endedAt: NOW - 4 * 86_400_000 + 5_000, status: 'completed', steps: [] },
        { runId: 'wf-old-3', template: 'chain', startedAt: NOW - 5 * 86_400_000, endedAt: NOW - 5 * 86_400_000 + 5_000, status: 'completed', steps: [] },
      ],
    }
    const activeRole = chat({ chatId: 'chat-idle-role', role: 'planner', active: true, lastActive: NOW - 60_000 })
    const { container } = render(<ChatsPanel {...props(ready([...releasedRoles, activeRole, liveFree]), {
      workflowsFor: () => ({ getSnapshot: () => wfSnapshot, subscribe: () => () => {} }),
    })} />)

    const sections = [...container.querySelectorAll('[data-section]')].map(el => el.getAttribute('data-section'))
    expect(sections[0]).toBe('header')
    expect(sections[1]).toBe('running-pinned')
    expect(sections.indexOf('running-pinned')).toBeLessThan(sections.indexOf('team'))
    expect(sections.indexOf('running-pinned')).toBeLessThan(sections.indexOf('workflows'))
    expect(sections.indexOf('running-pinned')).toBeLessThan(sections.indexOf('released-chats'))

    const pinned = container.querySelector('[data-section="running-pinned"]') as HTMLElement
    expect(pinned.querySelector('[data-workflow="wf-live"]')).not.toBeNull()
    expect(pinned.querySelector('li[data-chat-id="chat-live-now"]')).not.toBeNull()
    // Old released team roles and old finished workflows stay collapsed (zero cards mounted until expanded).
    expect(container.querySelectorAll('[data-section="released-chats"] li[data-chat-id]')).toHaveLength(0)
    expect(container.querySelectorAll('[data-section="workflows"] [data-workflow]')).toHaveLength(0)
    expect(screen.getByRole('button', { name: /近期工作流 \(3\)/ })).toBeTruthy()
    expect(screen.getByRole('button', { name: '已释放 (5) 展开' })).toBeTruthy()
  })

  it('② moves released team roles into bottom "已释放" with role badges and drops standalone released line & list ChatSettings', () => {
    const releasedRole = chat({
      chatId: 'chat-role-gone',
      role: 'reviewer',
      active: false,
      lastActive: NOW - 60_000,
      latestTurn: { seq: 1, startedAt: NOW - 80_000, at: NOW - 60_000, message: '审 PR', output: '全部通过', stopReason: 'completed', freshSession: false },
    })
    const activeRole = chat({ chatId: 'chat-role-idle', role: 'coder', active: true, lastActive: NOW - 10_000 })
    const { container } = render(<ChatsPanel {...props(ready([releasedRole, activeRole]), {
      settings: { read: vi.fn(), change: vi.fn() },
    })} />)

    // Active role stays in team section; released role is absent from team section and folded in bottom released-chats.
    const teamSection = container.querySelector('[data-section="team"]') as HTMLElement
    expect(teamSection.querySelector('li[data-chat-id="chat-role-idle"]')).not.toBeNull()
    expect(teamSection.querySelector('li[data-chat-id="chat-role-gone"]')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: '已释放 (1) 展开' }))
    const releasedCard = container.querySelector('[data-section="released-chats"] li[data-chat-id="chat-role-gone"]') as HTMLElement
    expect(releasedCard).not.toBeNull()
    expect(releasedCard.querySelector('[data-role-badge="reviewer"]')?.textContent).toBe('reviewer')
    expect(releasedCard.querySelector('[data-team-released]')).toBeNull()
    expect(container.querySelector('[data-chat-settings]')).toBeNull()
  })

  it('③ renders single-line zero-omitting header stats with total session count in title tooltip', () => {
    const released = Array.from({ length: 107 }, (_, i) => chat({ chatId: `chat-r-${i}`, active: false, lastActive: NOW - (i + 1) * 1_000 }))
    const foreign = Array.from({ length: 280 }, (_, i) => chat({ chatId: `chat-f-${i}`, ownerSessionId: OTHER_SESSION, active: false }))
    const running = chat({ chatId: 'chat-run-1', active: true, inFlight: { chatId: 'chat-run-1', message: '工作中', startedAt: NOW - 5_000 } })

    const { container } = render(<ChatsPanel {...props(ready([running, ...released, ...foreign]))} />)
    expect(container.querySelector('[data-count="mine"]')).toBeNull()
    const states = container.querySelector('[data-count="states"]') as HTMLElement
    expect(states.textContent).not.toContain('·')
    expect([...states.querySelectorAll('[data-count-part]')].map(el => el.textContent)).toEqual(['1 进行中', '107 已释放'])
    expect(states.querySelectorAll('[data-stat-sep][data-shimmer-decoration]')).toHaveLength(1)
    expect(states.style.fontSize).toBe('var(--dsh-content-font-size-secondary, 13px)')
    expect(states.textContent).not.toContain('0 空闲')
    expect(states.getAttribute('title')).toBe('本会话 108 条 / 共 388 条')
  })

  it('④ mounts ChatSettings inside ChatDetail header while keeping ChatsPanel list cards free of it', async () => {
    const read = vi.fn(async () => ({ backend: 'agy', supported: true, canChange: true, ...readSessionChoices({ configOptions: configOptions(neon) }) }))
    const change = vi.fn(async () => {})
    const settings = { read, change }

    const listView = render(<ChatsPanel {...props(ready([chat()]), { settings })} />)
    expect(listView.container.querySelector('[data-chat-settings]')).toBeNull()
    listView.unmount()

    const { injected } = detailProps(fakeSource(detailSnapshot({ chat: chat() })), { settings })
    const detailView = render(<ChatDetail {...injected} />)
    const header = detailView.container.querySelector('header') as HTMLElement
    expect(header.querySelector('[data-chat-settings]')).not.toBeNull()
    fireEvent.click(within(header).getByRole('button', { name: new RegExp(zh.sessionSettings) }))
    expect(await screen.findByRole('combobox', { name: zh.sessionModel })).toBeTruthy()
    expect(read).toHaveBeenCalledTimes(1)
  })
})

describe('1.3.1 focal turn continuity, DSH process fold & slim history', () => {
  it('① preserves promptOpen and last live frame blocks/plan/usage across running → settled handoff with zero plain-text flash', async () => {
    const runningAt = NOW - 6_000
    let push!: (frame: LiveFrame) => void
    const follow: FollowTurn = (_id, _at, listener) => { push = listener; return () => {} }
    let current = detailSnapshot({
      entries: [
        turn(1, { startedAt: NOW - 20 * 60_000, at: NOW - 19 * 60_000 }),
        { kind: 'running', message: '请核实 dev 栈启动状态\n第二行详细要求', startedAt: runningAt },
      ],
      total: 1,
    })
    const listeners = new Set<() => void>()
    let resolveLoad!: (entry: FullEntry) => void
    const source: DetailSource = {
      getSnapshot: () => current,
      subscribe: listener => { listeners.add(listener); return () => { listeners.delete(listener) } },
      refresh: vi.fn(async () => {}),
      loadMore: vi.fn(async () => {}),
      loadEntry: vi.fn(() => new Promise<FullEntry>(resolve => { resolveLoad = resolve })),
    }
    const { container } = render(<ChatDetail {...detailProps(source, { followTurn: follow }).injected} />)

    // Push live blocks + plan + usage while running; keep prompt collapsed (default).
    const liveBlocks = [
      { kind: 'thought' as const, text: '先查端口占用', startedAt: 1, endedAt: 2 },
      { kind: 'tool' as const, toolCallId: 't-live', status: 'completed' as const, toolKind: 'execute' as const, title: 'Check', rawInput: { command: 'lsof -i :3000' }, startedAt: 2, endedAt: 3 },
      { kind: 'text' as const, text: '本地 dev 栈已重新拉起。' },
    ]
    act(() => {
      push({
        kind: 'snapshot',
        seq: 1,
        text: '本地 dev 栈已重新拉起。',
        truncated: false,
        blocks: liveBlocks,
        plan: { type: 'items', entries: [{ content: '检查端口', status: 'completed' }] },
        usage: { used: 20_000, size: 100_000 },
      })
    })
    // Prompt starts collapsed; user does NOT open it.
    expect(container.querySelector('[data-running-full]')).toBeNull()

    // Turn settles while loadEntry is STILL pending:
    current = detailSnapshot({
      entries: [
        turn(1, { startedAt: NOW - 20 * 60_000, at: NOW - 19 * 60_000 }),
        turn(2, { startedAt: runningAt, at: NOW, message: '请核实 dev 栈启动状态\n第二行详细要求', output: '本地 dev 栈已重新拉起。', blockCount: 3, hasMeta: true }),
      ],
      total: 2,
    })
    act(() => { for (const listener of listeners) listener() })

    const focal = container.querySelector('[data-focal-turn][data-seq="2"]') as HTMLElement
    expect(focal).not.toBeNull()
    // 1) Prompt stays collapsed (NEVER auto-explodes open on settle!).
    expect(focal.querySelector('[data-full="message"]')).toBeNull()
    // 2) Last live frame holds blocks/plan/usage in-place BEFORE loadEntry resolves (zero plain-text flash).
    expect(focal.querySelector('[data-full="blocks"]')).not.toBeNull()
    expect(focal.querySelector('[data-turn-process-toggle]')?.textContent).toContain(zh.turnProcessTools)
    expect(focal.querySelector('[data-block="text"]')?.textContent).toBe('本地 dev 栈已重新拉起。')
    expect(focal.querySelector('[data-turn-plan]')).not.toBeNull()
    expect(focal.querySelector('[data-turn-usage]')).not.toBeNull()
    // 3) No redundant "答复" label or bottom collapse button.
    expect(focal.textContent).not.toContain(zh.detailReply)
    expect(focal.textContent).not.toContain(zh.collapseFull)
    // 4) EarlierHistory stays ABOVE focal turn in invariant DOM order.
    const earlier = container.querySelector('[data-earlier]') as HTMLElement
    expect(earlier.compareDocumentPosition(focal) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()

    // Persisted full entry arrives: seamlessly takes over without flicker.
    await act(async () => {
      resolveLoad({
        seq: 2, kind: 'turn', message: '请核实 dev 栈启动状态\n第二行详细要求', output: '本地 dev 栈已重新拉起。',
        blocks: liveBlocks,
        plan: { type: 'items', entries: [{ content: '检查端口', status: 'completed' }] },
        usage: { used: 20_000, size: 100_000 },
      })
    })
    expect(focal.querySelector('[data-block="text"]')?.textContent).toBe('本地 dev 栈已重新拉起。')
  })

  it('② preserves user-expanded prompt AND user-expanded tool card across running → settled handoff (DSH TurnProcess rule)', () => {
    const runningAt = NOW - 5_000
    let push!: (frame: LiveFrame) => void
    const follow: FollowTurn = (_id, _at, listener) => { push = listener; return () => {} }
    let current = detailSnapshot({
      entries: [{ kind: 'running', message: '详细排查指令\n第二行', startedAt: runningAt }],
      total: 0,
    })
    const listeners = new Set<() => void>()
    const source: DetailSource = {
      getSnapshot: () => current,
      subscribe: listener => { listeners.add(listener); return () => { listeners.delete(listener) } },
      refresh: vi.fn(async () => {}),
      loadMore: vi.fn(async () => {}),
      loadEntry: vi.fn(async () => ({
        seq: 1, kind: 'turn' as const, message: '详细排查指令\n第二行', output: '已修复',
        blocks: [
          { kind: 'tool' as const, toolCallId: 't-inspect', status: 'completed' as const, toolKind: 'execute' as const, title: 'Run', rawInput: { command: 'pnpm test' }, startedAt: 1, endedAt: 2 },
          { kind: 'text' as const, text: '已修复' },
        ],
      })),
    }
    const { container } = render(<ChatDetail {...detailProps(source, { followTurn: follow }).injected} />)

    act(() => {
      push({
        kind: 'snapshot', seq: 1, text: '已修复', truncated: false,
        blocks: [
          { kind: 'tool', toolCallId: 't-inspect', status: 'completed', toolKind: 'execute', title: 'Run', rawInput: { command: 'pnpm test' }, startedAt: 1, endedAt: 2 },
          { kind: 'text', text: '已修复' },
        ],
      })
    })
    // User explicitly opens both the prompt AND tool card `t-inspect` while running.
    fireEvent.click(screen.getByRole('button', { name: zh.liveShowPrompt }))
    expect(container.querySelector('[data-running-full]')).not.toBeNull()
    const liveToolBtn = container.querySelector('[data-tool-id="t-inspect"] [data-disclosure-row]') as HTMLElement
    fireEvent.click(liveToolBtn)
    expect(container.querySelector('[data-tool-id="t-inspect"]')?.hasAttribute('data-open')).toBe(true)

    // Turn settles: user's open prompt AND user's open tool card stay open (process is NOT collapsed away from under them).
    current = detailSnapshot({
      entries: [turn(1, { startedAt: runningAt, at: NOW, message: '详细排查指令\n第二行', output: '已修复', blockCount: 2 })],
      total: 1,
    })
    act(() => { for (const listener of listeners) listener() })

    const focal = container.querySelector('[data-focal-turn][data-seq="1"]') as HTMLElement
    expect(focal.querySelector('[data-full="message"]')).not.toBeNull()
    expect(focal.querySelector('[data-turn-process]')?.hasAttribute('data-open')).toBe(true)
    expect(focal.querySelector('[data-tool-id="t-inspect"]')?.hasAttribute('data-open')).toBe(true)
  })

  it('③ auto-folds completed process into 「✦ 已调用工具」/「已思考」 above visible answer, while keeping failed/aborted turns open', async () => {
    const thoughtOnlyEntry: FullEntry = {
      seq: 1, kind: 'turn', message: '解释原理', output: '结论正文',
      blocks: [{ kind: 'thought', text: '内部推导', startedAt: 1, endedAt: 2 }, { kind: 'text', text: '结论正文' }],
    }
    const source1 = {
      ...fakeSource(detailSnapshot({ entries: [turn(1, { output: '结论正文', blockCount: 2 })] })),
      loadEntry: vi.fn(async () => thoughtOnlyEntry),
    }
    const view1 = render(<ChatDetail {...detailProps(source1).injected} />)
    await vi.waitFor(() => expect(view1.container.querySelector('[data-turn-process-toggle]')).not.toBeNull())
    expect(view1.container.querySelector('[data-turn-process-toggle]')?.textContent).toBe(zh.turnProcessThought)
    expect(view1.container.querySelector('[data-turn-process]')?.hasAttribute('data-open')).toBe(false)
    expect(view1.container.querySelector('[data-block="text"]')?.textContent).toBe('结论正文')
    view1.unmount()

    // Error turn stays open (matches DSH turnProcessAlwaysOpen: never hide failure process).
    const failedEntry: FullEntry = {
      seq: 2, kind: 'turn', message: '跑构建', output: '构建失败',
      blocks: [
        { kind: 'tool', toolCallId: 't-err', status: 'failed', toolKind: 'execute', title: 'Build', startedAt: 1, endedAt: 2 },
        { kind: 'text', text: '构建失败' },
      ],
    }
    const source2 = {
      ...fakeSource(detailSnapshot({ entries: [turn(2, { stopReason: 'error', output: '构建失败', blockCount: 2 })] })),
      loadEntry: vi.fn(async () => failedEntry),
    }
    const view2 = render(<ChatDetail {...detailProps(source2).injected} />)
    await vi.waitFor(() => expect(view2.container.querySelector('[data-tool-id="t-err"]')).not.toBeNull())
    expect(view2.container.querySelector('[data-turn-process]')).toBeNull()
    view2.unmount()
  })

  it('④ renders slim collapsed history cards without nested PromptBrief or full-hint, and opens into the same unified skeleton', () => {
    const { container } = render(<ChatDetail {...detailProps(fakeSource(detailSnapshot({
      entries: [
        turn(1, { message: '第一轮指令\n详细内容', output: '第一轮结论\n第二行' }),
        turn(2, { message: '第二轮指令', output: '第二轮结论' }),
      ],
    }))).injected} />)

    fireEvent.click(within(container.querySelector('[data-earlier]') as HTMLElement).getByRole('button', { name: /更早的 1 条记录/ }))
    const row1 = container.querySelector('li[data-seq="1"]') as HTMLElement
    // Slim collapsed card: zero nested PromptBrief, zero full-hint.
    expect(row1.querySelector('[data-prompt-brief]')).toBeNull()
    expect(row1.querySelector('[data-full-hint]')).toBeNull()
    expect(row1.querySelector('[data-question]')?.textContent).toBe('↗ 第一轮指令…')
    expect(row1.querySelector('[data-answer]')?.textContent).toBe('第一轮结论…')

    // Expanding mounts the same unified skeleton (PromptBrief collapsed by default, no Reply bar, no bottom collapse button).
    fireEvent.click(screen.getByRole('button', { name: zh.turnToggle.replace('{seq}', '1') }))
    expect(row1.querySelector('[data-prompt-brief]')).not.toBeNull()
    expect(row1.querySelector('[data-full="message"]')).toBeNull()
    expect(row1.querySelector('[data-full="output"]')?.textContent).toContain('第一轮结论')
    expect(row1.textContent).not.toContain(zh.detailReply)
    expect(row1.textContent).not.toContain(zh.collapseFull)
  })
})

describe('1.3.3 PromptBrief font-size continuity & inline code alignment', () => {
  it('① keeps PromptBrief on the exact same secondary font-size axis across collapsed and expanded states (never jumps to body variant)', () => {
    const plain = '用 `launchctl kickstart -k gui/$UID/test` 验证 `--version` 是 `0.2.1`'
    const structured = '核对版本并回报\n对象: `dsh-acp-resume`\n基线: `main`'

    const collapsedPlain = render(<PromptBrief text={plain} open={false} collapsible onToggle={() => {}} mode="history" t={t} />)
    const preview = collapsedPlain.container.querySelector('[data-question]') as HTMLElement
    expect(preview.style.fontSize).toBe('var(--dsh-content-font-size-secondary, 13px)')
    collapsedPlain.unmount()

    const expandedPlain = render(<PromptBrief text={plain} open={true} collapsible onToggle={() => {}} mode="history" t={t} />)
    const plainMd = expandedPlain.container.querySelector('[data-brief-body] [data-md]') as HTMLElement
    expect(plainMd.getAttribute('data-md')).toBe('compact')
    expect(expandedPlain.container.querySelector('[data-brief-body] [data-md="body"]')).toBeNull()
    expandedPlain.unmount()

    const collapsedStructured = render(<PromptBrief text={structured} open={false} collapsible onToggle={() => {}} mode="history" t={t} />)
    const summaryWrap = collapsedStructured.container.querySelector('[data-question]') as HTMLElement
    const lead = summaryWrap.querySelector('p') as HTMLElement
    const summaryRow = summaryWrap.querySelector('dl > div') as HTMLElement
    expect(lead.style.fontSize).toBe('var(--dsh-content-font-size-secondary, 13px)')
    expect(summaryRow.style.fontSize).toBe('var(--dsh-content-font-size-secondary, 13px)')
    collapsedStructured.unmount()

    const expandedStructured = render(<PromptBrief text={structured} open={true} collapsible onToggle={() => {}} mode="history" t={t} />)
    const fieldMds = [...expandedStructured.container.querySelectorAll('[data-brief-body] [data-md]')]
    expect(fieldMds.length).toBeGreaterThanOrEqual(2)
    expect(fieldMds.every(el => el.getAttribute('data-md') === 'compact')).toBe(true)
    const fieldVal = expandedStructured.container.querySelector('[data-brief-field] dd') as HTMLElement
    expect(fieldVal.style.fontSize).toBe('var(--dsh-content-font-size-secondary, 13px)')
    expandedStructured.unmount()
  })

  it('② keeps expanded compact Markdown primary-colored and hardens inline-code pill stripping with display:inline and !important font-size', () => {
    const { container } = render(
      <div>
        <MarkdownCompactStyle />
        <div className={PROMPT_BRIEF_CLASS}>
          <div className="acp-detail-md">
            <p><code data-inline-code-hardened="">launchctl kickstart -k gui/$UID/svc</code></p>
            <pre><code data-fenced-code-hardened="">echo ok</code></pre>
          </div>
        </div>
      </div>,
    )
    const css = [...document.head.querySelectorAll(`style[${COMPACT_STYLE_ATTR}]`)].map(s => s.textContent).join('\n')
    expect(css).toContain(`.${PROMPT_BRIEF_CLASS} .acp-detail-md > * { color: var(--dsw-alias-label-primary); }`)
    expect(css).toContain(`.${PROMPT_BRIEF_CLASS} .acp-detail-md :not(pre) > code`)
    expect(css).toContain('display: inline !important')
    expect(css).toContain('background-color: transparent !important')
    expect(css).toContain('font-size: 0.94em !important')
    const inlineCode = container.querySelector('[data-inline-code-hardened]') as HTMLElement
    expect(window.getComputedStyle(inlineCode).display).toBe('inline')
    const bg = window.getComputedStyle(inlineCode).backgroundColor
    expect(bg === 'transparent' || bg === 'rgba(0, 0, 0, 0)').toBe(true)
  })
})

describe('1.3.4 live thought inline summary & bounded live viewport', () => {
  const rowBtn = (container: HTMLElement): HTMLElement =>
    within(container.querySelector('[data-block="thought"]') as HTMLElement).getAllByRole('button')[0] as HTMLElement

  function mockScrollBox(el: HTMLElement, dims: { scrollHeight: number; clientHeight: number; scrollTop?: number }): {
    setScrollHeight: (h: number) => void
  } {
    let sh = dims.scrollHeight
    let ch = dims.clientHeight
    let st = dims.scrollTop ?? 0
    Object.defineProperty(el, 'scrollHeight', { configurable: true, get: () => sh })
    Object.defineProperty(el, 'clientHeight', { configurable: true, get: () => ch })
    Object.defineProperty(el, 'scrollTop', {
      configurable: true,
      get: () => st,
      set: (value: number) => { st = Math.max(0, Math.min(value, Math.max(0, sh - ch))) },
    })
    return { setScrollHeight: (next: number) => { sh = next } }
  }

  it('① keeps live tail thought collapsed by default (no [data-thought-body]) and streams the latest completed paragraph first line inline', () => {
    const p1 = '**第一段分析**\n检查了现有日志和状态机\n\n第二段刚开始'
    const view = render(<TurnBlocks blocks={[{ kind: 'thought', text: p1, startedAt: 1_000 }]} live active t={t} />)
    expect(view.container.querySelector('[data-thought-body]')).toBeNull()
    const summary = view.container.querySelector('[data-thought-summary]') as HTMLElement
    expect(summary.textContent).toBe('第一段分析')
    expect(summary.style.maskImage).toContain('linear-gradient(to right')
    expect(view.container.textContent).toContain(zh.turnThinking)
    expect(view.container.querySelector('[data-shimmer="true"]')).not.toBeNull()

    // When paragraph 2 completes its first line, the inline summary advances automatically.
    const p2 = `${p1}\n第二段正文继续\n\n第三段开头`
    view.rerender(<TurnBlocks blocks={[{ kind: 'thought', text: p2, startedAt: 1_000 }]} live active t={t} />)
    expect(view.container.querySelector('[data-thought-body]')).toBeNull()
    expect(view.container.querySelector('[data-thought-summary]')?.textContent).toBe('第二段刚开始')

    // Offscreen / inactive tab gates header shimmer off (D55/D56) while keeping collapsed summary.
    view.rerender(<TurnBlocks blocks={[{ kind: 'thought', text: p2, startedAt: 1_000 }]} live active={false} t={t} />)
    expect(view.container.querySelector('[data-shimmer="true"]')).toBeNull()
    expect(view.container.querySelector('[data-thought-body]')).toBeNull()
  })

  it('② opens live tail thought into a borderless viewport-bounded scroll window that follows new chunks to bottom with top fade and zero sticky', () => {
    const view = render(<TurnBlocks blocks={[{ kind: 'thought', text: '段落一\n\n段落二', startedAt: 1_000 }]} live active t={t} />)
    fireEvent.click(rowBtn(view.container))

    const body = view.container.querySelector('[data-thought-body]') as HTMLElement
    expect(body).not.toBeNull()
    expect(body.hasAttribute('data-thought-live-viewport')).toBe(true)
    expect(body.style.maxHeight).toBe('min(360px, 45vh)')
    expect(body.style.overflowY).toBe('auto')
    expect(body.style.overscrollBehaviorY).toBe('auto')
    expect(body.style.position).not.toBe('sticky')
    expect(rowBtn(view.container).style.position).not.toBe('sticky')

    const box = mockScrollBox(body, { scrollHeight: 900, clientHeight: 300 })
    view.rerender(<TurnBlocks blocks={[{ kind: 'thought', text: '段落一\n\n段落二\n\n段落三', startedAt: 1_000 }]} live active t={t} />)
    expect(body.scrollTop).toBe(600)
    expect(body.hasAttribute('data-scroll-up')).toBe(true)
    expect(body.hasAttribute('data-scroll-down')).toBe(false)
    expect(body.style.maskImage).toMatch(/linear-gradient\(.*transparent 0.*24px/)

    // Next chunk grows scrollHeight; auto-follow keeps pinned to bottom.
    box.setScrollHeight(1200)
    view.rerender(<TurnBlocks blocks={[{ kind: 'thought', text: '段落一\n\n段落二\n\n段落三\n\n段落四', startedAt: 1_000 }]} live active t={t} />)
    expect(body.scrollTop).toBe(900)
  })

  it('③ pauses live thought auto-follow when the reader scrolls up and resumes when scrolled back to bottom', () => {
    const view = render(<TurnBlocks blocks={[{ kind: 'thought', text: '第 1 段', startedAt: 1_000 }]} live active t={t} />)
    fireEvent.click(rowBtn(view.container))
    const body = view.container.querySelector('[data-thought-body]') as HTMLElement
    const box = mockScrollBox(body, { scrollHeight: 800, clientHeight: 300 })

    view.rerender(<TurnBlocks blocks={[{ kind: 'thought', text: '第 1 段\n\n第 2 段', startedAt: 1_000 }]} live active t={t} />)
    expect(body.scrollTop).toBe(500)

    // User scrolls up to read earlier thinking -> follow pauses.
    body.scrollTop = 120
    fireEvent.scroll(body)
    expect(body.hasAttribute('data-scroll-up')).toBe(true)
    expect(body.hasAttribute('data-scroll-down')).toBe(true)

    box.setScrollHeight(1100)
    view.rerender(<TurnBlocks blocks={[{ kind: 'thought', text: '第 1 段\n\n第 2 段\n\n第 3 段', startedAt: 1_000 }]} live active t={t} />)
    expect(body.scrollTop).toBe(120)

    // User scrolls back to bottom -> follow resumes on next chunk.
    body.scrollTop = 800
    fireEvent.scroll(body)
    box.setScrollHeight(1400)
    view.rerender(<TurnBlocks blocks={[{ kind: 'thought', text: '第 1 段\n\n第 2 段\n\n第 3 段\n\n第 4 段', startedAt: 1_000 }]} live active t={t} />)
    expect(body.scrollTop).toBe(1100)
  })

  it('④ collapses an open live thought back to one row with settled duration once the turn settles or another block follows', () => {
    const view = render(<TurnBlocks blocks={[{ kind: 'thought', text: '长时间思考内容', startedAt: 1_000 }]} live active t={t} />)
    fireEvent.click(rowBtn(view.container))
    expect(view.container.querySelector('[data-thought-body]')).not.toBeNull()

    // Turn settles with endedAt -> thought collapses to 1 row + settled duration.
    view.rerender(<TurnBlocks blocks={[{ kind: 'thought', text: '长时间思考内容', startedAt: 1_000, endedAt: 19_000 }]} live={false} t={t} />)
    expect(view.container.querySelector('[data-thought-body]')).toBeNull()
    expect(view.container.querySelector('[data-thought-duration]')?.textContent).toBe(formatSettledDuration(t, 18_000))
    expect(view.container.textContent).toContain(zh.turnThought)
  })

  it('⑤ opens settled and historical thoughts uncapped in the 1.0.1 single-scroll document flow (no maxHeight / no inner scroll)', () => {
    const view = render(<TurnBlocks blocks={[
      { kind: 'thought', text: '历史十段思考\n\n第二段', startedAt: 1_000, endedAt: 9_000 },
      { kind: 'text', text: '最终答复' },
    ]} t={t} />)
    expect(view.container.querySelector('[data-thought-body]')).toBeNull()

    fireEvent.click(rowBtn(view.container))
    const body = view.container.querySelector('[data-thought-body]') as HTMLElement
    expect(body).not.toBeNull()
    expect(body.hasAttribute('data-thought-live-viewport')).toBe(false)
    expect(body.style.maxHeight).toBe('')
    expect(body.style.overflowY).toBe('')
  })
})

describe('1.4.0 Commit 1: process groups & visible stage replies', () => {
  const mkTool = (id: string, kind: 'read' | 'search' | 'edit' | 'execute' | 'fetch' | 'other', opts: {
    status?: 'in_progress' | 'completed' | 'failed'
    startedAt?: number
    endedAt?: number
    title?: string
    name?: string
    rawInput?: unknown
  } = {}) => ({
    kind: 'tool' as const,
    toolCallId: id,
    toolKind: kind,
    status: opts.status ?? ('completed' as const),
    startedAt: opts.startedAt ?? 1_000,
    ...(opts.endedAt === undefined ? {} : { endedAt: opts.endedAt }),
    ...(opts.title === undefined ? {} : { title: opts.title }),
    ...(opts.name === undefined ? {} : { name: opts.name }),
    ...(opts.rawInput === undefined ? {} : { rawInput: opts.rawInput }),
  })

  it('① collapses >=2 contiguous in-flight steps into one live group header (most recent running tool + detail, or latest thinking), leaves single step ungrouped, and dwells title changes >=150ms', () => {
    // Single step: never wrapped in a ProcessGroupRow.
    const single = render(<TurnBlocks blocks={[mkTool('t1', 'read', { status: 'in_progress', rawInput: { file_path: '/repo/src/app.ts' } })]} live active cwd="/repo" t={t} />)
    expect(single.container.querySelector('[data-process-group]')).toBeNull()
    expect(single.container.querySelector('[data-tool-id="t1"]')).not.toBeNull()
    single.unmount()

    vi.useFakeTimers()
    try {
      const blocks1: ViewBlock[] = [
        mkTool('t1', 'read', { status: 'completed', startedAt: 1_000, endedAt: 1_500, rawInput: { file_path: '/repo/a.ts' } }),
        mkTool('t2', 'read', { status: 'in_progress', startedAt: 2_000, rawInput: { file_path: '/repo/src/app.ts' } }),
      ]
      const view = render(<TurnBlocks blocks={blocks1} live active cwd="/repo" t={t} />)
      const group = view.container.querySelector('[data-process-group]') as HTMLElement
      expect(group).not.toBeNull()
      expect(group.textContent).not.toContain('·')
      expect(group.querySelector('[data-disclosure-title]')?.textContent).toBe(zh.turnGroupRunningRead)
      expect(group.querySelector('[data-process-group-detail]')?.textContent).toBe('src/app.ts')
      expect(group.querySelector('[data-row-sep][data-shimmer-decoration]')).not.toBeNull()
      expect(group.querySelector('[data-shimmer="true"]')).not.toBeNull()
      // Collapsed by default: inner tool cards are not mounted.
      expect(view.container.querySelector('[data-tool-id]')).toBeNull()

      // Rapid switch within <150ms holds previous live title until dwell expires.
      const blocks2: ViewBlock[] = [
        ...blocks1,
        mkTool('t3', 'execute', { status: 'in_progress', startedAt: 2_050, rawInput: { command: 'pnpm test' } }),
      ]
      view.rerender(<TurnBlocks blocks={blocks2} live active cwd="/repo" t={t} />)
      expect(group.querySelector('[data-disclosure-title]')?.textContent).toBe(zh.turnGroupRunningRead)
      expect(group.querySelector('[data-process-group-detail]')?.textContent).toBe('src/app.ts')
      act(() => { vi.advanceTimersByTime(160) })
      expect(group.querySelector('[data-disclosure-title]')?.textContent).toBe(zh.turnGroupRunningCommands)
      expect(group.querySelector('[data-process-group-detail]')?.textContent).toBe('pnpm test')

      // When all tools finish in-flight and thinking continues, falls back to live thinking summary.
      const blocks3: ViewBlock[] = [
        mkTool('t1', 'read', { status: 'completed', startedAt: 1_000, endedAt: 1_500 }),
        mkTool('t2', 'read', { status: 'completed', startedAt: 2_000, endedAt: 2_100 }),
        { kind: 'thought', text: '**核对边界条件**\n细节如下', startedAt: 2_200 },
      ]
      view.rerender(<TurnBlocks blocks={blocks3} live active cwd="/repo" t={t} />)
      act(() => { vi.advanceTimersByTime(160) })
      expect(group.querySelector('[data-disclosure-title]')?.textContent).toBe(zh.turnGroupRunningThinking)
      expect(group.querySelector('[data-process-group-detail]')?.textContent).toBe('核对边界条件')
    } finally {
      vi.useRealTimers()
    }
  })

  it('② aggregates closed groups by top-3 categories without counts, counts failed calls without splitting groups, and splits only on narrative breaks', () => {
    // 2 categories: read (2, incl. 1 failed) + commands (1) -> `已读取文件并执行了命令` (no counts, failed does not split).
    const twoCats: ViewBlock[] = [
      mkTool('r1', 'read', { status: 'completed' }),
      mkTool('r2', 'read', { status: 'failed' }),
      mkTool('c1', 'execute', { status: 'completed' }),
    ]
    expect(segmentTurnBlocks(twoCats, false)).toHaveLength(1)
    const sum2 = summarizeProcessGroup(twoCats as never, true, undefined, t)
    expect(sum2.title).toBe('已读取文件并执行了命令')
    expect(sum2.title).not.toMatch(/\d/)

    // 4 categories: top 3 joined with comma + 等, no counts.
    const fourCats: ViewBlock[] = [
      mkTool('r1', 'read'), mkTool('r2', 'read'),
      mkTool('s1', 'search'), mkTool('s2', 'search'),
      mkTool('e1', 'edit'),
      mkTool('w1', 'fetch'),
    ]
    const sum4 = summarizeProcessGroup(fourCats as never, true, undefined, t)
    expect(sum4.title).toBe('已读取文件，已搜索代码，修改了文件等')
    expect(sum4.title).not.toMatch(/\d/)

    // Stage reply text splits process into two groups; tool category switches alone do not.
    const split = segmentTurnBlocks([
      mkTool('r1', 'read'), mkTool('c1', 'execute'),
      { kind: 'text', text: '阶段汇报' },
      mkTool('e1', 'edit'), mkTool('c2', 'execute'),
    ], false)
    expect(split.map(s => s.kind)).toEqual(['group', 'single', 'group'])
  })

  it('③ expands process group into a borderless bounded viewport (min(400px, 50vh), zero sticky) with live bottom-follow & scroll-up pause, while closed groups open at top', () => {
    const blocks: ViewBlock[] = [
      mkTool('t1', 'read', { status: 'completed', startedAt: 1_000, endedAt: 1_100 }),
      mkTool('t2', 'execute', { status: 'in_progress', startedAt: 1_200, rawInput: { command: 'pnpm build' } }),
    ]
    const view = render(<TurnBlocks blocks={blocks} live active t={t} />)
    fireEvent.click(view.container.querySelector('[data-process-group] [data-disclosure-row]') as HTMLElement)
    const body = view.container.querySelector('[data-process-group-body]') as HTMLElement
    expect(body).not.toBeNull()
    expect(body.style.maxHeight).toBe('min(400px, 50vh)')
    expect(body.style.overflowY).toBe('auto')
    expect(body.style.overscrollBehaviorY).toBe('auto')
    expect(body.style.position).not.toBe('sticky')

    let sh = 900
    let st = 0
    Object.defineProperty(body, 'scrollHeight', { configurable: true, get: () => sh })
    Object.defineProperty(body, 'clientHeight', { configurable: true, get: () => 300 })
    Object.defineProperty(body, 'scrollTop', {
      configurable: true,
      get: () => st,
      set: (v: number) => { st = Math.max(0, Math.min(v, Math.max(0, sh - 300))) },
    })
    view.rerender(<TurnBlocks blocks={[...blocks, mkTool('t3', 'search', { status: 'in_progress', startedAt: 1_300 })]} live active t={t} />)
    expect(body.scrollTop).toBe(600)
    expect(body.hasAttribute('data-scroll-up')).toBe(true)

    // Scroll up pauses follow.
    body.scrollTop = 100
    fireEvent.scroll(body)
    sh = 1200
    view.rerender(<TurnBlocks blocks={[...blocks, mkTool('t3', 'search', { status: 'completed', startedAt: 1_300, endedAt: 1_400 }), mkTool('t4', 'edit', { status: 'in_progress', startedAt: 1_500 })]} live active t={t} />)
    expect(body.scrollTop).toBe(100)
  })

  it('④ keeps intermediate stage replies visible outside whole-turn TurnProcessFold, and reveals per-segment process groups in-place on expand', async () => {
    const staged = {
      seq: 1,
      kind: 'turn' as const,
      message: '分两步核对并修复',
      output: '第一阶段已完成排查\n最终修复完毕',
      blocks: [
        { kind: 'thought' as const, text: '先看配置', startedAt: 1, endedAt: 2 },
        mkTool('r1', 'read', { startedAt: 2, endedAt: 3, rawInput: { file_path: 'a.ts' } }),
        { kind: 'text' as const, text: '第一阶段已完成排查' },
        mkTool('e1', 'edit', { startedAt: 4, endedAt: 5 }),
        mkTool('c1', 'execute', { startedAt: 5, endedAt: 6, rawInput: { command: 'pnpm test' } }),
        { kind: 'text' as const, text: '最终修复完毕' },
      ],
    } satisfies Extract<FullEntry, { kind: 'turn' }>
    const source = {
      ...fakeSource(detailSnapshot({ entries: [turn(1, { output: staged.output, blockCount: 6 })] })),
      loadEntry: vi.fn(async () => staged),
    }
    const { container } = render(<ChatDetail {...detailProps(source).injected} />)
    await vi.waitFor(() => expect(container.querySelector('[data-turn-process-toggle]')).not.toBeNull())

    // Folded whole-turn state: BOTH intermediate stage reply and final answer stay visible; process steps stay folded.
    expect(container.textContent).toContain('第一阶段已完成排查')
    expect(container.textContent).toContain('最终修复完毕')
    expect(container.querySelector('[data-process-group]')).toBeNull()
    expect(container.querySelector('[data-tool-id]')).toBeNull()

    // Expanding whole-turn process reveals two secondary process groups around the stage reply.
    fireEvent.click(container.querySelector('[data-turn-process-toggle]') as HTMLElement)
    const groups = [...container.querySelectorAll('[data-process-group]')] as HTMLElement[]
    expect(groups).toHaveLength(2)
    expect(groups[0]!.textContent).toContain('已读取文件')
    expect(groups[1]!.textContent).toContain('修改了文件并执行了命令')
    // Narrative order preserved: group 1 -> stage reply -> group 2 -> final answer.
    const replies = [...container.querySelectorAll('[data-stage-reply]')] as HTMLElement[]
    expect(replies).toHaveLength(2)
    expect(groups[0]!.compareDocumentPosition(replies[0]!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(replies[0]!.compareDocumentPosition(groups[1]!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(groups[1]!.compareDocumentPosition(replies[1]!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('⑤ keeps unchanged sibling ProcessGroupRow memoized (D62) when a later group updates', () => {
    const makeFrame = (n: number): ViewBlock[] => JSON.parse(JSON.stringify([
      mkTool('g1a', 'read', { startedAt: 1, endedAt: 2 }),
      mkTool('g1b', 'search', { startedAt: 2, endedAt: 3 }),
      { kind: 'text', text: '中场进展' },
      mkTool('g2a', 'execute', { status: 'in_progress', startedAt: 4, rawInput: { command: `step ${n}` } }),
      mkTool('g2b', 'edit', { status: 'completed', startedAt: 5, endedAt: 6 }),
    ])) as ViewBlock[]
    let g1Renders = 0
    disclosureSpy.calls = ({ title }) => {
      if (title === '已读取文件并搜索代码') g1Renders += 1
    }
    try {
      const view = render(<TurnBlocks blocks={makeFrame(0)} live active t={t} />)
      expect(g1Renders).toBe(1)
      for (let n = 1; n <= 5; n += 1) view.rerender(<TurnBlocks blocks={makeFrame(n)} live active t={t} />)
      expect(g1Renders).toBe(1)
    } finally { disclosureSpy.calls = undefined }
  })
})

describe('1.4.0 Commit 2: tool-card IN/OUT caps, suffix slot & turn error/stopped states', () => {
  it('① renders IN/OUT in independent 150px scroll panes with hairline divider and places error OUT above IN on failed calls', () => {
    const okTool: ViewBlock = {
      kind: 'tool', toolCallId: 'io-ok', status: 'completed', title: 'Call API',
      startedAt: 1_000, endedAt: 1_500,
      rawInput: { payload: 'a'.repeat(500) },
      rawOutput: { result: 'ok' },
    }
    const okView = render(<TurnBlocks blocks={[okTool]} t={t} />)
    fireEvent.click(okView.container.querySelector('[data-tool-id="io-ok"] [data-disclosure-row]') as HTMLElement)
    const okCard = okView.container.querySelector('[data-tool-io-card]') as HTMLElement
    const okIn = okCard.querySelector('[data-tool-input]') as HTMLElement
    const okOut = okCard.querySelector('[data-tool-output]') as HTMLElement
    expect(okCard.querySelector('[data-tool-io-divider]')).not.toBeNull()
    expect(okIn.style.maxHeight).toBe('150px')
    expect(okIn.style.overflowY).toBe('auto')
    expect(okOut.style.maxHeight).toBe('150px')
    expect(okOut.style.overflowY).toBe('auto')
    expect(okIn.compareDocumentPosition(okOut) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    okView.unmount()

    // Failed tool: OUT (error-colored) is placed FIRST above IN so huge input never buries the error.
    const failTool: ViewBlock = {
      kind: 'tool', toolCallId: 'io-fail', status: 'failed', title: 'Call API',
      startedAt: 1_000, endedAt: 1_500,
      rawInput: { payload: 'x'.repeat(800) },
      rawOutput: 'ENOENT: missing config',
    }
    const failView = render(<TurnBlocks blocks={[failTool]} t={t} />)
    fireEvent.click(failView.container.querySelector('[data-tool-id="io-fail"] [data-disclosure-row]') as HTMLElement)
    const failIn = failView.container.querySelector('[data-tool-input]') as HTMLElement
    const failOut = failView.container.querySelector('[data-tool-output]') as HTMLElement
    expect(failOut.hasAttribute('data-error')).toBe(true)
    expect(failOut.compareDocumentPosition(failIn) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    failView.unmount()
  })

  it('② places non-zero exit code and muted +N/-M diff counts outside the ellipsized summary in [data-tool-suffix], coloring diff stats only on hover/open via CSS', () => {
    const exitTool: ViewBlock = {
      kind: 'tool', toolCallId: 't-exit', status: 'completed', toolKind: 'execute', title: 'Run',
      startedAt: 1_000, endedAt: 2_000,
      rawInput: { command: 'pnpm test --very-long-argument-that-gets-clipped-on-narrow-sidebar' },
      rawOutput: { exitCode: 2 },
    }
    const diffTool: ViewBlock = {
      kind: 'tool', toolCallId: 't-diff', status: 'completed', toolKind: 'edit', title: 'Edit a.ts',
      startedAt: 2_000, endedAt: 2_500,
      content: [{ type: 'diff', path: 'src/a.ts', oldText: 'line1\nold2\nline3', newText: 'line1\nnew2a\nnew2b\nline3' }],
    }
    const { container } = render(
      <div>
        <MarkdownCompactStyle />
        <TurnBlocks blocks={[exitTool]} t={t} />
        <TurnBlocks blocks={[diffTool]} t={t} />
      </div>,
    )
    const exitSuffix = container.querySelector('[data-tool-id="t-exit"] [data-tool-suffix]') as HTMLElement
    expect(exitSuffix).not.toBeNull()
    expect(['none', '0 0 auto']).toContain(exitSuffix.style.flex)
    expect(exitSuffix.style.whiteSpace).toBe('nowrap')
    // Suffix is a sibling AFTER the ellipsized command preview, never inside it.
    const preview = container.querySelector('[data-tool-id="t-exit"] [data-command-preview]') as HTMLElement
    expect(preview.contains(exitSuffix)).toBe(false)
    expect(exitSuffix.querySelector('[data-tool-exit-code="2"]')?.textContent).toBe('退出码 2')

    const diffStat = container.querySelector('[data-tool-id="t-diff"] [data-tool-diff-stat]') as HTMLElement
    expect(diffStat.textContent).toBe('+2 -1')
    // Muted grey at rest; hover/open rules live in MARKDOWN_COMPACT_CSS.
    expect(diffStat.style.color).toContain('label-tertiary')
    const css = [...document.head.querySelectorAll(`style[${COMPACT_STYLE_ATTR}]`)].map(s => s.textContent).join('\n')
    expect(css).toContain('.acp-tool-row:hover .acp-diff-added, .acp-tool-row[data-open] .acp-diff-added')
    expect(css).toContain('.acp-tool-row:hover .acp-diff-removed, .acp-tool-row[data-open] .acp-diff-removed')
  })

  it('③ renders DSH-aligned TurnErrorRow (static dot + title + reason + mono code) for error/max-tokens turns', () => {
    const errTurn = turn(1, { stopReason: 'error', failureKind: 'quota', output: '', diagnostic: 'quota exceeded for model' })
    const errView = render(<ChatDetail {...detailProps(fakeSource(detailSnapshot({ entries: [errTurn] }))).injected} />)
    const errRow = errView.container.querySelector('[data-turn-error-row]') as HTMLElement
    expect(errRow).not.toBeNull()
    expect(errRow.getAttribute('data-error-tone')).toBe('warning')
    expect(errRow.querySelector('[data-dot-still] [data-state-dot]')?.getAttribute('data-state')).toBe('warning')
    expect(errRow.querySelector('[data-turn-error-title]')?.textContent).toBe(zh.stopQuota)
    expect(errRow.querySelector('[data-turn-error-message]')?.textContent).toContain('quota exceeded')
    expect(errRow.querySelector('[data-turn-error-code]')?.textContent).toBe('quota')
    errView.unmount()

    const maxTurn = turn(2, { stopReason: 'max-tokens', output: '截断的输出' })
    const maxView = render(<ChatDetail {...detailProps(fakeSource(detailSnapshot({ entries: [maxTurn] }))).injected} />)
    const maxRow = maxView.container.querySelector('[data-turn-error-row]') as HTMLElement
    expect(maxRow.querySelector('[data-turn-error-title]')?.textContent).toBe(zh.turnMaxTokensTitle)
    expect(maxRow.querySelector('[data-turn-error-message]')?.textContent).toBe(zh.turnMaxTokensHint)
    expect(maxRow.querySelector('[data-turn-error-code]')?.textContent).toBe('max-tokens')
    maxView.unmount()
  })

  it('④ renders a quiet 11px 「已停止」 inline tag below partial prose on aborted turns, never on completed turns', () => {
    const aborted = turn(1, { stopReason: 'aborted', output: '已输出了一半内容' })
    const abortedView = render(<ChatDetail {...detailProps(fakeSource(detailSnapshot({ entries: [aborted] }))).injected} />)
    const tag = abortedView.container.querySelector('[data-turn-stopped-tag]') as HTMLElement
    expect(tag).not.toBeNull()
    expect(tag.textContent).toBe(zh.turnStoppedTag)
    expect(tag.style.fontSize).toBe('calc(var(--dsh-content-font-size-secondary, 13px) - 2px)')
    expect(abortedView.container.querySelector('[data-turn-error-row]')).toBeNull()
    abortedView.unmount()

    const ok = turn(2, { stopReason: 'completed', output: '已完成' })
    const okView = render(<ChatDetail {...detailProps(fakeSource(detailSnapshot({ entries: [ok] }))).injected} />)
    expect(okView.container.querySelector('[data-turn-stopped-tag]')).toBeNull()
    expect(okView.container.querySelector('[data-turn-error-row]')).toBeNull()
    okView.unmount()
  })
})

describe('D76: detail header three-line typography and empty-window thinking state', () => {
  it('① renders empty-window running state as a process-tier thinking row with active-gated shimmer (D55/D56)', () => {
    const running: RunningItem = { kind: 'running', startedAt: NOW - 9_000, message: '核查性能基线' }
    const followTurn: FollowTurn = vi.fn(() => () => {})
    const source = fakeSource(detailSnapshot({ entries: [running] }))
    const visibleView = render(<ChatDetail {...detailProps(source, { followTurn }).injected} />)
    const row = visibleView.container.querySelector('[data-live-waiting]') as HTMLElement
    expect(row).not.toBeNull()
    expect(row.style.fontSize).toContain('--dsh-content-font-size-secondary')
    expect(row.style.color).toContain('label-tertiary')
    expect(row.querySelector('[data-icon="think"]')).not.toBeNull()
    expect(row.querySelector('[data-shimmer="true"]')?.textContent).toBe('正在思考…')
    expect(row.textContent).not.toContain('等待会话输出')
    visibleView.unmount()

    // Hidden tab disables shimmer (D55/D56).
    const hiddenTab: TabInfoHook = () => ({ tab: { contentId: chatAddress(`chat-${UUID_A}`), visible: false, actions: { openResource: vi.fn(), close: vi.fn() } } })
    const hiddenView = render(<ChatDetail {...detailProps(source, { followTurn, useTabInfo: hiddenTab }).injected} />)
    expect(hiddenView.container.querySelector('[data-shimmer="true"]')).toBeNull()
    hiddenView.unmount()
  })

  it('② styles live stream error in secondary muted tier without stale collapse/expand copy', async () => {
    const running: RunningItem = { kind: 'running', startedAt: NOW - 5_000, message: '运行测试' }
    const followTurn: FollowTurn = vi.fn((_chatId, _startedAt, listener) => {
      queueMicrotask(() => { listener({ kind: 'error' }) })
      return () => {}
    })
    const { container } = render(<ChatDetail {...detailProps(fakeSource(detailSnapshot({ entries: [running] })), { followTurn }).injected} />)
    const err = await vi.waitFor(() => {
      const node = container.querySelector('[data-live-error]') as HTMLElement | null
      expect(node).not.toBeNull()
      return node!
    })
    expect(err.style.fontSize).toContain('--dsh-content-font-size-secondary')
    expect(err.style.color).toContain('label-tertiary')
    expect(err.textContent).toBe(zh.liveError)
    expect(err.textContent).not.toContain('折叠')
    expect(en.liveWaiting).toBe('Thinking…')
    expect(en.liveError).not.toMatch(/collapse/i)
  })

  it('③ renders ChatSettings summary values on one secondary tier joined by 2x2 circular dots, zero middle-dot glyphs', () => {
    const settings = {
      read: vi.fn(async () => ({ backend: 'agy', supported: true, canChange: true })),
      change: vi.fn(async () => {}),
    }
    const { container } = render(
      <ChatDetail {...detailProps(fakeSource(detailSnapshot({ chat: chat({ currentModel: 'claude-opus-5.5', currentEffort: 'xhigh' }) })), { settings }).injected} />,
    )
    const row = container.querySelector('[data-chat-settings]') as HTMLElement
    expect(row).not.toBeNull()
    expect(row.textContent).not.toContain('·')
    const seps = [...row.querySelectorAll('[data-settings-sep]')] as HTMLElement[]
    expect(seps).toHaveLength(2)
    for (const sep of seps) {
      expect(sep.style.width).toBe('2px')
      expect(sep.style.height).toBe('2px')
      expect(sep.getAttribute('aria-hidden')).toBe('true')
    }
    const vals = [...row.querySelectorAll('[data-settings-value]')] as HTMLElement[]
    expect(vals.map(v => v.textContent)).toEqual(['claude-opus-5.5', 'xhigh'])
    for (const val of vals) {
      expect(val.style.fontSize).toContain('--dsh-content-font-size-secondary')
      expect(val.style.color).toContain('label-secondary')
    }
  })

  it('④ aligns detail header meta row to secondary tier and 2x2 circular dots in both idle and running states', () => {
    const idleView = render(
      <ChatDetail {...detailProps(fakeSource(detailSnapshot({ chat: chat({ backend: 'kiro', backendDisplay: 'kiro', backendCount: 2, turnCount: 5 }) }))).injected} />,
    )
    const meta = idleView.container.querySelector('[data-meta]') as HTMLElement
    expect(meta.style.fontSize).toContain('--dsh-content-font-size-secondary')
    expect(meta.textContent).not.toContain('·')
    const seps = [...meta.querySelectorAll('[data-meta-sep]')] as HTMLElement[]
    expect(seps).toHaveLength(3)
    for (const sep of seps) {
      expect(sep.style.width).toBe('2px')
      expect(sep.style.height).toBe('2px')
    }
    expect([...meta.querySelectorAll('[data-meta-item]')].map(n => n.textContent)).toEqual([
      'kiro',
      '5 轮',
      formatTurnTime(t, { at: chat().lastActive }, NOW),
      'tmp',
    ])
    idleView.unmount()

    const running: RunningItem = { kind: 'running', startedAt: NOW - 15_000, message: 'work' }
    const runView = render(<ChatDetail {...detailProps(fakeSource(detailSnapshot({ entries: [running] }))).injected} />)
    const runMeta = runView.container.querySelector('[data-meta]') as HTMLElement
    expect(runMeta.textContent).not.toContain('·')
    expect(runMeta.querySelectorAll('[data-meta-sep]')).toHaveLength(1)
    expect([...runMeta.querySelectorAll('[data-meta-item]')].map(n => n.textContent)).toEqual(['进行中 15秒', 'tmp'])
    runView.unmount()
  })
})

describe('D80: PromptBrief single-level expand with bounded viewport', () => {
  it('① reveals all fields and trailing requirements in one click with zero second-level 展开全文/收起全文 fold', () => {
    const structuredLong = [
      '把顶栏三行与指令块收口',
      '目标: 统一字阶',
      '范围: prompt-brief.tsx',
      '对象: dsh-acp-resume',
      '分支: main',
      '基线: e51530d',
      '验证: 单次 spec',
      '变异: 加回第二层必红',
      '边界: 不碰 ChatDetail.tsx',
      '',
      '其余要求不变，完成后本地提交不推送。',
    ].join('\n')
    const { container } = render(
      <PromptBrief text={structuredLong} open={true} collapsible onToggle={() => {}} copyable mode="history" t={t} />,
    )
    expect(container.querySelector('[data-brief-expand-full]')).toBeNull()
    expect(container.querySelector('[data-brief-collapse-full]')).toBeNull()
    expect(container.textContent).not.toContain(zh.briefExpandFull)
    expect(container.textContent).not.toContain(zh.briefCollapseFull)
    expect(container.querySelectorAll('[data-brief-field]')).toHaveLength(8)
    expect(container.textContent).toContain('其余要求不变，完成后本地提交不推送。')
    expect(screen.getByRole('button', { name: zh.liveHidePrompt })).toBeTruthy()
  })

  it('② caps expanded brief inside a borderless bounded viewport with static edge-fade masks and zero sticky (D49)', () => {
    const longText = Array.from({ length: 24 }, (_, i) => `第 ${i + 1} 行：验证超长指令在有界视窗内滚动`).join('\n')
    const { container } = render(
      <PromptBrief text={longText} open={true} collapsible onToggle={() => {}} mode="running" t={t} />,
    )
    const viewport = container.querySelector('[data-brief-viewport]') as HTMLElement
    expect(viewport).not.toBeNull()
    expect(viewport.style.maxHeight).toBe('min(360px, 45vh)')
    expect(viewport.style.overflowY).toBe('auto')
    expect(viewport.style.overscrollBehaviorY).toBe('auto')
    expect(viewport.style.position).not.toBe('sticky')

    // Simulate vertical overflow: top shows bottom fade only, mid shows both fades, bottom shows top fade only.
    Object.defineProperty(viewport, 'clientHeight', { value: 240, configurable: true })
    Object.defineProperty(viewport, 'scrollHeight', { value: 720, configurable: true })
    Object.defineProperty(viewport, 'scrollTop', { value: 0, writable: true, configurable: true })
    fireEvent.scroll(viewport)
    expect(viewport.hasAttribute('data-scroll-down')).toBe(true)
    expect(viewport.hasAttribute('data-scroll-up')).toBe(false)
    expect(viewport.style.maskImage).toContain('transparent 100%')

    viewport.scrollTop = 180
    fireEvent.scroll(viewport)
    expect(viewport.hasAttribute('data-scroll-up')).toBe(true)
    expect(viewport.hasAttribute('data-scroll-down')).toBe(true)

    viewport.scrollTop = 480
    fireEvent.scroll(viewport)
    expect(viewport.hasAttribute('data-scroll-up')).toBe(true)
    expect(viewport.hasAttribute('data-scroll-down')).toBe(false)
  })
})

describe('D84: expanded tool card alignment with DSH ToolRow', () => {
  it('① renders execute call as ONE unified TerminalBlock, strips redundant 输出: heading, shortens display paths while keeping raw copyText, and drops bare CommandText/ioCard/JsonTree/Markdown', () => {
    const cwd = '/Users/Tulane/Developer/active-projects/kwork-infra-deploy'
    const cmd = `grep -rl -i "kwork-sbx" ${cwd}/envs /Users/Tulane/notes`
    const textOut = `输出:\n${cwd}/envs/kwork-sbx/values.yaml\n/Users/Tulane/notes/ref.md`
    const block: ViewBlock = {
      kind: 'tool',
      toolCallId: 'exec-grep',
      status: 'completed',
      toolKind: 'execute',
      title: 'Find files mentioning kwork-sbx',
      startedAt: 1_000,
      endedAt: 4_000,
      rawInput: { command: cmd, cwd },
      content: [{ type: 'content', block: { type: 'text', text: textOut } }],
    }
    const { container } = render(<TurnBlocks blocks={[block]} cwd={cwd} t={t} />)
    fireEvent.click(container.querySelector('[data-tool-id="exec-grep"] [data-disclosure-row]') as HTMLElement)

    const body = container.querySelector('[data-tool-body]') as HTMLElement
    expect(body.style.borderLeft).toBe('')
    const terms = body.querySelectorAll('[data-terminal-block]')
    expect(terms).toHaveLength(1)
    const term = terms[0] as HTMLElement
    expect(term.className).toBe('acp-terminal-body')
    expect(term.getAttribute('data-terminal-block')).toBe('grep -rl -i "kwork-sbx" envs ~/notes')
    expect(term.getAttribute('data-cwd')).toBe(cwd)
    expect(term.textContent).toBe('envs/kwork-sbx/values.yaml\n~/notes/ref.md')
    expect(term.getAttribute('data-copy-text')).toBe(textOut)
    expect(body.querySelector('[data-tool-command]')).toBeNull()
    expect(body.querySelector('[data-command-text]')).toBeNull()
    expect(body.querySelector('[data-tool-io-card]')).toBeNull()
    expect(body.querySelector('[data-json-tree]')).toBeNull()
    expect(body.querySelector('[data-md]')).toBeNull()
  })

  it('② keeps banner-only TerminalBlock for elided execute calls without output and surfaces non-shell extra rawInput keys separately', () => {
    const elidedExec: ViewBlock = {
      kind: 'tool',
      toolCallId: 'exec-elided',
      status: 'completed',
      toolKind: 'execute',
      title: 'Run build',
      startedAt: 1_000,
      endedAt: 2_000,
      rawInput: { command: 'pnpm build', envProfile: 'ci' },
      elided: true,
    }
    const { container } = render(<TurnBlocks blocks={[elidedExec]} t={t} />)
    fireEvent.click(container.querySelector('[data-tool-id="exec-elided"] [data-disclosure-row]') as HTMLElement)

    expect(container.querySelector('[data-tool-elided]')?.textContent).toBe(zh.turnToolElided)
    const term = container.querySelector('[data-terminal-block]') as HTMLElement
    expect(term.getAttribute('data-background')).toBe('true')
    const extraIn = container.querySelector('[data-tool-input] [data-tool-io-text]') as HTMLElement
    expect(extraIn.textContent).toBe(JSON.stringify({ envProfile: 'ci' }, null, 2))
    expect(extraIn.textContent).not.toContain('pnpm build')
  })

  it('③ renders non-execute tool IN/OUT stacked cleanly (colon-less label above full-width body), shortens JSON paths for display with raw hover title, zero JsonTree, and zero sticky (D49)', () => {
    const cwd = '/Users/Tulane/Developer/active-projects/kwork-infra-deploy'
    const rawInput = { path: `${cwd}/envs/a.yaml`, line: 10 }
    const block: ViewBlock = {
      kind: 'tool',
      toolCallId: 'mcp-read',
      status: 'completed',
      toolKind: 'read',
      title: 'Read config',
      startedAt: 1_000,
      endedAt: 1_200,
      rawInput,
      content: [{ type: 'content', block: { type: 'text', text: '{"ok":true,"count":3}' } }],
    }
    const { container } = render(<TurnBlocks blocks={[block]} cwd={cwd} t={t} />)
    fireEvent.click(container.querySelector('[data-tool-id="mcp-read"] [data-disclosure-row]') as HTMLElement)

    const card = container.querySelector('[data-tool-io-card]') as HTMLElement
    expect(card).not.toBeNull()
    expect(card.querySelector('[data-json-tree]')).toBeNull()
    expect(card.querySelector('[data-md]')).toBeNull()
    const inPane = card.querySelector('[data-tool-input]') as HTMLElement
    const outPane = card.querySelector('[data-tool-output]') as HTMLElement
    expect(inPane.className).toBe('acp-io-section')
    expect(outPane.className).toBe('acp-io-section')
    expect(inPane.style.display).toBe('flex')
    expect(inPane.style.flexDirection).toBe('column')
    expect(outPane.style.display).toBe('flex')
    expect(outPane.style.flexDirection).toBe('column')
    expect(inPane.firstElementChild?.textContent).toBe('输入')
    expect(outPane.firstElementChild?.textContent).toBe('输出')
    expect(inPane.style.position).not.toBe('sticky')
    expect((inPane.firstElementChild as HTMLElement).style.position).not.toBe('sticky')
    const inText = inPane.querySelector('[data-tool-io-text]') as HTMLElement
    expect(inText.textContent).toBe(JSON.stringify({ path: 'envs/a.yaml', line: 10 }, null, 2))
    expect(inText.getAttribute('title')).toBe(JSON.stringify(rawInput, null, 2))
    expect(outPane.querySelector('[data-tool-io-text]')?.textContent).toBe(JSON.stringify({ ok: true, count: 3 }, null, 2))
  })

  it('④ injects inset scrollbar and wrapping TerminalBlock rules in singleton MarkdownCompactStyle without universal selectors (D77)', () => {
    render(<MarkdownCompactStyle />)
    const styleEl = document.head.querySelector(`style[${COMPACT_STYLE_ATTR}]`) as HTMLStyleElement
    expect(styleEl).not.toBeNull()
    const cssText = styleEl.textContent ?? ''
    expect(cssText).toContain('.acp-io-section::-webkit-scrollbar-thumb')
    expect(cssText).toContain('.acp-io-section::-webkit-scrollbar-track')
    expect(cssText).toContain('.acp-terminal-body')
    expect(cssText).toContain('--dsl-terminal-command-whitespace: pre-wrap')
    expect(cssText).toContain('--dsl-terminal-line-whitespace: pre-wrap')
    expect(cssText).toContain('--dsl-terminal-output-max-height: 224px')
    expect(cssText).not.toMatch(/\.acp-(?:io-section|terminal-body)[^}]*\*/)
  })

  it('⑤ removes all 3px colored status rails across ChatDetail (running/focal/history/event) and sidebar PanelCards, relying on StateDot and tags', () => {
    const runningItem: RunningItem = { kind: 'running', startedAt: NOW - 5_000, message: '审计中' }
    const detailEntries: (RunningItem | TurnItem | EventItem)[] = [
      runningItem,
      turn(1, { stopReason: 'error', at: NOW - 30_000 }),
      lostEvent(2),
      turn(3, { stopReason: 'aborted', at: NOW - 10_000 }),
    ]
    const detailView = render(<ChatDetail {...detailProps(fakeSource(detailSnapshot({ entries: detailEntries }))).injected} />)
    fireEvent.click(within(detailView.container.querySelector('[data-earlier]') as HTMLElement).getByRole('button', { name: /更早的 3 条记录/ }))
    expect(detailView.container.querySelector('[data-rail]')).toBeNull()
    for (const el of detailView.container.querySelectorAll('[data-live-body], [data-focal-body], [data-history-row], [data-event-row]')) {
      expect((el as HTMLElement).style.borderLeft).toBe('')
    }
    expect(detailView.container.querySelector('[data-live-section] [data-dot="ongoing"]')).not.toBeNull()
    expect(detailView.container.querySelector('li[data-seq="1"] [data-dot="error"]')).not.toBeNull()
    expect(detailView.container.querySelector('li[data-event="session-lost"] [data-dot="warning"]')).not.toBeNull()
    expect(detailView.container.querySelector('li[data-seq="3"] [data-dot="warning"]')).not.toBeNull()
    detailView.unmount()

    const runningChat = chat({ chatId: 'chat-run', inFlight: { chatId: 'chat-run', message: 'working', startedAt: NOW - 2_000 } })
    const failedChat = chat({ chatId: 'chat-err', attention: 'error', latestTurn: { seq: 1, startedAt: NOW - 5_000, at: NOW - 3_000, message: 'q', output: '', stopReason: 'error', freshSession: false } })
    const listView = render(<ChatsPanel {...props(ready([runningChat, failedChat]))} />)
    expect(listView.container.querySelector('[data-rail]')).toBeNull()
    const cards = [...listView.container.querySelectorAll('[data-panel-card]')] as HTMLElement[]
    expect(cards.length).toBeGreaterThanOrEqual(2)
    expect(cards.every(card => !card.style.borderLeft.includes('3px'))).toBe(true)
    expect(listView.container.querySelector('[data-chat-id="chat-run"] [data-dot="ongoing"]')).not.toBeNull()
    expect(listView.container.querySelector('[data-chat-id="chat-err"] [data-dot="error"]')).not.toBeNull()
  })
})
