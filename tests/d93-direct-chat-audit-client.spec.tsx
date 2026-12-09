// @vitest-environment jsdom
/**
 * D93 client regressions for the D89 launcher:
 * - A closed guide card polls nothing: with real `ChatsSource` / `BackendStatusSource`
 *   over a counting RPC, a mounted card with its menu closed makes zero calls; the
 *   open menu reads, and closing it stops the polling again.
 * - A starter tab whose body remounts mid-start (session switch) starts one chat,
 *   not two, and the remounted body opens it.
 * - Guard: a double click on the guide card starts one chat.
 *
 * @module dsh-acp-resume/tests/d93-direct-chat-audit-client.spec
 */
import type { ReactNode } from 'react'
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('@deepseek-ai/dsh-client-ui-primitives', () => ({
  Button: ({ children, variant: _variant, size: _size, icon, ...rest }: Record<string, unknown> & { children?: ReactNode; icon?: ReactNode }) =>
    <button type="button" {...rest}>{icon}{children}</button>,
  IconChevronDownOutlineRegular: () => <svg data-icon="chevron-down" aria-hidden="true" />,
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
          {(items ?? []).filter(item => item.type === undefined).map(item => (
            <button key={item.id} type="button" role="menuitem" disabled={item.disabled} onClick={() => { onSelect?.(item.id) }}>{item.label}</button>
          ))}
        </div>
      ) : null}
    </div>
  ),
  extractMarkdownPlainText: (text: string) => text,
}))

import { DirectChatGuideEntry, DirectChatTabStarter } from '../src/client/DirectChatLauncher.tsx'
import { BackendStatusSource } from '../src/client/backend-status-source.ts'
import { chatAddress } from '../src/client/chat-address.ts'
import { ChatsSource, type PanelRpc } from '../src/client/chats-source.ts'
import { zh, type PanelCopyKey, type PanelTranslate } from '../src/client/locales.ts'
import type { FeatureStore, StartChatResult, TabInfoHook } from '../src/client/face.ts'

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

const OWNER_A = 'session-aaaa1111-1111-4111-8111-111111111111'

const t: PanelTranslate = (key: PanelCopyKey, params?: Record<string, string | number>) => {
  let text = zh[key]
  if (params) for (const [name, value] of Object.entries(params)) text = text.replaceAll(`{${name}}`, String(value))
  return text
}

const readyFeaturesSnapshot = { status: 'ready' as const, features: { chatToolsEnabled: true, rolesEnabled: true, workflowEnabled: false, startToolName: 'acp_chat_start' } }
const readyFeatures: FeatureStore = { getSnapshot: () => readyFeaturesSnapshot, subscribe: () => () => {}, refresh: async () => {} }

/** Host answers for every polled method, counting calls per method. */
function countingRpc(): { rpc: PanelRpc; calls: Record<string, number> } {
  const calls: Record<string, number> = {}
  const values: Record<string, unknown> = {
    list: [],
    usage: [],
    teamState: { teams: [], definedRoles: [] },
    presetStatus: { fallenBack: false, dispatcherAvailable: true, canSwitch: false },
    backends: {
      checking: false,
      dispatchEnabled: true,
      defaultBackend: 'kiro',
      backends: [{ id: 'kiro', label: 'Kiro', configured: true, compatibility: 'supported', readiness: 'ready' }],
    },
  }
  return {
    calls,
    rpc: {
      async call(_channel, endpoint) {
        const method = endpoint.replace('acpResume/', '')
        calls[method] = (calls[method] ?? 0) + 1
        return { ok: true, value: values[method] }
      },
    },
  }
}

const guideTab: TabInfoHook = () => ({ tab: { contentId: 'sidebar://guide', visible: true, actions: { openResource: vi.fn(), close: vi.fn() } } })

describe('D93 direct chat launcher fixes', () => {
  it('a mounted guide card with its menu closed makes no host calls; the open menu reads and closing stops polling', async () => {
    vi.useFakeTimers()
    const { rpc, calls } = countingRpc()
    const chats = new ChatsSource(rpc)
    const backends = new BackendStatusSource(rpc)
    const { container } = render(
      <DirectChatGuideEntry
        features={readyFeatures}
        chats={chats.forSession(OWNER_A)}
        backendStatus={backends}
        currentSessionId={OWNER_A}
        startChat={vi.fn()}
        kind="acp-resume.direct"
        title={zh.newDirectChatTitle}
        useTabInfo={guideTab}
        t={t}
      />,
    )
    // Ten idle minutes with the menu closed (the guide body stays mounted with the sidebar collapsed).
    await act(async () => { await vi.advanceTimersByTimeAsync(600_000) })
    expect(calls).toEqual({})

    await act(async () => { fireEvent.click(container.querySelector('[data-direct-chat-menu-trigger]') as HTMLButtonElement) })
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(calls.backends).toBe(1)
    expect(calls.list).toBe(1)
    expect(container.querySelector('[role="menu"]')?.textContent).toContain('Kiro')

    await act(async () => { fireEvent.click(container.querySelector('[data-direct-chat-menu-trigger]') as HTMLButtonElement) })
    const afterClose = { ...calls }
    await act(async () => { await vi.advanceTimersByTimeAsync(600_000) })
    expect(calls).toEqual(afterClose)
    chats.dispose()
    backends.dispose()
  })

  it('a starter tab whose body remounts mid-start starts one chat and the remounted body opens it', async () => {
    let finish: (result: StartChatResult) => void = () => {}
    const startChat = vi.fn(() => new Promise<StartChatResult>((resolve) => { finish = resolve }))
    const openResource = vi.fn()
    const record = new AbortController()
    const useTabInfo: TabInfoHook = () => ({
      tab: { contentId: 'sidebar://acp-resume.direct', visible: true, signal: record.signal, actions: { openResource, close: vi.fn() } },
    })
    const body = <DirectChatTabStarter features={readyFeatures} currentSessionId={OWNER_A} startChat={startChat} useTabInfo={useTabInfo} t={t} />

    const first = render(body)
    expect(startChat).toHaveBeenCalledTimes(1)
    first.unmount() // e.g. the user switches to another session before the chat opened
    render(body)
    expect(startChat).toHaveBeenCalledTimes(1)

    await act(async () => { finish({ chatId: 'chat-starter-once', backend: 'kiro', backendDisplay: 'kiro-cli' }) })
    expect(openResource).toHaveBeenCalledTimes(1)
    expect(openResource).toHaveBeenCalledWith(chatAddress('chat-starter-once'), { replaceTab: true })
  })

  it('a double click on the guide card starts one chat', async () => {
    let finish: (result: StartChatResult) => void = () => {}
    const startChat = vi.fn(() => new Promise<StartChatResult>((resolve) => { finish = resolve }))
    const { container } = render(
      <DirectChatGuideEntry
        features={readyFeatures}
        currentSessionId={OWNER_A}
        startChat={startChat}
        kind="acp-resume.direct"
        title={zh.newDirectChatTitle}
        useTabInfo={guideTab}
        t={t}
      />,
    )
    const launch = container.querySelector('[data-direct-chat-launch]') as HTMLButtonElement
    fireEvent.click(launch)
    fireEvent.click(launch)
    expect(startChat).toHaveBeenCalledTimes(1)
    await act(async () => { finish({ chatId: 'chat-once', backend: 'kiro', backendDisplay: 'kiro-cli' }) })
  })
})
