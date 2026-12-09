/**
 * Profile-wide backend readiness for the sidebar. Polls only the cached Host
 * snapshot while subscribed; only `check()` calls the explicit probe RPC.
 * @module dsh-acp-resume/client/backend-status-source
 */

import type { BackendStatusSnapshot } from '../backend-status.ts'
import { IDLE_POLL_INTERVAL_MS, POLL_INTERVAL_MS, QUIET_POLLS_BEFORE_BACKOFF, type PanelRpc } from './chats-source.ts'
import type { BackendStatusSourceFace, BackendStatusView } from './face.ts'

function isSnapshot(value: unknown): value is BackendStatusSnapshot {
  if (typeof value !== 'object' || value === null) return false
  const snapshot = value as Partial<BackendStatusSnapshot>
  return typeof snapshot.checking === 'boolean' && typeof snapshot.dispatchEnabled === 'boolean'
    && (snapshot.defaultBackend === undefined || typeof snapshot.defaultBackend === 'string')
    && Array.isArray(snapshot.backends) && snapshot.backends.every(row => row !== null && typeof row === 'object'
      && typeof row.id === 'string' && typeof row.label === 'string' && typeof row.configured === 'boolean'
      && (row.automatic === undefined || row.automatic === true)
      && typeof row.compatibility === 'string' && typeof row.readiness === 'string'
      && (row.version === undefined || typeof row.version === 'string')
      && (row.range === undefined || typeof row.range === 'string')
      && (row.configuredModel === undefined || typeof row.configuredModel === 'string')
      && (row.configuredEffort === undefined || typeof row.configuredEffort === 'string')
      && (row.staticModel === undefined || typeof row.staticModel === 'string')
      && (row.staticEffort === undefined || typeof row.staticEffort === 'string')
      && (row.effortKind === undefined || row.effortKind === 'kiro' || row.effortKind === 'agy' || row.effortKind === 'codex')
      && (row.sessionReporting === undefined || row.sessionReporting === true)
      && (row.report === undefined || (row.report !== null && typeof row.report === 'object'
        && (row.report.source === 'probe' || (row.report.source === 'session' && typeof row.report.chatId === 'string'
          && Number.isFinite(row.report.at) && Math.abs(row.report.at) <= 8.64e15))
        && (row.report.model === undefined || typeof row.report.model === 'string')
        && (row.report.modelName === undefined || typeof row.report.modelName === 'string')
        && (row.report.effort === undefined || typeof row.report.effort === 'string')))
      && (row.reason === undefined || typeof row.reason === 'string'))
}

/** One observable per Client connection, shared across session-scoped sidebar mounts (D21/D77 idle backoff). */
export class BackendStatusSource implements BackendStatusSourceFace {
  private view: BackendStatusView = { status: 'loading', checking: false }
  private readonly listeners = new Set<() => void>()
  private timer: ReturnType<typeof setInterval> | undefined
  private activeRead: symbol | undefined
  private disposed = false
  private quietPolls = 0
  private currentInterval: number

  /** @param rpc - Connection RPC caller; `intervalMs` is the fast poll period; `idleIntervalMs` is the backed-off idle period. */
  constructor(
    private readonly rpc: PanelRpc,
    private readonly intervalMs: number = POLL_INTERVAL_MS,
    private readonly idleIntervalMs: number = IDLE_POLL_INTERVAL_MS,
  ) {
    this.currentInterval = intervalMs
  }

  readonly getSnapshot = (): BackendStatusView => this.view

  readonly subscribe = (listener: () => void): (() => void) => {
    if (this.disposed) return () => {}
    this.listeners.add(listener)
    if (this.listeners.size === 1 && this.timer === undefined) {
      this.quietPolls = 0
      void this.read()
      this.arm(this.intervalMs)
    }
    return () => {
      if (!this.listeners.delete(listener) || this.listeners.size > 0) return
      this.stopPolling()
    }
  }

  /** Run one explicit check. While pending, keep the last snapshot visible and skip snapshot polls. */
  async check(): Promise<void> {
    if (this.disposed || this.view.checking || this.view.data?.checking || this.view.status === 'unavailable') return
    // A read started before the check must not overwrite the check's newer answer.
    this.activeRead = undefined
    this.quietPolls = 0
    if (this.listeners.size > 0 && this.currentInterval !== this.intervalMs) this.arm(this.intervalMs)
    this.publish({ ...this.view, checking: true, checkFailed: false, checkCompleted: false })
    try {
      const result = await this.rpc.call('/api', 'acpResume/checkBackends', { args: {} })
      if (!result.ok || !isSnapshot(result.value)) throw new Error('Backend check failed')
      this.publish({ status: 'ready', data: result.value, checking: false, checkCompleted: true })
    } catch {
      this.publish({ ...this.view, checking: false, checkFailed: true })
    }
  }

  /** Stop polling and discard responses from the disposed connection. */
  dispose(): void {
    this.disposed = true
    this.stopPolling()
    this.listeners.clear()
  }

  private async read(): Promise<void> {
    if (this.disposed || this.activeRead !== undefined || this.view.checking) return
    const read = this.activeRead = Symbol()
    try {
      const result = await this.rpc.call('/api', 'acpResume/backends', { args: {} })
      if (this.activeRead !== read) return
      if (!result.ok) {
        // SRC mode reports an unmounted or missing Remote by this code.
        if (result.error.code === 'gateway/invocation-unavailable' && this.view.data === undefined) {
          this.publish({ status: 'unavailable', checking: false })
          return
        }
        throw new Error('Backend snapshot read failed')
      }
      if (!isSnapshot(result.value)) throw new Error('Backend snapshot was malformed')
      this.publish({ ...this.view, status: 'ready', data: result.value })
    } catch {
      if (this.activeRead === read) this.publish({ ...this.view, status: 'error' })
    } finally {
      if (this.activeRead === read) this.activeRead = undefined
    }
  }

  private arm(intervalMs: number): void {
    this.currentInterval = intervalMs
    clearInterval(this.timer)
    this.timer = setInterval(() => { void this.read() }, intervalMs)
  }

  private stopPolling(): void {
    clearInterval(this.timer)
    this.timer = undefined
    this.activeRead = undefined
    this.currentInterval = this.intervalMs
    this.quietPolls = 0
  }

  private publish(next: BackendStatusView): void {
    if (this.disposed) return
    const was = this.view
    const unchanged = was.status === next.status && was.checking === next.checking && was.checkFailed === next.checkFailed && was.checkCompleted === next.checkCompleted
      && JSON.stringify(was.data) === JSON.stringify(next.data)
    const busy = next.checking || next.data?.checking === true || next.status === 'loading'
    if (unchanged) {
      if (busy) {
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
    this.view = next
    for (const listener of [...this.listeners]) listener()
  }
}
