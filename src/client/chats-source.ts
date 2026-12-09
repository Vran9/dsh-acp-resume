/**
 * React-free data owner of the panel (apply world): calls the host Remote
 * methods over `connection.rpc` (PANEL-DESIGN §3.6.1 channel B) and publishes
 * one {@link ChatsSnapshot} source. Polling runs only while someone subscribes
 * (the panel is open): fetch on the first subscription, then every
 * {@link POLL_INTERVAL_MS}; the last unsubscription stops it. `close` and
 * `purge` refresh once they settle, success or not. A response older than the
 * latest started refresh is dropped.
 * @module dsh-acp-resume/client/chats-source
 */

import type { PanelTranslate } from './locales.ts'
import type { ChatsSnapshot, Observable, PanelChat, PanelPresetFallback, PanelTeamState, PanelUsage, StartChatOptions, StartChatResult } from './face.ts'
import { listSnapshotEqual, presetFallbackEqual, teamStateEqual } from './snapshot-equal.ts'

/** Fast poll period while the panel is open and recently changing (§2.4). */
export const POLL_INTERVAL_MS = 5000
/** Idle poll period after {@link QUIET_POLLS_BEFORE_BACKOFF} unchanged polls (D21 backoff). */
export const IDLE_POLL_INTERVAL_MS = 30_000
/** Unchanged polls in a row before the source backs off to the idle period. */
export const QUIET_POLLS_BEFORE_BACKOFF = 3

/** Connection RPC result as the carrier returns it. */
export type PanelRpcResult =
  | { readonly ok: true; readonly value?: unknown }
  | { readonly ok: false; readonly error: { readonly code: string; readonly message: string } }

/** The slice of the official `ClientConnectionRpc` the panel uses. */
export interface PanelRpc {
  call(channel: string, endpoint: string, payload: unknown, signal?: AbortSignal): Promise<PanelRpcResult>
}

/** Host method names under the `acpResume` namespace (wire `purge`, not `remove`; §3.6.0 #2). */
export type PanelMethod = 'list' | 'close' | 'purge' | 'turns' | 'turn' | 'usage' | 'workflows' | 'chatOptions' | 'setChatModel' | 'setChatEffort' | 'teamRoles' | 'teamState' | 'setTeam' | 'presetStatus' | 'restoreDispatcher' | 'send' | 'steer' | 'start'

/** The updated panel can only use owner-aware methods on a reloaded host. */
class HostReloadRequired extends Error {}

/** Typed RPC error from `acpResume/*` preserving the host error code for safe client mapping (D31/D85). */
export class PanelRemoteError extends Error {
  constructor(readonly code: string, message: string) {
    super(`${code}: ${message}`)
  }
}

export function panelActionError(error: unknown, t: PanelTranslate): string {
  return error instanceof HostReloadRequired ? t('restartForChatActions') : t('actionFailed', { message: message(error) })
}

/**
 * Map a sidebar send/steer failure to fixed safe user copy without echoing raw host errors (D31/D85).
 * Returns `showOpenOwner: true` when the user should return to the owning DSH conversation.
 */
export function panelChatActionError(
  error: unknown,
  t: PanelTranslate,
): { readonly message: string; readonly showOpenOwner?: true } {
  if (error instanceof HostReloadRequired) return { message: t('restartForChatActions') }
  if (error instanceof PanelRemoteError) {
    switch (error.code) {
      case 'acp-resume/owner-not-live': return { message: t('composerErrorOwnerNotLive'), showOpenOwner: true }
      case 'acp-resume/job-unavailable': return { message: t('composerErrorJobUnavailable'), showOpenOwner: true }
      case 'acp-resume/job-limit': return { message: t('composerErrorJobLimit') }
      case 'acp-resume/chat-busy': return { message: t('composerErrorChatBusy') }
      case 'acp-resume/steer-unsupported': return { message: t('composerSteerUnsupported') }
      case 'acp-resume/no-in-flight': return { message: t('composerErrorNoInFlight') }
    }
  }
  return { message: t('composerErrorGeneric') }
}

/**
 * Map a direct-chat start failure to fixed safe user copy without echoing raw host errors (D31/D89).
 */
export function panelStartActionError(error: unknown, t: PanelTranslate): string {
  if (error instanceof HostReloadRequired) return t('restartForChatActions')
  if (error instanceof PanelRemoteError) {
    switch (error.code) {
      case 'acp-resume/unknown-backend': return t('directChatErrorUnknownBackend')
      case 'acp-resume/login-required': return t('directChatErrorLoginRequired')
      case 'acp-resume/backend-unavailable': return t('directChatErrorUnavailable')
      case 'acp-resume/workspace-required': return t('directChatErrorWorkspaceRequired')
      case 'acp-resume/chat-busy': return t('directChatErrorBusy')
    }
  }
  return t('directChatErrorGeneric')
}

/**
 * Call one host panel method; carrier throws and `ok: false` both reject.
 * @param rpc - the Connection RPC caller.
 * @param method - host method under `acpResume`.
 * @param args - named wire arguments.
 * @returns the method's value.
 */
export async function callPanel(rpc: PanelRpc, method: PanelMethod, args: Readonly<Record<string, unknown>>): Promise<unknown> {
  const setting = method === 'chatOptions' || method === 'setChatModel' || method === 'setChatEffort'
  const directChat = method === 'send' || method === 'steer' || method === 'start'
  const owned = setting || method === 'send' || method === 'steer' || method === 'close' || method === 'purge'
  const sessionScoped = owned || method === 'start' || method === 'teamRoles' || method === 'teamState' || method === 'setTeam' || method === 'presetStatus' || method === 'restoreDispatcher'
  if (sessionScoped && (typeof args.sessionId !== 'string' || !args.sessionId.trim())) {
    throw new Error('current DSH sessionId is required')
  }
  const result = await rpc.call('/api', `acpResume/${method}`, { args })
  if (!result.ok) {
    const { code, message } = result.error
    if ((owned && code === 'gateway/arguments-invalid' && (message.includes('unexpected "sessionId"') || message.includes('unexpected "notifyOwner"')))
      || ((setting || directChat || method === 'setTeam' || method === 'restoreDispatcher') && code === 'gateway/invocation-unavailable')) throw new HostReloadRequired(message)
    throw new PanelRemoteError(code, message)
  }
  return result.value
}

function isPanelPresetFallback(value: unknown): value is PanelPresetFallback {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  return typeof Reflect.get(value, 'fallenBack') === 'boolean'
    && typeof Reflect.get(value, 'dispatcherAvailable') === 'boolean'
    && typeof Reflect.get(value, 'canSwitch') === 'boolean'
}

function isPanelTeamState(value: unknown): value is PanelTeamState {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const teams = Reflect.get(value, 'teams')
  const definedRoles = Reflect.get(value, 'definedRoles')
  return Array.isArray(teams) && Array.isArray(definedRoles)
    && definedRoles.every((item): item is string => typeof item === 'string')
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Observable panel data plus its commands.
 *
 * The snapshot reference is stable between content changes (D21/D49): a poll whose
 * payload equals the current snapshot keeps the existing object, so
 * `useSyncExternalStore` sees no change and the panel does not re-render. Only
 * a real change (or a status flip) publishes a new reference, and `fetchedAt`
 * then marks that change — it does not advance on unchanged polls. While a
 * prompt runs, the source keeps the fast poll cadence so settlement is picked up
 * promptly without emitting duplicate snapshots (`LiveElapsed` ticks locally).
 * Polling backs off to {@link IDLE_POLL_INTERVAL_MS} after
 * {@link QUIET_POLLS_BEFORE_BACKOFF} unchanged idle polls; a change or a
 * command resets it to fast.
 */
export class ChatsSource implements Observable<ChatsSnapshot> {
  private snapshot: ChatsSnapshot = { status: 'loading', chats: [] }
  private readonly listeners = new Set<() => void>()
  private timer: ReturnType<typeof setInterval> | undefined
  private latest = 0
  private disposed = false
  /** Unchanged polls in a row; drives the backoff to the idle period. */
  private quietPolls = 0
  /** The interval the current timer runs at, so a backoff only reschedules on change. */
  private currentInterval: number

  /**
   * @param rpc - Connection RPC caller.
   * @param now - clock for `fetchedAt`.
   * @param intervalMs - fast poll period while subscribed.
   * @param idleIntervalMs - idle poll period after a run of unchanged polls.
   */
  constructor(
    private readonly rpc: PanelRpc,
    private readonly now: () => number = Date.now,
    private readonly intervalMs: number = POLL_INTERVAL_MS,
    private readonly idleIntervalMs: number = IDLE_POLL_INTERVAL_MS,
  ) {
    this.currentInterval = intervalMs
  }

  /** Current snapshot; the same reference until the data changes. */
  readonly getSnapshot = (): ChatsSnapshot => this.snapshot

  /** Subscribe; the first subscriber starts polling and the last one stops it. */
  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    if (this.listeners.size === 1 && !this.disposed) {
      this.quietPolls = 0
      void this.refresh()
      this.arm(this.intervalMs)
    }
    return () => {
      if (!this.listeners.delete(listener) || this.listeners.size > 0) return
      this.stopPolling()
    }
  }

  /** Last usage answer (D28); kept across list refreshes. */
  private usage: readonly PanelUsage[] | undefined
  /** A usage request is in flight; another refresh does not start a second one. */
  private usagePending = false
  /** Active per-session subscribers so `teamRoles` refreshes on the same poll tick as `list` without extra timers (D47). */
  private readonly activeSessions = new Map<string, number>()
  /** Last defined workspace roles per session id; kept across list refreshes. */
  private readonly teamRoles = new Map<string, readonly string[]>()
  /** Last full multi-team state per session id (D57); absent on legacy hosts without `acpResume/teamState`. */
  private readonly teamStates = new Map<string, PanelTeamState>()
  /** Set once `acpResume/teamState` reports `gateway/invocation-unavailable`, avoiding repeated probes against an older host. */
  private teamStateLegacy = false
  /** Last startup-window Dispatcher fallback status per session id (D60). */
  private readonly presetFallbacks = new Map<string, PanelPresetFallback>()
  /** Set once `acpResume/presetStatus` reports `gateway/invocation-unavailable`. */
  private presetStatusLegacy = false
  /** Cached session-scoped observables sharing this source's single polling timer. */
  private readonly sessionViews = new Map<string, Observable<ChatsSnapshot>>()

  /**
   * Session-scoped view over this source (D47 2026-11-27; D57; D60). Piggybacks
   * `acpResume/teamState(sessionId)` and `acpResume/presetStatus(sessionId)`
   * onto the exact same refresh round and single timer as `acpResume/list`,
   * returning a stable snapshot reference until chats, usage, team state, or
   * preset fallback state changes.
   */
  forSession(sessionId: string | undefined): Observable<ChatsSnapshot> {
    if (sessionId === undefined || !sessionId.trim()) return this
    const existing = this.sessionViews.get(sessionId)
    if (existing !== undefined) return existing
    let cachedBase: ChatsSnapshot | undefined
    let cachedRoles: readonly string[] | undefined
    let cachedState: PanelTeamState | undefined
    let cachedFallback: PanelPresetFallback | undefined
    let cachedSnapshot: ChatsSnapshot | undefined
    const view: Observable<ChatsSnapshot> = {
      getSnapshot: () => {
        const base = this.snapshot
        const roles = this.teamRoles.get(sessionId)
        const state = this.teamStates.get(sessionId)
        const presetFallback = this.presetFallbacks.get(sessionId)
        if (cachedSnapshot !== undefined && base === cachedBase && roles === cachedRoles && state === cachedState && presetFallback === cachedFallback) {
          return cachedSnapshot
        }
        cachedBase = base
        cachedRoles = roles
        cachedState = state
        cachedFallback = presetFallback
        cachedSnapshot = roles === undefined && state === undefined && presetFallback === undefined
          ? base
          : {
            ...base,
            ...(roles === undefined ? {} : { teamRoles: roles }),
            ...(state === undefined ? {} : { teamState: state }),
            ...(presetFallback === undefined ? {} : { presetFallback }),
          }
        return cachedSnapshot
      },
      subscribe: (listener) => {
        const hadListeners = this.listeners.size > 0
        this.activeSessions.set(sessionId, (this.activeSessions.get(sessionId) ?? 0) + 1)
        const unsub = this.subscribe(listener)
        if (hadListeners && !this.disposed && !this.teamRoles.has(sessionId) && !this.teamStates.has(sessionId) && !this.presetFallbacks.has(sessionId)) {
          void this.refresh()
        }
        return () => {
          const count = (this.activeSessions.get(sessionId) ?? 0) - 1
          if (count <= 0) this.activeSessions.delete(sessionId)
          else this.activeSessions.set(sessionId, count)
          unsub()
        }
      },
    }
    this.sessionViews.set(sessionId, view)
    return view
  }

  /** Fetch one session's startup-window Dispatcher fallback status (D60); silent no-op on older hosts. */
  private async fetchSessionPresetStatus(sessionId: string): Promise<PanelPresetFallback | undefined> {
    if (this.presetStatusLegacy) return undefined
    try {
      const res = await callPanel(this.rpc, 'presetStatus', { sessionId })
      if (isPanelPresetFallback(res)) return res
    } catch (error: unknown) {
      if (message(error).includes('gateway/invocation-unavailable')) this.presetStatusLegacy = true
    }
    return undefined
  }

  /** Fetch one session's team state, silently falling back to legacy `teamRoles` on older hosts (D57). */
  private async fetchSessionTeam(sessionId: string): Promise<{ readonly roles?: readonly string[]; readonly state?: PanelTeamState }> {
    if (!this.teamStateLegacy) {
      try {
        const res = await callPanel(this.rpc, 'teamState', { sessionId })
        if (isPanelTeamState(res)) return { roles: res.definedRoles, state: res }
      } catch (error: unknown) {
        if (message(error).includes('gateway/invocation-unavailable')) this.teamStateLegacy = true
      }
    }
    try {
      const res = await callPanel(this.rpc, 'teamRoles', { sessionId })
      if (Array.isArray(res) && res.every((item): item is string => typeof item === 'string')) {
        return { roles: res }
      }
    } catch {
      // Optional on older hosts; keep the last known roles and never fail the list.
    }
    return {}
  }

  /** Fetch the list now and publish it, plus active sessions' team state, preset fallback status, and backend usage beside it. Never rejects; a list failure is published as `error`. */
  async refresh(): Promise<void> {
    if (this.disposed) return
    // Usage never holds up the rows: it is fetched on its own and merged when it lands.
    void this.refreshUsage()
    const id = ++this.latest
    const sessionIds = [...this.activeSessions.keys()]
    try {
      const [value, sessionResults] = await Promise.all([
        callPanel(this.rpc, 'list', {}),
        Promise.all(sessionIds.map(async (sessionId): Promise<[string, { readonly roles?: readonly string[]; readonly state?: PanelTeamState; readonly presetFallback?: PanelPresetFallback }]> => {
          const [team, presetFallback] = await Promise.all([
            this.fetchSessionTeam(sessionId),
            this.fetchSessionPresetStatus(sessionId),
          ])
          return [sessionId, { ...team, ...(presetFallback === undefined ? {} : { presetFallback }) }]
        })),
      ])
      if (!Array.isArray(value)) throw new Error('acpResume/list returned no list')
      if (this.stale(id)) return
      let sessionMetaChanged = false
      for (const [sessionId, result] of sessionResults) {
        if (result.roles !== undefined) {
          const prev = this.teamRoles.get(sessionId)
          if (prev === undefined || prev.length !== result.roles.length || !prev.every((name, i) => name === result.roles![i])) {
            this.teamRoles.set(sessionId, result.roles)
            sessionMetaChanged = true
          }
        }
        if (result.state !== undefined) {
          const prevState = this.teamStates.get(sessionId)
          if (!teamStateEqual(prevState, result.state)) {
            this.teamStates.set(sessionId, result.state)
            sessionMetaChanged = true
          }
        }
        if (result.presetFallback !== undefined) {
          const prevFallback = this.presetFallbacks.get(sessionId)
          if (!presetFallbackEqual(prevFallback, result.presetFallback)) {
            this.presetFallbacks.set(sessionId, result.presetFallback)
            sessionMetaChanged = true
          }
        }
      }
      const chats = [...value as PanelChat[]].sort((a, b) => b.lastActive - a.lastActive)
      this.publish({ status: 'ready', chats, fetchedAt: this.now(), ...this.usageField() }, sessionMetaChanged)
    } catch (error: unknown) {
      if (this.stale(id)) return
      const { chats, fetchedAt } = this.snapshot
      this.publish({ status: 'error', chats, error: message(error), ...(fetchedAt === undefined ? {} : { fetchedAt }), ...this.usageField() })
    }
  }

  /** Switch a fallen-back blank session back to ACP Dispatcher via DSH's `agentPresets.select` (D60). */
  async restoreDispatcher(sessionId: string | undefined): Promise<void> {
    const res = await callPanel(this.rpc, 'restoreDispatcher', { sessionId })
    if (sessionId !== undefined && isPanelPresetFallback(res)) {
      this.presetFallbacks.set(sessionId, res)
      for (const listener of [...this.listeners]) listener()
    }
    this.quietPolls = 0
    if (!this.disposed && this.listeners.size > 0 && this.currentInterval !== this.intervalMs) this.arm(this.intervalMs)
    void this.refresh()
  }

  /** Switch the viewing session's active team on the host and refresh (D57). */
  async setTeam(sessionId: string | undefined, teamId: string): Promise<void> {
    const res = await callPanel(this.rpc, 'setTeam', { sessionId, teamId })
    if (sessionId !== undefined && isPanelTeamState(res)) {
      this.teamStates.set(sessionId, res)
      this.teamRoles.set(sessionId, res.definedRoles)
      for (const listener of [...this.listeners]) listener()
    }
    this.quietPolls = 0
    if (!this.disposed && this.listeners.size > 0 && this.currentInterval !== this.intervalMs) this.arm(this.intervalMs)
    void this.refresh()
  }

  private usageField(): { readonly usage?: readonly PanelUsage[] } {
    return this.usage === undefined ? {} : { usage: this.usage }
  }

  /** Fetch backend usage (D28). A failure (e.g. an older host without the method) keeps the last answer. */
  private async refreshUsage(): Promise<void> {
    if (this.usagePending) return
    this.usagePending = true
    try {
      const value = await callPanel(this.rpc, 'usage', {})
      if (this.disposed || !Array.isArray(value)) return
      this.usage = value as PanelUsage[]
      // Merge into the current rows without counting as a poll (the list poll drives the backoff).
      const next: ChatsSnapshot = { ...this.snapshot, usage: this.usage }
      if (this.snapshot.status === 'loading' || listSnapshotEqual(this.snapshot, next)) return
      this.snapshot = next
      for (const listener of [...this.listeners]) listener()
    } catch { /* usage is optional: the rows stay as they are */ } finally {
      this.usagePending = false
    }
  }

  /** Release the chat's process (record kept), then refresh. */
  async close(chatId: string, sessionId: string | undefined): Promise<void> {
    await this.command('close', chatId, sessionId)
  }

  /** Release the chat and delete its record, then refresh. */
  /** Delete the record; with `remote` (D54) the remote session goes too and the result says whether it was deleted or already gone. */
  purge(chatId: string, sessionId: string | undefined, remote?: boolean): Promise<{ readonly remote?: 'deleted' | 'already-gone' }> {
    return this.command('purge', chatId, sessionId, remote)
  }

  /** Open a new direct ACP chat from the right sidebar without going through the main model (D89), then refresh. */
  async start(sessionId: string | undefined, options?: StartChatOptions): Promise<StartChatResult> {
    try {
      const payload: Record<string, unknown> = {
        sessionId,
        ...(options === undefined ? {} : { options }),
      }
      const result = await callPanel(this.rpc, 'start', payload)
      if (typeof result !== 'object' || result === null || typeof Reflect.get(result, 'chatId') !== 'string') {
        throw new Error('malformed start response')
      }
      return result as StartChatResult
    } finally {
      this.quietPolls = 0
      if (!this.disposed && this.listeners.size > 0 && this.currentInterval !== this.intervalMs) this.arm(this.intervalMs)
      void this.refresh()
    }
  }

  /** Send a new message to an idle/released chat directly from the sidebar (D85/D89), then refresh. */
  async send(
    chatId: string,
    message: string,
    sessionId: string | undefined,
    notifyOwner?: boolean,
  ): Promise<{ readonly jobId?: string; readonly direct?: true }> {
    try {
      const payload: Record<string, unknown> = {
        chatId,
        message,
        sessionId,
        ...(notifyOwner === undefined ? {} : { notifyOwner }),
      }
      const result = await callPanel(this.rpc, 'send', payload)
      if (typeof result === 'object' && result !== null) {
        if (typeof Reflect.get(result, 'jobId') === 'string') return result as { readonly jobId: string }
        if (Reflect.get(result, 'direct') === true) return { direct: true }
      }
      return notifyOwner === true ? { jobId: '' } : { direct: true }
    } finally {
      this.quietPolls = 0
      if (!this.disposed && this.listeners.size > 0 && this.currentInterval !== this.intervalMs) this.arm(this.intervalMs)
      void this.refresh()
    }
  }

  /** Queue a mid-turn steering instruction into a running turn from the sidebar (D85), then refresh. */
  async steer(chatId: string, message: string, sessionId: string | undefined): Promise<{ readonly queued: boolean; readonly messageId?: string }> {
    try {
      const result = await callPanel(this.rpc, 'steer', { chatId, message, sessionId })
      return typeof result === 'object' && result !== null && typeof Reflect.get(result, 'queued') === 'boolean'
        ? result as { readonly queued: boolean; readonly messageId?: string }
        : { queued: true }
    } finally {
      this.quietPolls = 0
      if (!this.disposed && this.listeners.size > 0 && this.currentInterval !== this.intervalMs) this.arm(this.intervalMs)
      void this.refresh()
    }
  }

  /** Stop polling and drop every later answer. */
  dispose(): void {
    this.disposed = true
    this.stopPolling()
    this.listeners.clear()
    this.activeSessions.clear()
    this.teamRoles.clear()
    this.teamStates.clear()
    this.presetFallbacks.clear()
    this.sessionViews.clear()
  }

  private async command(method: 'close' | 'purge', chatId: string, sessionId: string | undefined, remote?: boolean): Promise<{ readonly remote?: 'deleted' | 'already-gone' }> {
    try {
      const result = await callPanel(this.rpc, method, { chatId, sessionId, ...(remote === true ? { remote: true } : {}) })
      return method === 'purge' && typeof result === 'object' && result !== null ? result as { readonly remote?: 'deleted' | 'already-gone' } : {}
    } finally {
      // A command is a deliberate change: poll fast again regardless of backoff.
      this.quietPolls = 0
      if (!this.disposed && this.listeners.size > 0 && this.currentInterval !== this.intervalMs) this.arm(this.intervalMs)
      void this.refresh()
    }
  }

  private stale(id: number): boolean {
    return this.disposed || id !== this.latest
  }

  /**
   * Publish only when content changed (D21/D49). While a turn is in flight,
   * keep the fast poll cadence without publishing duplicate snapshots
   * (`LiveElapsed` ticks locally every second).
   */
  private publish(next: ChatsSnapshot, forceNotify = false): void {
    const hasInFlight = next.chats.some(chat => chat.inFlight !== undefined)
    if (!forceNotify && listSnapshotEqual(this.snapshot, next)) {
      if (hasInFlight) {
        this.quietPolls = 0
        if (this.listeners.size > 0 && this.currentInterval !== this.intervalMs) this.arm(this.intervalMs)
        return
      }
      this.quietPolls += 1
      if (this.listeners.size > 0 && this.quietPolls >= QUIET_POLLS_BEFORE_BACKOFF && this.currentInterval !== this.idleIntervalMs) {
        this.arm(this.idleIntervalMs)
      }
      return
    }
    this.quietPolls = 0
    if (this.listeners.size > 0 && this.currentInterval !== this.intervalMs) this.arm(this.intervalMs)
    this.snapshot = next
    for (const listener of [...this.listeners]) listener()
  }

  private arm(intervalMs: number): void {
    this.currentInterval = intervalMs
    clearInterval(this.timer)
    this.timer = setInterval(() => { void this.refresh() }, intervalMs)
  }

  private stopPolling(): void {
    clearInterval(this.timer)
    this.timer = undefined
    this.currentInterval = this.intervalMs
    this.quietPolls = 0
  }
}
