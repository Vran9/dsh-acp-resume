/**
 * Dispatch cards in the main conversation (D63): the `tool.call.toolview`
 * views of the send tool (`<prefix>send`) and `acp_workflow`. Each renders one
 * static row — icon, who the work went to, the task's first line — and one
 * button, 「查看 ↗」: a send opens its chat's detail tab in the right sidebar
 * (`dsh-resource://acp-resume-chat/<chatId>`), a workflow opens the ACP chats
 * panel, whose workflow section lists the run. The chat comes from the tool
 * result's `presentationMeta` (host-side, never shown to the model), or from
 * the call's own `chatId` argument. A card never shows the chat's running
 * state: it is a record of one dispatch, and the chat may have moved on to a
 * later turn. The button is disabled while the chat is not known yet and once
 * the chat's record is gone; that check is one shared, unpolled
 * `acpResume/list` read, refreshed when a card mounts after it went stale.
 * Other chat tools (start, steer, stop, close, list) keep the generic row.
 * No subscription to the panel's polling source, no live stream, no motion.
 * @module dsh-acp-resume/client/tool-view
 */
import { memo, useEffect, useMemo, useSyncExternalStore, type CSSProperties, type ReactNode } from 'react'
import { DisclosureRow, IconBranchOutlineRegular, IconSendOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import { chatAddress } from './chat-address.ts'
import type { PanelRpc } from './chats-source.ts'
import { FeaturesSource } from './features-source.ts'
import { META_DOT_COMPACT_STYLE, MetaDot } from './meta-dot.tsx'

/** Locale namespace of the cards' own copy (the panel's dictionary stays untouched). */
export const TOOL_VIEW_LOCALE = 'acpResumeToolView'

/** Card copy, Chinese and English; `{…}` are interpolated parameters. */
export const toolViewCopy = {
  zh: {
    dispatchTo: '派给',
    dispatching: '正在派工',
    workflow: '工作流',
    open: '查看 ↗',
    openChat: '在右侧栏打开这个 ACP 会话的详情',
    openPanel: '在右侧栏打开 ACP 会话列表',
    pending: '派工完成后才能打开',
    gone: '这个会话的记录已删除',
    failed: '未派出',
  },
  en: {
    dispatchTo: 'Sent to',
    dispatching: 'Dispatching',
    workflow: 'Workflow',
    open: 'View ↗',
    openChat: 'Open this ACP chat in the right sidebar',
    openPanel: 'Open the ACP chats list in the right sidebar',
    pending: 'Available once the dispatch lands',
    gone: 'This chat’s record was deleted',
    failed: 'Not sent',
  },
} as const

export type ToolViewCopyKey = keyof typeof toolViewCopy.zh
export type ToolViewTranslate = (key: ToolViewCopyKey, params?: Readonly<Record<string, string | number>>) => string

/** Fixed workflow tool name (not under the chat tools' prefix). */
export const WORKFLOW_TOOL_NAME = 'acp_workflow'
/** Default chat tools prefix; its send key is registered before the host's real prefix is known. */
export const DEFAULT_TOOL_PREFIX = 'acp_chat_'
/** A chat list read stays current this long; a card mounting later reads again. */
export const PRESENCE_TTL_MS = 30_000
/** A chat missing from a list read this soon after its dispatch may still be setting up: not yet "gone". */
export const PRESENCE_GRACE_MS = 120_000

type Disposer = () => void

/** What a card knows about chats, from the last `acpResume/list` read. */
export interface PresenceSnapshot {
  /** Known chats and their display label, from the last successful read; absent before one. */
  readonly chats?: ReadonlyMap<string, string | undefined>
  /** Epoch ms of the last successful read. */
  readonly fetchedAt?: number
}

function chatsMapEqual(
  a: ReadonlyMap<string, string | undefined> | undefined,
  b: ReadonlyMap<string, string | undefined>,
): boolean {
  if (a === b) return true
  if (a === undefined || a.size !== b.size) return false
  for (const [id, label] of b) {
    if (!a.has(id) || a.get(id) !== label) return false
  }
  return true
}

/**
 * One shared, unpolled chat list for every card. {@link ensure} reads again
 * only when the last attempt is older than {@link PRESENCE_TTL_MS} and none is
 * in flight; attempt throttle state (`triedAt`) stays internal so failed reads
 * never mutate the snapshot or notify subscribers (D78).
 */
export class ChatPresence {
  private snapshot: PresenceSnapshot = {}
  private readonly listeners = new Set<() => void>()
  private pending = false
  private triedAt: number | undefined

  constructor(private readonly rpc: PanelRpc, private readonly now: () => number = Date.now) {}

  readonly getSnapshot = (): PresenceSnapshot => this.snapshot

  readonly subscribe = (listener: () => void): Disposer => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  ensure(): void {
    if (this.pending) return
    if (this.triedAt !== undefined && this.now() - this.triedAt < PRESENCE_TTL_MS) return
    this.pending = true
    const attemptAt = this.now()
    void this.read().then((chats) => {
      this.triedAt = attemptAt
      if (chats === undefined) return
      const nextChats = chatsMapEqual(this.snapshot.chats, chats) ? this.snapshot.chats! : chats
      this.snapshot = { chats: nextChats, fetchedAt: attemptAt }
      for (const listener of [...this.listeners]) listener()
    }).finally(() => {
      this.pending = false
    })
  }

  private async read(): Promise<ReadonlyMap<string, string | undefined> | undefined> {
    try {
      const result = await this.rpc.call('/api', 'acpResume/list', { args: {} })
      if (!result.ok || !Array.isArray(result.value)) return undefined
      const chats = new Map<string, string | undefined>()
      for (const row of result.value as unknown[]) {
        if (typeof row !== 'object' || row === null) continue
        const chatId: unknown = Reflect.get(row, 'chatId')
        const label: unknown = Reflect.get(row, 'label')
        if (typeof chatId === 'string') chats.set(chatId, typeof label === 'string' && label !== '' ? label : undefined)
      }
      return chats
    } catch {
      return undefined
    }
  }
}

/**
 * Whether a card's chat can be opened: `present` in the last read, `gone`
 * when a read well after the dispatch did not list it, `unknown` otherwise
 * (no read yet, the read failed, or the chat may still be setting up).
 */
export function chatPresence(snapshot: PresenceSnapshot, chatId: string, dispatchedAt: number | undefined): 'present' | 'gone' | 'unknown' {
  if (snapshot.chats === undefined || snapshot.fetchedAt === undefined) return 'unknown'
  if (snapshot.chats.has(chatId)) return 'present'
  if (dispatchedAt === undefined || snapshot.fetchedAt - dispatchedAt < PRESENCE_GRACE_MS) return 'unknown'
  return 'gone'
}

/** What the registration injects into every card. */
export interface ToolViewInjected {
  readonly presence: ChatPresence
  readonly openChat: (chatId: string) => void
  readonly openPanel: () => void
}

/** The slot's owner props this view reads (structural subset of the official `ToolCallViewProps`). */
interface ToolViewCall {
  readonly toolName: string
  readonly phase: 'preparing' | 'start' | 'result'
  readonly block: {
    readonly time?: number
    readonly argsRaw?: string
    readonly call?: { readonly argsRaw: string } | null
    readonly meta?: unknown
    readonly isError?: boolean
    readonly content?: readonly unknown[]
  }
}

export type ToolViewProps = ToolViewCall & ToolViewInjected & { readonly t: ToolViewTranslate }

/** Shared DSH secondary tier typography matching `DisclosureRow.title` and `ToolRow.summary` (1.3.1). */
const ROW_FONT = 'var(--dsh-content-font-size-secondary, 13px)'
const ROW_LINE = 'calc(24px + var(--dsh-content-font-delta, 0px))'

const styles = {
  // Bounded target segment (role / label / workflow template): slightly stronger than summary, never crowds out the task line.
  target: {
    flex: '0 1 auto',
    maxWidth: 160,
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    marginLeft: 6,
    fontSize: ROW_FONT,
    lineHeight: ROW_LINE,
    color: 'var(--dsw-alias-label-secondary)',
  },
  // Official DSH 2x2 dot separator (matches ToolRow.module.css `.sep`).
  sep: {
    flex: 'none',
    width: 2,
    height: 2,
    borderRadius: 1,
    margin: '0 8px',
    background: 'var(--dsw-alias-label-caption)',
  },
  summary: {
    flex: '1 1 auto',
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontSize: ROW_FONT,
    lineHeight: ROW_LINE,
    color: 'var(--dsw-alias-label-tertiary)',
  },
  summaryAlone: {
    flex: '1 1 auto',
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    marginLeft: 8,
    fontSize: ROW_FONT,
    lineHeight: ROW_LINE,
    color: 'var(--dsw-alias-label-tertiary)',
  },
  failed: {
    flex: 'none',
    marginLeft: 8,
    fontSize: ROW_FONT,
    lineHeight: ROW_LINE,
    color: 'var(--dsw-alias-state-error-primary)',
  },
  // A text action on the same 24px secondary tier axis as the rest of the row.
  open: {
    flex: 'none',
    border: 'none',
    padding: '0 2px',
    background: 'transparent',
    color: 'var(--dsw-alias-link)',
    font: 'inherit',
    fontSize: ROW_FONT,
    lineHeight: ROW_LINE,
    cursor: 'pointer',
  },
  openDisabled: { color: 'var(--dsw-alias-label-quaternary, var(--dsw-alias-label-tertiary))', cursor: 'default' },
} satisfies Record<string, CSSProperties>

/**
 * One icon element per kind for every card (`DisclosureRow` compares `icon` by
 * reference), built on first use: reading the icons at module load would
 * break hosts and test doubles of the primitives that lack them until a card renders.
 */
let icons: { readonly send: ReactNode; readonly workflow: ReactNode } | undefined
const cardIcons = (): { readonly send: ReactNode; readonly workflow: ReactNode } =>
  icons ??= { send: <IconSendOutlineRegular size={14} />, workflow: <IconBranchOutlineRegular size={14} /> }
/* v8 ignore next -- a non-expandable row never toggles */
const noop = (): void => undefined
const noopSubscribe = (): Disposer => noop

/** A record field when it is a non-empty string. */
function stringField(source: unknown, key: string): string | undefined {
  const value: unknown = typeof source === 'object' && source !== null ? Reflect.get(source, key) : undefined
  return typeof value === 'string' && value !== '' ? value : undefined
}

/** Parse complete tool arguments JSON when present; preparing calls have none. */
function parseArgsRaw(raw: string | undefined): unknown {
  if (raw === undefined || raw === '') return undefined
  try { return JSON.parse(raw) as unknown } catch { return undefined }
}

/** First non-empty line of a text, trimmed. */
function firstLine(text: string | undefined): string {
  return text?.split('\n').map(line => line.trim()).find(line => line !== '') ?? ''
}

/** A short form of a chat id for a chat without a label. */
function shortChat(chatId: string): string {
  return chatId.replace(/^chat-/, '').slice(0, 8)
}

/** A workflow's first param as `name: value`, for its summary. */
function firstParam(args: unknown): string {
  const params: unknown = typeof args === 'object' && args !== null ? Reflect.get(args, 'params') : undefined
  if (typeof params !== 'object' || params === null) return ''
  const [entry] = Object.entries(params)
  return entry === undefined ? '' : `${entry[0]}: ${String(entry[1])}`
}

/**
 * One dispatch card. Pure props plus one store read; `memo` keeps a long
 * conversation from re-rendering every card when the list read lands, except
 * where its own verdict changes (the row props stay referentially stable).
 */
export const AcpToolView = memo(function AcpToolView(props: ToolViewProps): ReactNode {
  const { toolName, phase, block, presence, openChat, openPanel, t } = props
  const workflow = toolName === WORKFLOW_TOOL_NAME
  const rawArgs = phase === 'result' ? block.call?.argsRaw : phase === 'start' ? block.argsRaw : undefined
  const args = useMemo(() => parseArgsRaw(rawArgs), [rawArgs])
  const meta = phase === 'result' ? block.meta : undefined
  const failed = phase === 'result' && block.isError === true
  const chatId = workflow ? undefined : stringField(meta, 'chatId') ?? stringField(args, 'chatId')
  const role = stringField(meta, 'role') ?? stringField(args, 'role')
  const instance = workflow || role === undefined ? undefined : (stringField(meta, 'instance') ?? stringField(args, 'instance'))
  const team = stringField(meta, 'team')
  const dispatchedAt = phase === 'result' ? block.time : undefined
  // Select only this card's (verdict, label) primitive key so 30s presence refreshes
  // never re-render unrelated cards in a long conversation (D78).
  const presenceKey = useSyncExternalStore(
    chatId === undefined ? noopSubscribe : presence.subscribe,
    () => {
      if (chatId === undefined) return ''
      const snapshot = presence.getSnapshot()
      const verdict = chatPresence(snapshot, chatId, dispatchedAt)
      const label = snapshot.chats?.get(chatId)
      return `${verdict}\0${label ?? ''}`
    },
  )
  useEffect(() => { if (chatId !== undefined) presence.ensure() }, [presence, chatId])
  const sep = presenceKey.indexOf('\0')
  const verdict = sep === -1 ? undefined : presenceKey.slice(0, sep) as 'present' | 'gone' | 'unknown'
  const rawLabel = sep === -1 ? '' : presenceKey.slice(sep + 1)
  const label = rawLabel === '' ? undefined : rawLabel

  const target = workflow
    ? (stringField(meta, 'template') ?? stringField(args, 'template'))
    : role !== undefined
      ? (team === undefined ? role : `[${team}] ${role}`)
      : label ?? (chatId === undefined ? undefined : shortChat(chatId))
  const targetTitle = target !== undefined && instance !== undefined
    ? `${target} · ${instance}` // lint-allow: plain-text-dot (native HTML title tooltip)
    : target
  const title = workflow
    ? t('workflow')
    : target === undefined ? t('dispatching') : t('dispatchTo')
  const summary = workflow ? firstParam(args) : firstLine(stringField(args, 'message'))
  const disabled = !workflow && (chatId === undefined || verdict === 'gone')
  const hint = workflow ? t('openPanel') : chatId === undefined ? t('pending') : verdict === 'gone' ? t('gone') : t('openChat')

  const folded = useMemo(() => {
    const hasTarget = target !== undefined && target !== ''
    return (
      <>
        {hasTarget ? (
          <span style={styles.target} data-dispatch-target="" title={targetTitle}>
            {instance === undefined ? target : (
              <>
                <span data-dispatch-role="">{target}</span>
                <MetaDot style={META_DOT_COMPACT_STYLE} data-dispatch-instance-sep="" />
                <span data-dispatch-instance="">{instance}</span>
              </>
            )}
          </span>
        ) : null}
        {hasTarget && summary !== '' ? <span style={styles.sep} data-dispatch-sep="" aria-hidden="true" /> : null}
        {summary === '' ? null : (
          <span style={hasTarget ? styles.summary : styles.summaryAlone} data-dispatch-summary="" title={summary}>{summary}</span>
        )}
        {failed ? <span style={styles.failed} data-dispatch-failed="">{t('failed')}</span> : null}
      </>
    )
  }, [target, targetTitle, instance, summary, failed, t])
  const action = useMemo(() => (
    <button
      type="button"
      style={disabled ? { ...styles.open, ...styles.openDisabled } : styles.open}
      data-dispatch-open=""
      disabled={disabled}
      title={hint}
      aria-label={hint}
      onClick={(event) => {
        event.stopPropagation()
        if (workflow) openPanel()
        else if (chatId !== undefined) openChat(chatId)
      }}
    >
      {t('open')}
    </button>
  ), [disabled, hint, workflow, chatId, openChat, openPanel, t])

  return (
    <div data-acp-dispatch={workflow ? 'workflow' : 'send'} data-chat-id={chatId}>
      <DisclosureRow
        icon={workflow ? cardIcons().workflow : cardIcons().send}
        title={title}
        open={false}
        expandable={false}
        onToggle={noop}
        collapsedContent={folded}
        headerAccessory={action}
      />
    </div>
  )
})

/** The right-sidebar actions a card uses (structural twin of the official `ISidebarRight` subset). */
export interface SidebarRightOpen {
  openResource(address: string): void
  openTab(kind: string): void
}

/** The client scope this registration needs: slots and the right sidebar. */
export interface ToolViewScope {
  readonly slots: {
    inject(name: string, register: () => Disposer): Disposer
    register(options: object, component: unknown): Disposer
  }
  readonly sidebarRight: SidebarRightOpen
  effect(execute: () => Disposer, label?: string): unknown
}

/** The ACP chats panel's tab kind (opened by a workflow card). */
const PANEL_KIND = 'acp-resume.chats'

/**
 * Register the cards under the send tool's name and `acp_workflow`. The send
 * key starts as `acp_chat_send`; once `acpResumeInfo/features` names another
 * prefix (Config `toolPrefix`), that send key is added too, and the default
 * stays for transcripts written under it. One capability read per
 * connection, its own source so the panel's re-check-on-open is untouched.
 * @param scope - a client scope that injected `sidebarRight`.
 * @param rpc - connection RPC for the shared chat list and the capability read.
 * @param onReset - subscribes to `connection/reset`; returns its disposer.
 */
export function registerToolViews(scope: ToolViewScope, rpc: PanelRpc, onReset?: (listener: () => void) => Disposer): void {
  const presence = new ChatPresence(rpc)
  const injected: ToolViewInjected = {
    presence,
    openChat: (chatId) => { scope.sidebarRight.openResource(chatAddress(chatId)) },
    openPanel: () => { scope.sidebarRight.openTab(PANEL_KIND) },
  }
  const registrations = new Map<string, Disposer>()
  const register = (key: string): void => {
    if (registrations.has(key)) return
    registrations.set(key, scope.slots.inject('tool.call.toolview', () => scope.slots.register(
      { name: 'tool.call.toolview', key, locale: TOOL_VIEW_LOCALE, inject: () => injected },
      AcpToolView,
    )))
  }
  register(`${DEFAULT_TOOL_PREFIX}send`)
  register(WORKFLOW_TOOL_NAME)
  const features = new FeaturesSource(rpc)
  const follow = (): void => {
    const view = features.getSnapshot()
    if (view.status !== 'ready') return
    const start = view.features.startToolName
    if (start.endsWith('start')) register(`${start.slice(0, -'start'.length)}send`)
  }
  const unsubscribe = features.subscribe(follow)
  const unreset = onReset?.(() => { features.reset() })
  scope.effect(() => () => {
    unsubscribe()
    unreset?.()
    features.dispose()
    for (const dispose of registrations.values()) dispose()
    registrations.clear()
  }, 'dsh-acp-resume.tool-views')
}
