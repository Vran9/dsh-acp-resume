// @vitest-environment jsdom
/**
 * D85 client tests:
 * - ChatDetailBody bottom composer modes (send / resume / steer / steer-unsupported / submitting)
 * - D44 ownership boundary: foreign owner & MainMonitor never mount composer
 * - D31 safe error mapping: JOB_OWNER_NOT_LIVE shows safe copy + 「回所属对话 ↗」; legacy host shows restart prompt
 * - TurnBlocks renders `steer` narrative blocks outside process groups (both live & settled)
 *
 * @module dsh-acp-resume/tests/d85-composer.spec
 */
import type { ReactNode } from 'react'
import { act, cleanup, fireEvent, render } from '@testing-library/react'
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
  Menu: () => null,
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
import { MainMonitor } from '../src/client/MainMonitor.tsx'
import { TurnBlocks } from '../src/client/turn-blocks.tsx'
import { callPanel, PanelRemoteError } from '../src/client/chats-source.ts'
import { en, zh, type PanelCopyKey, type PanelTranslate } from '../src/client/locales.ts'
import type { ChatsSnapshot, DetailSnapshot, DetailSource, FeatureStore, PanelChat } from '../src/client/face.ts'

afterEach(() => { cleanup() })

const NOW = 1_760_000_000_000
const OWNER_A = 'session-aaaa1111-1111-4111-8111-111111111111'
const OWNER_B = 'session-bbbb2222-2222-4222-8222-222222222222'

const t: PanelTranslate = (key: PanelCopyKey, params?: Record<string, string | number>) => {
  let text = zh[key]
  if (params) for (const [name, value] of Object.entries(params)) text = text.replaceAll(`{${name}}`, String(value))
  return text
}

const readyFeaturesSnapshot = { status: 'ready' as const, features: { chatToolsEnabled: true, rolesEnabled: true, workflowEnabled: true, startToolName: 'acp_chat_start' } }
const readyFeatures: FeatureStore = {
  getSnapshot: () => readyFeaturesSnapshot,
  subscribe: () => () => {},
}

function makeChat(over: Partial<PanelChat> = {}): PanelChat {
  return {
    chatId: 'chat-11111111-1111-4111-8111-111111111111',
    remoteSessionId: 'remote-1',
    cwd: '/repo',
    active: true,
    lastActive: NOW - 5_000,
    ownerSessionId: OWNER_A,
    steer: 'supported',
    ...over,
  }
}

function makeDetailSource(snapshot: DetailSnapshot, refresh = vi.fn(async () => {})): DetailSource {
  return {
    getSnapshot: () => snapshot,
    subscribe: () => () => {},
    refresh,
    loadMore: async () => {},
    loadEntry: async seq => ({ seq, kind: 'turn', message: 'm', output: 'o' }),
  }
}

describe('D85 right-sidebar composer & steer narrative blocks', () => {
  it('switches composer modes across idle (send), released (resume), in-flight (steer), and steer-unsupported', async () => {
    const refresh = vi.fn(async () => {})
    const sendMessage = vi.fn(async () => ({ jobId: 'acp-chat-1' }))
    const steerTurn = vi.fn(async () => ({ queued: true, messageId: 'm1' }))

    // 1. Idle active chat -> send mode
    const idleChat = makeChat({ active: true })
    const view = render(
      <ChatDetailBody
        chatId={idleChat.chatId}
        source={makeDetailSource({ status: 'ready', chat: idleChat, entries: [], total: 0, fetchedAt: NOW }, refresh)}
        tabVisible
        currentSessionId={OWNER_A}
        sendMessage={sendMessage}
        steerTurn={steerTurn}
        t={t}
      />,
    )
    const dock = () => view.container.querySelector('[data-detail-composer]') as HTMLElement
    const input = () => view.container.querySelector('[data-composer-input]') as HTMLTextAreaElement
    const submit = () => view.container.querySelector('[data-composer-submit]') as HTMLButtonElement
    const syncCheckbox = () => view.container.querySelector('[data-composer-sync-checkbox]') as HTMLInputElement | null

    expect(dock().getAttribute('data-composer-mode')).toBe('send')
    expect(input().placeholder).toBe(zh.composerPlaceholderIdle)
    expect(submit().disabled).toBe(true)
    // D94: dispatched chat shows sync toggle unchecked by default.
    expect(syncCheckbox()?.checked).toBe(false)
    expect(view.container.querySelector('[data-composer-hint]')?.textContent).toBe(zh.composerHintSend)

    fireEvent.change(input(), { target: { value: '继续检查' } })
    expect(submit().disabled).toBe(false)
    // Shift+Enter does not submit.
    fireEvent.keyDown(input(), { key: 'Enter', shiftKey: true })
    expect(sendMessage).not.toHaveBeenCalled()
    // Plain Enter submits quietly (notifyOwner=false) when unchecked.
    await act(async () => { fireEvent.keyDown(input(), { key: 'Enter', shiftKey: false }) })
    expect(sendMessage).toHaveBeenCalledWith(idleChat.chatId, '继续检查', false)
    expect(input().value).toBe('')
    expect(refresh).toHaveBeenCalled()

    // Opt-in sync checkbox: switches hint, passes notifyOwner=true, and resets to unchecked after submit.
    fireEvent.click(syncCheckbox()!)
    expect(syncCheckbox()?.checked).toBe(true)
    expect(view.container.querySelector('[data-composer-hint]')?.textContent).toBe(zh.composerHintSendSync)
    fireEvent.change(input(), { target: { value: '改完后同步给主会话' } })
    await act(async () => { fireEvent.keyDown(input(), { key: 'Enter', shiftKey: false }) })
    expect(sendMessage).toHaveBeenCalledWith(idleChat.chatId, '改完后同步给主会话', true)
    expect(syncCheckbox()?.checked).toBe(false)
    expect(view.container.querySelector('[data-composer-hint]')?.textContent).toBe(zh.composerHintSend)

    // 2. Released chat -> resume mode (sync toggle remains available)
    const releasedChat = makeChat({ active: false })
    view.rerender(
      <ChatDetailBody
        chatId={releasedChat.chatId}
        source={makeDetailSource({ status: 'ready', chat: releasedChat, entries: [], total: 0, fetchedAt: NOW }, refresh)}
        tabVisible
        currentSessionId={OWNER_A}
        sendMessage={sendMessage}
        steerTurn={steerTurn}
        t={t}
      />,
    )
    expect(dock().getAttribute('data-composer-mode')).toBe('resume')
    expect(input().placeholder).toBe(zh.composerPlaceholderReleased)
    expect(syncCheckbox()?.checked).toBe(false)

    // 3. Running chat with steer supported -> steer mode (no sync toggle; reuses running turn's job)
    const runningChat = makeChat({
      active: true,
      steer: 'supported',
      inFlight: { chatId: idleChat.chatId, message: '长任务', startedAt: NOW - 2_000 },
    })
    view.rerender(
      <ChatDetailBody
        chatId={runningChat.chatId}
        source={makeDetailSource({
          status: 'ready',
          chat: runningChat,
          entries: [{ kind: 'running', message: '长任务', startedAt: NOW - 2_000 }],
          total: 0,
          fetchedAt: NOW,
        }, refresh)}
        tabVisible
        currentSessionId={OWNER_A}
        sendMessage={sendMessage}
        steerTurn={steerTurn}
        t={t}
      />,
    )
    expect(dock().getAttribute('data-composer-mode')).toBe('steer')
    expect(syncCheckbox()).toBeNull()
    expect(submit().getAttribute('aria-label')).toBe(zh.composerSteer)
    fireEvent.change(input(), { target: { value: '顺手补个边界测试' } })
    await act(async () => { fireEvent.click(submit()) })
    expect(steerTurn).toHaveBeenCalledWith(runningChat.chatId, '顺手补个边界测试')
    expect(input().value).toBe('')

    // 4. Running chat with steer unsupported -> disabled + notice (no sync toggle)
    const unsupportedChat = makeChat({
      active: true,
      steer: 'unsupported',
      inFlight: { chatId: idleChat.chatId, message: '长任务', startedAt: NOW - 2_000 },
    })
    view.rerender(
      <ChatDetailBody
        chatId={unsupportedChat.chatId}
        source={makeDetailSource({
          status: 'ready',
          chat: unsupportedChat,
          entries: [{ kind: 'running', message: '长任务', startedAt: NOW - 2_000 }],
          total: 0,
          fetchedAt: NOW,
        }, refresh)}
        tabVisible
        currentSessionId={OWNER_A}
        sendMessage={sendMessage}
        steerTurn={steerTurn}
        t={t}
      />,
    )
    expect(dock().getAttribute('data-composer-mode')).toBe('steer-unsupported')
    expect(syncCheckbox()).toBeNull()
    expect(input().disabled).toBe(true)
    expect(submit().disabled).toBe(true)
    expect(view.container.querySelector('[data-composer-unsupported]')?.textContent).toBe(zh.composerSteerUnsupported)
  })

  it('locks input while submitting (D6), keeps draft on error, maps JOB_OWNER_NOT_LIVE with openSession button, and detects legacy hosts', async () => {
    const chat = makeChat({ active: true })
    let rejectSend!: (err: unknown) => void
    const sendMessage = vi.fn(() => new Promise<{ readonly jobId: string }>((_resolve, reject) => { rejectSend = reject }))
    const openSession = vi.fn()

    const { container } = render(
      <ChatDetailBody
        chatId={chat.chatId}
        source={makeDetailSource({ status: 'ready', chat, entries: [], total: 0, fetchedAt: NOW })}
        tabVisible
        currentSessionId={OWNER_A}
        sendMessage={sendMessage}
        openSession={openSession}
        t={t}
      />,
    )
    const input = container.querySelector('[data-composer-input]') as HTMLTextAreaElement
    const submit = container.querySelector('[data-composer-submit]') as HTMLButtonElement
    const syncCheckbox = container.querySelector('[data-composer-sync-checkbox]') as HTMLInputElement

    fireEvent.click(syncCheckbox)
    expect(syncCheckbox.checked).toBe(true)
    fireEvent.change(input, { target: { value: '请把报告发给我' } })
    fireEvent.click(submit)
    expect(container.querySelector('[data-detail-composer]')?.hasAttribute('data-submitting')).toBe(true)
    expect(input.disabled).toBe(true)
    expect(syncCheckbox.disabled).toBe(true)
    // Duplicate click while submitting is ignored.
    fireEvent.click(submit)
    expect(sendMessage).toHaveBeenCalledTimes(1)
    expect(sendMessage).toHaveBeenCalledWith(chat.chatId, '请把报告发给我', true)

    await act(async () => {
      rejectSend(new PanelRemoteError('acp-resume/owner-not-live', 'RAW_INTERNAL_DETAIL_SHOULD_NOT_SHOW'))
    })
    // Draft & checked sync state preserved on failure, safe copy shown, no raw error text, 「回所属对话 ↗」 wired.
    expect(input.value).toBe('请把报告发给我')
    expect(syncCheckbox.checked).toBe(true)
    const errBox = container.querySelector('[data-composer-error]') as HTMLElement
    expect(errBox.textContent).toContain(zh.composerErrorOwnerNotLive)
    expect(errBox.textContent).not.toContain('RAW_INTERNAL_DETAIL_SHOULD_NOT_SHOW')
    const jumpBtn = container.querySelector('[data-composer-open-owner]') as HTMLElement
    fireEvent.click(jumpBtn)
    expect(openSession).toHaveBeenCalledWith(OWNER_A)
    // Unchecking sync clears the error so the user can retry quietly.
    fireEvent.click(syncCheckbox)
    expect(syncCheckbox.checked).toBe(false)
    expect(container.querySelector('[data-composer-error]')).toBeNull()

    // Legacy host without acpResume/send triggers HostReloadRequired copy via callPanel.
    const legacySend = async (chatId: string, message: string) => {
      await callPanel(
        { call: async () => ({ ok: false, error: { code: 'gateway/invocation-unavailable', message: 'not found' } }) },
        'send',
        { chatId, message, sessionId: OWNER_A },
      )
      return { jobId: '' }
    }
    cleanup()
    const legacyView = render(
      <ChatDetailBody
        chatId={chat.chatId}
        source={makeDetailSource({ status: 'ready', chat, entries: [], total: 0, fetchedAt: NOW })}
        tabVisible
        currentSessionId={OWNER_A}
        sendMessage={legacySend}
        t={t}
      />,
    )
    fireEvent.change(legacyView.container.querySelector('[data-composer-input]') as HTMLTextAreaElement, { target: { value: 'test' } })
    await act(async () => { fireEvent.click(legacyView.container.querySelector('[data-composer-submit]') as HTMLElement) })
    expect(legacyView.container.querySelector('[data-composer-error]')?.textContent).toContain(zh.restartForChatActions)
  })

  it('never mounts composer for foreign-owner views or read-only MainMonitor (D44)', () => {
    const chat = makeChat({ active: true, ownerSessionId: OWNER_A })
    const foreignView = render(
      <ChatDetailBody
        chatId={chat.chatId}
        source={makeDetailSource({ status: 'ready', chat, entries: [], total: 0, fetchedAt: NOW })}
        tabVisible
        currentSessionId={OWNER_B}
        sendMessage={vi.fn(async () => ({ jobId: 'j1' }))}
        steerTurn={vi.fn(async () => ({ queued: true }))}
        t={t}
      />,
    )
    expect(foreignView.container.querySelector('[data-detail-composer]')).toBeNull()
    foreignView.unmount()

    const snapshot: ChatsSnapshot = { status: 'ready', chats: [chat], fetchedAt: NOW }
    const monitorView = render(
      <MainMonitor
        useChats={sel => sel(snapshot)}
        features={readyFeatures}
        sourceFor={() => makeDetailSource({ status: 'ready', chat, entries: [], total: 0, fetchedAt: NOW })}
        t={t}
      />,
    )
    expect(monitorView.container.querySelector('[data-detail-composer]')).toBeNull()
  })

  it('renders steer blocks as narrative breaks outside process groups in TurnBlocks', () => {
    const blocks = [
      { kind: 'thought' as const, text: '先看文件', startedAt: 1, endedAt: 2 },
      { kind: 'tool' as const, toolCallId: 't1', status: 'completed' as const, toolKind: 'read' as const, title: 'Read A', startedAt: 2, endedAt: 3 },
      { kind: 'steer' as const, text: '别改 README，只修单测', at: 4 },
      { kind: 'tool' as const, toolCallId: 't2', status: 'completed' as const, toolKind: 'edit' as const, title: 'Edit test', startedAt: 5, endedAt: 6 },
      { kind: 'text' as const, text: '已按插话只修改单测' },
    ]
    const { container } = render(<TurnBlocks blocks={blocks} live={false} active={false} t={t} />)
    const steerEl = container.querySelector('[data-block="steer"]') as HTMLElement
    expect(steerEl).not.toBeNull()
    expect(steerEl.textContent).toContain(zh.turnBlockSteerLabel)
    expect(steerEl.textContent).toContain('别改 README，只修单测')
    // Steer block is outside any collapsed process group.
    expect(steerEl.closest('[data-process-group]')).toBeNull()
    expect(en.turnBlockSteerLabel).toBe('User steer')
  })
})
