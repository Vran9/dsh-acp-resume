// @vitest-environment jsdom
/**
 * D89 client tests (方案 C+):
 * - Right-sidebar `+` guide entry (`DirectChatGuideEntry`): default click opens direct chat
 *   with `{ replaceTab: true }`; `▾` dropdown lists ready backends (default first) + unbound
 *   workspace roles and launches the picked choice.
 * - `ChatsPanel` topbar `[+]` launcher (`DirectChatTopbarButton`): reuses same menu & opens tab.
 * - `DirectChatTabStarter` fallback tab body auto-starts and replaces itself.
 * - `ChatDetailBody` / `ChatsPanel` / `MainMonitor`: show optional「直聊」badge, render
 *   direct-chat composer hint (zero `·`), pass `notifyOwner: false` for direct chats while
 *   keeping D85's 2-argument call for dispatched chats.
 * - `callPanel` enforces `sessionId` on `start`, omits `notifyOwner` when undefined, and maps
 *   legacy host errors to restart notice.
 * - D88 zero-`·` check across all new D89 zh/en locale keys.
 *
 * @module dsh-acp-resume/tests/d89-direct-chat-client.spec
 */
import type { ReactNode } from 'react'
import { act, cleanup, fireEvent, render, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('@deepseek-ai/dsh-client-ui-primitives', () => ({
  Button: ({ children, variant: _variant, size: _size, icon, ...rest }: Record<string, unknown> & { children?: ReactNode; icon?: ReactNode }) =>
    <button type="button" {...rest}>{icon}{children}</button>,
  CodeBlock: ({ code, lang }: { code: string; lang?: string }) => <pre data-code-block={lang ?? ''}>{code}</pre>,
  CommandText: ({ text }: { text: string }) => <code data-command-text="">{text}</code>,
  DEFAULT_DIFF_MAX_LINES: 16,
  DEFAULT_TERMINAL_MAX_LINES: 16,
  DiffBlock: ({ diffs }: { diffs: readonly { path: string }[] }) => <div data-diff-block="">{diffs.map(d => d.path).join(',')}</div>,
  DisclosureRow: ({ icon, title, open, collapsedContent, onToggle, children }: {
    icon?: ReactNode; title: string; open: boolean; collapsedContent?: ReactNode; onToggle?: () => void; children?: ReactNode
  }) => (
    <div data-disclosure="" data-open={open ? '' : undefined}>
      <button type="button" onClick={onToggle}>{icon}<span>{title}</span>{collapsedContent}</button>
      {open ? children : null}
    </div>
  ),
  FileTypeIcon: ({ path }: { path: string }) => <span data-file-icon={path} />,
  IconApiOutlineRegular: () => <svg data-icon="api" aria-hidden="true" />,
  IconArchiveOutlineRegular: () => <svg data-icon="archive" aria-hidden="true" />,
  IconBranchOutlineRegular: () => <svg data-icon="branch" aria-hidden="true" />,
  IconBrowseOutlineRegular: () => <svg data-icon="browse" aria-hidden="true" />,
  IconChevronDownOutlineRegular: () => <svg data-icon="chevron-down" aria-hidden="true" />,
  IconChevronUpOutlineRegular: () => <svg data-icon="chevron-up" aria-hidden="true" />,
  IconEditOutlineRegular: () => <svg data-icon="edit" aria-hidden="true" />,
  IconEllipsisOutlineRegular: () => <svg data-icon="ellipsis" aria-hidden="true" />,
  IconGlobeOutlineRegular: () => <svg data-icon="globe" aria-hidden="true" />,
  IconLayersOutlineRegular: ({ size }: { size?: number }) => <svg data-icon="layers" data-size={size} aria-hidden="true" />,
  IconRefreshOutlineRegular: () => <svg data-icon="refresh" aria-hidden="true" />,
  IconSearchOutlineRegular: () => <svg data-icon="search" aria-hidden="true" />,
  IconSendOutlineRegular: () => <svg data-icon="send" aria-hidden="true" />,
  IconSettingsOutlineRegular: () => <svg data-icon="settings" aria-hidden="true" />,
  IconSlidersTwoOutlineRegular: () => <svg data-icon="sliders" aria-hidden="true" />,
  IconSparkleRegular: () => <svg data-icon="sparkle" aria-hidden="true" />,
  IconStopFillRegular: () => <svg data-icon="stop" aria-hidden="true" />,
  IconThinkOutlineRegular: () => <svg data-icon="think" aria-hidden="true" />,
  IconWarningOutlineRegular: () => <svg data-icon="warning" aria-hidden="true" />,
  ImageLightbox: () => null,
  Input: ({ icon: _icon, ...rest }: Record<string, unknown> & { icon?: ReactNode }) => <span><input {...rest} /></span>,
  JsonTree: ({ data }: { data: unknown }) => <pre data-json-tree="">{JSON.stringify(data)}</pre>,
  MarkdownText: ({ text }: { text: string }) => <div data-md="">{text}</div>,
  Menu: ({ open, anchor, items, onSelect }: {
    open?: boolean
    anchor?: ReactNode
    items?: readonly ({ id: string; type?: 'separator' | 'label'; label?: ReactNode; text?: string; disabled?: boolean })[]
    onSelect?: (id: string) => void
  }) => (
    <div data-menu-wrap="">
      {anchor}
      {open ? (
        <div role="menu">
          {(items ?? []).map(item => {
            if (item.type === 'separator') return <hr key={item.id} />
            if (item.type === 'label') return <div key={item.id} data-menu-label="">{item.text}</div>
            return (
              <button key={item.id} type="button" role="menuitem" disabled={item.disabled} onClick={() => { onSelect?.(item.id) }}>
                {item.label}
              </button>
            )
          })}
        </div>
      ) : null}
    </div>
  ),
  Modal: () => null,
  PathLabel: ({ path }: { path: string }) => <span data-path-label="">{path}</span>,
  Pill: ({ children, onClick, ...rest }: Record<string, unknown> & { children?: ReactNode; onClick?: () => void }) =>
    <button type="button" onClick={onClick} {...rest}>{children}</button>,
  StateDot: ({ state }: { state: string }) => <span data-state-dot={state} />,
  Switch: () => null,
  Tag: ({ children }: { children?: ReactNode }) => <span data-tag="">{children}</span>,
  TerminalBlock: ({ output }: { output: string }) => <pre data-terminal="">{output}</pre>,
  TextShimmer: ({ children }: { children?: ReactNode }) => <span data-shimmer="">{children}</span>,
  UserMessageBubble: ({ children }: { children?: ReactNode }) => <div data-user-bubble="">{children}</div>,
  extractMarkdownPlainText: (text: string) => text,
  languageForPath: () => 'typescript',
  useClipboardCopy: () => ({ copied: false, onCopy: () => {} }),
}))

import { ChatDetailBody } from '../src/client/ChatDetail.tsx'
import { ChatsPanel } from '../src/client/ChatsPanel.tsx'
import { MainMonitor } from '../src/client/MainMonitor.tsx'
import { DirectChatGuideEntry, DirectChatTabStarter, unprovisionedRolesOf } from '../src/client/DirectChatLauncher.tsx'
import { chatAddress } from '../src/client/chat-address.ts'
import { callPanel, PanelRemoteError, panelStartActionError } from '../src/client/chats-source.ts'
import { chatEqual } from '../src/client/snapshot-equal.ts'
import { en, zh, type PanelCopyKey, type PanelTranslate } from '../src/client/locales.ts'
import type { BackendStatusSourceFace, BackendStatusView, ChatsSnapshot, DetailSnapshot, DetailSource, FeatureStore, Observable, PanelChat, TabInfoHook } from '../src/client/face.ts'

afterEach(() => { cleanup() })

const NOW = 1_760_000_000_000
const OWNER_A = 'session-aaaa1111-1111-4111-8111-111111111111'

const t: PanelTranslate = (key: PanelCopyKey, params?: Record<string, string | number>) => {
  let text = zh[key]
  if (params) for (const [name, value] of Object.entries(params)) text = text.replaceAll(`{${name}}`, String(value))
  return text
}

const readyFeaturesSnapshot = { status: 'ready' as const, features: { chatToolsEnabled: true, rolesEnabled: true, workflowEnabled: true, startToolName: 'acp_chat_start' } }
const readyFeatures: FeatureStore = {
  getSnapshot: () => readyFeaturesSnapshot,
  subscribe: () => () => {},
  refresh: async () => {},
}

const backendViewReady: BackendStatusView = {
  status: 'ready',
  checking: false,
  data: {
    checking: false,
    dispatchEnabled: true,
    defaultBackend: 'kiro',
    backends: [
      { id: 'agy', label: 'Agy', configured: true, compatibility: 'supported', readiness: 'ready' },
      { id: 'kiro', label: 'Kiro', configured: true, compatibility: 'supported', readiness: 'ready' },
      { id: 'codex', label: 'Codex', configured: true, compatibility: 'supported', readiness: 'needs-login', reason: 'login-required' },
    ],
  },
}

function makeBackendStore(view: BackendStatusView = backendViewReady): BackendStatusSourceFace {
  return { getSnapshot: () => view, subscribe: () => () => {}, check: async () => {} }
}

function makeChatsStore(snapshot: ChatsSnapshot): Observable<ChatsSnapshot> {
  return { getSnapshot: () => snapshot, subscribe: () => () => {} }
}

function makeChat(over: Partial<PanelChat> = {}): PanelChat {
  return {
    chatId: 'chat-11111111-1111-4111-8111-111111111111',
    remoteSessionId: 'remote-1',
    cwd: '/repo',
    active: true,
    lastActive: NOW - 5_000,
    ownerSessionId: OWNER_A,
    backend: 'kiro',
    backendDisplay: 'kiro-cli',
    steer: 'supported',
    ...over,
  }
}

function makeDetailSource(snapshot: DetailSnapshot): DetailSource {
  return {
    getSnapshot: () => snapshot,
    subscribe: () => () => {},
    refresh: vi.fn(async () => {}),
    loadMore: async () => {},
    loadEntry: async seq => ({ seq, kind: 'turn', message: 'm', output: 'o' }),
  }
}

describe('D89 direct chat guide card, topbar launcher, and direct composer', () => {
  it('DirectChatGuideEntry launches default backend on primary click and lists ready backends (default first) + unbound roles in dropdown', async () => {
    const openResource = vi.fn()
    const useTabInfo: TabInfoHook = () => ({
      tab: { contentId: 'sidebar://guide', visible: true, actions: { openResource, close: vi.fn() } },
    })
    const startChat = vi.fn(async (opts?: { backend?: string; role?: string }) => ({
      chatId: opts?.role ? 'chat-role-1' : opts?.backend ? `chat-${opts.backend}` : 'chat-default-1',
      backend: opts?.backend ?? 'kiro',
      backendDisplay: opts?.backend ?? 'kiro-cli',
      ...(opts?.role ? { role: opts.role } : {}),
    }))
    const chatsSnapshot: ChatsSnapshot = {
      status: 'ready',
      fetchedAt: NOW,
      chats: [makeChat({ role: 'coder', team: 'default' })],
      teamState: {
        activeTeam: 'default',
        teams: [{ id: 'default', roleCount: 2, provisionedCount: 1, runningCount: 0 }],
        definedRoles: ['coder', 'reviewer'],
      },
    }
    const { container } = render(
      <DirectChatGuideEntry
        features={readyFeatures}
        chats={makeChatsStore(chatsSnapshot)}
        backendStatus={makeBackendStore()}
        currentSessionId={OWNER_A}
        startChat={startChat}
        kind="acp-resume.direct"
        title={zh.newDirectChatTitle}
        description={zh.newDirectChatDescription}
        useTabInfo={useTabInfo}
        t={t}
      />,
    )

    // P1-2: Cached default backend name is visible upfront in the card description (without polling).
    expect(container.querySelector('[data-direct-chat-description]')?.textContent).toBe('直接与 Kiro 对话，不经过主模型')

    // 1. Primary click opens default backend and replaces the guide tab.
    await act(async () => {
      fireEvent.click(container.querySelector('[data-direct-chat-launch]') as HTMLButtonElement)
    })
    expect(startChat).toHaveBeenCalledWith(undefined)
    expect(openResource).toHaveBeenCalledWith(chatAddress('chat-default-1'), { replaceTab: true })

    // 2. Dropdown lists ready backends first (default pinned), disabled unready backends with reasons (D93 P2), and unbound roles.
    fireEvent.click(container.querySelector('[data-direct-chat-menu-trigger]') as HTMLButtonElement)
    const menu = container.querySelector('[role="menu"]') as HTMLElement
    const items = within(menu).getAllByRole('menuitem')
    expect(items.map(el => el.textContent)).toEqual(['Kiro（默认）', 'Agy', 'Codex（需登录）', 'reviewer'])
    expect((items[2] as HTMLButtonElement).disabled).toBe(true)

    // 3. Selecting a backend launches it with `{ backend }` and replaces the guide tab.
    await act(async () => { fireEvent.click(items[1]!) })
    expect(startChat).toHaveBeenLastCalledWith({ backend: 'agy' })
    expect(openResource).toHaveBeenLastCalledWith(chatAddress('chat-agy'), { replaceTab: true })

    // 4. Selecting an unbound role launches it with `{ role }` and replaces the guide tab.
    fireEvent.click(container.querySelector('[data-direct-chat-menu-trigger]') as HTMLButtonElement)
    const roleItem = within(container.querySelector('[role="menu"]') as HTMLElement).getByRole('menuitem', { name: 'reviewer' })
    await act(async () => { fireEvent.click(roleItem) })
    expect(startChat).toHaveBeenLastCalledWith({ role: 'reviewer' })
    expect(openResource).toHaveBeenLastCalledWith(chatAddress('chat-role-1'), { replaceTab: true })
  })

  it('D93 UX: unready default opens menu on primary click, error clears on menu open & links to Backend status, disabled card explains why, role start shows seeding copy, starter failure can switch backend', async () => {
    const openResource = vi.fn()
    const openTab = vi.fn()
    const useTabInfo: TabInfoHook = () => ({
      tab: { contentId: 'sidebar://guide', visible: true, actions: { openResource, openTab, close: vi.fn() } },
    })

    // 1. Cached default backend is needs-login -> primary click opens dropdown menu instead of spawning a doomed chat; empty ready list includes Backend status jump.
    const unreadyDefaultView: BackendStatusView = {
      status: 'ready',
      checking: false,
      data: {
        checking: false,
        dispatchEnabled: false,
        defaultBackend: 'codex',
        backends: [{ id: 'codex', label: 'Codex', configured: true, compatibility: 'supported', readiness: 'needs-login', reason: 'login-required' }],
      },
    }
    const startFail = vi.fn(async () => { throw new PanelRemoteError('acp-resume/login-required', 'need login') })
    const g1 = render(
      <DirectChatGuideEntry
        features={readyFeatures}
        backendStatus={makeBackendStore(unreadyDefaultView)}
        currentSessionId={OWNER_A}
        startChat={startFail}
        kind="acp-resume.direct"
        title={zh.newDirectChatTitle}
        description={zh.newDirectChatDescription}
        useTabInfo={useTabInfo}
        t={t}
      />,
    )
    fireEvent.click(g1.container.querySelector('[data-direct-chat-launch]') as HTMLButtonElement)
    expect(startFail).not.toHaveBeenCalled()
    const emptyMenu = g1.container.querySelector('[role="menu"]') as HTMLElement
    expect(emptyMenu).not.toBeNull()
    expect(within(emptyMenu).getByRole('menuitem', { name: 'Codex（需登录）' }).hasAttribute('disabled')).toBe(true)
    fireEvent.click(within(emptyMenu).getByRole('menuitem', { name: zh.directChatOpenBackendStatus }))
    expect(openTab).toHaveBeenCalledWith('acp-resume.chats', { replaceTab: true })
    g1.unmount()

    // 2. Error row offers Backend status jump and clears when opening the dropdown menu.
    openTab.mockClear()
    const g2 = render(
      <DirectChatGuideEntry
        features={readyFeatures}
        backendStatus={makeBackendStore(backendViewReady)}
        currentSessionId={OWNER_A}
        startChat={startFail}
        kind="acp-resume.direct"
        title={zh.newDirectChatTitle}
        description={zh.newDirectChatDescription}
        useTabInfo={useTabInfo}
        t={t}
      />,
    )
    await act(async () => { fireEvent.click(g2.container.querySelector('[data-direct-chat-launch]') as HTMLButtonElement) })
    expect(g2.container.querySelector('[data-direct-chat-error]')?.textContent).toBe(zh.directChatErrorLoginRequired)
    fireEvent.click(g2.container.querySelector('[data-direct-chat-open-panel]') as HTMLButtonElement)
    expect(openTab).toHaveBeenCalledWith('acp-resume.chats', { replaceTab: true })
    // Re-trigger error then open menu -> error clears.
    await act(async () => { fireEvent.click(g2.container.querySelector('[data-direct-chat-launch]') as HTMLButtonElement) })
    expect(g2.container.querySelector('[data-direct-chat-error]')).not.toBeNull()
    fireEvent.click(g2.container.querySelector('[data-direct-chat-menu-trigger]') as HTMLButtonElement)
    expect(g2.container.querySelector('[data-direct-chat-error]')).toBeNull()
    g2.unmount()

    // 3. Persistent chats disabled in settings -> card explains why instead of going silently grey.
    const disabledFeaturesSnap = { status: 'ready' as const, features: { chatToolsEnabled: false, rolesEnabled: false, workflowEnabled: false, startToolName: 'acp_chat_start' } }
    const disabledFeatures: FeatureStore = { getSnapshot: () => disabledFeaturesSnap, subscribe: () => () => {}, refresh: async () => {} }
    const g3 = render(
      <DirectChatGuideEntry
        features={disabledFeatures}
        currentSessionId={OWNER_A}
        startChat={vi.fn()}
        kind="acp-resume.direct"
        title={zh.newDirectChatTitle}
        useTabInfo={useTabInfo}
        t={t}
      />,
    )
    expect(g3.container.querySelector('[data-direct-chat-description]')?.textContent).toBe(zh.directChatDisabledHint)
    expect((g3.container.querySelector('[data-direct-chat-launch]') as HTMLButtonElement).disabled).toBe(true)
    g3.unmount()

    // 4. Role seeding start displays role-specific seeding progress copy while pending.
    let resolveRole!: (res: { chatId: string; backend: string; backendDisplay: string }) => void
    const pendingRoleStart = vi.fn(() => new Promise<{ chatId: string; backend: string; backendDisplay: string }>(r => { resolveRole = r }))
    const roleSnap: ChatsSnapshot = {
      status: 'ready',
      chats: [],
      teamState: { activeTeam: 'default', teams: [], definedRoles: ['reviewer'] },
    }
    const g4 = render(
      <DirectChatGuideEntry
        features={readyFeatures}
        chats={makeChatsStore(roleSnap)}
        backendStatus={makeBackendStore(backendViewReady)}
        currentSessionId={OWNER_A}
        startChat={pendingRoleStart}
        kind="acp-resume.direct"
        title={zh.newDirectChatTitle}
        useTabInfo={useTabInfo}
        t={t}
      />,
    )
    fireEvent.click(g4.container.querySelector('[data-direct-chat-menu-trigger]') as HTMLButtonElement)
    fireEvent.click(within(g4.container.querySelector('[role="menu"]') as HTMLElement).getByRole('menuitem', { name: 'reviewer' }))
    expect(g4.container.textContent).toContain(zh.directChatStartingRole)
    await act(async () => { resolveRole({ chatId: 'chat-role-seeded', backend: 'kiro', backendDisplay: 'kiro-cli' }) })
    g4.unmount()

    // 5. DirectChatTabStarter failure state lets the user pick another backend via menu.
    const startSwitch = vi.fn(async (opts?: { backend?: string }) => {
      if (opts?.backend === 'agy') return { chatId: 'chat-agy-recovered', backend: 'agy', backendDisplay: 'agy' }
      throw new PanelRemoteError('acp-resume/login-required', 'kiro needs login')
    })
    const g5 = render(
      <DirectChatTabStarter
        features={readyFeatures}
        backendStatus={makeBackendStore(backendViewReady)}
        currentSessionId={OWNER_A}
        startChat={startSwitch}
        useTabInfo={useTabInfo}
        t={t}
      />,
    )
    await act(async () => { await Promise.resolve() })
    fireEvent.click(g5.container.querySelector('[data-starter-switch-backend]') as HTMLButtonElement)
    const agyChoice = within(g5.container.querySelector('[role="menu"]') as HTMLElement).getByRole('menuitem', { name: 'Agy' })
    await act(async () => { fireEvent.click(agyChoice) })
    expect(startSwitch).toHaveBeenLastCalledWith({ backend: 'agy' })
    expect(openResource).toHaveBeenLastCalledWith(chatAddress('chat-agy-recovered'), { replaceTab: true })
    g5.unmount()
  })

  it('DirectChatTabStarter auto-starts default direct chat on mount and replaces tab', async () => {
    const openResource = vi.fn()
    const useTabInfo: TabInfoHook = () => ({
      tab: { contentId: 'sidebar://acp-resume.direct', visible: true, actions: { openResource, close: vi.fn() } },
    })
    const startChat = vi.fn(async () => ({ chatId: 'chat-starter-1', backend: 'kiro', backendDisplay: 'kiro-cli' }))
    await act(async () => {
      render(
        <DirectChatTabStarter
          features={readyFeatures}
          currentSessionId={OWNER_A}
          startChat={startChat}
          useTabInfo={useTabInfo}
          t={t}
        />,
      )
    })
    expect(startChat).toHaveBeenCalledTimes(1)
    expect(openResource).toHaveBeenCalledWith(chatAddress('chat-starter-1'), { replaceTab: true })
  })

  it('ChatsPanel topbar renders [+] launcher beside refresh, opens selected backend chat, and shows direct badge on direct cards', async () => {
    const openResource = vi.fn()
    const useTabInfo: TabInfoHook = () => ({
      tab: { contentId: 'sidebar://acp-resume.chats', visible: true, actions: { openResource, close: vi.fn() } },
    })
    const startChat = vi.fn(async () => ({ chatId: 'chat-topbar-1', backend: 'agy', backendDisplay: 'agy' }))
    const directChat = makeChat({ chatId: 'chat-direct-row', label: 'Agy', direct: true })
    const snapshot: ChatsSnapshot = { status: 'ready', fetchedAt: NOW, chats: [directChat] }

    const { container } = render(
      <ChatsPanel
        features={readyFeatures}
        useChats={selector => selector(snapshot)}
        backendStatus={makeBackendStore()}
        currentSessionId={OWNER_A}
        startChat={startChat}
        refresh={vi.fn()}
        close={vi.fn(async () => {})}
        purge={vi.fn(async () => ({}))}
        useTabInfo={useTabInfo}
        t={t}
      />,
    )

    const directBadge = container.querySelector('[data-chat-id="chat-direct-row"] [data-direct-badge]')
    expect(directBadge?.textContent).toBe('直聊')
    expect(directBadge?.getAttribute('title')).toBe(zh.directChatBadgeTitle)

    // P1-1: Topbar button uses the 24x24 DirectChatGlyph (chat-bubble+plus), distinct from DSH tab strip's bare `+`.
    const plusBtn = container.querySelector('[data-new-direct-chat]') as HTMLButtonElement
    expect(plusBtn).not.toBeNull()
    expect(plusBtn.querySelector('svg')?.getAttribute('viewBox')).toBe('0 0 24 24')
    fireEvent.click(plusBtn)
    const agyItem = within(container.querySelector('[role="menu"]') as HTMLElement).getByRole('menuitem', { name: 'Agy' })
    await act(async () => { fireEvent.click(agyItem) })
    expect(startChat).toHaveBeenCalledWith({ backend: 'agy' })
    expect(openResource).toHaveBeenCalledWith(chatAddress('chat-topbar-1'))
  })

  it('ChatDetailBody hides sync toggle on direct chats and defaults to notifyOwner=false on both direct and dispatched chats, opting into true only when checked (D89/D94)', async () => {
    const sendMessage = vi.fn(async () => ({ direct: true as const }))
    const directChat = makeChat({ direct: true })
    const view = render(
      <ChatDetailBody
        chatId={directChat.chatId}
        source={makeDetailSource({ status: 'ready', chat: directChat, entries: [], total: 0, fetchedAt: NOW })}
        tabVisible
        currentSessionId={OWNER_A}
        sendMessage={sendMessage}
        t={t}
      />,
    )
    const detailBadge = view.container.querySelector('[data-direct-badge]')
    expect(detailBadge?.textContent).toBe('直聊')
    expect(detailBadge?.getAttribute('title')).toBe(zh.directChatBadgeTitle)
    expect(view.container.querySelector('[data-detail-composer]')?.textContent).toContain(zh.composerHintSendDirect)
    expect(view.container.querySelector('[data-composer-sync-owner]')).toBeNull()

    const input = view.container.querySelector('[data-composer-input]') as HTMLTextAreaElement
    fireEvent.change(input, { target: { value: '直聊第一条' } })
    await act(async () => { fireEvent.keyDown(input, { key: 'Enter', shiftKey: false }) })
    expect(sendMessage).toHaveBeenCalledWith(directChat.chatId, '直聊第一条', false)

    // Dispatched chat (no direct flag): no direct badge, sync toggle visible (default unchecked -> notifyOwner=false).
    sendMessage.mockClear()
    const dispatched = makeChat({ direct: undefined })
    view.rerender(
      <ChatDetailBody
        chatId={dispatched.chatId}
        source={makeDetailSource({ status: 'ready', chat: dispatched, entries: [], total: 0, fetchedAt: NOW })}
        tabVisible
        currentSessionId={OWNER_A}
        sendMessage={sendMessage}
        t={t}
      />,
    )
    expect(view.container.querySelector('[data-direct-badge]')).toBeNull()
    expect(view.container.querySelector('[data-detail-composer]')?.textContent).toContain(zh.composerHintSend)
    const checkbox = view.container.querySelector('[data-composer-sync-checkbox]') as HTMLInputElement
    expect(checkbox).not.toBeNull()
    expect(checkbox.checked).toBe(false)

    fireEvent.change(view.container.querySelector('[data-composer-input]') as HTMLTextAreaElement, { target: { value: '派工静默追问' } })
    await act(async () => { fireEvent.keyDown(view.container.querySelector('[data-composer-input]') as HTMLTextAreaElement, { key: 'Enter', shiftKey: false }) })
    expect(sendMessage).toHaveBeenCalledWith(dispatched.chatId, '派工静默追问', false)

    // Checking the sync toggle passes notifyOwner=true and resets afterwards.
    fireEvent.click(checkbox)
    expect(checkbox.checked).toBe(true)
    fireEvent.change(view.container.querySelector('[data-composer-input]') as HTMLTextAreaElement, { target: { value: '派工同步追问' } })
    await act(async () => { fireEvent.keyDown(view.container.querySelector('[data-composer-input]') as HTMLTextAreaElement, { key: 'Enter', shiftKey: false }) })
    expect(sendMessage).toHaveBeenCalledWith(dispatched.chatId, '派工同步追问', true)
    expect(checkbox.checked).toBe(false)
  })

  it('MainMonitor displays direct badge while keeping normal owner grouping, and chatEqual tracks direct flag', () => {
    const directChat = makeChat({ direct: true })
    const plainChat = makeChat({ direct: undefined })
    expect(chatEqual(directChat, plainChat)).toBe(false)
    expect(chatEqual(directChat, { ...directChat })).toBe(true)

    const snapshot: ChatsSnapshot = { status: 'ready', fetchedAt: NOW, chats: [directChat] }
    const { container } = render(
      <MainMonitor
        features={readyFeatures}
        useChats={selector => selector(snapshot)}
        sourceFor={() => makeDetailSource({ status: 'ready', chat: directChat, entries: [], total: 0, fetchedAt: NOW })}
        t={t}
      />,
    )
    const monitorBadge = container.querySelector(`[data-monitor-chat="${directChat.chatId}"] [data-direct-badge]`)
    expect(monitorBadge?.textContent).toBe('直聊')
    expect(monitorBadge?.getAttribute('title')).toBe(zh.directChatBadgeTitle)
    expect(container.querySelector(`[data-monitor-owner-group="${OWNER_A}"]`)).not.toBeNull()
  })

  it('callPanel enforces sessionId on start, maps legacy errors to restart copy, and keeps all new D89 locale keys free of middle-dot (D88)', async () => {
    const rpc = { call: vi.fn(async () => ({ ok: false as const, error: { code: 'gateway/invocation-unavailable', message: 'unknown method start' } })) }
    await expect(callPanel(rpc, 'start', {})).rejects.toThrow('current DSH sessionId is required')
    expect(rpc.call).not.toHaveBeenCalled()

    await expect(callPanel(rpc, 'start', { sessionId: OWNER_A })).rejects.toThrow()
    const legacyErr = await callPanel(rpc, 'start', { sessionId: OWNER_A }).catch(err => err)
    expect(panelStartActionError(legacyErr, t)).toBe(zh.restartForChatActions)
    expect(panelStartActionError(new PanelRemoteError('acp-resume/login-required', 'raw'), t)).toBe(zh.directChatErrorLoginRequired)

    // unprovisionedRolesOf respects active team & rolesEnabled=false.
    const snap: ChatsSnapshot = {
      status: 'ready',
      chats: [makeChat({ role: 'scout', team: 'perf' })],
      teamState: { activeTeam: 'default', teams: [], definedRoles: ['scout', 'reviewer'] },
    }
    expect(unprovisionedRolesOf(snap, OWNER_A, true)).toEqual(['scout', 'reviewer'])
    expect(unprovisionedRolesOf(snap, OWNER_A, false)).toEqual([])

    // D88 zero `·` guard on all new D89/D93 zh & en keys.
    const d89Keys: readonly PanelCopyKey[] = [
      'newDirectChatTitle', 'newDirectChatDescription', 'newDirectChatDescriptionWithBackend', 'newDirectChatSelectAria',
      'directChatBadge', 'directChatBadgeTitle', 'directChatDefaultOption',
      'directChatBackendNeedsLogin', 'directChatBackendNeedsConfig', 'directChatBackendUnverified', 'directChatBackendUnavailable',
      'directChatBackendsHeading', 'directChatRolesHeading', 'directChatLoadingBackends', 'directChatNoReadyBackend',
      'directChatOpenBackendStatus', 'directChatDisabledHint',
      'directChatStarting', 'directChatStartingRole', 'directChatStartingRoleElapsed', 'directChatRetry', 'directChatSwitchBackend',
      'composerHintSend', 'composerHintSendSync', 'composerHintSteer', 'composerHintSendDirect',
      'composerSyncOwnerLabel', 'composerSyncOwnerTitle', 'composerErrorOwnerNotLive',
      'directChatErrorUnknownBackend', 'directChatErrorLoginRequired', 'directChatErrorUnavailable',
      'directChatErrorWorkspaceRequired', 'directChatErrorBusy', 'directChatErrorGeneric',
    ]
    for (const key of d89Keys) {
      expect(zh[key]).not.toContain('·')
      expect(en[key]).not.toContain('·')
    }
  })
})
