/**
 * React-free data owner of the panel's workflow block (D29): one per DSH
 * session, polling `acpResume/workflows(ownerSessionId)` only while someone
 * subscribes (fetch on the first subscription, then every
 * {@link POLL_INTERVAL_MS}; the last unsubscription stops it). Independent of
 * the chats source. The snapshot reference stays the same while the content
 * does not change (D21). A failed fetch keeps the last good data.
 * @module dsh-acp-resume/client/workflows-source
 */

import { callPanel, IDLE_POLL_INTERVAL_MS, POLL_INTERVAL_MS, QUIET_POLLS_BEFORE_BACKOFF, type PanelRpc } from './chats-source.ts'
import type { Observable, WorkflowsSnapshot } from './face.ts'

export class WorkflowsSource implements Observable<WorkflowsSnapshot> {
  private snapshot: WorkflowsSnapshot = { status: 'loading', running: [], recent: [] }
  private readonly listeners = new Set<() => void>()
  private timer: ReturnType<typeof setInterval> | undefined
  private latest = 0
  private disposed = false
  private quietPolls = 0
  private currentInterval: number

  /**
   * @param rpc - Connection RPC caller.
   * @param ownerSessionId - the session whose workflows to show.
   * @param poll - false reads only recent history on open and manual refresh.
   * @param now - clock for `fetchedAt`.
   * @param intervalMs - fast poll period while subscribed.
   * @param idleIntervalMs - backed-off idle poll period after quiet polls (D21/D77).
   */
  constructor(
    private readonly rpc: PanelRpc,
    private readonly ownerSessionId: string,
    private readonly poll = true,
    private readonly now: () => number = Date.now,
    private readonly intervalMs: number = POLL_INTERVAL_MS,
    private readonly idleIntervalMs: number = IDLE_POLL_INTERVAL_MS,
  ) {
    this.currentInterval = intervalMs
  }

  readonly getSnapshot = (): WorkflowsSnapshot => this.snapshot

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    if (this.listeners.size === 1 && !this.disposed) {
      this.quietPolls = 0
      void this.refresh()
      if (this.poll) this.arm(this.intervalMs)
    }
    return () => {
      if (!this.listeners.delete(listener) || this.listeners.size > 0) return
      this.stopPolling()
    }
  }

  /** A manual panel refresh reads history only while this owner's block is mounted. */
  refreshIfSubscribed(): void {
    if (this.listeners.size) void this.refresh()
  }

  /** Fetch now; never rejects. A failure (e.g. an older host) keeps the last data. */
  async refresh(): Promise<void> {
    if (this.disposed) return
    const id = ++this.latest
    try {
      const value = await callPanel(this.rpc, 'workflows', { ownerSessionId: this.ownerSessionId }) as Partial<WorkflowsSnapshot> | null
      if (this.disposed || id !== this.latest) return
      if (value === null || !Array.isArray(value.running) || !Array.isArray(value.recent)) throw new Error('acpResume/workflows returned no workflows')
      const next: WorkflowsSnapshot = { status: 'ready', running: this.poll ? value.running : [], recent: value.recent, fetchedAt: this.now() }
      const { fetchedAt: _old, ...was } = this.snapshot
      const { fetchedAt: _new, ...is } = next
      // Unchanged content keeps the reference even while a run is active (`LiveElapsed` ticks locally; D49).
      // Idle unchanged polls back off to `idleIntervalMs` after `QUIET_POLLS_BEFORE_BACKOFF` ticks (D21/D77).
      if (JSON.stringify(was) === JSON.stringify(is)) {
        if (next.running.length > 0) {
          this.quietPolls = 0
          if (this.poll && this.listeners.size > 0 && this.currentInterval !== this.intervalMs) this.arm(this.intervalMs)
          return
        }
        this.quietPolls += 1
        if (this.poll && this.listeners.size > 0 && this.quietPolls >= QUIET_POLLS_BEFORE_BACKOFF && this.currentInterval !== this.idleIntervalMs) {
          this.arm(this.idleIntervalMs)
        }
        return
      }
      this.quietPolls = 0
      if (this.poll && this.listeners.size > 0 && this.currentInterval !== this.intervalMs) this.arm(this.intervalMs)
      this.publish(next)
    } catch {
      if (this.disposed || id !== this.latest || this.snapshot.status !== 'loading') return
      this.publish({ status: 'error', running: [], recent: [] })
    }
  }

  dispose(): void {
    this.disposed = true
    this.stopPolling()
    this.listeners.clear()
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

  private publish(next: WorkflowsSnapshot): void {
    this.snapshot = next
    for (const listener of [...this.listeners]) listener()
  }
}
