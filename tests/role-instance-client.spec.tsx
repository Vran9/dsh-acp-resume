// @vitest-environment jsdom
/**
 * D90 parallel role instances — client views:
 * - `buildTeamSectionView` rule ③: any instance (default or named) suppresses the role's idle card
 * - `TeamSection` / `ChatsPanel`: renders `reviewer · repo-a` & `reviewer · repo-b` with `MetaDot`
 *   (zero literal `' · '`), suppresses idle card across active, pinned, and released instances,
 *   and displays instance in released role badge
 * - `MainMonitor` & `ChatDetailBody`: render `role` + `MetaDot` + `instance`
 * - `AcpToolView`: renders `reviewer` + `MetaDot` + `repo-b` in dispatch card
 * - `chatEqual`: tracks `instance` changes for D62 snapshot stability
 *
 * @module dsh-acp-resume/tests/role-instance-client.spec
 */
import type { ReactNode } from 'react'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('@deepseek-ai/dsh-client-ui-primitives', () => ({
  Button: ({ children, onClick, icon, ...rest }: { children?: ReactNode; onClick?: (e: unknown) => void; icon?: ReactNode; [k: string]: unknown }) => (
    <button type="button" onClick={onClick} aria-label={rest['aria-label'] as string | undefined}>{icon}{children}</button>
  ),
  DisclosureRow: ({ title, collapsedContent, headerAccessory, children, open, onToggle, expandable }: {
    title?: ReactNode; collapsedContent?: ReactNode; headerAccessory?: ReactNode; children?: ReactNode; open?: boolean; onToggle?: () => void; expandable?: boolean
  }) => (
    <div data-disclosure-root="" data-expandable={expandable ? '' : undefined}>
      <button type="button" onClick={onToggle}>
        <span data-title="">{title}</span>
        {collapsedContent}
      </button>
      {headerAccessory}
      {open ? children : null}
    </div>
  ),
  IconArchiveOutlineRegular: () => <svg data-icon="archive" />,
  IconBranchOutlineRegular: () => <svg data-icon="branch" />,
  IconChevronDownOutlineRegular: () => <svg data-icon="chev-down" />,
  IconChevronUpOutlineRegular: () => <svg data-icon="chev-up" />,
  IconEllipsisOutlineRegular: () => <svg data-icon="ellipsis" />,
  IconLayersOutlineRegular: () => <svg data-icon="layers" />,
  IconRefreshOutlineRegular: () => <svg data-icon="refresh" />,
  IconSendOutlineRegular: () => <svg data-icon="send" />,
  IconSlidersTwoOutlineRegular: () => <svg data-icon="sliders" />,
  IconSparkleRegular: () => <svg data-icon="sparkle" />,
  IconStopFillRegular: () => <svg data-icon="stop" />,
  IconThinkOutlineRegular: () => <svg data-icon="think" />,
  IconWarningOutlineRegular: () => <svg data-icon="warn" />,
  MarkdownText: ({ content }: { content: string }) => <div>{content}</div>,
  Menu: ({ anchor }: { anchor: ReactNode }) => <>{anchor}</>,
  Modal: ({ open, children }: { open: boolean; children?: ReactNode }) => (open ? <div>{children}</div> : null),
  Pill: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  StateDot: ({ state }: { state: string }) => <span data-state-dot={state} />,
  Tag: ({ children }: { children?: ReactNode }) => <span data-tag="">{children}</span>,
  TextShimmer: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  extractMarkdownPlainText: (s: string) => s,
}))

import { buildTeamSectionView } from '../src/team-view.ts'
import { ChatsPanel } from '../src/client/ChatsPanel.tsx'
import { MainMonitor } from '../src/client/MainMonitor.tsx'
import { AcpToolView, ChatPresence, toolViewCopy, type ToolViewTranslate } from '../src/client/tool-view.tsx'
import { chatEqual } from '../src/client/snapshot-equal.ts'
import { zh, type PanelTranslate } from '../src/client/locales.ts'
import type { ChatsSnapshot, DetailSnapshot, DetailSource, PanelChat } from '../src/client/face.ts'
import type { PanelRpc } from '../src/client/chats-source.ts'

afterEach(() => { cleanup() })

const NOW = 1_750_000_000_000
const OWNER = 'session-owner-d90'

const tPanel: PanelTranslate = (key, params) => Object.entries(params ?? {})
  .reduce((text, [name, value]) => text.replace(`{${name}}`, String(value)), zh[key])

const tTool: ToolViewTranslate = (key, params) => Object.entries(params ?? {})
  .reduce((text, [name, value]) => text.replace(`{${name}}`, String(value)), toolViewCopy.zh[key] as string)

function makeChat(overrides: Partial<PanelChat> & { chatId: string }): PanelChat {
  return {
    remoteSessionId: `rem-${overrides.chatId}`,
    cwd: '/Users/dev/project',
    turnCount: 1,
    active: true,
    lastActive: NOW - 10_000,
    ownerSessionId: OWNER,
    ...overrides,
  }
}

const READY_FEATURES = {
  status: 'ready' as const,
  features: { chatToolsEnabled: true, rolesEnabled: true, workflowEnabled: false, startToolName: 'acp_chat_start' },
}

function makePanelProps(snapshot: ChatsSnapshot) {
  const features = {
    getSnapshot: () => READY_FEATURES,
    subscribe: () => () => {},
    refresh: () => {},
  }
  const tabInfo = { tab: { visible: true, actions: { openResource: vi.fn() } } }
  return {
    useChats: <T,>(sel: (s: ChatsSnapshot) => T) => sel(snapshot),
    useTabInfo: () => tabInfo,
    currentSessionId: OWNER,
    refresh: vi.fn(),
    close: vi.fn(async () => {}),
    purge: vi.fn(async () => {}),
    features,
    t: tPanel,
  }
}

describe('D90 client views & idle-card suppression', () => {
  it('buildTeamSectionView suppresses the unprovisioned idle card as soon as any named instance of a role exists (rule ③)', () => {
    const repoA = makeChat({ chatId: 'chat-a', role: 'reviewer', instance: 'repo-a', lastActive: NOW - 5_000 })
    const repoB = makeChat({ chatId: 'chat-b', role: 'reviewer', instance: 'repo-b', lastActive: NOW - 10_000 })
    const view = buildTeamSectionView([repoA, repoB], ['reviewer', 'coder'], true)
    expect(view.mode).toBe('roles')
    expect(view.entries.map(e => (e.kind === 'chat' ? `${e.role}:${e.chat.instance ?? 'default'}` : `idle:${e.role}`)))
      .toEqual(['reviewer:repo-a', 'reviewer:repo-b', 'idle:coder'])
  })

  it('TeamSection renders reviewer · repo-a & reviewer · repo-b with MetaDot (zero literal middle dot) and suppresses reviewer idle card across active/pinned/released', () => {
    const revA = makeChat({
      chatId: 'chat-rev-a',
      role: 'reviewer',
      instance: 'repo-a',
      cwd: '/Users/dev/repo-a',
      lastActive: NOW - 12_000,
      latestTurn: { seq: 1, startedAt: NOW - 25_000, at: NOW - 12_000, message: '审 PR #12', output: '通过，无阻断', stopReason: 'completed', freshSession: false },
    })
    const revB = makeChat({
      chatId: 'chat-rev-b',
      role: 'reviewer',
      instance: 'repo-b',
      cwd: '/Users/dev/repo-b',
      lastActive: NOW - 15_000,
      latestTurn: { seq: 1, startedAt: NOW - 30_000, at: NOW - 15_000, message: '审 PR #44', output: '发现 1 处边界问题', stopReason: 'completed', freshSession: false },
    })
    const snapActive: ChatsSnapshot = {
      status: 'ready',
      chats: [revA, revB],
      teamRoles: ['reviewer', 'coder'],
      fetchedAt: NOW,
    }
    const { container, rerender } = render(<ChatsPanel {...makePanelProps(snapActive)} />)
    const team = container.querySelector('[data-section="team"]') as HTMLElement
    const cards = [...team.querySelectorAll('li[data-team-role="reviewer"]')] as HTMLElement[]
    expect(cards).toHaveLength(2)
    expect(cards.map(c => c.getAttribute('data-team-instance'))).toEqual(['repo-a', 'repo-b'])
    for (const card of cards) {
      const nameEl = card.querySelector('[data-name]') as HTMLElement
      expect(nameEl.textContent).not.toContain('·')
      expect(nameEl.querySelector('[data-team-instance-sep][data-shimmer-decoration]')).not.toBeNull()
    }
    expect(cards[0]!.querySelector('[data-team-instance-label]')?.textContent).toBe('repo-a')
    expect(cards[1]!.querySelector('[data-team-instance-label]')?.textContent).toBe('repo-b')
    // Rule ③: no unprovisioned idle card for `reviewer`, only for `coder`.
    expect([...team.querySelectorAll('li[data-team-unprovisioned]')].map(el => el.getAttribute('data-team-role'))).toEqual(['coder'])

    // Rule ③ when the ONLY instance of `reviewer` is released (folded in released-chats):
    const releasedA = makeChat({ chatId: 'chat-rev-rel', role: 'reviewer', instance: 'repo-a', active: false, lastActive: NOW - 60_000 })
    rerender(<ChatsPanel {...makePanelProps({ status: 'ready', chats: [releasedA], teamRoles: ['reviewer', 'coder'], fetchedAt: NOW })} />)
    const teamAfter = container.querySelector('[data-section="team"]') as HTMLElement
    expect([...teamAfter.querySelectorAll('li[data-team-unprovisioned]')].map(el => el.getAttribute('data-team-role'))).toEqual(['coder'])
    fireEvent.click(screen.getByRole('button', { name: /已释放 \(1\)/ }))
    const badge = container.querySelector('[data-section="released-chats"] [data-role-badge="reviewer"]') as HTMLElement
    expect(badge).not.toBeNull()
    expect(badge.textContent).not.toContain('·')
    expect(badge.querySelector('[data-role-instance-sep][data-shimmer-decoration]')).not.toBeNull()
    expect(badge.querySelector('[data-role-instance="repo-a"]')?.textContent).toBe('repo-a')
  })

  it('MainMonitor and ChatDetailBody render role · instance with MetaDot', () => {
    const revB = makeChat({ chatId: 'chat-mon-b', role: 'reviewer', instance: 'repo-b', label: 'reviewer/repo-b' })
    const detailSnap: DetailSnapshot = { status: 'ready', chat: revB, entries: [], total: 0, fetchedAt: NOW }
    const detailSource: DetailSource = {
      getSnapshot: () => detailSnap,
      subscribe: () => () => {},
      refresh: vi.fn(),
      loadEntry: vi.fn(async () => ({ kind: 'turn' as const, seq: 1, at: NOW, message: '', output: '', stopReason: 'completed', freshSession: false })),
      dispose: vi.fn(),
    }
    const features = {
      getSnapshot: () => READY_FEATURES,
      subscribe: () => () => {},
      refresh: () => {},
    }
    const { container } = render(
      <MainMonitor
        useChats={sel => sel({ status: 'ready', chats: [revB], fetchedAt: NOW })}
        sourceFor={() => detailSource}
        features={features}
        t={tPanel}
      />,
    )
    const rowName = container.querySelector('[data-monitor-chat="chat-mon-b"] [data-monitor-name]') as HTMLElement
    expect(rowName.textContent).not.toContain('·')
    expect(rowName.querySelector('[data-monitor-instance-sep][data-shimmer-decoration]')).not.toBeNull()
    expect(rowName.querySelector('[data-monitor-instance="repo-b"]')?.textContent).toBe('repo-b')

    const heading = within(container).getByRole('heading', { level: 2 })
    expect(heading.textContent).not.toContain('·')
    expect(heading.querySelector('[data-detail-instance-sep][data-shimmer-decoration]')).not.toBeNull()
    expect(heading.querySelector('[data-detail-instance="repo-b"]')?.textContent).toBe('repo-b')
  })

  it('AcpToolView renders reviewer · repo-b with MetaDot and keeps default-instance cards plain', () => {
    const rpc: PanelRpc = { call: async () => ({ ok: true, value: [{ chatId: 'chat-1', label: 'reviewer/repo-b' }] }) } as PanelRpc
    const presence = new ChatPresence(rpc)
    const { container, rerender } = render(
      <AcpToolView
        toolName="acp_chat_send"
        phase="result"
        block={{
          time: NOW,
          call: { argsRaw: JSON.stringify({ role: 'reviewer', instance: 'repo-b', message: '审阅变更' }) },
          meta: { chatId: 'chat-1', role: 'reviewer', instance: 'repo-b', jobId: 'job-1' },
        }}
        presence={presence}
        openChat={vi.fn()}
        openPanel={vi.fn()}
        t={tTool}
      />,
    )
    const target = container.querySelector('[data-dispatch-target]') as HTMLElement
    expect(target.textContent).not.toContain('·')
    expect(target.querySelector('[data-dispatch-role]')?.textContent).toBe('reviewer')
    expect(target.querySelector('[data-dispatch-instance-sep][data-shimmer-decoration]')).not.toBeNull()
    expect(target.querySelector('[data-dispatch-instance]')?.textContent).toBe('repo-b')
    expect(target.getAttribute('title')).toBe('reviewer · repo-b')

    // Non-default team + instance:
    rerender(
      <AcpToolView
        toolName="acp_chat_send"
        phase="result"
        block={{
          time: NOW,
          call: { argsRaw: JSON.stringify({ role: 'reviewer', instance: 'repo-b', message: '审阅变更' }) },
          meta: { chatId: 'chat-1', role: 'reviewer', team: 'perf', instance: 'repo-b', jobId: 'job-1' },
        }}
        presence={presence}
        openChat={vi.fn()}
        openPanel={vi.fn()}
        t={tTool}
      />,
    )
    const teamTarget = container.querySelector('[data-dispatch-target]') as HTMLElement
    expect(teamTarget.querySelector('[data-dispatch-role]')?.textContent).toBe('[perf] reviewer')
    expect(teamTarget.querySelector('[data-dispatch-instance]')?.textContent).toBe('repo-b')

    // Default instance (no `instance` field): plain target text, no instance separator.
    rerender(
      <AcpToolView
        toolName="acp_chat_send"
        phase="result"
        block={{
          time: NOW,
          call: { argsRaw: JSON.stringify({ role: 'reviewer', message: '审阅变更' }) },
          meta: { chatId: 'chat-1', role: 'reviewer', jobId: 'job-1' },
        }}
        presence={presence}
        openChat={vi.fn()}
        openPanel={vi.fn()}
        t={tTool}
      />,
    )
    const plainTarget = container.querySelector('[data-dispatch-target]') as HTMLElement
    expect(plainTarget.textContent).toBe('reviewer')
    expect(plainTarget.querySelector('[data-dispatch-instance-sep]')).toBeNull()
  })

  it('chatEqual detects instance differences (D62)', () => {
    const a = makeChat({ chatId: 'chat-1', role: 'reviewer', instance: 'repo-a' })
    const b = makeChat({ chatId: 'chat-1', role: 'reviewer', instance: 'repo-b' })
    const c = makeChat({ chatId: 'chat-1', role: 'reviewer', instance: 'repo-a' })
    expect(chatEqual(a, b)).toBe(false)
    expect(chatEqual(a, c)).toBe(true)
  })
})
