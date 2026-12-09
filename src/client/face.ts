/**
 * Browser-half contracts of the persistent-chat panel (D15): the wire DTO the
 * host `acpResume/list` method returns, the snapshot the apply world publishes,
 * and the injected face the panel component receives. Types only; the plugin
 * depends on no official Client package types, so the framework seats it uses
 * are restated here structurally (PANEL-DESIGN §3.6.2).
 * @module dsh-acp-resume/client/face
 */

import type { PanelFeatures } from '../panel-features.ts'
import type { BackendStatusSnapshot } from '../backend-status.ts'
import type { FailureKind } from '../failure-class.ts'
import type { LatestTurnSummary } from '../team-view.ts'
import type { LoggedBlock } from '../turn-log.ts'
import type { BlocksOmitted, TurnPlan, TurnUsage } from '../turn-events.ts'

/**
 * One chat as `acpResume/list` returns it. Mirrors the host `PooledChatInfo`
 * (src/pool.ts); restated because the browser half must not reach the node half.
 */
export interface PanelChat {
  readonly connectionId?: string
  readonly currentModel?: string
  readonly currentEffort?: string
  readonly chatId: string
  readonly remoteSessionId: string
  readonly cwd: string
  readonly label?: string
  /** First completed turn's message, at most 40 characters. */
  readonly title?: string
  /** Completed turns; absent in registries written before turn counting. */
  readonly turnCount?: number
  /** A live process is attached. */
  readonly active: boolean
  /** Epoch milliseconds of the last settled turn. */
  readonly lastActive: number
  /** The DSH session that opened this chat (D20); absent for chats started before attribution. */
  readonly ownerSessionId?: string
  /** The prompt currently running, supplied from pool memory only. */
  readonly inFlight?: { readonly chatId: string; readonly message: string; readonly startedAt: number }
  /** Chat backend identity (`default` or a configured name); absent with an older host. */
  readonly backend?: string
  /** What the newest log entry asks the user to notice (`error` / `warning`); absent when nothing does or with an older host. */
  readonly attention?: 'error' | 'warning'
  /** The newest log entry is a plainly completed turn; absent otherwise or with an older host. */
  readonly lastCompleted?: true
  /** Backend label for display (default backend shows its command basename); absent with an older host. */
  readonly backendDisplay?: string
  /** Configured backend count; controls whether a badge is useful. */
  readonly backendCount?: number
  /** Bound role name in this chat's ownerSessionId roster (D27 / D47); absent for standalone chats or older hosts. */
  readonly role?: string
  /** Bound team id in this chat's ownerSessionId roster (D57); absent for standalone chats or older hosts. */
  readonly team?: string
  /** Bound instance id for parallel instances of the same role (D90); absent for the default instance or older hosts. */
  readonly instance?: string
  /** Latest settled turn summary projected from the cached turn log (D47); absent when no turn settled or with older hosts. */
  readonly latestTurn?: LatestTurnSummary
  /** The backend declared `session/delete` at its latest handshake (D54); absent means the remote-delete menu item stays hidden. */
  readonly remoteDelete?: 'supported'
  /** Mid-turn steering capability of the chat's backend (D51/D85); absent with older hosts. */
  readonly steer?: 'supported' | 'unsupported' | 'unknown'
  /** Opened directly by the user from the right sidebar without main-model dispatch (D89); memory-only projection. */
  readonly direct?: true
}

/** One backend's quota as the host reports it (D28; structural twin of the host `BackendUsage`). */
export interface PanelUsage {
  readonly backend: string
  readonly protocol: 'codex' | 'acp'
  readonly status: 'ok' | 'unsupported' | 'error'
  readonly plan?: string
  readonly usedPercent?: number
  readonly remainingPercent?: number
  readonly windowMins?: number
  readonly resetsAt?: number
  readonly fetchedAt: number
  readonly error?: string
}

/** One valid workspace team shown in the sidebar switcher (D57; structural twin of host `PanelTeamOption`). */
export interface PanelTeamOption {
  readonly id: string
  readonly label?: string
  readonly roleCount: number
  readonly provisionedCount: number
  readonly runningCount: number
}

/** Session-scoped workspace team state (D57; structural twin of host `SessionTeamState`). */
export interface PanelTeamState {
  readonly activeTeam?: string
  readonly teams: readonly PanelTeamOption[]
  readonly definedRoles: readonly string[]
  readonly errors?: readonly { readonly id: string; readonly error: string }[]
}

/** Startup-window Dispatcher fallback status for the viewing session (D60; structural twin of host `SessionPresetFallback`). */
export interface PanelPresetFallback {
  readonly fallenBack: boolean
  readonly recordedPreset?: string
  readonly actualPreset?: string
  readonly dispatcherAvailable: boolean
  readonly canSwitch: boolean
}

/** The panel's published view of the pool. */
export interface ChatsSnapshot {
  /** `loading` until the first answer; `error` keeps the last good rows. */
  readonly status: 'loading' | 'ready' | 'error'
  /** Rows ordered by `lastActive`, newest first. */
  readonly chats: readonly PanelChat[]
  /** Failure text of the latest refresh when `status` is `error`. */
  readonly error?: string
  /** Epoch milliseconds the rows were fetched at: the reference for relative times. */
  readonly fetchedAt?: number
  /** Backend quotas (D28), fetched apart from the rows; absent until the first answer or with an older host. */
  readonly usage?: readonly PanelUsage[]
  /** Defined workspace role names for the viewing session (D47 2026-11-27); absent until fetched or with an older host. */
  readonly teamRoles?: readonly string[]
  /** Full multi-team state for the viewing session (D57); absent until fetched or with an older host. */
  readonly teamState?: PanelTeamState
  /** Startup-window Dispatcher fallback state for the viewing session (D60); absent until fetched or with an older host. */
  readonly presetFallback?: PanelPresetFallback
}

/** Structural twin of the official `ObservableSnapshot`. */
export interface Observable<T> {
  getSnapshot(): T
  subscribe(listener: () => void): () => void
}

/** Host capability read result. Only a missing endpoint selects the legacy protocol. */
export type FeatureView =
  | { readonly status: 'loading' | 'legacy' }
  | { readonly status: 'error'; readonly message: string }
  | { readonly status: 'ready'; readonly features: PanelFeatures }

/** Shared by every sidebar body and title in the connection scope. */
export interface FeatureStore extends Observable<FeatureView> {
  refresh(): Promise<void>
}

/** Structural twin of the official `SnapshotSelectorHook` the renderer binds from a `hooks` source. */
export type SelectorHook<T> = <S>(selector: (snapshot: T) => S, equal?: (a: S, b: S) => boolean) => S

/** Structural slice of the framework's `useTabInfo()` the panel bodies use (the official type is not imported; PANEL-DESIGN §3.6.2). */
export type TabInfoHook = () => {
  readonly tab: {
    /** The address the tab was opened at; for a detail tab, `dsh-resource://acp-resume-chat/<chatId>`. */
    readonly signal?: AbortSignal
    readonly visible?: boolean
    readonly contentId: string
    readonly actions: {
      openResource(address: string, options?: { readonly replaceTab?: boolean }): void
      openTab?(kind: string, options?: { readonly replaceTab?: boolean }): void
      close(): void
    }
  }
}

/** A turn as `acpResume/turns` previews it. Mirrors the host `TurnSummary` (src/panel.ts). */
export interface TurnItem {
  readonly seq: number
  readonly kind: 'turn'
  readonly startedAt: number
  readonly at: number
  readonly message: string
  readonly output: string
  readonly messageMore: boolean
  readonly outputMore: boolean
  /** Non-empty line count of the full answer text in the turn log (D47); absent with older hosts. */
  readonly outputLines?: number
  readonly stopReason: string
  readonly freshSession: boolean
  readonly diagnostic?: string
  /** Host-classified failure reason for an `error` turn (D50); absent otherwise or with older hosts. */
  readonly failureKind?: FailureKind
  /** Structured blocks the full entry carries (D58); absent for older records, text-only turns, or older hosts. Load them with `loadEntry`. */
  readonly blockCount?: number
  /** The full entry also carries a plan, a usage report, or a cut-blocks flag (D58 review #6); load it with `loadEntry`. Absent with older hosts. */
  readonly hasMeta?: true
}

/** A reconnect event. Mirrors the host `EventSummary`. */
export interface EventItem {
  readonly seq: number
  readonly kind: 'event'
  readonly event: 'session-lost' | 'session-reset-after-errors' | 'reconnect-failed'
  readonly at: number
  readonly message?: string
  readonly error?: string
}

export interface RunningItem {
  readonly kind: 'running'
  readonly message: string
  readonly startedAt: number
}

/** One turn-log entry in full, as `acpResume/turn` returns it (subset the page reads). */
export type FullEntry =
  | {
    readonly seq: number; readonly kind: 'turn'; readonly message: string; readonly output: string; readonly diagnostic?: string; readonly failureKind?: FailureKind
    /** The turn's ordered blocks as logged (D58): binary content replaced by references. */
    readonly blocks?: readonly LoggedBlock[]
    readonly blocksTruncated?: true
    /** What the turn's bounds left out (D75): dropped blocks and tool calls kept without outputs; absent on older records. */
    readonly blocksOmitted?: BlocksOmitted
    /** The turn's final plan and the latest usage report (D58 Step 4); absent when the agent sent neither. */
    readonly plan?: TurnPlan
    readonly usage?: TurnUsage
  }
  | { readonly seq: number; readonly kind: 'event'; readonly message?: string; readonly error?: string }

/** The detail page's published view of one chat. */
export interface DetailSnapshot {
  /** `loading` until the first answer; `error` keeps the last good data; `gone` once the host reports the chat unknown. */
  readonly status: 'loading' | 'ready' | 'error' | 'gone'
  readonly chat?: PanelChat
  /** The newest retained entries, plus a running entry first when the host has one. */
  readonly entries: readonly (TurnItem | EventItem | RunningItem)[]
  /** Entries the host retains for this chat. */
  readonly total: number
  readonly error?: string
  readonly fetchedAt?: number
}

/** One chat's detail data source (apply world). */
export interface DetailSource extends Observable<DetailSnapshot> {
  refresh(): Promise<void>
  /** Show more history: raise the entry limit and refetch. */
  loadMore(): Promise<void>
  /** One entry in full; rejects with the failure text. */
  loadEntry(seq: number): Promise<FullEntry>
}

/** What the detail body's registration injects. */
export interface ChatDetailInjected {
  readonly followTurn?: import('./live-source.ts').FollowTurn
  readonly features: FeatureStore
  /** The data source for a chat; one per chatId, shared by the body and the chip title. */
  readonly sourceFor: (chatId: string) => DetailSource
  /** Per-chat model/effort selector actions (moved from list cards into detail header in 1.3.0). */
  readonly settings?: ChatSettingsActions
  /** The DSH session hosting this right-sidebar detail tab (D44/D85); undefined outside a session seat. */
  readonly currentSessionId?: string
  /** Send a new message to an idle/released chat (auto-reconnect; D94 defaults to quiet `notifyOwner: false`, explicit `true` mounts an `acp-user-chat` sync job). */
  readonly sendMessage?: (chatId: string, message: string, notifyOwner?: boolean) => Promise<{ readonly jobId?: string; readonly direct?: true }>
  /** Queue a mid-turn steering instruction into a running turn (D85). */
  readonly steerTurn?: (chatId: string, message: string) => Promise<{ readonly queued: boolean; readonly messageId?: string }>
  /** Jump to the owning DSH conversation via `uiWorkspace.openSession(sessionId)` (D85). */
  readonly openSession?: (sessionId: string) => void
  readonly close: (chatId: string) => Promise<void>
  readonly purge: (chatId: string, remote?: boolean) => Promise<{ readonly remote?: 'deleted' | 'already-gone' }>
}

/** What the slot registration injects (before the renderer binds `hooks`). */
/** One step of a workflow run (D29): its members, never their answers. */
export interface PanelWorkflowStep {
  readonly id: string
  readonly members: readonly { readonly role: string; readonly chatId?: string; readonly outcome?: 'completed' | 'failed' | 'cancelled' }[]
}

/** A workflow running in the host's pool instance. */
export interface PanelRunningWorkflow {
  readonly runId: string
  readonly template: string
  readonly startedAt: number
  readonly jobId?: string
  readonly currentStep?: string
  readonly status?: 'running' | 'suspended'
  readonly steps: readonly PanelWorkflowStep[]
}

/** A finished (or interrupted) workflow run. */
export interface PanelWorkflowRun {
  readonly runId: string
  readonly template: string
  readonly startedAt: number
  readonly endedAt?: number
  readonly status: 'completed' | 'failed' | 'aborted' | 'suspended' | 'interrupted'
  readonly error?: string
  readonly pendingAsk?: {
    readonly gateId: string
    readonly title: string
    readonly text: string
    readonly options: readonly string[]
    readonly recommend?: number
    readonly allowFreeText?: boolean
    readonly about?: string
    readonly key?: string
  }
  readonly steps: readonly PanelWorkflowStep[]
}

/** One session's workflows as the panel shows them (D29). */
export interface WorkflowsSnapshot {
  readonly status: 'loading' | 'ready' | 'error'
  readonly running: readonly PanelRunningWorkflow[]
  /** Newest first, at most five. */
  readonly recent: readonly PanelWorkflowRun[]
  /** Epoch ms of the fetch: the reference for relative and running times. */
  readonly fetchedAt?: number
}

/** Client state around the Host readiness snapshot; failed requests keep the last good data. */
export interface BackendStatusView {
  readonly status: 'loading' | 'ready' | 'error' | 'unavailable'
  readonly data?: BackendStatusSnapshot
  /** An explicit check requested by this Client is still in flight. */
  readonly checking: boolean
  readonly checkFailed?: boolean
  readonly checkCompleted?: boolean
}

/** Profile-wide readiness source and its explicit refresh action. */
export interface BackendStatusSourceFace extends Observable<BackendStatusView> {
  check(): Promise<void>
}

/** What the sidebar slot injects before the renderer binds `hooks`. */
export interface ChatSettingsActions {
  read(chatId: string): Promise<import('../chat-options.ts').ChatOptions>
  change(chatId: string, field: 'model' | 'effort', value: string): Promise<void>
}

/** Options passed when starting a direct ACP chat from the sidebar (D89). */
export interface StartChatOptions {
  readonly backend?: string
  readonly role?: string
}

/** Result returned by `acpResume/start` (D89). */
export interface StartChatResult {
  readonly chatId: string
  readonly backend: string
  readonly backendDisplay: string
  readonly role?: string
  readonly fallbackNotice?: string
}

export interface ChatsPanelInjected {
  readonly profileForms?: () => import('./ProfileSettings.tsx').ProfileForms | undefined
  /** Low-weight outbound link at the bottom of Backend status jumping to `openBundle('dsh-acp-resume')` (1.2.2; never a header gear). */
  readonly openSettingsLink?: () => void
  readonly settings?: ChatSettingsActions
  readonly features: FeatureStore
  readonly hooks: { readonly chats: Observable<ChatsSnapshot> }
  readonly backendStatus?: BackendStatusSourceFace
  /** The viewing session's workflow runs (D29); absent without a session on screen. */
  readonly workflowsFor?: (poll: boolean) => Observable<WorkflowsSnapshot>
  /** The DSH session viewing the panel (the seat's `inject` sessionId); `undefined` when none is on screen. */
  readonly currentSessionId: string | undefined
  /** Open a new direct ACP chat from the right sidebar without going through the main model (D89). */
  readonly startChat?: (options?: StartChatOptions) => Promise<StartChatResult>
  /** Fetch now; the result arrives through `chats`. */
  readonly refresh: () => void
  /** Release the chat's process (record kept); rejects with the failure text. */
  readonly close: (chatId: string) => Promise<void>
  /** Release and delete the record; rejects with the failure text. */
  readonly purge: (chatId: string, remote?: boolean) => Promise<{ readonly remote?: 'deleted' | 'already-gone' }>
  /** Switch the viewing session's active team (D57); rejects with the failure text. */
  readonly selectTeam?: (teamId: string) => Promise<void>
  /** Switch a fallen-back blank session back to ACP Dispatcher via DSH's `agentPresets.select` (D60). */
  readonly restoreDispatcher?: () => Promise<void>
}
