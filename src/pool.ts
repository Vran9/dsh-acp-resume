/**
 * Persistent ACP session pool: the asset behind the continuable chat tools.
 * Each pooled chat owns one remote agent session (spawned process kept alive
 * between turns), a durable registry entry (remote session id + cwd, so a
 * dead process reconnects through `session/load`), an idle timer that
 * releases the process while PRESERVING the registry, and single-flight
 * prompt semantics per chat. A `session/load` rejection that proves the saved
 * session missing (the error names it, or the agent lacks `loadSession`), or
 * three consecutive settled `error` turns in this pool instance, falls back
 * to a fresh remote session; any other reconnect failure fails the send and
 * leaves the saved remote session id untouched. The error count is volatile
 * pool state, never a registry field, and resets when the pool restarts.
 * A reconnect whose registry entry was recorded under a different
 * command/args fails without loading: the saved session belongs to another
 * agent. A turn that settles `aborted` or `error` releases its process.
 * Teardown (`close`, `disposeAll`) aborts open windows, each wait bounded by
 * one full dispose ladder (`disposeEofGraceMs + 2 × disposeGraceMs`), and
 * cancels in-flight turns (bounded by `disposeGraceMs`), so a hung
 * `session/load` cannot stall it and no process outlives the pool. A chat
 * stays live until its released process has exited: a send arriving while a
 * release is underway waits for it, so two processes never serve one chat.
 * Each `completed` turn bumps the entry's `turnCount` and, while the entry
 * has no title yet, records the turn's message (trimmed, first 40
 * characters) as its `title`; `aborted` and `error` turns record neither.
 * `steer` forwards a private `_session/steer` to the live connection while a
 * turn is in flight; `stopTurn` (D59) stops that turn through the same cancel
 * path as `close` and keeps the registry entry, reporting `stopped: false`
 * when nothing is in flight. The reconnect fingerprint ignores `--agent-engine` (D19).
 * `start` records the opening DSH session as `ownerSessionId` when given one
 * (D20): attribution metadata the panel filters on, never access control — the
 * registry stays profile-global and every method serves every chat.
 * Every settled turn and every reconnect event (`session-lost`,
 * `session-reset-after-errors`, `reconnect-failed`) is also appended to the chat's turn log (`turns/<chatId>.jsonl`
 * next to the registry, D18); the log is a mirror for the panel's detail page,
 * its write failures only warn, and `remove` deletes it with the record.
 * Optional send observers ({@link PoolSendHooks}) receive the turn's text
 * chunks as they stream and learn of a fresh-session fallback before the
 * prompt goes out.
 *
 * @module dsh-acp-resume/pool
 */

import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import type { BackendReport } from './backend-status.js'
import { LiveBuffer, type LiveSubscription } from './live-buffer.js'
import { TurnTimeline, type TurnEvent } from './turn-events.js'
import type { ChatOptions, SessionChoices } from './chat-options.js'
import type { AcpConnection, AcpSessionSpec, AcpSteerMode, AcpSteerQueue, AcpSteerResult, OpenAcpMode } from './connection.js'
import { AcpConnectionError, isLoadSessionMissing, openAcpAdmin, openAcpConnection } from './connection.js'
import { openCodexConnection } from './connection-codex.js'
import { assertUsableCwd } from '@deepseek-ai/dsh-subagent'
import { MAX_TIMER_DELAY_MS } from '@deepseek-ai/dsh-timeout'
import { buildChildArgs, stripVolatileFlags, type AgentEngineSetting, type ModelSelect } from './engine.js'
import type { FailureKind } from './failure-class.js'
import { commandKind, effortKindFor, resolveEffectiveBackendDefault, validateBackendDefaultEffort, type BackendDefault } from './settings-rules.js'
import { TurnLog, type LogEntry, type LogEntryInput } from './turn-log.js'
import type { PermissionRequestResolver } from './permission-request.js'
import type { DispatchRoute } from './backend-readiness.js'
import { Roster, entryTeam, toRosterTable, type RosterBinding, type RosterEntry, type RosterStore, type RosterTable } from './roster.js'
import { projectChatTeamView, type LatestTurnSummary } from './team-view.js'
import { DEFAULT_TEAM_ID, TeamConfigWarnDeduper, normalizeInstanceName, parseTeamConfig, readWorkspaceTeams, seedingWithTeam, TEAM_CONFIG_FILE, type NamedTeamConfig, type RoleBlueprint, type Template, type WorkspaceTeamsRead } from './team-config.js'
import { WorkflowLog, type WorkflowRunRecord, type WorkflowStepSummary } from './workflow-log.js'
import type { WorkflowObserver, WorkflowResult } from './workflow-engine.js'
import type { MemberOutcome } from './workflow-record.js'

/** A workflow running in this pool instance (D29), as the panel sees it; memory only. */
export interface RunningWorkflow {
  readonly runId: string
  readonly template: string
  readonly startedAt: number
  readonly jobId?: string
  /** The step whose sends are going out; absent before the first step starts. */
  readonly currentStep?: string
  readonly steps: readonly WorkflowStepSummary[]
}

/** One session's workflows for the panel: running (memory) and the newest finished ones (file). */
export interface SessionWorkflows {
  readonly running: readonly RunningWorkflow[]
  readonly recent: readonly WorkflowRunRecord[]
}

/** The pool's handle on one tracked run: its id, the observer to pass the engine, and how to close it. */
export interface WorkflowTracker {
  readonly runId: string
  readonly observer: WorkflowObserver
  /** Record the run's end (file) and drop it from the running set. Idempotent. */
  finish(result: WorkflowResult): void
}

interface TrackedRun {
  runId: string
  template: string
  startedAt: number
  jobId: string | undefined
  currentStep: string | undefined
  steps: { id: string; members: { role: string; chatId?: string; outcome?: MemberOutcome }[] }[]
}

function summarize(run: TrackedRun): WorkflowStepSummary[] {
  return run.steps.map(step => ({ id: step.id, members: step.members.map(m => ({ ...m })) }))
}

/** One pooled chat as reportable state (registry projection + liveness). */
export interface PooledChatInfo {
  readonly chatId: string
  readonly remoteSessionId: string
  readonly cwd: string
  /** Caller-chosen display label, when one was given at start. */
  readonly label?: string
  /** Agent-reported session title (memory-only, D58 Step 4), else first completed turn's message (trimmed, 40 chars); absent until one exists. */
  readonly title?: string
  /** Completed turns so far; absent until the first one (registries written before turn counting omit it). */
  readonly turnCount?: number
  /** A live process is attached (false once idle-released or after a restart). */
  readonly active: boolean
  readonly lastActive: number
  /** Session id of the DSH chat that opened this chat (D20); absent for chats started before attribution, or without a calling session. */
  readonly ownerSessionId?: string
  /** Backend that owns this chat, as a name `start` accepts back; old records read as `default`. */
  readonly backend: string
  /** Display name for UI: the default backend shows its command basename (e.g. `kiro-cli`), named backends their name. Never pass it back to `start`. */
  readonly backendDisplay: string
  /** Number of configured backends, for optional panel badges. */
  readonly backendCount: number
  /** Live backend-reported setting, omitted once the process is released. */
  readonly currentModel?: string
  readonly currentEffort?: string
  /** Lets the panel discard an open selector when the live connection changes. */
  readonly connectionId?: string
  /** Current prompt state, kept only in pool memory and omitted after settlement (D15). */
  readonly inFlight?: InFlightTurn
  /** What the newest turn-log entry asks the user to notice; absent when it settled normally or the log is empty. */
  readonly attention?: ChatAttention
  /** The newest turn-log entry is a turn that settled `completed` on its saved session; absent otherwise. */
  readonly lastCompleted?: true
  /** Bound role name in this chat's ownerSessionId roster (D27 / D47); memory-only projection, never written to the session row. */
  readonly role?: string
  /** Bound team id in this chat's ownerSessionId roster (D57); memory-only projection, never written to the session row. */
  readonly team?: string
  /** Bound instance name in this chat's ownerSessionId roster (D90); memory-only projection, never written to the session row. */
  readonly instance?: string
  /** Latest settled turn summary from the cached turn log (D47); memory-only projection, zero extra disk IO. */
  readonly latestTurn?: LatestTurnSummary
  /**
   * Set only on the result of the `start` that created the chat, when the
   * configured default's executable was not found and this chat was routed to
   * another backend (D31): the fixed notice to show. Never persisted.
   */
  readonly fallbackNotice?: string
  /** Known mid-turn steer capability derived from connection config / memory cache, never persisted (D51). */
  readonly steer: SteerSupport
  /** Present only when the backend declared `session/delete` (D54); absent means the menu item stays hidden. */
  readonly remoteDelete?: 'supported'
  /** Opened directly by the user from the right sidebar without main-model dispatch (D89); persisted in the registry entry since D93. */
  readonly direct?: true
}

/** Mid-turn steer availability reported by list tools (D51). */
export type SteerSupport = 'supported' | 'unsupported' | 'unknown'

/**
 * Panel attention derived from the chat's newest turn-log entry: `error` for a
 * turn that settled `error` or a send that failed to reconnect, `warning` for a
 * turn answered by a fresh session (or a fresh-session event awaiting its turn).
 */
export type ChatAttention = 'error' | 'warning'

/** Attention of the newest log entry, if any (see {@link ChatAttention}). */
export function attentionOf(entry: LogEntry | undefined): ChatAttention | undefined {
  if (entry === undefined) return undefined
  if (entry.kind === 'turn') {
    if (entry.stopReason === 'error') {
      return entry.failureKind === 'quota' || entry.failureKind === 'upstream-unavailable' ? 'warning' : 'error'
    }
    return entry.freshSession ? 'warning' : undefined
  }
  return entry.event === 'reconnect-failed' ? 'error' : 'warning'
}

/** Reason the current send replaced its saved remote session. */
export type FreshSessionReason = 'load-rejected' | 'repeated-errors'

/** Number of consecutive settled `error` turns before the next send starts a fresh remote session (D6). */
export const CONSECUTIVE_ERROR_FRESH_SESSION_THRESHOLD = 3
/** Stable identity of the legacy top-level backend (D24). */
export const DEFAULT_BACKEND = 'default'

/** Return the model-facing notice for a fresh-session fallback. */
export function freshSessionNotice(reason: FreshSessionReason): string {
  return reason === 'load-rejected'
    ? '[remote session lost, started fresh — prior context is gone; restate what matters and re-ask]'
    : '[remote session failed repeatedly, started fresh — prior context is gone; restate what matters and re-ask]'
}

/** Terminal result of one pooled send. */
export interface PoolSendResult {
  readonly chatId: string
  readonly remoteSessionId: string
  /** The turn's assistant text. */
  readonly output: string
  readonly stopReason: string
  /** True when the saved remote session was replaced and a FRESH one answered instead. */
  readonly freshSession: boolean
  /** Why `freshSession` is true; absent when this turn stayed on its saved session. */
  readonly freshSessionReason: FreshSessionReason | undefined
  readonly diagnostic: string | undefined
  /** Host-classified failure reason when `stopReason === 'error'` (D50); absent otherwise. */
  readonly failureKind?: FailureKind
  /** Structured turn timeline blocks, when the host recorded any (D58). */
  readonly blocks?: readonly unknown[]
  /** Plan and usage reported by the turn, when present. */
  readonly plan?: unknown
  readonly usage?: unknown
  /** Validated structured result from the final response `_meta`, for managed agents. */
  readonly structuredResult?: unknown
}

/**
 * Result of {@link AcpSessionPool.stopTurn} (D59): `stopped: true` when a turn (or the
 * reconnect window of an accepted send) was in flight and has been stopped; `stopped: false`
 * when there was nothing to stop.
 */
export type PoolStopResult = { readonly stopped: true; readonly stopReason: 'aborted' } | { readonly stopped: false }

/** Optional observers of one {@link AcpSessionPool.send}; a throwing observer is contained. */
export interface PoolSendHooks {
  /** Called once, before the message is sent, when a role was just provisioned on a fallback backend (D31); receives the fixed notice. */
  readonly onBackendFallback?: (notice: string) => void
  /** Called once, before the prompt is sent, when a FRESH remote session replaces the saved one. */
  readonly onFreshSession?: (reason: FreshSessionReason) => void
  /** Each assistant text chunk of this turn, in arrival order; their concatenation is `output`. */
  readonly onText?: (text: string) => void
  /** Resolves this turn's ACP permission request under `permission: ask`; absent fails closed. */
  readonly permissionResolver?: PermissionRequestResolver
  /** Per-turn ACP `_meta` (structured task envelope) forwarded to session/prompt. */
  readonly turnMeta?: Readonly<Record<string, unknown>>
  /**
   * Transient managed-agent `_meta` for this send only: used when the chat must
   * reconnect (session/load or a fresh session/new) before prompting. Never
   * persisted to the registry, since it carries a short-lived grant.
   */
  readonly requestMeta?: AcpSessionSpec['requestMeta']
}

/** Pool construction inputs: the spawn base plus durability knobs. */
export interface BackendSpec {
  readonly name: string
  readonly description: string
  readonly specBase: Omit<AcpSessionSpec, 'cwd'>
  /** Wire protocol of the child (D25). Absent means `acp`. */
  readonly protocol?: 'acp' | 'codex'
  /** Synthesized from installed CLI discovery, rather than authored by the user. */
  readonly automatic?: true
  /** Static launch metadata needed to overlay live `backendDefaults` without remounting (D48). */
  readonly rawArgs?: readonly string[]
  readonly agentEngine?: AgentEngineSetting
  readonly modelSelect?: ModelSelect
  readonly staticModel?: string
  readonly staticEffort?: string
  /** Version-gated steer transport resolver (D51: e.g. agy >= 1.5.0 -> `'prompt-handoff'`). */
  readonly steerModeFor?: (version: string | undefined) => AcpSteerMode | undefined
  /** Codex thread parameters; model may be resolved by the readiness probe. */
  readonly codex?: {
    readonly model?: string
    readonly sandbox?: string
    readonly approvalPolicy?: string
    readonly effort?: string
  }
}

export interface PoolOptions {
  /** Everything except `cwd` of the default backend's per-run spawn spec. */
  readonly specBase: Omit<AcpSessionSpec, 'cwd'>
  /** Named backends in addition to the default backend (D24). */
  readonly backends?: ReadonlyMap<string, BackendSpec>
  /** Registry file path; created (with parent dirs) on first change. */
  readonly registryPath: string
  /** Idle window (ms) after a settled turn before the process is released; positive, ≤ `MAX_TIMER_DELAY_MS`. */
  readonly idleTimeoutMs: number
  /** Live per-backend default model/effort overrides, read on each new session and reconnect (D48). */
  readonly backendDefaults?: () => Readonly<Record<string, BackendDefault>>
  /** Non-fatal pool conditions (e.g. a corrupt registry file set aside). */
  readonly onWarn?: (message: string) => void
  /** Optional lifecycle observer for direct and workflow sends. */
  readonly onEvent?: (event: PoolLifecycleEvent) => void
  /** `turn.heartbeat` interval while a prompt is in flight (default 30 s). */
  readonly heartbeatIntervalMs?: number
  /** Host admission for new chats, independent of existing chats' saved bindings. */
  readonly dispatch?: {
    select(backend?: string, signal?: AbortSignal): string | Promise<string>
    /** Like `select`, plus whether the configured default was replaced because its executable was not found. */
    route?(backend?: string, signal?: AbortSignal): DispatchRoute | Promise<DispatchRoute>
    executable?(backend: string): string | undefined
    model?(backend: string): string | undefined
    /** CLI version observed by startup detection, when available (D51). */
    version?(backend: string): string | undefined
    failure?(backend: string, reason: 'login-required'): void
  }
}

/** A direct turn event; workflow events are emitted by the tool layer. */
export interface PoolLifecycleEvent {
  readonly type: 'turn.started' | 'turn.heartbeat' | 'turn.finished'
  readonly chatId: string
  readonly ownerSessionId?: string
  readonly startedAt?: number
  readonly endedAt?: number
  readonly output?: string
  readonly stopReason?: string
  readonly diagnostic?: string
  readonly failureKind?: string
  readonly blocks?: readonly unknown[]
  readonly plan?: unknown
  readonly usage?: unknown
}

/** Short-lived builtin tool grants are never persisted to the registry. */
function hasToolBindingMeta(meta: AcpSessionSpec['requestMeta'] | undefined): boolean {
  return meta?.sessionNew?.tool_binding !== undefined || meta?.sessionLoad?.tool_binding !== undefined
}

interface RegistryEntry {
  chatId: string
  remoteSessionId: string
  cwd: string
  /** Optional; registries written before labels existed omit it. */
  label?: string
  /** Optional; set once by the first completed turn with non-empty message text. */
  title?: string
  /** Optional; completed turns only. Older registries omit it and count from 0. */
  turnCount?: number
  /** Optional (D20); the DSH session that opened the chat. Older registries omit it. */
  ownerSessionId?: string
  /** Missing only in version-1 records, which route to the default backend. */
  backend?: string
  /** Managed-agent ACP `_meta` bound to this chat (non-secret binding metadata + short-lived grant). */
  requestMeta?: AcpSessionSpec['requestMeta']
  /** Managed-agent structured result mode for this chat. */
  structuredResult?: boolean
  /**
   * Optional (D93): the user opened this chat directly from the right sidebar (D89).
   * Persisted so sidebar sends keep the no-owner-notification default across restarts
   * and pool reloads; older registries omit it and mean a dispatched chat.
   */
  direct?: true
  command: string
  args: readonly string[]
  lastActive: number
}

/** Optional inputs for {@link AcpSessionPool.start}. */
export interface PoolStartOptions {
  /** Display label persisted with the chat (trimmed; empty means none). */
  readonly label?: string
  /** The DSH session opening the chat, recorded for panel attribution (D20); empty/undefined means none. */
  readonly ownerSessionId?: string
  /** Backend selected at chat creation; omitted means the default backend. */
  readonly backend?: string
  /**
   * Use this id for the new chat instead of generating one (D63): a background
   * role send names the chat its dispatch card points to before provisioning
   * starts. Must look like `chat-<id>` and be unknown to the pool.
   */
  readonly chatId?: string
  /** Record the chat as opened directly from the sidebar (D89/D93), in the same registry write that creates it. */
  readonly direct?: true
  /** Chat grants are refreshed on every turn and never written to the registry. */
  readonly transientMeta?: boolean
  /** Managed-agent ACP `_meta` for session/new and session/load. */
  readonly requestMeta?: AcpSessionSpec['requestMeta']
  /** Require managed_agent_v1 capability and structured final results. */
  readonly structuredResult?: boolean
}

/** One prompt currently running on a pooled chat; a volatile panel projection, not a turn-log record. */
export interface InFlightTurn {
  readonly chatId: string
  readonly message: string
  readonly startedAt: number
}

/** An open window (`start` or reconnect) and the controller teardown aborts it with. */
interface OpenWindow {
  readonly promise: Promise<unknown>
  readonly controller: AbortController
}

interface RegistryFile {
  version: 1
  sessions: RegistryEntry[]
  /** D27 role rosters by owner session; absent in registries written before rosters. */
  rosters?: RosterTable
}

/** Who addresses a role and where its workspace team file is looked up from (D27). */
export interface RoleCallContext {
  /** The calling DSH session; rosters are per session. */
  readonly ownerSessionId: string
  /** The calling session's working directory: start of the `.agents/acp-team.yml` search. */
  readonly workspaceDir: string
}

/** Per-call options of a role send or start (D63 / D64 / D90). */
export interface RoleSendOptions {
  /** Id for the chat if this call provisions the role (D63); ignored when the role already has one. */
  readonly newChatId?: string
  /**
   * Absolute working directory for the role's chat if this call provisions it
   * (D64), instead of the blueprint's `cwd`. A role already bound to a chat
   * accepts the same directory (compared after `path.resolve`) and refuses
   * another one: the chat's cwd is fixed and moving it means a new session.
   */
  readonly cwd?: string
  /**
   * Optional instance name (D90) to open or address a separate parallel
   * instance of the same role (e.g. a second working directory). Omitted or
   * empty addresses the role's default instance.
   */
  readonly instance?: string
  /** Managed-agent ACP `_meta` for the session when this call provisions the role. */
  readonly requestMeta?: AcpSessionSpec['requestMeta']
  /** Require managed_agent_v1 capability and structured final results. */
  readonly structuredResult?: boolean
}

/** A send addressed by role: the pool result plus the role, optional instance, and whether this call provisioned it. */
export type RoleSendResult = PoolSendResult & {
  readonly role: string
  readonly instance?: string
  readonly provisioned: boolean
  /** Set when this call provisioned the role on a fallback backend (D31): the fixed notice. */
  readonly fallbackNotice?: string
}

/** A pooled chat's live state (absent while released). */
interface LiveChat {
  buffer?: LiveBuffer
  /** The in-flight turn's structured state (D58), folded from its events with or without viewers; logged at settlement. */
  timeline?: TurnTimeline
  jobText?: PoolSendHooks['onText']
  receiveText(text: string): void
  receiveEvent(event: TurnEvent): void
  readonly chatId: string
  conn: AcpConnection
  idleTimer: NodeJS.Timeout | undefined
  busy: boolean
  changing?: boolean
  /** The in-flight turn's promise; a release cancels it and waits (bounded) for it to settle. */
  busyPromise: Promise<unknown> | undefined
  /** The in-flight prompt's volatile panel projection; removed when this turn settles. */
  inFlight: InFlightTurn | undefined
  /** Set once a release started; concurrent closes share it. */
  closing: Promise<void> | undefined
}

/** Shared function: the job observer only; the panel reads the timeline, which the matching event already updated. */
function receiveText(this: LiveChat, text: string): void {
  try { this.jobText?.(text) } catch { /* A failing job observer cannot starve the panel. */ }
}

/** Shared function: fold the event into the turn's timeline; wake viewers only when one exists (D46). */
function receiveEvent(this: LiveChat, event: TurnEvent): void {
  const timeline = this.timeline
  if (timeline === undefined || !timeline.apply(event)) return
  try { this.buffer?.touch() } catch { /* A failing viewer cannot break the turn or the job observer. */ }
}

/** Maximum `title` length, in characters (code points, so a surrogate pair is never split). */
const TITLE_MAX_CHARS = 40

/**
 * The registry entry after a settled turn. Only `completed` turns count and
 * may set the title. An entry written before these fields existed (no
 * `turnCount`, no `title`) is the established case of "no completed turn
 * recorded yet": its first completed turn counts as 1 and writes the title.
 * A non-numeric `turnCount` (hand-edited file) is treated the same way.
 */
function settledEntry(entry: RegistryEntry, stopReason: string, message: string, now: number): RegistryEntry {
  if (stopReason !== 'completed') return { ...entry, lastActive: now }
  const prior = typeof entry.turnCount === 'number' && Number.isFinite(entry.turnCount) ? entry.turnCount : 0
  const next: RegistryEntry = { ...entry, turnCount: prior + 1, lastActive: now }
  if (typeof entry.title !== 'string' || entry.title === '') {
    const title = Array.from(message.trim()).slice(0, TITLE_MAX_CHARS).join('')
    if (title !== '') next.title = title
  }
  return next
}

function emptyRegistry(): RegistryFile {
  return { version: 1, sessions: [] }
}

function toError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value))
}

function blockText(blocks: readonly { type: string; text?: string }[]): string {
  return blocks.filter(b => b.type === 'text').map(b => b.text).join('')
}

function roleKey(role: string, ownerSessionId: string, team: string = DEFAULT_TEAM_ID, instance?: string): string {
  return `${ownerSessionId}\u0000${team}\u0000${role}\u0000${instance ?? ''}`
}

/** Internal: a refusal the caller chose (capability missing), reported with its own fixed text rather than a transport category. */
class RemoteDeleteRefused extends Error {}

/** Whole-of-life budget for the D54 admin connection: handshake, one list, one delete, teardown (D43 uses 5 s for ACP probes). */
const ADMIN_TIMEOUT_MS = 5_000

const BUSY_TURN_GUIDANCE = 'Retry after the current turn finishes. For a background job, wait_agent can wait for the completion notice or user input if available.'
/** Appended when the caller clearly meant to inject into the running turn rather than start a new one (D51). */
const IN_FLIGHT_STEER_HINT = 'To add an instruction to the running turn now, use the steer tool instead of send.'

function roleInFlight(role: string, forSend = false, instance?: string): Error {
  const who = instance === undefined ? `role ${role}` : `role ${role} (instance ${instance})`
  return new Error(`acp-resume: ${who} is still being set up or already has a prompt in flight. ${BUSY_TURN_GUIDANCE}${forSend ? ` ${IN_FLIGHT_STEER_HINT}` : ''}`)
}

/** Resolve once `promise` settles or `ms` elapses, whichever comes first. Never rejects. */
async function settleWithin(promise: Promise<unknown>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined
  const elapsed = new Promise<void>((resolve) => { timer = setTimeout(resolve, Math.ceil(ms)) })
  try {
    await Promise.race([promise.then(() => undefined, () => undefined), elapsed])
  } finally {
    clearTimeout(timer)
  }
}

/** The caller's signal joined with the pool-owned window controller. */
function windowSignal(controller: AbortController, signal: AbortSignal | undefined): AbortSignal {
  return signal === undefined ? controller.signal : AbortSignal.any([signal, controller.signal])
}

function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true
}

function sameArgs(a: readonly unknown[], b: readonly unknown[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index])
}

function isRegistryFile(value: unknown): value is RegistryFile {
  return typeof value === 'object' && value !== null
    && Reflect.get(value, 'version') === 1
    && Array.isArray(Reflect.get(value, 'sessions'))
}

/**
 * Durable, atomically-written chat registry. Single-writer (this pool).
 * A missing file is an empty registry. An unreadable, unparsable, or
 * mis-shaped file is renamed to `<path>.corrupt-<timestamp>` and the pool
 * continues with an empty registry, reporting through `onWarn`.
 */
class ChatRegistry implements RosterStore {
  private file: RegistryFile

  constructor(private readonly path: string, onWarn: ((message: string) => void) | undefined) {
    let raw: string
    try {
      raw = readFileSync(path, 'utf8')
    } catch (error: unknown) {
      if (Reflect.get(toError(error), 'code') === 'ENOENT') {
        this.file = emptyRegistry()
        return
      }
      this.file = this.setAside(`unreadable (${toError(error).message})`, onWarn)
      return
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch (error: unknown) {
      this.file = this.setAside(`not valid JSON (${toError(error).message})`, onWarn)
      return
    }
    this.file = isRegistryFile(parsed)
      ? parsed
      : this.setAside('not a version 1 registry with a sessions array', onWarn)
    const rosters = this.file.rosters
    if (rosters !== undefined && Object.keys(toRosterTable(rosters)).length !== Object.keys(rosters).length) {
      onWarn?.(`acp-resume: registry ${path} has a malformed rosters section; unreadable rosters are treated as empty`)
    }
  }

  readRosters(): unknown {
    return this.file.rosters
  }

  writeRosters(next: RosterTable): void {
    this.write({ ...this.file, rosters: next })
  }

  private setAside(reason: string, onWarn: ((message: string) => void) | undefined): RegistryFile {
    const target = `${this.path}.corrupt-${Date.now()}`
    try {
      renameSync(this.path, target)
      onWarn?.(`acp-resume: registry ${this.path} is ${reason}; moved to ${target}, starting with an empty registry`)
    } catch (error: unknown) {
      onWarn?.(`acp-resume: registry ${this.path} is ${reason} and could not be moved to ${target} (${toError(error).message}); starting with an empty registry, the next write replaces the file`)
    }
    return emptyRegistry()
  }

  all(): readonly RegistryEntry[] {
    return this.file.sessions
  }

  get(chatId: string): RegistryEntry | undefined {
    return this.file.sessions.find(s => s.chatId === chatId)
  }

  remove(chatId: string): void {
    this.write({ ...this.file, sessions: this.file.sessions.filter(s => s.chatId !== chatId) })
  }

  upsert(entry: RegistryEntry): void {
    const next = this.file.sessions.filter(s => s.chatId !== entry.chatId)
    next.push(entry)
    this.write({ ...this.file, sessions: next })
  }

  /** Disk first, then memory: a failed write throws and leaves both at the previous state. */
  private write(next: RegistryFile): void {
    mkdirSync(dirname(this.path), { recursive: true })
    const tmp = `${this.path}.tmp`
    writeFileSync(tmp, JSON.stringify(next, undefined, 2))
    renameSync(tmp, this.path)
    this.file = next
  }
}

/**
 * The persistent ACP chat pool. One instance per plugin; chats are addressed
 * by their parent-minted chatId and survive process release, pool
 * reconstruction, and host restarts through the registry file.
 */
export class AcpSessionPool {
  private readonly live = new Map<string, LiveChat>()
  /** Consecutive settled `error` turns by chat; volatile D6 recovery state, never persisted. */
  private readonly consecutiveErrorTurns = new Map<string, number>()
  /**
   * Open windows in progress (`start` and reconnects), keyed by chatId. Each
   * promise settles only after its connection is tracked or disposed. Teardown
   * aborts the window's controller (the startup race then disposes the child)
   * and waits at most one dispose ladder (see {@link windowGraceMs}); a window
   * that settles later with a connection sees its aborted controller and
   * discards it.
   */
  private readonly starting = new Map<string, OpenWindow>()
  private readonly backends: Map<string, BackendSpec>
  private readonly registry: ChatRegistry
  private readonly roster: Roster
  /** Role provisioning in progress, keyed by owner and role: the D27 single-flight claim. */
  private readonly provisioning = new Map<string, Promise<PooledChatInfo>>()
  private readonly turnLog: TurnLog
  /** D29 run log, one file per owner session. */
  private readonly workflowLog: WorkflowLog
  /** D29 runs in progress by owner session; memory only. */
  private readonly runningWorkflows = new Map<string, Map<string, TrackedRun>>()
  /** Per-backend latest reported SessionChoices cache for released chats; memory only (D48). */
  private readonly backendChoicesCache = new Map<string, SessionChoices>()
  /** Per-backend latest known steer transport for released chats; memory only, never persisted (D51). */
  private readonly backendSteerModeCache = new Map<string, AcpSteerMode>()
  /** Per-chat session-level overrides applied after config defaults on reconnect; memory only, never persisted (D44/D48). */
  private readonly reconnectOverrides = new Map<string, { readonly model?: string; readonly effort?: string }>()
  /** Session-scoped active team choice; memory only, never persisted (D57). */
  private readonly activeTeams = new Map<string, string>()
  /** Latest session title reported by `session_info_update` per chat; memory only, never persisted (D58 Step 4). */
  private readonly sessionTitles = new Map<string, string>()
  /** Deduplicates repeated team-config warnings per `(path, error)` across calls (D57). */
  private readonly teamWarnDeduper = new TeamConfigWarnDeduper()
  private disposed = false

  constructor(private readonly opts: PoolOptions) {
    const idle = opts.idleTimeoutMs
    if (!Number.isFinite(idle) || idle <= 0 || idle > MAX_TIMER_DELAY_MS) {
      throw new Error(`acp-resume: idleTimeoutMs must be a positive finite number no greater than ${MAX_TIMER_DELAY_MS}`)
    }
    this.backends = new Map([[DEFAULT_BACKEND, { name: DEFAULT_BACKEND, description: basename(opts.specBase.command), specBase: opts.specBase }], ...(opts.backends ?? new Map()).entries()])
    this.registry = new ChatRegistry(opts.registryPath, opts.onWarn)
    this.roster = new Roster(this.registry)
    this.turnLog = new TurnLog(join(dirname(opts.registryPath), 'turns'), opts.onWarn)
    this.workflowLog = new WorkflowLog(join(dirname(opts.registryPath), 'workflows'), opts.onWarn)
  }

  /** Register or replace a runtime-discovered backend (AD agent connection). */
  registerBackend(spec: BackendSpec): void {
    this.assertLive()
    this.backends.set(spec.name, spec)
  }

  /** Whether a backend name is currently known to the pool. */
  hasBackend(name: string): boolean {
    return this.backends.has(name)
  }

  /** Current backend specification by name (for panel/connection diagnostics). */
  getBackend(name: string): BackendSpec | undefined {
    return this.backends.get(name)
  }

  /** Registry rows (durable chats, live or released). */
  listChats(): readonly PooledChatInfo[] {
    return this.registry.all().map(e => {
      const backend = this.backendName(e)
      const title = this.titleFor(e.chatId, e)
      return this.withAttention(e.chatId, {
        chatId: e.chatId,
        remoteSessionId: e.remoteSessionId,
        cwd: e.cwd,
        ...(typeof e.label === 'string' && e.label !== '' ? { label: e.label } : {}),
        ...(title === undefined ? {} : { title }),
        ...(typeof e.turnCount === 'number' ? { turnCount: e.turnCount } : {}),
        ...(typeof e.ownerSessionId === 'string' && e.ownerSessionId !== '' ? { ownerSessionId: e.ownerSessionId } : {}),
        backend,
        backendDisplay: this.displayBackend(backend),
        backendCount: this.backends.size,
        ...(this.live.get(e.chatId)?.inFlight === undefined ? {} : { inFlight: this.live.get(e.chatId)?.inFlight }),
        ...this.rowSettings(e.chatId),
        active: this.live.has(e.chatId),
        lastActive: e.lastActive,
        steer: this.steerSupportFor(e.chatId, backend),
        ...(this.remoteDeleteFor(e.chatId, backend) === undefined ? {} : { remoteDelete: 'supported' as const }),
        ...(e.direct === true ? { direct: true as const } : {}),
      })
    })
  }

  /** Whether the user opened this chat directly from the sidebar (D89/D93); read from the registry, so it survives restarts. */
  isDirect(chatId: string): boolean {
    return this.registry.get(chatId)?.direct === true
  }

  /**
   * Persist that the user opened this chat directly from the sidebar (D93), for chats
   * created through a path that cannot pass {@link PoolStartOptions.direct} (a role
   * provisioned by `startForRole`). Idempotent; throws for an unknown chat or a failed write.
   */
  markDirect(chatId: string): void {
    this.assertLive()
    const entry = this.registry.get(chatId)
    if (entry === undefined) throw new Error(`acp-resume: unknown chat ${chatId}`)
    if (entry.direct === true) return
    this.registry.upsert({ ...entry, direct: true })
  }

  /** Memory-only session title projection (D58 Step 4): `session_info_update` title overrides first-turn `entry.title`; registry untouched. */
  private titleFor(chatId: string, entry: RegistryEntry): string | undefined {
    const chat = this.live.get(chatId)
    if (chat && !chat.closing && !chat.conn.processSettled) {
      const liveTitle = chat.conn.sessionTitle
      if (liveTitle === null) {
        this.sessionTitles.delete(chatId)
        return typeof entry.title === 'string' && entry.title !== '' ? entry.title : undefined
      }
      if (typeof liveTitle === 'string' && liveTitle !== '') {
        this.sessionTitles.set(chatId, liveTitle)
        return liveTitle
      }
    }
    const remembered = this.sessionTitles.get(chatId)
    if (remembered !== undefined && remembered !== '') return remembered
    return typeof entry.title === 'string' && entry.title !== '' ? entry.title : undefined
  }

  private resolveSteerMode(backend: BackendSpec | undefined): AcpSteerMode | undefined {
    if (backend === undefined) return undefined
    if (backend.specBase.steerMode !== undefined) return backend.specBase.steerMode
    return backend.steerModeFor?.(this.opts.dispatch?.version?.(backend.name))
  }

  /** Backends whose latest handshake declared `session/delete` (D54); memory only, refreshed by every live connection. */
  private readonly backendRemoteDelete = new Set<string>()

  /** Whether this chat's backend can delete its remote session: a live connection's word, else the last one remembered. */
  private remoteDeleteFor(chatId: string, backend: string): 'supported' | undefined {
    const chat = this.live.get(chatId)
    if (chat && !chat.closing && !chat.conn.processSettled) {
      if (chat.conn.remoteDelete === 'supported') this.backendRemoteDelete.add(backend)
      else this.backendRemoteDelete.delete(backend)
    }
    return this.backendRemoteDelete.has(backend) ? 'supported' : undefined
  }

  private steerSupportFor(chatId: string, backend: string): SteerSupport {
    const spec = this.backends.get(backend)
    const chat = this.live.get(chatId)
    const liveMode = chat && !chat.closing && !chat.conn.processSettled ? chat.conn.steerMode : undefined
    const mode = liveMode ?? this.resolveSteerMode(spec) ?? this.backendSteerModeCache.get(backend)
    if (mode === 'prompt-handoff' || mode === 'ext') return 'supported'
    if (mode === 'unsupported') return 'unsupported'
    return 'unknown'
  }

  private rowSettings(chatId: string) {
    const chat = this.live.get(chatId)
    if (!chat || chat.closing || chat.conn.processSettled) return {}
    const report = chat.conn.settingsReport
    return { connectionId: chat.conn.id, ...(report?.model && { currentModel: report.model }),
      ...(report?.effort && { currentEffort: report.effort }) }
  }

  /** Add attention, completion, and memory-only team projections (`role` / `team` / `latestTurn`); reuses the single cached turn-log read. */
  private withAttention(chatId: string, info: PooledChatInfo): PooledChatInfo {
    const entries = this.turnLog.read(chatId)
    const newest = entries.at(-1)
    const attention = attentionOf(newest)
    const team = projectChatTeamView(chatId, info.ownerSessionId, (id, owner) => this.roster.bindingOf(id, owner), entries)
    return {
      ...info,
      ...team,
      ...(attention !== undefined
        ? { attention }
        : newest?.kind === 'turn' && newest.stopReason === 'completed'
          ? { lastCompleted: true as const }
          : {}),
    }
  }

  /** One chat's registry projection, or undefined when the chatId is unknown. */
  chatInfo(chatId: string): PooledChatInfo | undefined {
    return this.listChats().find(chat => chat.chatId === chatId)
  }

  /** The chat's retained turn-log entries, oldest first (empty for an unknown chat or a chat with no log). */
  turnEntries(chatId: string): readonly LogEntry[] {
    return this.registry.get(chatId) === undefined ? [] : this.turnLog.read(chatId)
  }

  /** Does the chatId exist in the durable registry? */
  knows(chatId: string): boolean {
    return this.registry.get(chatId) !== undefined
  }

  /** Owner claimed by the creating DSH session, including for released chats. */
  chatOwner(chatId: string): string | undefined { return this.registry.get(chatId)?.ownerSessionId }

  /** Bind to this turn only. A viewer arriving late reads the turn's timeline as it stands. */
  subscribeLive(chatId: string): LiveSubscription {
    const chat = this.live.get(chatId)
    const timeline = chat?.timeline
    if (!chat?.inFlight || timeline === undefined) return { frames: (async function* () { yield { kind: 'settled' as const, seq: 0 } })(), close() {} }
    if (!chat.buffer) {
      const buffer: LiveBuffer = new LiveBuffer(timeline, () => {
        if (chat.buffer === buffer) chat.buffer = undefined
      })
      chat.buffer = buffer
    }
    return chat.buffer.subscribe()
  }

  /** Cache the latest choices observed for a chat's backend (memory only, D48). */
  private recordBackendChoices(chatId: string, choices: SessionChoices | undefined): void {
    if (!choices) return
    const entry = this.registry.get(chatId)
    if (!entry) return
    this.backendChoicesCache.set(this.backendName(entry), choices)
  }

  /** Find options for a backend: prefer another live connection on the same backend, else the in-memory cache (D48). */
  private choicesForBackend(backend: string): SessionChoices | undefined {
    let best: SessionChoices | undefined
    let bestAt = -1
    for (const live of this.live.values()) {
      if (live.closing || live.conn.processSettled || !live.conn.sessionChoices) continue
      const row = this.registry.get(live.chatId)
      if (!row || this.backendName(row) !== backend) continue
      const at = live.conn.settingsReport?.at ?? 0
      if (best === undefined || at >= bestAt) {
        best = live.conn.sessionChoices
        bestAt = at
      }
    }
    if (best !== undefined) {
      this.backendChoicesCache.set(backend, best)
      return best
    }
    return this.backendChoicesCache.get(backend)
  }

  /** Effective defaults for a backend: live `backendDefaults[id]` > static profile fields (D48). */
  private effectiveDefaultsFor(backend: BackendSpec): { readonly model?: string; readonly effort?: string } {
    return resolveEffectiveBackendDefault(
      this.opts.backendDefaults?.()[backend.name],
      backend.protocol === 'codex' ? backend.codex?.model : (backend.staticModel ?? backend.specBase.sessionModel),
      backend.protocol === 'codex' ? backend.codex?.effort : (backend.staticEffort ?? backend.specBase.sessionEffort),
    )
  }

  /** Snapshot of the connection report or released-chat catalog. Reading options never opens or wakes a chat. */
  chatOptions(chatId: string): ChatOptions {
    const entry = this.registry.get(chatId)
    if (!entry) throw new Error(`acp-resume: unknown chat ${chatId}`)
    const backend = this.backendName(entry)
    if (this.backends.get(backend)?.protocol === 'codex') {
      return { backend, supported: false, canChange: false, reason: 'codex session-level switch is not available yet' }
    }
    const chat = this.live.get(chatId)
    if (!chat || chat.closing || chat.conn.processSettled) {
      const choices = this.choicesForBackend(backend)
      if (!choices) return { backend, supported: true, canChange: true, choicesUnknown: true, reason: 'released' }
      const override = this.reconnectOverrides.get(chatId)
      const spec = this.backends.get(backend)
      const defaults = spec ? this.effectiveDefaultsFor(spec) : {}
      const modelCurrent = override?.model ?? defaults.model ?? choices.model?.current
      const effortCurrent = override?.effort ?? defaults.effort ?? (choices.effort && choices.effort !== 'not-offered' ? choices.effort.current : undefined)
      const projected: SessionChoices = {
        ...(choices.model ? { model: { ...choices.model, ...(modelCurrent === undefined ? {} : { current: modelCurrent }) } } : {}),
        ...(choices.effort === 'not-offered'
          ? { effort: 'not-offered' }
          : choices.effort
            ? { effort: { ...choices.effort, ...(effortCurrent === undefined ? {} : { current: effortCurrent }) } }
            : {}),
        ...(choices.effortId === undefined ? {} : { effortId: choices.effortId }),
      }
      return { ...projected, backend, supported: true, canChange: true, reason: 'released' }
    }
    this.recordBackendChoices(chatId, chat.conn.sessionChoices)
    const reason = (chat.busy || this.starting.has(chatId)) ? 'running' : chat.changing ? 'changing' : undefined
    return { ...chat.conn.sessionChoices, backend, supported: true, canChange: !reason, ...(reason && { reason }) }
  }

  setChatModel(chatId: string, value: string): Promise<void> { return this.changeSelection(chatId, 'model', value) }
  setChatEffort(chatId: string, value: string): Promise<void> { return this.changeSelection(chatId, 'effort', value) }

  private async changeSelection(chatId: string, field: 'model' | 'effort', value: string): Promise<void> {
    this.assertLive()
    const state = this.chatOptions(chatId)
    if (state.reason === 'running') throw new Error(`chat ${chatId} is running; wait for the turn to finish`)
    if (state.reason === 'changing') throw new Error('a session setting change is in progress')
    if (!state.supported) throw new Error(state.reason ?? 'session-level settings are unavailable')
    if (state.reason === 'released') {
      if (!state.choicesUnknown) {
        const selection = state[field]
        if (!selection || selection === 'not-offered' || !selection.options.some(option => option.value === value)) {
          throw new Error(`backend does not offer ${field} "${value}" for this chat`)
        }
      } else {
        if (!value.trim()) throw new Error(`${field} must be a non-empty string`)
        if (field === 'effort') {
          const spec = this.backends.get(state.backend)
          const kind = spec ? effortKindFor({ protocol: spec.protocol, command: spec.specBase.command }) : 'kiro'
          const invalid = validateBackendDefaultEffort(state.backend, value, kind)
          if (invalid !== undefined) throw new Error(invalid)
        }
      }
      const prior = this.reconnectOverrides.get(chatId) ?? {}
      this.reconnectOverrides.set(chatId, { ...prior, [field]: value })
      return
    }
    const selection = state[field]
    if (!selection || selection === 'not-offered' || !selection.options.some(option => option.value === value)) {
      throw new Error(`backend does not offer ${field} "${value}" for this chat`)
    }
    const chat = this.live.get(chatId)!
    if (!chat.conn.setSelection) throw new Error('session-level settings are unavailable')
    chat.changing = true
    this.clearIdleTimer(chat)
    try {
      await chat.conn.setSelection(field, value)
      if (chat.closing || this.live.get(chatId) !== chat) throw new Error(`chat ${chatId} was released during the setting change`)
      this.recordBackendChoices(chatId, chat.conn.sessionChoices)
      const prior = this.reconnectOverrides.get(chatId) ?? {}
      if (field === 'model') {
        const nextEffort = chat.conn.sessionChoices?.effort
        const keepEffort = prior.effort !== undefined && nextEffort !== undefined && nextEffort !== 'not-offered'
          && nextEffort.options.some(option => option.value === prior.effort)
        this.reconnectOverrides.set(chatId, { model: value, ...(keepEffort ? { effort: prior.effort } : {}) })
      } else {
        this.reconnectOverrides.set(chatId, { ...prior, effort: value })
      }
    } catch (error) {
      this.report(error)
      throw error
    } finally {
      chat.changing = false
      this.armIdle(chat)
    }
  }

  /** Start a fresh durable chat: new process, new remote session. */
  async start(cwd: string, signal?: AbortSignal, options: PoolStartOptions = {}): Promise<PooledChatInfo> {
    this.assertLive()
    // Fail loud at the earliest resolvable point, mirroring the official provider start.
    assertUsableCwd('acp-resume', 'chat cwd', cwd)
    const label = options.label?.trim() ?? ''
    const dispatch = this.opts.dispatch
    const routed: DispatchRoute | Promise<DispatchRoute> = dispatch === undefined
      ? { backend: options.backend ?? DEFAULT_BACKEND }
      : dispatch.route !== undefined
        ? dispatch.route(options.backend, signal)
        : (() => {
            const picked = dispatch.select(options.backend, signal)
            return typeof picked === 'string' ? { backend: picked } : picked.then(backend => ({ backend }))
          })()
    const route = routed instanceof Promise ? await routed : routed
    const backend = route.backend
    this.assertLive()
    const backendSpec = this.backends.get(backend)
    if (backendSpec === undefined) throw new Error(`acp-resume: unknown backend ${backend}`)
    const ownerSessionId = options.ownerSessionId?.trim() ?? ''
    const chatId = options.chatId ?? `chat-${randomUUID()}`
    if (options.chatId !== undefined && (!/^chat-[\w-]+$/.test(chatId) || this.registry.get(chatId) !== undefined || this.starting.has(chatId))) {
      throw new Error(`acp-resume: chat id ${chatId} is malformed or already in use`)
    }
    const now = Date.now()
    const controller = new AbortController()
    const opening = (async (): Promise<AcpConnection> => {
      const startupSignal = windowSignal(controller, signal)
      let conn: AcpConnection
      try {
        conn = await this.connect(backendSpec, cwd, { mode: 'new' }, startupSignal, 'start', {
          ...(options.requestMeta === undefined ? {} : { requestMeta: options.requestMeta }),
          ...(options.structuredResult === true ? { structuredResult: true } : {}),
        })
      } catch (error: unknown) {
        if (!startupSignal.aborted && error instanceof AcpConnectionError && this.opts.dispatch !== undefined) {
          const needsLogin = backendSpec.protocol !== 'codex' && error.category === 'protocol' && error.jsonRpcCode === -32000 // ACP AuthRequired
          if (needsLogin || error.stage === 'initialize') {
            if (needsLogin) this.opts.dispatch.failure?.(backend, 'login-required')
            const action = needsLogin ? 'Sign in using the backend CLI, then open Right sidebar → ACP chats → Recheck backends next to Backend status (右侧栏 → ACP 会话 → 后端状态旁的「重新检测后端」).'
              : 'Retry this backend, or open Right sidebar → ACP chats → Recheck backends next to Backend status (右侧栏 → ACP 会话 → 后端状态旁的「重新检测后端」) for diagnostics.'
            throw new Error(`${error.message}\nBackend ${backend} did not open a session. ${action}`, { cause: error })
          }
        }
        throw error
      }
      if (this.disposed) await this.discard(conn, 'acp-resume: pool already disposed')
      if (controller.signal.aborted) await this.discard(conn, `acp-resume: chat ${chatId} was released before it started`)
      try {
        this.registry.upsert({
          chatId,
          remoteSessionId: conn.remoteSessionId,
          cwd,
          ...(label === '' ? {} : { label }),
          ...(ownerSessionId === '' ? {} : { ownerSessionId }),
          backend,
          ...(options.direct === true ? { direct: true as const } : {}),
          command: backendSpec.specBase.command,
          args: backendSpec.specBase.args,
          lastActive: now,
          ...(options.transientMeta || options.requestMeta === undefined || hasToolBindingMeta(options.requestMeta) ? {} : { requestMeta: options.requestMeta }),
          ...(options.structuredResult === true ? { structuredResult: true } : {}),
        })
      } catch (error: unknown) {
        // Not tracked yet: without this dispose the child would be an orphan no close or teardown reaches.
        await this.disposeQuietly(conn)
        throw error
      }
      this.track(chatId, conn)
      return conn
    })()
    this.starting.set(chatId, { promise: opening, controller })
    let conn: AcpConnection
    try {
      conn = await opening
    } catch (error: unknown) {
      this.assertLive()
      throw error
    } finally {
      this.starting.delete(chatId)
    }
    this.assertLive()
    const fallbackNotice = route.fallbackFrom === undefined ? undefined : this.fallbackNotice(route.fallbackFrom, backend)
    return { chatId, remoteSessionId: conn.remoteSessionId, cwd, ...(label === '' ? {} : { label }), ...(ownerSessionId === '' ? {} : { ownerSessionId }), backend, backendDisplay: this.displayBackend(backend), backendCount: this.backends.size, active: true, lastActive: now, steer: this.steerSupportFor(chatId, backend), ...(options.direct === true ? { direct: true as const } : {}), ...(fallbackNotice === undefined ? {} : { fallbackNotice }) }
  }

  /**
   * The fixed model- and user-facing sentence for a fallback (D31, 2026-11-25):
   * `kiro-cli was not found; this chat uses codex (read-only)`. `(read-only)`
   * appears for a Codex backend whose sandbox is read-only (the auto-discovered
   * one always is); the missing command is the replaced backend's basename.
   */
  private fallbackNotice(from: string, backend: string): string {
    const spec = this.backends.get(backend)
    const readOnly = spec?.protocol === 'codex' && (spec.codex?.sandbox ?? 'read-only') === 'read-only'
    return `${this.displayBackend(from)} was not found; this chat uses ${backend}${readOnly ? ' (read-only)' : ''}`
  }

  /**
   * Send one message to a durable chat, reconnecting through `session/load`
   * when no live process exists. A `session/load` rejection proving the saved session missing,
   * or a prior run of three settled `error` turns in this pool instance,
   * answers from a FRESH remote session (`freshSession: true`); any other
   * reconnect failure rejects and keeps the saved remote session id.
   * Rejects while another prompt on the same chat is in flight, and rejects
   * an already-aborted signal without touching the chat's connection. The
   * in-flight claim is taken synchronously within this call (before its first
   * await) unless a release of the chat is already underway.
   */
  async send(chatId: string, message: string, signal?: AbortSignal, hooks: PoolSendHooks = {}): Promise<PoolSendResult> {
    this.assertLive()
    if (isAborted(signal)) throw new Error('acp-resume: send aborted before it started')
    const entry = this.registry.get(chatId)
    if (entry === undefined) throw new Error(`acp-resume: unknown chat ${chatId}`)
    // Existing chats use their saved backend, not the admission policy for new chats.
    const existing = this.live.get(chatId)
    if (existing?.changing) throw new Error(`chat ${chatId} is changing session settings; try again when it finishes`)
    if (existing?.busy === true || this.starting.has(chatId)) {
      throw new Error(`acp-resume: chat ${chatId} already has a prompt in flight. ${BUSY_TURN_GUIDANCE} ${IN_FLIGHT_STEER_HINT}`)
    }
    if (existing?.closing !== undefined) {
      // A release is underway: let it finish, then take the released path.
      await existing.closing.catch(() => undefined)
      return this.send(chatId, message, signal, hooks)
    }
    if (existing?.conn.processSettled === true) {
      // The process already exited: release the dead connection and reconnect.
      await this.close(chatId).catch((error: unknown) => { this.report(error) })
      return this.send(chatId, message, signal, hooks)
    }

    let freshSession = false
    let freshSessionReason: FreshSessionReason | undefined
    if (existing === undefined) {
      try {
        this.assertSameAgent(entry)
      } catch (error: unknown) {
        this.logReconnectFailed(chatId, message, error)
        throw error
      }
      const released = `acp-resume: chat ${chatId} was released before the prompt started`
      // Claim the open window BEFORE awaiting: a concurrent send on this chat
      // must be rejected above, not leak a second connection.
      const controller = new AbortController()
      const reconnect = (async (): Promise<FreshSessionReason | undefined> => {
        const forceFresh = (this.consecutiveErrorTurns.get(chatId) ?? 0) >= CONSECUTIVE_ERROR_FRESH_SESSION_THRESHOLD
        const chatMeta = (hooks.turnMeta?.managed_agent_v1 !== undefined || hooks.turnMeta?.tool_binding !== undefined) && !entry.structuredResult ? hooks.turnMeta : undefined
        const sendMeta = !entry.structuredResult
          ? (hooks.requestMeta ?? (chatMeta === undefined ? undefined : { sessionNew: chatMeta, sessionLoad: chatMeta }))
          : undefined
        const resume = sendMeta === undefined ? entry : { ...entry, requestMeta: sendMeta }
        const boundMeta = sendMeta?.sessionNew?.managed_agent_v1 !== undefined || sendMeta?.sessionLoad?.managed_agent_v1 !== undefined
          || sendMeta?.sessionNew?.tool_binding !== undefined || sendMeta?.sessionLoad?.tool_binding !== undefined
        const opened = await this.reopen(resume, windowSignal(controller, signal), !boundMeta && forceFresh)
        if (this.disposed) await this.discard(opened.conn, 'acp-resume: pool already disposed')
        if (controller.signal.aborted) await this.discard(opened.conn, released)
        const current = this.registry.get(chatId)
        if (current === undefined) await this.discard(opened.conn, `acp-resume: chat ${chatId} was removed while reconnecting`)
        else if (opened.freshSessionReason !== undefined) {
          try {
            this.registry.upsert({ ...current, remoteSessionId: opened.conn.remoteSessionId, lastActive: Date.now() })
          } catch (error: unknown) {
            // Same orphan guard as start(); the registry keeps the old remote session id.
            await this.disposeQuietly(opened.conn)
            throw error
          }
          this.sessionTitles.delete(chatId)
          this.logEntry(chatId, {
            kind: 'event',
            event: opened.freshSessionReason === 'load-rejected' ? 'session-lost' : 'session-reset-after-errors',
            at: Date.now(),
            ...(opened.lost === undefined ? {} : { error: opened.lost.message }),
          })
        }
        this.track(chatId, opened.conn)
        return opened.freshSessionReason
      })()
      this.starting.set(chatId, { promise: reconnect, controller })
      try {
        freshSessionReason = await reconnect
        freshSession = freshSessionReason !== undefined
      } catch (error: unknown) {
        // A teardown-aborted window reports the teardown, not the startup race's abort text.
        this.assertLive()
        if (controller.signal.aborted && !isAborted(signal)) throw new Error(released, { cause: error })
        this.logReconnectFailed(chatId, message, error)
        throw error
      } finally {
        this.starting.delete(chatId)
      }
      this.assertLive()
      if (freshSessionReason !== undefined && hooks.onFreshSession !== undefined) {
        try { hooks.onFreshSession(freshSessionReason) } catch { /* an observer cannot break the send */ }
      }
    }

    const chat = this.live.get(chatId)
    if (chat === undefined || chat.closing !== undefined) {
      throw new Error(`acp-resume: chat ${chatId} was released before the prompt started`)
    }
    const conn = chat.conn
    chat.busy = true
    this.clearIdleTimer(chat)
    const startedAt = Date.now()
    const inFlight: InFlightTurn = { chatId, message, startedAt }
    chat.inFlight = inFlight
    chat.jobText = hooks.onText
    const timeline = new TurnTimeline()
    chat.timeline = timeline
    this.emitLifecycle({
      type: 'turn.started',
      chatId,
      ...(entry.ownerSessionId === undefined ? {} : { ownerSessionId: entry.ownerSessionId }),
      startedAt,
    })
    let emittedFinish = false
    const heartbeat = setInterval(() => {
      this.emitLifecycle({
        type: 'turn.heartbeat',
        chatId,
        ...(entry.ownerSessionId === undefined ? {} : { ownerSessionId: entry.ownerSessionId }),
        startedAt,
      })
    }, Math.max(1000, this.opts.heartbeatIntervalMs ?? 30_000))
    const turnPromise = conn.prompt(
      [{ type: 'text', text: message }],
      signal ?? new AbortController().signal,
      chat,
      hooks.permissionResolver,
      chat,
      hooks.turnMeta,
    )
    chat.busyPromise = turnPromise
    try {
      const turn = await turnPromise
      // Re-read: a purge during the turn must not be resurrected by this update.
      const current = this.registry.get(chatId)
      const settledAt = Date.now()
      const output = blockText(turn.output)
      if (current !== undefined) {
        this.registry.upsert(settledEntry(current, turn.stopReason, message, settledAt))
        this.recordSettledTurn(chatId, turn.stopReason)
      } else {
        this.consecutiveErrorTurns.delete(chatId)
      }
      const failureKind = turn.stopReason === 'error' ? turn.failureKind : undefined
      // A thought still open at settle ends at the turn's settle time (D59).
      timeline.settle(settledAt)
      const structured = timeline.snapshot()
      this.logEntry(chatId, {
        kind: 'turn', startedAt, at: settledAt, message, output, stopReason: turn.stopReason, freshSession,
        ...(turn.diagnostic === undefined ? {} : { diagnostic: turn.diagnostic }),
        ...(failureKind === undefined ? {} : { failureKind }),
        ...(structured.blocks.length === 0 ? {} : { blocks: structured.blocks }),
        ...(structured.truncated ? { blocksTruncated: true as const } : {}),
        ...(structured.omitted === undefined ? {} : { blocksOmitted: structured.omitted }),
        ...(structured.plan === undefined ? {} : { plan: structured.plan }),
        ...(structured.usage === undefined ? {} : { usage: structured.usage }),
        ...(turn.structuredResult === undefined ? {} : { structuredResult: turn.structuredResult }),
      })
      this.emitLifecycle({
        type: 'turn.finished',
        chatId,
        ...(entry.ownerSessionId === undefined ? {} : { ownerSessionId: entry.ownerSessionId }),
        startedAt,
        endedAt: settledAt,
        output,
        stopReason: turn.stopReason,
        ...(turn.diagnostic === undefined ? {} : { diagnostic: turn.diagnostic }),
        ...(failureKind === undefined ? {} : { failureKind }),
        ...(structured.blocks.length === 0 ? {} : { blocks: structured.blocks }),
        ...(structured.plan === undefined ? {} : { plan: structured.plan }),
        ...(structured.usage === undefined ? {} : { usage: structured.usage }),
      })
      emittedFinish = true
      // A cancelled turn leaves the connection's stream state indeterminate: ACP
      // updates carry no turn identity, so a late chunk from the cancelled turn
      // would pollute the next turn on the SAME connection. A failed turn usually
      // means a dead or broken child. The official one-shot answers both with
      // process teardown; the pool does the same and lets the next send rebuild
      // context through session/load. The turn result outranks a teardown failure.
      if (turn.stopReason === 'aborted' || turn.stopReason === 'error') {
        await this.close(chatId).catch((error: unknown) => { this.report(error) })
      }
      return {
        chatId,
        remoteSessionId: conn.remoteSessionId,
        output,
        stopReason: turn.stopReason,
        freshSession,
        freshSessionReason,
        diagnostic: turn.diagnostic,
        ...(failureKind === undefined ? {} : { failureKind }),
        ...(structured.blocks.length === 0 ? {} : { blocks: structured.blocks }),
        ...(structured.plan === undefined ? {} : { plan: structured.plan }),
        ...(structured.usage === undefined ? {} : { usage: structured.usage }),
        ...(turn.structuredResult === undefined ? {} : { structuredResult: turn.structuredResult }),
      }
    } finally {
      clearInterval(heartbeat)
      if (!emittedFinish) {
        this.emitLifecycle({
          type: 'turn.finished',
          chatId,
          ...(entry.ownerSessionId === undefined ? {} : { ownerSessionId: entry.ownerSessionId }),
          startedAt,
          endedAt: Date.now(),
          stopReason: 'error',
          diagnostic: 'turn failed before it settled',
        })
      }
      this.recordBackendChoices(chatId, chat.conn.sessionChoices)
      chat.busy = false
      chat.busyPromise = undefined
      chat.jobText = undefined
      if (chat.inFlight === inFlight) chat.inFlight = undefined
      if (chat.timeline === timeline) chat.timeline = undefined
      chat.buffer?.settle()
      chat.buffer = undefined
      if (!this.disposed) this.armIdle(chat)
    }
  }

  private emitLifecycle(event: PoolLifecycleEvent): void {
    try {
      this.opts.onEvent?.(event)
    } catch {
      /* a lifecycle observer cannot break the turn */
    }
  }

  /**
   * Synchronous preflight with the same verdicts {@link send} reaches before
   * it claims the chat: throws when the pool is disposed, the chat is unknown,
   * a prompt is already in flight on it, or (for a released chat) its record
   * belongs to another agent command. Lets a caller refuse a send before
   * committing to background work.
   */
  assertSendable(chatId: string): void {
    this.assertLive()
    const entry = this.registry.get(chatId)
    if (entry === undefined) throw new Error(`acp-resume: unknown chat ${chatId}`)
    const existing = this.live.get(chatId)
    if (existing?.busy === true || this.starting.has(chatId)) {
      throw new Error(`acp-resume: chat ${chatId} already has a prompt in flight. ${BUSY_TURN_GUIDANCE} ${IN_FLIGHT_STEER_HINT}`)
    }
    // D93: the same refusal send() makes; checked here so a caller that does not await send() cannot lose the message.
    if (existing?.changing) throw new Error(`chat ${chatId} is changing session settings; try again when it finishes`)
    if (existing === undefined) this.assertSameAgent(entry)
  }

  /**
   * Queue a steering message into the chat's in-flight turn. Needs a live
   * connection with a turn in flight; it neither claims the chat nor relaxes
   * D6 single-flight on `send()`, delegating to the connection's steer
   * transport (`_session/steer`, agy concurrent `session/prompt` handoff, or
   * Codex `turn/steer`). Several steers may be sent while a turn runs.
   * @throws when the pool is disposed, the chat is unknown, or no turn is in
   *   flight; {@link AcpSteerUnsupportedError} when the backend does not support steering.
   */
  async steer(chatId: string, message: string, queue: AcpSteerQueue = 'steering'): Promise<AcpSteerResult> {
    this.assertLive()
    if (this.registry.get(chatId) === undefined) throw new Error(`acp-resume: unknown chat ${chatId}`)
    const chat = this.live.get(chatId)
    if (chat === undefined || !chat.busy || chat.closing !== undefined) {
      throw new Error(`acp-resume: chat ${chatId} has no turn in flight, so there is nothing to steer; use send instead`)
    }
    const result = await chat.conn.steer(message, queue)
    if (result.queued && chat.timeline?.recordSteer(message) === true) {
      chat.buffer?.touch()
    }
    return result
  }

  /**
   * Stop the chat's in-flight turn now (D59). It takes the D6 cancel path that
   * {@link close} uses: best-effort `session/cancel`, up to `disposeGraceMs` for
   * the turn to settle, then the process is released. The turn settles
   * `aborted`; the registry entry is untouched, so the next send reconnects
   * through `session/load`. A send still in its reconnect window has the window
   * aborted (that send then rejects as released before its prompt started).
   * Idempotent: with nothing in flight it changes nothing and reports
   * `stopped: false`, and an idle live process is left running.
   * @throws when the pool is disposed or the chat is unknown.
   */
  async stopTurn(chatId: string): Promise<PoolStopResult> {
    this.assertLive()
    if (this.registry.get(chatId) === undefined) throw new Error(`acp-resume: unknown chat ${chatId}`)
    const chat = this.live.get(chatId)
    const turnInFlight = chat !== undefined && chat.busy && chat.closing === undefined
    if (!turnInFlight && !this.starting.has(chatId)) return { stopped: false }
    // Through close, not cancelInFlight then close: a turn that ignores the cancel
    // would otherwise wait out the grace twice before the process is torn down.
    await this.close(chatId)
    return { stopped: true, stopReason: 'aborted' }
  }

  /**
   * Release the process AND delete the durable record (cannot reconnect
   * afterwards). If the release fails, the record is kept and the error says so.
   */
  /**
   * Remove a chat's local record (D54 adds the optional remote step). The order is fixed:
   * release the process first — a failure there keeps everything — then, when `remote` is set,
   * delete the remote session through a short-lived admin connection — a failure there also keeps
   * every local record — and only then drop the registry row, roster entry, memory and logs.
   * @param chatId - a known chat.
   * @param options.remote - also delete the remote session; refused, with nothing removed, when the backend did not declare `session/delete`.
   */
  async remove(chatId: string, options: { readonly remote?: boolean } = {}): Promise<{ readonly remote?: 'deleted' | 'already-gone' }> {
    try {
      await this.close(chatId)
    } catch (error: unknown) {
      throw new Error(`acp-resume: releasing chat ${chatId} failed; its record is kept: ${toError(error).message}`, { cause: error })
    }
    const entry = this.registry.get(chatId)
    let remote: 'deleted' | 'already-gone' | undefined
    if (options.remote === true && entry !== undefined) remote = await this.deleteRemoteSession(entry)
    const owner = entry?.ownerSessionId
    this.registry.remove(chatId)
    this.roster.removeChat(chatId)
    this.consecutiveErrorTurns.delete(chatId)
    this.reconnectOverrides.delete(chatId)
    this.sessionTitles.delete(chatId)
    this.turnLog.remove(chatId)
    // D29: once a session has no chat left, its workflow log has nothing to point to.
    if (owner !== undefined && owner !== '' && !this.registry.all().some(e => e.ownerSessionId === owner)) this.workflowLog.remove(owner)
    return remote === undefined ? {} : { remote }
  }

  /**
   * Delete one chat's remote session through an admin connection (D54). Nothing local is touched
   * here; the caller decides what to drop after this resolves. Rejections carry only structured
   * facts — the agent's own error text stays in `onError` (D31).
   */
  private async deleteRemoteSession(entry: RegistryEntry): Promise<'deleted' | 'already-gone'> {
    const name = entry.backend ?? DEFAULT_BACKEND
    const backend = this.backends.get(name)
    if (backend === undefined) throw new Error(`acp-resume: backend ${name} is not configured; the local record is kept`)
    // Codex speaks app-server, not ACP; there is no admin handshake to open. (Its thread/delete lands with D53.)
    if (backend.protocol === 'codex') throw new Error(`acp-resume: backend ${name} does not support deleting remote sessions through ACP; the local record is kept`)
    const base = backend.specBase
    const spec: AcpSessionSpec = {
      ...base,
      args: [...base.args],
      cwd: entry.cwd,
      // The admin connection prompts nothing; it must never be able to reach a tool.
      permission: 'reject',
      onError: (error: Error) => { base.onError?.(error, 'error') },
    }
    // Every failure below reaches the caller as a fixed, structured line; the agent's own error
    // text goes to `onError` only (D31). Nothing local is touched on any of these paths.
    try {
      const admin = await openAcpAdmin(spec, AbortSignal.timeout(ADMIN_TIMEOUT_MS))
      try {
        if (!admin.capabilities.delete) throw new RemoteDeleteRefused(`backend ${name} does not support deleting remote sessions`)
        const present = admin.capabilities.list
          && (await admin.listSessions(entry.cwd)).sessions.some(row => row.sessionId === entry.remoteSessionId)
        if (!present) return 'already-gone'
        await admin.deleteSession(entry.remoteSessionId)
        return 'deleted'
      } finally {
        await admin.dispose().catch(() => {})
      }
    } catch (error: unknown) {
      if (error instanceof RemoteDeleteRefused) throw new Error(`acp-resume: ${error.message}; the local record is kept`, { cause: error })
      const category = error instanceof AcpConnectionError ? error.category : 'transport'
      throw new Error(`acp-resume: deleting the remote session for chat ${entry.chatId} failed (stage: remote-delete; category: ${category}); the local record is kept`, { cause: error })
    }
  }

  // ---- D29 workflows ----------------------------------------------------

  /**
   * Start tracking one workflow run for the session: writes its `run-start`
   * line, keeps it in the running set, and returns the observer that records
   * the current step and each member's role, chat, and outcome. The run id is
   * minted here so the official progress card can share it.
   */
  trackWorkflow(
    ownerSessionId: string,
    template: string,
    jobId?: string,
    options: { readonly runId?: string; readonly resume?: boolean } = {},
  ): WorkflowTracker {
    const run: TrackedRun = { runId: options.runId ?? randomUUID(), template, startedAt: Date.now(), jobId, currentStep: undefined, steps: [] }
    let runs = this.runningWorkflows.get(ownerSessionId)
    if (runs === undefined) {
      runs = new Map()
      this.runningWorkflows.set(ownerSessionId, runs)
    }
    runs.set(run.runId, run)
    if (options.resume !== true) this.workflowLog.appendRunStart(ownerSessionId, run.runId, template, run.startedAt, jobId)
    const stepFor = (id: string): TrackedRun['steps'][number] => {
      let step = run.steps.find(s => s.id === id)
      if (step === undefined) {
        step = { id, members: [] }
        run.steps.push(step)
      }
      return step
    }
    const members = new Map<number, { role: string; chatId?: string; outcome?: MemberOutcome }>()
    let seq = 0
    let finished = false
    return {
      runId: run.runId,
      observer: {
        stepStart: (id) => {
          run.currentStep = id
          stepFor(id)
        },
        memberStart: (role, stepId) => {
          seq += 1
          const member: { role: string; chatId?: string; outcome?: MemberOutcome } = { role }
          stepFor(stepId).members.push(member)
          members.set(seq, member)
          return seq
        },
        memberEnd: (memberSeq, outcome, chatId) => {
          const member = members.get(memberSeq)
          if (member === undefined) return
          member.outcome = outcome
          if (chatId !== undefined) member.chatId = chatId
        },
      },
      finish: (result) => {
        if (finished) return
        finished = true
        runs.delete(run.runId)
        if (runs.size === 0) this.runningWorkflows.delete(ownerSessionId)
        this.workflowLog.appendRunEnd(ownerSessionId, run.runId, Date.now(), result.status, summarize(run), result.error, result.pendingAsk)
      },
    }
  }

  /** The session's running workflows (this pool instance) and its newest finished ones (file). */
  listWorkflows(ownerSessionId: string): SessionWorkflows {
    const runs = [...(this.runningWorkflows.get(ownerSessionId)?.values() ?? [])]
    const running: RunningWorkflow[] = runs.map(run => ({
      runId: run.runId,
      template: run.template,
      startedAt: run.startedAt,
      ...(run.jobId === undefined ? {} : { jobId: run.jobId }),
      ...(run.currentStep === undefined ? {} : { currentStep: run.currentStep }),
      steps: summarize(run),
    }))
    return { running, recent: this.workflowLog.readRecent(ownerSessionId, new Set(runs.map(r => r.runId))) }
  }

  // ---- D27 / D57 roles & teams ------------------------------------------

  /** In-memory active team choice for `ownerSessionId`, if explicitly selected (D57). */
  activeTeam(ownerSessionId: string): string | undefined {
    return this.activeTeams.get(ownerSessionId)
  }

  /** Set (or clear, when empty) the in-memory active team for `ownerSessionId` (D57). */
  setActiveTeam(ownerSessionId: string, teamId: string): void {
    const trimmed = teamId.trim()
    if (trimmed === '') this.activeTeams.delete(ownerSessionId)
    else this.activeTeams.set(ownerSessionId, trimmed)
  }

  /**
   * Resolve the effective active team for `ownerSessionId` against a workspace
   * snapshot (D57):
   * 1. Explicit in-memory selection, when still present in `workspace.teams`.
   * 2. Restart recovery: team of the owner's most recently active (`lastActive`)
   *    valid roster-bound chat whose team still exists in `workspace.teams`.
   * 3. Default fallback: `'default'` when present; else the sole valid named
   *    team when `workspace.teams.length === 1`; else `undefined` when no
   *    default file exists and ≥2 named teams compete (user must pick once).
   */
  resolveActiveTeam(ownerSessionId: string, workspace: WorkspaceTeamsRead): string | undefined {
    if (workspace.teams.length === 0) return undefined
    const validIds = new Set(workspace.teams.map(t => t.id))
    const chosen = this.activeTeams.get(ownerSessionId)
    if (chosen !== undefined && validIds.has(chosen)) return chosen

    let bestTeam: string | undefined
    let bestLastActive = -Infinity
    for (const entry of this.listRoster(ownerSessionId)) {
      const team = entryTeam(entry)
      if (!validIds.has(team)) continue
      const row = this.registry.get(entry.chatId)
      if (row === undefined) continue
      if (row.lastActive >= bestLastActive) {
        bestLastActive = row.lastActive
        bestTeam = team
      }
    }
    if (bestTeam !== undefined) return bestTeam

    if (validIds.has(DEFAULT_TEAM_ID)) return DEFAULT_TEAM_ID
    if (workspace.teams.length === 1) return workspace.teams[0]!.id
    return undefined
  }

  /** The session's roster entries whose chat records still exist (optionally narrowed to one team). */
  listRoster(ownerSessionId: string, team?: string): readonly RosterEntry[] {
    return this.roster.list(ownerSessionId, team).filter(entry => this.registry.get(entry.chatId) !== undefined)
  }

  /** The `(role, team)` binding a chat plays in the session's roster (any roster when the owner is unknown). */
  bindingOf(chatId: string, ownerSessionId?: string): RosterBinding | undefined {
    return this.roster.bindingOf(chatId, ownerSessionId)
  }

  /** The role a chat plays in the session's roster (any roster when the owner is unknown). */
  roleOf(chatId: string, ownerSessionId?: string): string | undefined {
    return this.roster.roleOf(chatId, ownerSessionId)
  }

  /**
   * The chat instantiating `role` for the session in `team` (defaults to the
   * session's explicit active team when set, else `'default'`); a binding whose
   * chat record is gone is dropped.
   */
  resolveRole(role: string, ownerSessionId: string, team?: string, instance?: string): string | undefined {
    const targetTeam = team ?? this.activeTeams.get(ownerSessionId) ?? DEFAULT_TEAM_ID
    const targetInstance = normalizeInstanceName(instance)
    const entry = this.roster.resolve(role, ownerSessionId, targetTeam, targetInstance)
    if (entry === undefined) return undefined
    if (this.registry.get(entry.chatId) !== undefined) return entry.chatId
    this.roster.remove(role, ownerSessionId, targetTeam, targetInstance)
    return undefined
  }

  /**
   * Synchronous preflight for {@link sendByRole}, mirroring {@link assertSendable}:
   * an instantiated role checks its chat; an uninstantiated one checks that it is
   * not being provisioned and that the active team defines it on a configured backend.
   */
  assertRoleSendable(role: string, context: RoleCallContext, cwd?: string, instance?: string): void {
    this.assertLive()
    const normInstance = normalizeInstanceName(instance)
    const resolved = this.resolveRoleTarget(role, context, normInstance)
    if (this.provisioning.has(roleKey(role, context.ownerSessionId, resolved.teamId, normInstance))) throw roleInFlight(role, true, normInstance)
    this.roleCwd(role, resolved.chatId, cwd, normInstance)
    if (resolved.chatId !== undefined) this.assertSendable(resolved.chatId)
    else this.blueprintFor(role, context, resolved.workspace)
  }

  /**
   * Send to a role (D27 / D57 / D90). An instantiated `(team, role, instance)`
   * routes to its chat (reconnecting a released one through `session/load`);
   * otherwise the role is provisioned from the active team's blueprint first —
   * start, seeding turn, roster entry — then the message is sent. The
   * instantiated path claims the chat before the first await, as {@link send}
   * does; provisioning is single-flight per `(session, team, role, instance)`.
   * @param options - the new chat's id (D63), working directory (D64), and
   *   optional instance name (D90); a `cwd` that differs from an already bound
   *   chat's rejects before anything is sent.
   */
  async sendByRole(role: string, message: string, context: RoleCallContext, signal?: AbortSignal, hooks: PoolSendHooks = {}, options: RoleSendOptions = {}): Promise<RoleSendResult> {
    this.assertLive()
    const instance = normalizeInstanceName(options.instance)
    const resolved = this.resolveRoleTarget(role, context, instance)
    if (this.provisioning.has(roleKey(role, context.ownerSessionId, resolved.teamId, instance))) throw roleInFlight(role, true, instance)
    const cwd = this.roleCwd(role, resolved.chatId, options.cwd, instance)
    if (resolved.chatId !== undefined) {
      return {
        ...await this.send(resolved.chatId, message, signal, hooks),
        role,
        ...(instance === undefined ? {} : { instance }),
        provisioned: false,
      }
    }
    // The seeding turn gets the same confirmation bridge as the message: under `permission: ask` it may ask too.
    const chat = await this.provision(role, context, signal, hooks.permissionResolver, resolved.workspace, {
      ...options,
      ...(cwd === undefined ? {} : { cwd }),
      ...(instance === undefined ? {} : { instance }),
    })
    if (chat.fallbackNotice !== undefined && hooks.onBackendFallback !== undefined) {
      try { hooks.onBackendFallback(chat.fallbackNotice) } catch { /* an observer cannot break the send */ }
    }
    return {
      ...await this.send(chat.chatId, message, signal, hooks),
      role,
      ...(instance === undefined ? {} : { instance }),
      provisioned: true,
      ...(chat.fallbackNotice === undefined ? {} : { fallbackNotice: chat.fallbackNotice }),
    }
  }

  /**
   * Where {@link sendByRole} would send right now (D63 / D90): the team it resolves
   * and the `(role, instance)` chat there, absent when the send would provision it.
   * Synchronous, with the same resolution as the send itself.
   * @throws as the send would when no team resolves or `instance` is invalid.
   */
  roleRoute(role: string, context: RoleCallContext, instance?: string): { readonly teamId: string; readonly chatId?: string } {
    const normInstance = normalizeInstanceName(instance)
    const { teamId, chatId } = this.resolveRoleTarget(role, context, normInstance)
    return chatId === undefined ? { teamId } : { teamId, chatId }
  }

  /**
   * The role's chat for this session's active team (and optional instance, D90),
   * provisioning it from the blueprint when it has none.
   * @param cwd - working directory for a chat this call provisions (D64); refused when the instance is bound elsewhere.
   * @param instance - optional instance name (D90) for a parallel instance of the same role.
   */
  async startForRole(role: string, context: RoleCallContext, signal?: AbortSignal, permissionResolver?: PermissionRequestResolver, cwd?: string, instance?: string): Promise<PooledChatInfo> {
    this.assertLive()
    const normInstance = normalizeInstanceName(instance)
    const resolved = this.resolveRoleTarget(role, context, normInstance)
    const wanted = this.roleCwd(role, resolved.chatId, cwd, normInstance)
    if (resolved.chatId !== undefined) return this.chatInfo(resolved.chatId) as PooledChatInfo
    return this.provision(role, context, signal, permissionResolver, resolved.workspace, {
      ...(wanted === undefined ? {} : { cwd: wanted }),
      ...(normInstance === undefined ? {} : { instance: normInstance }),
    })
  }

  /**
   * D64 / D90: the working directory a role call asked for, normalized with
   * `path.resolve` (so `/a/` equals `/a`), or undefined when it asked for none.
   * For a `(team, role, instance)` already bound to a chat the directory must
   * equal that chat's; for an unbound slot it must be an accessible absolute
   * directory, checked here so a background send refuses it as a tool error
   * before its job starts.
   */
  private roleCwd(role: string, boundChatId: string | undefined, cwd: string | undefined, instance?: string): string | undefined {
    if (cwd === undefined) return undefined
    const targetLabel = instance === undefined ? `role ${role}` : `role ${role} (instance ${instance})`
    if (!isAbsolute(cwd)) throw new Error(`acp-resume: cwd for ${targetLabel} must be an absolute path: ${cwd}`)
    const wanted = resolve(cwd)
    if (boundChatId === undefined) return assertUsableCwd('acp-resume', `cwd for ${targetLabel}`, wanted)
    const bound = this.registry.get(boundChatId)?.cwd
    if (bound !== undefined && resolve(bound) !== wanted) {
      const hint = instance === undefined
        ? 'release it first or use another role name (or pass instance to open a separate instance)'
        : 'release it first or pass another instance'
      throw new Error(`acp-resume: ${targetLabel} is already bound to a chat at ${bound}; to work in ${wanted} ${hint}`)
    }
    return wanted
  }

  /**
   * Unbind `(team, role, instance)` in the session's roster, then release its
   * chat, so the next reference (even one arriving during the release)
   * provisions it from the current blueprint. `purge` also deletes the chat
   * record. A failed release leaves the role unbound and the chat record kept.
   * Returns the released chatId.
   */
  async releaseRole(role: string, ownerSessionId: string, purge: boolean, team?: string, instance?: string): Promise<string> {
    const targetTeam = team ?? this.activeTeams.get(ownerSessionId) ?? DEFAULT_TEAM_ID
    const normInstance = normalizeInstanceName(instance)
    if (this.provisioning.has(roleKey(role, ownerSessionId, targetTeam, normInstance))) throw roleInFlight(role, false, normInstance)
    const chatId = this.resolveRole(role, ownerSessionId, targetTeam, normInstance)
    if (chatId === undefined) {
      const who = normInstance === undefined ? `role ${role}` : `role ${role} (instance ${normInstance})`
      throw new Error(`acp-resume: ${who} has no chat in this session`)
    }
    // Unbind first, synchronously: a send for the role arriving during the release
    // then provisions a new chat instead of reconnecting the one being released,
    // which would leave a live process that no roster entry points to.
    this.roster.remove(role, ownerSessionId, targetTeam, normInstance)
    if (purge) await this.remove(chatId)
    else await this.close(chatId)
    return chatId
  }

  /**
   * Resolve which team a role call targets and whether `(team, role, instance)`
   * is already bound in the roster. Preserves D27's rule that an already-
   * provisioned slot routes from the roster even if the workspace file was
   * later edited or deleted.
   */
  private resolveRoleTarget(role: string, context: RoleCallContext, instance?: string): { readonly teamId: string; readonly chatId?: string; readonly workspace?: WorkspaceTeamsRead } {
    const explicit = this.activeTeams.get(context.ownerSessionId)
    if (explicit !== undefined) {
      const existing = this.resolveRole(role, context.ownerSessionId, explicit, instance)
      if (existing !== undefined) return { teamId: explicit, chatId: existing }
    }
    const workspace = readWorkspaceTeams(context.workspaceDir)
    const resolvedTeam = this.resolveActiveTeam(context.ownerSessionId, workspace)
    if (resolvedTeam !== undefined) {
      const existing = this.resolveRole(role, context.ownerSessionId, resolvedTeam, instance)
      return { teamId: resolvedTeam, ...(existing === undefined ? {} : { chatId: existing }), workspace }
    }
    if (workspace.root === undefined) {
      const fallbackExisting = this.resolveRole(role, context.ownerSessionId, DEFAULT_TEAM_ID, instance)
      if (fallbackExisting !== undefined) return { teamId: DEFAULT_TEAM_ID, chatId: fallbackExisting, workspace }
    }
    return { teamId: explicit ?? DEFAULT_TEAM_ID, workspace }
  }

  /** Single-flight provisioning: one start + seeding + roster entry per `(session, team, role, instance)` at a time. */
  private async provision(
    role: string,
    context: RoleCallContext,
    signal: AbortSignal | undefined,
    permissionResolver: PermissionRequestResolver | undefined,
    preloaded?: WorkspaceTeamsRead,
    options: RoleSendOptions = {},
  ): Promise<PooledChatInfo> {
    const { blueprint, roles, teamId, teamName } = this.roleAndTeam(role, context, preloaded)
    const instance = normalizeInstanceName(options.instance)
    const key = roleKey(role, context.ownerSessionId, teamId, instance)
    if (this.provisioning.has(key)) throw roleInFlight(role, false, instance)
    // D64: a call-time cwd replaces the blueprint's for this chat; the registry records it, so reconnects reuse it.
    const target = options.cwd === undefined ? blueprint : { ...blueprint, cwd: options.cwd }
    const pending = this.provisionFromBlueprint(target, roles, context.ownerSessionId, teamId, teamName, signal, permissionResolver, options.newChatId, instance, options)
    this.provisioning.set(key, pending)
    try {
      return await pending
    } finally {
      this.provisioning.delete(key)
    }
  }

  private async provisionFromBlueprint(
    blueprint: RoleBlueprint,
    roles: readonly RoleBlueprint[],
    ownerSessionId: string,
    teamId: string,
    teamName: string | undefined,
    signal: AbortSignal | undefined,
    permissionResolver: PermissionRequestResolver | undefined,
    chatId?: string,
    instance?: string,
    options: Pick<RoleSendOptions, 'requestMeta' | 'structuredResult'> = {},
  ): Promise<PooledChatInfo> {
    const label = instance === undefined ? blueprint.name : `${blueprint.name}/${instance}`
    const metaRecord = (blueprint.meta ?? {}) as Record<string, unknown>
    const boundMeta = typeof metaRecord['managed_binding'] === 'object' && metaRecord['managed_binding'] !== null
      ? metaRecord['managed_binding'] as Record<string, unknown>
      : undefined
    const requestMeta = options.requestMeta ?? (boundMeta === undefined ? undefined : { sessionNew: { managed_agent_v1: boundMeta }, sessionLoad: { managed_agent_v1: boundMeta } })
    const structuredResult = options.structuredResult ?? (metaRecord['runtime_kind'] === 'managed_acp' || boundMeta !== undefined)
    const chat = await this.start(blueprint.cwd, signal, {
      label, ownerSessionId, backend: blueprint.backend,
      ...(chatId === undefined ? {} : { chatId }),
      ...(requestMeta === undefined ? {} : { requestMeta }),
      ...(structuredResult ? { structuredResult: true } : {}),
    })
    const discard = async (reason: string, cause?: unknown): Promise<never> => {
      // A half-built role is not kept: the next reference provisions it again.
      await this.remove(chat.chatId).catch((error: unknown) => { this.report(error) })
      const who = instance === undefined ? `role ${blueprint.name}` : `role ${blueprint.name} (instance ${instance})`
      throw new Error(`acp-resume: ${who} could not be provisioned: ${reason}`, cause === undefined ? undefined : { cause })
    }
    if (blueprint.seeding !== undefined) {
      let seeded: PoolSendResult
      try {
        // D32 / D57: the team context goes in front of the user's seeding, scoped to this team's teammates only.
        seeded = await this.send(chat.chatId, seedingWithTeam({ ...blueprint, seeding: blueprint.seeding }, roles, teamName), signal, permissionResolver === undefined ? {} : { permissionResolver })
      } catch (error: unknown) {
        return discard(`its seeding turn failed: ${toError(error).message}`, error)
      }
      if (seeded.stopReason !== 'completed') return discard(`its seeding turn ended ${seeded.stopReason}`)
    }
    try {
      this.roster.register(blueprint.name, chat.chatId, chat.backend, ownerSessionId, teamId, instance)
    } catch (error: unknown) {
      return discard(`the roster could not be written: ${toError(error).message}`, error)
    }
    const projected = this.chatInfo(chat.chatId) ?? chat
    return chat.fallbackNotice === undefined ? projected : { ...projected, fallbackNotice: chat.fallbackNotice }
  }

  /**
   * Resolve the caller's active workspace team, or throw a model-facing error
   * explaining whether no config exists, all configs are invalid, or multiple
   * named teams exist without a default (D27 / D57). Deduplicates warnings.
   */
  private activeWorkspaceTeam(what: string, context: RoleCallContext, preloaded?: WorkspaceTeamsRead): { readonly workspace: WorkspaceTeamsRead; readonly team: NamedTeamConfig } {
    const workspace = preloaded ?? readWorkspaceTeams(context.workspaceDir)
    if (workspace.errors.length > 0) this.teamWarnDeduper.report(workspace.errors, this.opts.onWarn)
    if (workspace.root === undefined || (workspace.teams.length === 0 && workspace.errors.length === 0)) {
      throw new Error(`acp-resume: unknown ${what}: no workspace team config (${TEAM_CONFIG_FILE}) found from ${context.workspaceDir}; pass chatId instead; roles need an ${TEAM_CONFIG_FILE} in the workspace`)
    }
    if (workspace.teams.length === 0) {
      const first = workspace.errors[0]!
      throw new Error(`acp-resume: cannot resolve ${what}: workspace team config ${first.path} is invalid: ${first.error}; fix the file, or pass chatId instead`)
    }
    const activeId = this.resolveActiveTeam(context.ownerSessionId, workspace)
    if (activeId === undefined) {
      const names = workspace.teams.map(t => t.id).join(', ')
      throw new Error(`acp-resume: cannot resolve ${what}: no default team (${TEAM_CONFIG_FILE}) and multiple teams exist (${names}); ask the user to select an active team in the sidebar`)
    }
    const team = workspace.teams.find(t => t.id === activeId)!
    return { workspace, team }
  }

  /** The active team's template `name` seen from the caller's working directory; throws a model-facing reason when there is none. */
  templateFor(name: string, context: RoleCallContext, versionNum?: number, manifestHash?: string): Template {
    if (versionNum !== undefined && versionNum > 0) return this.versionedTemplateFor(name, context, versionNum, manifestHash)
    const { workspace, team } = this.activeWorkspaceTeam(`template ${name}`, context)
    const template = team.templates.find(t => t.name === name)
    if (template === undefined) {
      const names = team.templates.map(t => t.name).join(', ')
      const elsewhere = workspace.teams.filter(t => t.id !== team.id && t.templates.some(tpl => tpl.name === name)).map(t => t.id)
      const hint = elsewhere.length > 0 ? ` (defined in team ${elsewhere.join(', ')}; ask the user to switch team in the sidebar)` : ''
      const scope = workspace.teams.length > 1 || team.id !== DEFAULT_TEAM_ID ? ` in active team ${team.id}` : ''
      throw new Error(`acp-resume: unknown template ${name}${scope}${hint}; templates defined in ${team.path}: ${names === '' ? '(none)' : names}`)
    }
    return template
  }

  /** Resolve a managed template from an immutable published version directory. */
  private versionedTemplateFor(name: string, context: RoleCallContext, versionNum: number, manifestHash?: string): Template {
    const root = resolve(context.workspaceDir, '.agents', 'orchestrate-versions', `v${versionNum}`)
    const teamPath = join(root, 'acp-team.yml')
    let config: ReturnType<typeof parseTeamConfig>
    try {
      const raw = readFileSync(teamPath, 'utf8')
      config = parseTeamConfig(raw, resolve(context.workspaceDir))
    } catch (error: unknown) {
      throw new Error(`acp-resume: versioned template v${versionNum} is not available at ${teamPath}: ${error instanceof Error ? error.message : String(error)}`)
    }
    if (manifestHash !== undefined && manifestHash !== '') {
      try {
        const manifest = JSON.parse(readFileSync(join(root, 'manifest.json'), 'utf8')) as { manifest_hash?: string }
        if (manifest.manifest_hash !== manifestHash) throw new Error('manifest_hash mismatch')
      } catch (error: unknown) {
        throw new Error(`acp-resume: versioned template v${versionNum} confirmation failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    const template = config.templates.find(t => t.name === name)
    if (template === undefined) throw new Error(`acp-resume: unknown template ${name} in version v${versionNum}`)
    return template
  }

  /** The active team's blueprint of `role`, on a configured backend; throws a model-facing reason otherwise. */
  private blueprintFor(role: string, context: RoleCallContext, preloaded?: WorkspaceTeamsRead): RoleBlueprint {
    return this.roleAndTeam(role, context, preloaded).blueprint
  }

  /** The role's blueprint plus every role of its active team (for the D32 team context), from one read of the workspace. */
  private roleAndTeam(
    role: string,
    context: RoleCallContext,
    preloaded?: WorkspaceTeamsRead,
  ): { blueprint: RoleBlueprint; roles: readonly RoleBlueprint[]; teamId: string; teamName: string | undefined } {
    const { workspace, team } = this.activeWorkspaceTeam(`role ${role}`, context, preloaded)
    const blueprint = team.roles.find(r => r.name === role)
    if (blueprint === undefined) {
      const names = team.roles.map(r => r.name).join(', ')
      const elsewhere = workspace.teams.filter(t => t.id !== team.id && t.roles.some(r => r.name === role)).map(t => t.id)
      const hint = elsewhere.length > 0 ? ` (defined in team ${elsewhere.join(', ')}; ask the user to switch team in the sidebar)` : ''
      const scope = workspace.teams.length > 1 || team.id !== DEFAULT_TEAM_ID ? ` in active team ${team.id}` : ''
      throw new Error(`acp-resume: unknown role ${role}${scope}${hint}; roles defined in ${team.path}: ${names === '' ? '(none)' : names}`)
    }
    const backend = blueprint.backend ?? DEFAULT_BACKEND
    if (!this.backends.has(backend)) throw new Error(`acp-resume: role ${role} names unknown backend ${backend}`)
    const teamName = team.id === DEFAULT_TEAM_ID ? team.label : (team.label ?? team.id)
    return { blueprint, roles: team.roles, teamId: team.id, teamName }
  }

  /**
   * Release the chat's process; the registry entry survives for reconnect.
   * An open window in progress is aborted and awaited for up to one dispose
   * ladder, `disposeEofGraceMs + 2 × disposeGraceMs` (the aborted startup
   * disposes its own child). An in-flight turn is cancelled
   * (`session/cancel`) and given up to `disposeGraceMs` to settle before the
   * process is torn down. The chat leaves the live table only once its
   * process has exited; concurrent closes share one release.
   */
  async close(chatId: string): Promise<void> {
    const pending = this.starting.get(chatId)
    if (pending !== undefined) await this.abortWindow(pending)
    const chat = this.live.get(chatId)
    if (chat === undefined) return
    chat.closing ??= this.release(chatId, chat)
    return chat.closing
  }

  /**
   * Stop admission, abort open windows (each wait bounded by one dispose
   * ladder), cancel in-flight turns (each bounded by `disposeGraceMs`), then
   * release every live process. Registry survives.
   */
  async disposeAll(): Promise<void> {
    this.disposed = true
    await Promise.allSettled([...this.starting.values()].map(window => this.abortWindow(window)))
    await Promise.allSettled([...this.live.keys()].map(id => this.close(id)))
    this.consecutiveErrorTurns.clear()
    this.reconnectOverrides.clear()
    this.backendChoicesCache.clear()
    this.activeTeams.clear()
    this.sessionTitles.clear()
  }

  /** Abort an open window and wait for it to settle, at most {@link windowGraceMs}. */
  private async abortWindow(window: OpenWindow): Promise<void> {
    window.controller.abort(new Error('acp-resume: open window aborted by pool teardown'))
    await settleWithin(window.promise, this.windowGraceMs())
  }

  /**
   * Upper bound for an aborted window to settle: the window disposes its child
   * through the full ladder (stdin-EOF grace, then SIGTERM and the grace
   * before SIGKILL) before it settles, plus one more grace for the exit proof.
   */
  private windowGraceMs(): number {
    const { disposeEofGraceMs, disposeGraceMs } = this.opts.specBase
    // Each grace fits a Node timer on its own; their sum may not.
    return Math.min(disposeEofGraceMs + 2 * disposeGraceMs, MAX_TIMER_DELAY_MS)
  }

  /** A saved session is only reloaded by the agent that created it. */
  /** Display name: the default backend shows its command basename (registry keeps 'default'). */
  private displayBackend(name: string): string {
    return name === DEFAULT_BACKEND ? basename(this.opts.specBase.command) : name
  }
  private backendName(entry: RegistryEntry): string { return entry.backend ?? DEFAULT_BACKEND }

  private backendFor(entry: RegistryEntry): BackendSpec {
    const backend = this.backends.get(this.backendName(entry))
    if (backend === undefined) throw new Error(`acp-resume: chat ${entry.chatId} uses unavailable backend ${this.backendName(entry)}`)
    return backend
  }

  private specFor(entry: RegistryEntry): Omit<AcpSessionSpec, 'cwd'> {
    return this.backendFor(entry).specBase
  }

  /** Latest report per backend from connections still alive; never retained in the registry. */
  liveBackendReports(): ReadonlyMap<string, Extract<BackendReport, { source: 'session' }>> {
    const reports = new Map<string, Extract<BackendReport, { source: 'session' }>>()
    for (const chat of this.live.values()) {
      const observed = chat.conn.settingsReport
      if (!observed || (!observed.model && !observed.effort) || chat.conn.processSettled || chat.closing) continue
      const entry = this.registry.get(chat.chatId)
      if (!entry) continue
      const backend = this.backendName(entry)
      const latest = reports.get(backend)
      if (!latest || observed.at >= latest.at) reports.set(backend, { ...observed, source: 'session', chatId: chat.chatId })
    }
    return reports
  }

  /** Every configured backend with its wire protocol (D28), default first. */
  backendList(): readonly { readonly name: string; readonly protocol: 'acp' | 'codex' }[] {
    return [...this.backends.values()]
      .map(b => ({ name: b.name, protocol: b.protocol === 'codex' ? 'codex' as const : 'acp' as const }))
      .sort((a, b) => (a.name === DEFAULT_BACKEND ? -1 : b.name === DEFAULT_BACKEND ? 1 : 0))
  }

  /**
   * Run `read` against a Codex connection of `backend` (D28): a live pooled
   * one when any chat of that backend has a live process (borrowed, not
   * claimed: the reads are read-only and may run beside a turn), else a
   * temporary `app-server` opened in usage mode (initialize only, no thread)
   * in the user's home directory and disposed afterwards. The temporary
   * process never joins the pool or the registry.
   * @throws when the backend is unknown or not a Codex backend, or the read fails.
   */
  async withCodexUsage<T>(backend: string, read: (conn: AcpConnection) => Promise<T>): Promise<T> {
    this.assertLive()
    const spec = this.backends.get(backend)
    if (spec === undefined) throw new Error(`acp-resume: unknown backend ${backend}`)
    if (spec.protocol !== 'codex' || spec.codex === undefined) throw new Error(`acp-resume: backend ${backend} is not a Codex backend`)
    for (const chat of this.live.values()) {
      const entry = this.registry.get(chat.chatId)
      if (entry === undefined || this.backendName(entry) !== backend) continue
      if (chat.closing !== undefined || chat.conn.processSettled || chat.conn.readRateLimits === undefined) continue
      return read(chat.conn)
    }
    const codex = spec.codex
    const conn = await openCodexConnection({
      ...spec.specBase,
      command: this.opts.dispatch?.executable?.(backend) ?? spec.specBase.command,
      cwd: homedir(),
      ...(codex.sandbox === undefined ? {} : { sandbox: codex.sandbox }),
      ...(codex.approvalPolicy === undefined ? {} : { approvalPolicy: codex.approvalPolicy }),
    }, { mode: 'usage' })
    try {
      return await read(conn)
    } finally {
      await this.disposeQuietly(conn)
    }
  }

  /** Open the bound backend's wire protocol (D25), applying live `backendDefaults` over static config (D48). */
  private connect(
    backend: BackendSpec,
    cwd: string,
    open: OpenAcpMode,
    signal: AbortSignal | undefined,
    source: 'start' | 'continuation',
    metaOverride?: Pick<AcpSessionSpec, 'requestMeta' | 'structuredResult'>,
  ): Promise<AcpConnection> {
    const checkedCommand = source === 'start' ? this.opts.dispatch?.executable?.(backend.name) : undefined
    const resolvedSteerMode = this.resolveSteerMode(backend)
    if (resolvedSteerMode !== undefined) this.backendSteerModeCache.set(backend.name, resolvedSteerMode)
    const base = {
      ...backend.specBase,
      ...(metaOverride?.requestMeta === undefined ? {} : { requestMeta: metaOverride.requestMeta }),
      ...(metaOverride?.structuredResult === true ? { structuredResult: true } : {}),
      cwd,
      command: checkedCommand ?? backend.specBase.command,
      ...(resolvedSteerMode === undefined ? {} : { steerMode: resolvedSteerMode }),
    }
    const liveDefault = this.opts.backendDefaults?.()[backend.name]
    const hasLiveDefault = Boolean(liveDefault?.model?.trim() || liveDefault?.effort?.trim())
    const effective = this.effectiveDefaultsFor(backend)
    if (backend.protocol !== 'codex') {
      if (!hasLiveDefault) return openAcpConnection(base, open, signal)
      const cli = commandKind(backend.specBase.command)
      const useSession = backend.modelSelect === 'session'
        || backend.specBase.sessionModel !== undefined
        || backend.specBase.sessionEffort !== undefined
        || cli === 'agy'
        || (cli === 'kiro-cli' && (backend.agentEngine ?? 'v3') === 'v3')
      const args = backend.rawArgs !== undefined
        ? buildChildArgs(backend.rawArgs, {
            engine: backend.agentEngine ?? 'v3',
            modelSelect: useSession ? 'session' : 'flag',
            ...(effective.model === undefined ? {} : { model: effective.model }),
            ...(effective.effort === undefined ? {} : { effort: effective.effort }),
          })
        : base.args
      const acpSpec: AcpSessionSpec = {
        ...base,
        args,
        ...(useSession ? {
          ...(effective.model === undefined ? {} : { sessionModel: effective.model }),
          ...(effective.effort === undefined ? {} : { sessionEffort: effective.effort }),
          ...(effective.effort === undefined ? {} : { effortOptionId: cli === 'agy' ? 'thought_level' : 'effortLevel' }),
        } : {}),
      }
      return openAcpConnection(acpSpec, open, signal)
    }
    const codex = backend.codex
    if (codex === undefined) throw new Error(`acp-resume: missing settings for Codex backend ${backend.name}`)
    // Resume preserves the thread model unless explicitly overridden. If D6 replaces
    // a lost thread without an override, app-server uses its own model settings.
    const model = effective.model ?? (source === 'start' ? this.opts.dispatch?.model?.(backend.name) : undefined)
    if (source === 'start' && backend.automatic && model === undefined) throw new Error(`acp-resume: no usable default model for Codex backend ${backend.name}`)
    return openCodexConnection({
      ...base,
      ...(model === undefined ? {} : { codexModel: model }),
      ...(codex.sandbox === undefined ? {} : { sandbox: codex.sandbox }),
      ...(codex.approvalPolicy === undefined ? {} : { approvalPolicy: codex.approvalPolicy }),
      ...(effective.effort === undefined ? {} : { codexEffort: effective.effort }),
    }, open, signal)
  }

  private assertSameAgent(entry: RegistryEntry): void {
    const { command, args } = this.specFor(entry)
    // Engine/model/effort are not part of the fingerprint (D19): saved sessions
    // load across engines, and `auto` already swaps models within a session.
    if (entry.command === command && Array.isArray(entry.args) && sameArgs(stripVolatileFlags(entry.args), stripVolatileFlags(args))) return
    throw new Error(
      `acp-resume: chat ${entry.chatId} was recorded for agent ${JSON.stringify([entry.command, ...(Array.isArray(entry.args) ? entry.args : [])])}, `
      + `but the plugin is now configured for ${JSON.stringify([command, ...args])}; the saved session belongs to another agent and was not loaded. `
      + 'Restore the old command/args to continue it, or start a new chat.',
    )
  }

  private async release(chatId: string, chat: LiveChat): Promise<void> {
    this.recordBackendChoices(chatId, chat.conn.sessionChoices)
    if (chat.conn.sessionTitle === null) {
      this.sessionTitles.delete(chatId)
    } else if (typeof chat.conn.sessionTitle === 'string' && chat.conn.sessionTitle !== '') {
      this.sessionTitles.set(chatId, chat.conn.sessionTitle)
    }
    this.clearIdleTimer(chat)
    await this.cancelInFlight(chat)
    try {
      await chat.conn.dispose()
    } finally {
      // Leave the live table only after the process is gone (or its teardown
      // failed): until then a send sees `closing` and waits instead of opening
      // a second process on the same remote session.
      if (this.live.get(chatId) === chat) this.live.delete(chatId)
    }
  }

  /**
   * Cancel the chat's in-flight turn, if any (D6): best-effort `session/cancel`,
   * then up to `disposeGraceMs` for the turn to settle. The turn settles
   * `aborted` once the agent answers the cancel or its process is torn down;
   * the caller owns that teardown.
   */
  private async cancelInFlight(chat: LiveChat): Promise<void> {
    if (chat.busyPromise === undefined) return
    chat.conn.notifyCancel()
    await settleWithin(chat.busyPromise, this.opts.specBase.disposeGraceMs)
  }

  /** Apply any per-chat reconnect override on top of configured defaults after openLoad/openNew (D44/D48). */
  private async applyReconnectOverride(chatId: string, backend: BackendSpec, conn: AcpConnection, signal: AbortSignal | undefined): Promise<void> {
    if (backend.protocol === 'codex' || !conn.setSelection) return
    const override = this.reconnectOverrides.get(chatId)
    if (!override) return
    const defaults = this.effectiveDefaultsFor(backend)
    if (override.model !== undefined && !signal?.aborted) {
      const needsModel = defaults.model !== undefined || conn.sessionChoices?.model?.current !== override.model
      if (needsModel) {
        try { await conn.setSelection('model', override.model) } catch (error: unknown) { this.report(error) }
      }
    }
    if (override.effort !== undefined && !signal?.aborted) {
      const currentEffort = conn.sessionChoices?.effort && conn.sessionChoices.effort !== 'not-offered' ? conn.sessionChoices.effort.current : undefined
      const needsEffort = defaults.effort !== undefined || override.model !== undefined || currentEffort !== override.effort
      if (needsEffort) {
        try { await conn.setSelection('effort', override.effort) } catch (error: unknown) { this.report(error) }
      }
    }
  }

  private entryMeta(entry: RegistryEntry): Pick<AcpSessionSpec, 'requestMeta' | 'structuredResult'> | undefined {
    if (entry.requestMeta === undefined && entry.structuredResult !== true) return undefined
    return {
      ...(entry.requestMeta === undefined ? {} : { requestMeta: entry.requestMeta }),
      ...(entry.structuredResult === true ? { structuredResult: true } : {}),
    }
  }

  /** Reconnect a saved remote session, or skip load after repeated failed turns (D6). */
  private async reopen(entry: RegistryEntry, signal: AbortSignal | undefined, forceFresh: boolean): Promise<{ conn: AcpConnection; freshSessionReason: FreshSessionReason | undefined; lost?: Error }> {
    const backend = this.backendFor(entry)
    if (forceFresh) {
      const conn = await this.connect(backend, entry.cwd, { mode: 'new' }, signal, 'continuation', this.entryMeta(entry))
      await this.applyReconnectOverride(entry.chatId, backend, conn, signal)
      return { conn, freshSessionReason: 'repeated-errors' }
    }
    try {
      const conn = await this.connect(backend, entry.cwd, { mode: 'load', sessionId: entry.remoteSessionId }, signal, 'continuation', this.entryMeta(entry))
      await this.applyReconnectOverride(entry.chatId, backend, conn, signal)
      return { conn, freshSessionReason: undefined }
    } catch (error: unknown) {
      // Only a proven missing session is replaced; any other rejection keeps the binding (D6).
      if (!isLoadSessionMissing(error) || (entry.requestMeta?.sessionNew?.managed_agent_v1 !== undefined && !entry.structuredResult)) throw error
      this.assertLive()
      const conn = await this.connect(backend, entry.cwd, { mode: 'new' }, signal, 'continuation')
      await this.applyReconnectOverride(entry.chatId, backend, conn, signal)
      return { conn, freshSessionReason: 'load-rejected', lost: error }
    }
  }

  /** Track a settled outcome for the volatile repeated-error fallback threshold (D6). */
  private recordSettledTurn(chatId: string, stopReason: string): void {
    if (stopReason === 'error') {
      this.consecutiveErrorTurns.set(chatId, (this.consecutiveErrorTurns.get(chatId) ?? 0) + 1)
    } else {
      this.consecutiveErrorTurns.delete(chatId)
    }
  }

  /** Dispose an untracked connection; a teardown failure is reported, never thrown. */
  private async disposeQuietly(conn: AcpConnection): Promise<void> {
    await conn.dispose().catch((error: unknown) => { this.report(error) })
  }

  /** Dispose a connection that must not join the pool, then reject with `reason`. */
  private async discard(conn: AcpConnection, reason: string): Promise<never> {
    await this.disposeQuietly(conn)
    throw new Error(reason)
  }

  /** Mirror an entry into the chat's turn log, unless the chat was purged meanwhile (no log may outlive its record). */
  private logEntry(chatId: string, input: LogEntryInput): void {
    if (this.registry.get(chatId) === undefined) return
    this.turnLog.append(chatId, input)
  }

  private logReconnectFailed(chatId: string, message: string, error: unknown): void {
    this.logEntry(chatId, { kind: 'event', event: 'reconnect-failed', at: Date.now(), message, error: toError(error).message })
  }

  private report(error: unknown): void {
    try { this.opts.specBase.onError?.(toError(error), 'error') } catch { /* sink cannot replace the failure */ }
  }

  private assertLive(): void {
    if (this.disposed) throw new Error('acp-resume: pool already disposed')
  }

  private track(chatId: string, conn: AcpConnection): void {
    const chat: LiveChat = { chatId, conn, receiveText, receiveEvent, idleTimer: undefined, busy: false, busyPromise: undefined, inFlight: undefined, closing: undefined }
    this.live.set(chatId, chat)
    this.recordBackendChoices(chatId, conn.sessionChoices)
    this.armIdle(chat)
  }

  private armIdle(chat: LiveChat): void {
    // A released (or replaced) chat object must not re-arm a timer.
    if (chat.busy || chat.closing !== undefined || this.live.get(chat.chatId) !== chat) return
    this.clearIdleTimer(chat)
    chat.idleTimer = setTimeout(() => {
      this.close(chat.chatId).catch((error: unknown) => { this.report(error) })
    }, this.opts.idleTimeoutMs)
    chat.idleTimer.unref()
  }

  private clearIdleTimer(chat: LiveChat): void {
    if (chat.idleTimer !== undefined) {
      clearTimeout(chat.idleTimer)
      chat.idleTimer = undefined
    }
  }
}
