// @vitest-environment jsdom
/**
 * Dispatch cards (D63) in jsdom: registration keys (send under the default and
 * the host's real prefix, the workflow tool; no start/steer/stop/close/list),
 * the one-row card with exactly one button, the button opening the chat's
 * detail tab through the right sidebar, the disabled states (chat not known
 * yet, record gone), the team prefix, the workflow card opening the panel,
 * and the static row (no shimmer). The official primitives are stand-ins that
 * expose what the card hands them.
 *
 * @module dsh-acp-resume/tests/tool-view.spec
 */
import type { ReactNode } from 'react'
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('@deepseek-ai/dsh-client-ui-primitives', () => ({
  IconSendOutlineRegular: () => <svg data-icon="send" aria-hidden="true" />,
  IconBranchOutlineRegular: () => <svg data-icon="branch" aria-hidden="true" />,
  DisclosureRow: ({ icon, title, running, expandable, collapsedContent, headerAccessory }: {
    icon?: ReactNode; title: string; running?: boolean; expandable: boolean; collapsedContent?: ReactNode; headerAccessory?: ReactNode
  }) => (
    <div data-disclosure-root="" data-running={running ? '' : undefined} data-expandable={expandable ? '' : undefined}>
      <div data-disclosure-row="">{icon}<span data-title="">{title}</span>{collapsedContent}</div>
      {headerAccessory}
    </div>
  ),
}))

import { Context } from '@deepseek-ai/cordis'
import * as client from '../src/client/index.ts'
import { chatAddress } from '../src/client/chat-address.ts'
import type { PanelRpc, PanelRpcResult } from '../src/client/chats-source.ts'
import {
  AcpToolView, ChatPresence, PRESENCE_GRACE_MS, PRESENCE_TTL_MS, registerToolViews, toolViewCopy,
  type ToolViewInjected, type ToolViewScope, type ToolViewTranslate,
} from '../src/client/tool-view.tsx'

afterEach(() => { cleanup() })

const t: ToolViewTranslate = (key, params) => Object.entries(params ?? {})
  .reduce((text, [name, value]) => text.replace(`{${name}}`, String(value)), toolViewCopy.zh[key] as string)

/** A fake connection: `acpResume/list` answers the given chats, `acpResumeInfo/features` the given start tool. */
function fakeRpc(chats: readonly { chatId: string; label?: string }[] = [], startToolName = 'acp_chat_start') {
  const calls: string[] = []
  const rpc: PanelRpc = {
    call: async (_path: string, method: string): Promise<PanelRpcResult> => {
      calls.push(method)
      if (method === 'acpResume/list') return { ok: true, value: chats }
      if (method === 'acpResumeInfo/features') return { ok: true, value: { chatToolsEnabled: true, workflowEnabled: true, startToolName } }
      return { ok: false, error: { code: 'gateway/invocation-unavailable', message: method } }
    },
  } as PanelRpc
  return { rpc, calls }
}

interface Registered { readonly options: { key: string; name: string; inject: () => ToolViewInjected }; readonly component: unknown }

/** Mount the real registration over a stand-in scope; returns what it registered and the sidebar calls. */
function mount(rpc: PanelRpc) {
  const registered: Registered[] = []
  const sidebarRight = { openResource: vi.fn(), openTab: vi.fn() }
  const effects: (() => void)[] = []
  const scope: ToolViewScope = {
    slots: {
      inject: (_name, registerNow) => registerNow(),
      register: (options, component) => {
        const entry = { options: options as Registered['options'], component }
        registered.push(entry)
        return () => { registered.splice(registered.indexOf(entry), 1) }
      },
    },
    sidebarRight,
    effect: (execute) => { effects.push(execute()) },
  }
  registerToolViews(scope, rpc)
  const card = (key: string, owner: Record<string, unknown>) => {
    const entry = registered.find(candidate => candidate.options.key === key)
    if (entry === undefined) throw new Error(`no card registered for ${key}`)
    const props = { ...owner, ...entry.options.inject(), t } as unknown as Parameters<typeof AcpToolView>[0]
    return render(<AcpToolView {...props} />)
  }
  return { registered, sidebarRight, card, dispose: () => { for (const dispose of effects) dispose() } }
}

const sendResult = (args: Record<string, unknown>, meta: Record<string, unknown> | undefined, time = Date.now(), isError = false) => ({
  toolName: 'acp_chat_send', phase: 'result',
  block: { kind: 'tool-result', time, call: { name: 'acp_chat_send', argsRaw: JSON.stringify(args) }, content: [], isError, ...(meta === undefined ? {} : { meta }) },
})

describe('dispatch cards (D63)', () => {
  it('registers only the send and workflow views, adding the host\'s own prefix once it is known', async () => {
    const { rpc } = fakeRpc([], 'kc_start')
    const { registered, dispose } = mount(rpc)
    await waitFor(() => { expect(registered.map(entry => entry.options.key)).toContain('kc_send') })
    const keys = registered.map(entry => entry.options.key).sort()
    expect(keys).toEqual(['acp_chat_send', 'acp_workflow', 'kc_send'])
    expect(registered.every(entry => entry.options.name === 'tool.call.toolview')).toBe(true)
    for (const tool of ['start', 'steer', 'stop', 'close', 'list']) expect(keys).not.toContain(`acp_chat_${tool}`)
    dispose()
    expect(registered).toHaveLength(0)
  })

  it('is one static row — short verb title, bounded target, 2x2 dot, task first line — with exactly one button opening detail', async () => {
    const chatId = 'chat-1234abcd-0000'
    const { rpc } = fakeRpc([{ chatId, label: 'reviewer' }])
    const { card, sidebarRight } = mount(rpc)
    const view = card('acp_chat_send', sendResult({ role: 'reviewer', message: '\n  审阅 a.ts 的改动\n第二行不显示' }, { chatId, role: 'reviewer', jobId: 'acp-chat-1' }))
    const row = view.container.querySelector('[data-acp-dispatch="send"]')!
    expect(row.querySelector('[data-title]')?.textContent).toBe('派给')
    expect(row.querySelector('[data-dispatch-target]')?.textContent).toBe('reviewer')
    expect(row.querySelector('[data-dispatch-sep]')).not.toBeNull()
    expect(row.querySelector('[data-dispatch-summary]')?.textContent).toBe('审阅 a.ts 的改动')
    expect(row.textContent).not.toContain('第二行')
    expect(row.textContent).not.toContain(chatId)
    expect(view.getAllByRole('button')).toHaveLength(1)
    const open = view.getByRole('button', { name: toolViewCopy.zh.openChat })
    expect(open.textContent).toBe('查看 ↗')
    // Static: the row never runs the official shimmer and never expands.
    expect(row.querySelector('[data-running]')).toBeNull()
    expect(row.querySelector('[data-expandable]')).toBeNull()
    await waitFor(() => { expect(open.hasAttribute('disabled')).toBe(false) })
    fireEvent.click(open)
    expect(sidebarRight.openResource).toHaveBeenCalledWith(chatAddress(chatId))
    expect(sidebarRight.openResource).toHaveBeenCalledWith('dsh-resource://acp-resume-chat/chat-1234abcd-0000')
  })

  it('disables the button once the chat\'s record is gone, but not for a dispatch too fresh to be listed yet', async () => {
    const { rpc } = fakeRpc([])
    const { card } = mount(rpc)
    const old = card('acp_chat_send', sendResult({ chatId: 'chat-gone', message: 'x' }, { chatId: 'chat-gone' }, Date.now() - PRESENCE_GRACE_MS - 60_000))
    const oldButton = old.getByRole('button')
    await waitFor(() => { expect(oldButton.hasAttribute('disabled')).toBe(true) })
    expect(oldButton.getAttribute('title')).toBe(toolViewCopy.zh.gone)
    // The record is gone: the card still says who and what.
    expect(old.container.querySelector('[data-title]')?.textContent).toBe('派给')
    expect(old.container.querySelector('[data-dispatch-target]')?.textContent).toBe('gone')
    cleanup()
    const fresh = card('acp_chat_send', sendResult({ role: 'scout', message: 'y' }, { chatId: 'chat-new', role: 'scout' }))
    await act(async () => { await Promise.resolve() })
    expect(fresh.getByRole('button').hasAttribute('disabled')).toBe(false)
  })

  it('waits for the chat before enabling a role send still dispatching, and opens a chat send at once', () => {
    const { rpc } = fakeRpc([])
    const { card } = mount(rpc)
    const pending = card('acp_chat_send', { toolName: 'acp_chat_send', phase: 'start', block: { time: Date.now(), argsRaw: JSON.stringify({ role: 'reviewer', message: 'go' }) } })
    expect(pending.getByRole('button').hasAttribute('disabled')).toBe(true)
    expect(pending.getByRole('button').getAttribute('title')).toBe(toolViewCopy.zh.pending)
    cleanup()
    const preparing = card('acp_chat_send', { toolName: 'acp_chat_send', phase: 'preparing', block: { time: Date.now() } })
    expect(preparing.container.querySelector('[data-title]')?.textContent).toBe(toolViewCopy.zh.dispatching)
    expect(preparing.container.querySelector('[data-dispatch-target]')).toBeNull()
    expect(preparing.getByRole('button').hasAttribute('disabled')).toBe(true)
    cleanup()
    const byChat = card('acp_chat_send', { toolName: 'acp_chat_send', phase: 'start', block: { time: Date.now(), argsRaw: JSON.stringify({ chatId: 'chat-abc', message: 'go' }) } })
    expect(byChat.getByRole('button').hasAttribute('disabled')).toBe(false)
  })

  it('names a role outside the default team as [team] role, and marks a send that failed', async () => {
    const { rpc } = fakeRpc([{ chatId: 'chat-p', label: 'reviewer' }])
    const { card } = mount(rpc)
    const view = card('acp_chat_send', sendResult({ role: 'reviewer', message: 'm' }, { chatId: 'chat-p', role: 'reviewer', team: 'perf' }))
    expect(view.container.querySelector('[data-title]')?.textContent).toBe('派给')
    expect(view.container.querySelector('[data-dispatch-target]')?.textContent).toBe('[perf] reviewer')
    expect(view.container.querySelector('[data-dispatch-failed]')).toBeNull()
    cleanup()
    const failed = card('acp_chat_send', sendResult({ chatId: 'chat-p', message: 'm' }, undefined, Date.now(), true))
    expect(failed.container.querySelector('[data-dispatch-failed]')?.textContent).toBe(toolViewCopy.zh.failed)
    await waitFor(() => { expect(failed.container.querySelector('[data-dispatch-target]')?.textContent).toBe('reviewer') })
  })

  it('names a workflow\'s template in target and opens the ACP chats panel, where the run is listed', () => {
    const { rpc, calls } = fakeRpc([])
    const { card, sidebarRight } = mount(rpc)
    const view = card('acp_workflow', {
      toolName: 'acp_workflow', phase: 'result',
      block: { time: Date.now(), call: { argsRaw: JSON.stringify({ template: 'double-review', params: { target: 'src/a.ts' } }) }, content: [], isError: false, meta: { template: 'double-review', jobId: 'job-1' } },
    })
    expect(view.container.querySelector('[data-title]')?.textContent).toBe('工作流')
    expect(view.container.querySelector('[data-dispatch-target]')?.textContent).toBe('double-review')
    expect(view.container.querySelector('[data-dispatch-sep]')).not.toBeNull()
    expect(view.container.querySelector('[data-dispatch-summary]')?.textContent).toBe('target: src/a.ts')
    expect(view.getAllByRole('button')).toHaveLength(1)
    fireEvent.click(view.getByRole('button'))
    expect(sidebarRight.openTab).toHaveBeenCalledWith('acp-resume.chats')
    expect(sidebarRight.openResource).not.toHaveBeenCalled()
    // A workflow card needs no chat list read.
    expect(calls).not.toContain('acpResume/list')
  })

  it('unifies DSH secondary font-size across target, summary, failed, and open button, and bounds long labels without splitting (1.3.1)', async () => {
    const longLabel = 'subagent-background·审核·agy'
    const { rpc } = fakeRpc([{ chatId: 'chat-long', label: longLabel }])
    const { card } = mount(rpc)
    const view = card('acp_chat_send', sendResult(
      { chatId: 'chat-long', message: '【恢复任务·把本地 dev 栈重新起起来】请检查状态' },
      { chatId: 'chat-long' },
      Date.now(),
      true,
    ))
    await waitFor(() => { expect(view.container.querySelector('[data-dispatch-target]')?.textContent).toBe(longLabel) })
    const title = view.container.querySelector('[data-title]') as HTMLElement
    const target = view.container.querySelector('[data-dispatch-target]') as HTMLElement
    const sep = view.container.querySelector('[data-dispatch-sep]') as HTMLElement
    const summary = view.container.querySelector('[data-dispatch-summary]') as HTMLElement
    const failed = view.container.querySelector('[data-dispatch-failed]') as HTMLElement
    const open = view.container.querySelector('[data-dispatch-open]') as HTMLElement

    // Short fixed verb in title; intact long label inside bounded ellipsis target with hover tooltip.
    expect(title.textContent).toBe('派给')
    expect(target.textContent).toBe(longLabel)
    expect(target.getAttribute('title')).toBe(longLabel)
    expect(target.style.maxWidth).toBe('160px')
    expect(target.style.textOverflow).toBe('ellipsis')
    expect(target.style.color).toContain('label-secondary')
    expect(sep.style.width).toBe('2px')
    expect(sep.style.height).toBe('2px')
    expect(summary.style.flex).toContain('1')
    expect(summary.style.color).toContain('label-tertiary')

    // Every text segment rides the DSH secondary font-size tier (fixes enlarged inherited summary font).
    for (const el of [target, summary, failed, open]) {
      expect(el.style.fontSize).toContain('--dsh-content-font-size-secondary')
    }
  })

  it('is registered by the real client entry only where the right sidebar exists, with its own copy namespace', async () => {
    for (const withSidebar of [false, true]) {
      const ctx = new Context()
      const bodies: { name: string; key: string }[] = []
      const dictionaries: string[] = []
      ctx.provide('slots', {
        inject: (_name: string, register: () => () => void) => register(),
        register: (options: { name: string; key: string }) => { bodies.push(options); return () => { bodies.splice(bodies.indexOf(options), 1) } },
      })
      ctx.provide('sidebarRightTabs', { register: () => () => {} })
      ctx.provide('locale', { register: (namespace: string) => { dictionaries.push(namespace); return () => {} }, bind: () => (key: string) => key })
      ctx.provide('connection', { rpc: fakeRpc().rpc })
      ctx.provide('remote', { $mount: async () => () => {} })
      if (withSidebar) ctx.provide('sidebarRight', { openResource: () => {}, openTab: () => {} })
      const fiber = await ctx.plugin(client)
      const cards = bodies.filter(body => body.name === 'tool.call.toolview').map(body => body.key).sort()
      expect(cards).toEqual(withSidebar ? ['acp_chat_send', 'acp_workflow'] : [])
      expect(dictionaries.includes('acpResumeToolView')).toBe(withSidebar)
      await fiber.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('shares one unpolled list read among cards', async () => {
    const { rpc, calls } = fakeRpc([{ chatId: 'chat-a' }, { chatId: 'chat-b' }])
    const { card } = mount(rpc)
    card('acp_chat_send', sendResult({ chatId: 'chat-a', message: 'a' }, { chatId: 'chat-a' }))
    card('acp_chat_send', sendResult({ chatId: 'chat-b', message: 'b' }, { chatId: 'chat-b' }))
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)) })
    expect(calls.filter(method => method === 'acpResume/list')).toHaveLength(1)
  })

  it('keeps triedAt internal so failed reads neither replace the snapshot nor notify subscribers (D78)', async () => {
    let now = 1_000_000
    let ok = true
    let listCalls = 0
    const rpc: PanelRpc = {
      call: async (): Promise<PanelRpcResult> => {
        listCalls += 1
        return ok
          ? { ok: true, value: [{ chatId: 'chat-1', label: 'alpha' }] }
          : { ok: false, error: { code: 'gateway/error', message: 'offline' } }
      },
    }
    const presence = new ChatPresence(rpc, () => now)
    const listener = vi.fn()
    const unsub = presence.subscribe(listener)

    presence.ensure()
    await waitFor(() => { expect(presence.getSnapshot().chats?.get('chat-1')).toBe('alpha') })
    const snapBeforeFail = presence.getSnapshot()
    expect('triedAt' in snapBeforeFail).toBe(false)
    expect(listener).toHaveBeenCalledTimes(1)

    // Advance past 30s TTL; failed read throttles retries but keeps snapshot reference & notifies 0 listeners.
    now += PRESENCE_TTL_MS + 1
    ok = false
    presence.ensure()
    await waitFor(() => { expect(listCalls).toBe(2) })
    await act(async () => { await Promise.resolve() })
    expect(presence.getSnapshot()).toBe(snapBeforeFail)
    expect(listener).toHaveBeenCalledTimes(1)

    // Within TTL after failed read, ensure() does not spam RPC.
    now += 1000
    presence.ensure()
    expect(listCalls).toBe(2)
    unsub()
  })

  it('prevents 30s presence refreshes from re-rendering unaffected cards or re-running JSON.parse (D78)', async () => {
    let now = 10_000_000
    let chats: { chatId: string; label?: string }[] = Array.from({ length: 20 }, (_, i) => ({
      chatId: `chat-${i}`,
      label: `worker-${i}`,
    }))
    let listCalls = 0
    const rpc: PanelRpc = {
      call: async (): Promise<PanelRpcResult> => {
        listCalls += 1
        return { ok: true, value: chats }
      },
    }
    const presence = new ChatPresence(rpc, () => now)
    const injected: ToolViewInjected = { presence, openChat: () => {}, openPanel: () => {} }
    const cardSpecs = Array.from({ length: 20 }, (_, i) =>
      sendResult({ chatId: `chat-${i}`, message: `task ${i}` }, { chatId: `chat-${i}` }, now - PRESENCE_GRACE_MS - 10_000),
    )

    // Count actual AcpToolView renders via JSON.parse spy & DisclosureRow DOM commit count.
    const parseSpy = vi.spyOn(JSON, 'parse')
    const renderCounts = new Array<number>(20).fill(0)
    let wfRenders = 0
    const TrackedCard = ({ idx }: { idx: number }) => {
      const props = { ...cardSpecs[idx]!, ...injected, t } as unknown as Parameters<typeof AcpToolView>[0]
      return <AcpToolView {...props} />
    }
    const { Profiler } = await import('react')
    render(
      <div>
        {cardSpecs.map((_, idx) => (
          <Profiler key={idx} id={`card-${idx}`} onRender={() => { renderCounts[idx]! += 1 }}>
            <TrackedCard idx={idx} />
          </Profiler>
        ))}
        <Profiler id="wf" onRender={() => { wfRenders += 1 }}>
          <AcpToolView
            toolName="acp_workflow"
            phase="result"
            block={{ time: now, call: { argsRaw: JSON.stringify({ template: 'review', params: { p: '1' } }) }, isError: false, meta: { template: 'review' } }}
            {...injected}
            t={t}
          />
        </Profiler>
      </div>,
    )
    await waitFor(() => { expect(listCalls).toBe(1) })
    await act(async () => { await Promise.resolve() })

    const rendersAfterInit = [...renderCounts]
    expect(wfRenders).toBe(1)
    parseSpy.mockClear()

    // Advance 30s TTL and refresh with identical chats + an unrelated new chat: 0 existing cards re-render, 0 JSON.parse.
    now += PRESENCE_TTL_MS + 1
    chats = [...chats, { chatId: 'chat-unrelated', label: 'extra' }]
    await act(async () => {
      presence.ensure()
      await new Promise(resolve => setTimeout(resolve, 10))
    })
    expect(listCalls).toBe(2)
    expect(renderCounts).toEqual(rendersAfterInit)
    expect(wfRenders).toBe(1)
    expect(parseSpy).toHaveBeenCalledTimes(0)

    // Advance 30s TTL again and rename ONLY chat-3 + delete ONLY chat-7: only cards 3 and 7 re-render, still 0 JSON.parse.
    now += PRESENCE_TTL_MS + 1
    chats = chats
      .filter(c => c.chatId !== 'chat-7')
      .map(c => (c.chatId === 'chat-3' ? { ...c, label: 'worker-3-renamed' } : c))
    await act(async () => {
      presence.ensure()
      await new Promise(resolve => setTimeout(resolve, 10))
    })
    expect(listCalls).toBe(3)
    for (let i = 0; i < 20; i++) {
      expect(renderCounts[i]).toBe(rendersAfterInit[i]! + (i === 3 || i === 7 ? 1 : 0))
    }
    expect(wfRenders).toBe(1)
    expect(parseSpy).toHaveBeenCalledTimes(0)
    parseSpy.mockRestore()
  })
})
