/**
 * Host half of the persistent-chat side panel (D15, PANEL-DESIGN §3.6.1). A
 * Cordis service under key `acpResume` exposes Remote methods over the
 * official Typert Gateway's source-mode discovery, so no generated artifact is
 * needed: `acpResume/list`, `acpResume/close`, and `acpResume/purge` (wire
 * name `purge`, not `remove`, which collides with the Client namespace
 * service; §3.6.0 #2), plus the detail page's reads (D18): `acpResume/turns`
 * (one chat's registry row and its newest turn-log entries as previews) and
 * `acpResume/turn` (one entry in full), `acpResume/usage` (D28: every
 * backend's quota through the shared cache), and `acpResume/workflows` (D29:
 * one session's running and recent workflow runs). Backend readiness has a
 * side-effect-free `acpResume/backends` snapshot and an explicit bounded
 * `acpResume/checkBackends` action. The panel owns no state. Source-mode
 * parameters accept a missing field as `undefined`, so
 * every method validates its own arguments.
 * @module dsh-acp-resume/panel
 */

import { homedir } from 'node:os'
import type { Context } from '@deepseek-ai/cordis'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type { BackendStatusService, BackendStatusSnapshot } from './backend-status.js'
import { AcpSteerUnsupportedError } from './connection.js'
import type { FailureKind } from './failure-class.js'
import type { LiveFrame } from './live-buffer.js'
import type { ChatOptions } from './chat-options.js'
import type { PermissionRequestResolver } from './permission-request.js'
import type { AcpSessionPool, PooledChatInfo, PoolSendHooks, SessionWorkflows } from './pool.js'
import type { PanelFeatures } from './panel-features.js'
import { readSessionPresetFallback, restoreSessionDispatcherPreset, type SessionPresetFallback } from './preset-fallback.js'
import { entryTeam } from './roster.js'
import { DEFAULT_TEAM_ID, readWorkspaceTeams, type NamedTeamConfig, type Step, type Template } from './team-config.js'
import { definedRoleNames } from './team-view.js'
import { jobLabel, runTurnAsJob, type ChatJobsFace } from './tools.js'
import type { LogEntry } from './turn-log.js'
import type { BackendUsage, UsageService } from './usage.js'
import type { AcpEvent } from './event-bus.js'
import type { EventDelivery, EventSinkDispatcher } from './event-sinks.js'
import type { WorkflowRuntime } from './workflow-runtime.js'
import type { WorkflowMemberOutput } from './output-store.js'
import type { WorkflowCheckpoint } from './workflow-checkpoint.js'
import type { WorkflowResult } from './workflow-engine.js'
import { resumeWorkflowFromCheckpoint } from './tools.js'

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface RemoteErrorDetailsMap {
    /** The chatId names no chat in the registry (already purged, or never existed). */
    'acp-resume/unknown-chat': { readonly chatId: string }
    /** The chat exists but its turn log holds no entry with this seq (never written, or trimmed away). */
    'acp-resume/unknown-turn': { readonly chatId: string; readonly seq: number }
    /** The owning DSH session has no live Agent, so a background job cannot be mounted on it (D85). */
    'acp-resume/owner-not-live': { readonly chatId: string; readonly ownerSessionId: string }
    /** Background jobs service or controller is unavailable for the owning session (D85). */
    'acp-resume/job-unavailable': Record<string, never>
    /** The owning session has reached its concurrent background job limit (D85). */
    'acp-resume/job-limit': Record<string, never>
    /** A turn is already in flight on this chat, or a role is already provisioning (D6/D85/D89). */
    'acp-resume/chat-busy': { readonly chatId?: string }
    /** The chat's backend does not support mid-turn steering (D85). */
    'acp-resume/steer-unsupported': { readonly chatId: string }
    /** No turn is currently in flight on this chat; send a new message instead (D85). */
    'acp-resume/no-in-flight': { readonly chatId: string }
    /** Direct chat start requested a backend that is not configured (D89). */
    'acp-resume/unknown-backend': Record<string, never>
    /** Direct chat start failed because the backend CLI requires sign-in (D89). */
    'acp-resume/login-required': Record<string, never>
    /** Direct chat start failed because the backend executable is unavailable (D89). */
    'acp-resume/backend-unavailable': Record<string, never>
    /** Direct role start requires a session workspace directory (D89). */
    'acp-resume/workspace-required': Record<string, never>
    /** Direct chat start failed for an unclassified reason (D31/D89). */
    'acp-resume/start-failed': Record<string, never>
  }
}

/** Cordis service key and wire namespace of the panel Remote methods. */
export const PANEL_SERVICE_KEY = 'acpResume'

/** Characters of a message or answer carried in a preview (D47: raised from 120 to 320). */
export const PREVIEW_CHARS = 320
/** Entries `turns` returns when `limit` is omitted. */
export const DEFAULT_TURNS_LIMIT = 50
/** Largest `limit` `turns` accepts. */
export const MAX_TURNS_LIMIT = 200

/** One turn as the detail list shows it: previews, with flags telling whether the full text is longer. */
export interface TurnSummary {
  readonly seq: number
  readonly kind: 'turn'
  readonly startedAt: number
  readonly at: number
  readonly message: string
  readonly output: string
  /** The full message is longer than the preview. */
  readonly messageMore: boolean
  readonly outputMore: boolean
  /** Non-empty line count of the full answer text in the turn log (D47, optional for older hosts). */
  readonly outputLines?: number
  readonly stopReason: string
  readonly freshSession: boolean
  readonly diagnostic?: string
  /** Host-classified failure reason for an `error` turn (D50); absent otherwise. */
  readonly failureKind?: FailureKind
  /**
   * Structured blocks the full entry carries (D58); absent when the record has
   * none (older records and text-only turns). The blocks themselves come only
   * with `turn(chatId, seq)`, so the polled list stays small.
   */
  readonly blockCount?: number
  /**
   * The full entry carries a plan, a usage report, or `blocksTruncated` (D58 review #6): text-only
   * turns store no blocks, so without this flag their plan and usage would never be fetched.
   */
  readonly hasMeta?: true
}

/** A reconnect event as the detail list shows it. */
export interface EventSummary {
  readonly seq: number
  readonly kind: 'event'
  readonly event: 'session-lost' | 'session-reset-after-errors' | 'reconnect-failed'
  readonly at: number
  readonly message?: string
  readonly error?: string
}

export interface RunningSummary {
  readonly kind: 'running'
  /** Full user message, held only in memory; the client owns presentation truncation. */
  readonly message: string
  readonly startedAt: number
}

/** One valid workspace team shown in the sidebar switcher (D57). */
export interface PanelTeamOption {
  readonly id: string
  readonly label?: string
  readonly roleCount: number
  /** Roster-bound chats of the viewing session in this team. */
  readonly provisionedCount: number
  /** Currently running roster-bound chats of the viewing session in this team. */
  readonly runningCount: number
}

/** Session-scoped workspace team view returned by `acpResume/teamState` and `acpResume/setTeam` (D57). */
export interface SessionTeamState {
  /** Active team id for this session; absent when no usable team exists or multiple named teams have no default. */
  readonly activeTeam?: string
  /** Valid teams in the workspace (`default` first when present). */
  readonly teams: readonly PanelTeamOption[]
  /** Defined role names of `activeTeam` in configuration order. */
  readonly definedRoles: readonly string[]
  /** Invalid team files in the same workspace root (id + error summary only). */
  readonly errors?: readonly { readonly id: string; readonly error: string }[]
}

/** Structured, read-only team configuration exposed to the orchestration plugin. */
export interface TeamConfigView {
  readonly team: string
  readonly roles: readonly {
    readonly name: string
    readonly backend?: string
    readonly summary?: string
    readonly meta?: Readonly<Record<string, unknown>>
  }[]
  readonly templates: readonly TeamTemplateView[]
}

export interface TeamTemplateView {
  readonly name: string
  readonly description: string
  readonly meta?: Readonly<Record<string, unknown>>
  readonly steps: readonly TeamTemplateStepView[]
}

export interface TeamTemplateStepView {
  readonly id: string
  readonly title?: string
  readonly meta?: Readonly<Record<string, unknown>>
  readonly ask?: unknown
  readonly onError?: string
  readonly parallel?: readonly {
    readonly role: string
    readonly prompt?: string
    readonly meta?: Readonly<Record<string, unknown>>
  }[]
  readonly merge?:
    | { readonly mode: 'return_to_model' }
    | { readonly mode: 'role'; readonly role: string; readonly prompt?: string }
}

function teamTemplateStep(step: Step): TeamTemplateStepView {
  const common = {
    id: step.id,
    ...(step.title === undefined ? {} : { title: step.title }),
    ...(step.meta === undefined ? {} : { meta: step.meta }),
    ...(step.ask === undefined ? {} : { ask: step.ask }),
    ...(step.onError === undefined ? {} : { onError: step.onError }),
  }
  if ('parallel' in step) {
    return {
      ...common,
      parallel: step.parallel.map(member => ({
        role: member.role,
        ...(member.prompt === undefined ? {} : { prompt: member.prompt }),
        ...(member.meta === undefined ? {} : { meta: member.meta }),
      })),
    }
  }
  return { ...common, merge: step.merge }
}

function teamTemplateView(template: Template): TeamTemplateView {
  return {
    name: template.name,
    description: template.description,
    ...(template.meta === undefined ? {} : { meta: template.meta }),
    steps: template.steps.map(teamTemplateStep),
  }
}

function teamConfigView(active: NamedTeamConfig): TeamConfigView {
  return {
    team: active.id,
    roles: active.roles.map(role => ({
      name: role.name,
      ...(role.backend === undefined ? {} : { backend: role.backend }),
      ...(role.summary === undefined ? {} : { summary: role.summary }),
      ...(role.meta === undefined ? {} : { meta: role.meta }),
    })),
    templates: active.templates.map(teamTemplateView),
  }
}

/** One workflow run as the detail page sees it. */
export interface WorkflowRunView {
  readonly runId: string
  readonly template?: string
  readonly ownerSessionId?: string
  readonly status: 'running' | 'completed' | 'failed' | 'aborted' | 'suspended' | 'blocked' | 'interrupted' | 'unknown'
  readonly startedAt?: number
  readonly endedAt?: number
  readonly error?: string
  readonly steps: readonly { readonly id: string; readonly members: readonly { readonly role: string; readonly chatId?: string; readonly outcome?: string }[] }[]
  readonly pendingAsk?: WorkflowCheckpoint['pendingAsk']
}

/** What `acpResume/turns` returns. */
export interface ChatTurns {
  /** The chat's registry row (liveness, label, counts), so the page needs no second call. */
  readonly chat: PooledChatInfo
  /** Newest retained log entries, oldest first, with a volatile running entry first when present. */
  readonly entries: readonly (RunningSummary | TurnSummary | EventSummary)[]
  /** Retained log entries only; the synthetic running item is not counted. */
  readonly total: number
}

function preview(text: string): { text: string; more: boolean } {
  const trimmed = text.trim()
  const chars = Array.from(trimmed)
  return chars.length > PREVIEW_CHARS
    ? { text: chars.slice(0, PREVIEW_CHARS).join(''), more: true }
    : { text: trimmed, more: false }
}

/** Characters of a chat title the panel shows: the registry's first-turn title cap, applied to agent-reported titles too (D58 review #16). */
export const PANEL_TITLE_MAX_CHARS = 40
/** Maximum code points of the user's sidebar prompt kept in the leading job output notice (D85/D94). */
export const PANEL_SEND_EXCERPT_MAX = 200

/** Dedicated job kind for user-initiated sidebar sends synced to the owning session (D94). */
export const PANEL_SYNC_JOB_KIND = 'acp-user-chat' as const

/** Job label prefix surfacing user-initiated sync semantics even when output is not inlined (D94). */
export const PANEL_SYNC_LABEL_PREFIX = '[用户主动对话·仅同步]'

/**
 * Leading context notice written into the background job output when the user
 * explicitly opts in to syncing a sidebar turn to the owning main session (D85/D94).
 * States clearly that this was a user-initiated conversation synced for context
 * rather than a model-dispatched task to continue scheduling.
 */
export function formatPanelSendNotice(message: string): string {
  const collapsed = message.trim().replace(/\s+/g, ' ')
  const chars = Array.from(collapsed)
  const excerpt = chars.length > PANEL_SEND_EXCERPT_MAX
    ? `${chars.slice(0, PANEL_SEND_EXCERPT_MAX).join('')}…`
    : collapsed
  return `[用户从右侧栏主动发起对话，非你的派工任务；仅同步结果作背景参考，除非用户在指令中明确要求，否则不要自行继续派工或展开下一步调度]\n指令：${excerpt}\n`
}

/** Optional host dependencies enabling sidebar direct send / steer (D85/D89). */
export interface PanelChatDeps {
  /** Live getter for `ctx.jobs` so service reloads take effect without recreating the panel service. */
  readonly jobs?: () => ChatJobsFace | undefined
  /** Resolve a `permission: ask` bridge for the owning DSH session's live Agent. */
  readonly permissionResolverFor?: (ownerSessionId: string) => PermissionRequestResolver | undefined
  /**
   * Resolve fresh transient metadata (e.g. a managed expert's short-lived chat
   * binding grant) before a direct sidebar send. Called on both the quiet and
   * the notifyOwner paths; anything returned is used for this send only and
   * never persisted to the chat registry.
   */
  readonly prepareDirectSend?: (ownerSessionId: string, chatInfo: PooledChatInfo) => Promise<{
    turnMeta?: Record<string, unknown>
    requestMeta?: {
      sessionNew?: Record<string, unknown>
      sessionLoad?: Record<string, unknown>
    }
  } | undefined>
}

/** Options for opening a direct ACP chat from the right sidebar (D89). */
export interface PanelStartOptions {
  readonly backend?: string
  readonly role?: string
}

/** Result returned by `acpResume/start` (D89). */
export interface PanelStartResult {
  readonly chatId: string
  readonly backend: string
  readonly backendDisplay: string
  readonly role?: string
  readonly fallbackNotice?: string
}

/** Result returned by `acpResume/send` (D85/D89). */
export interface PanelSendResult {
  readonly jobId?: string
  readonly direct?: true
}

/** The row with its title cut to {@link PANEL_TITLE_MAX_CHARS} code points; the same object when it already fits. */
function shownTitle(chat: PooledChatInfo): PooledChatInfo {
  if (chat.title === undefined) return chat
  const chars = Array.from(chat.title)
  return chars.length <= PANEL_TITLE_MAX_CHARS ? chat : { ...chat, title: chars.slice(0, PANEL_TITLE_MAX_CHARS).join('') }
}

function countNonEmptyLines(text: string): number {
  return text.split('\n').filter(line => line.trim() !== '').length
}

function summarize(entry: LogEntry): TurnSummary | EventSummary {
  if (entry.kind === 'event') {
    return {
      seq: entry.seq, kind: 'event', event: entry.event, at: entry.at,
      ...(entry.message === undefined ? {} : { message: preview(entry.message).text }),
      ...(entry.error === undefined ? {} : { error: entry.error }),
    }
  }
  const message = preview(entry.message)
  const output = preview(entry.output)
  return {
    seq: entry.seq, kind: 'turn', startedAt: entry.startedAt, at: entry.at,
    message: message.text, output: output.text,
    messageMore: message.more || entry.messageTruncated === true,
    outputMore: output.more || entry.outputTruncated === true,
    outputLines: countNonEmptyLines(entry.output),
    stopReason: entry.stopReason, freshSession: entry.freshSession,
    ...(entry.diagnostic === undefined ? {} : { diagnostic: entry.diagnostic }),
    ...(entry.failureKind === undefined ? {} : { failureKind: entry.failureKind }),
    ...(entry.blocks === undefined || entry.blocks.length === 0 ? {} : { blockCount: entry.blocks.length }),
    ...(entry.plan !== undefined || entry.usage !== undefined || entry.blocksTruncated === true ? { hasMeta: true as const } : {}),
  }
}

/** Configuration-only Remote available for the entire host plugin lifetime (D35). */
export class AcpResumeInfoService extends TypertRemoteService {
  constructor(ctx: Context, private readonly panelFeatures: PanelFeatures) {
    super(ctx, 'acpResumeInfo')
  }

  /** Read effective feature switches without allocating a pool or probing a backend. */
  @Remote
  features(): PanelFeatures {
    return { ...this.panelFeatures }
  }
}

/** Panel Remote surface over one session pool. */
export class AcpResumePanelService extends TypertRemoteService {
  /** Abort controllers for in-flight direct turns so service teardown cancels cleanly. */
  private readonly directControllers = new Set<AbortController>()

  /**
   * Register under {@link PANEL_SERVICE_KEY}; the registration follows `ctx`'s fiber.
   * @param ctx - owning Cordis context.
   * @param pool - the plugin's session pool, the single source of truth.
   * @param usageService - optional quota data owner.
   * @param backendStatus - optional readiness data owner and bounded checker.
   */
  constructor(
    ctx: Context,
    private readonly pool: AcpSessionPool,
    private readonly usageService?: UsageService,
    private readonly backendStatus?: BackendStatusService,
    private readonly workspaceDirFor?: (sessionId: string) => Promise<string | undefined> | string | undefined,
    private readonly rolesEnabled: () => boolean = () => true,
    private readonly presetFallback: {
      read(sessionId: string): Promise<SessionPresetFallback>
      restore(sessionId: string): Promise<SessionPresetFallback>
    } = {
      read: sessionId => readSessionPresetFallback(ctx, sessionId),
      restore: sessionId => restoreSessionDispatcherPreset(ctx, sessionId),
    },
    private readonly panelChat?: PanelChatDeps,
    private readonly workflowRuntime?: WorkflowRuntime,
    private readonly eventSinks?: EventSinkDispatcher,
  ) {
    super(ctx, PANEL_SERVICE_KEY)
    ctx.effect(() => () => {
      for (const controller of this.directControllers) controller.abort(new Error('acp-resume: panel service disposed'))
      this.directControllers.clear()
    }, 'dsh-acp-resume.panel-direct-turns')
  }

  /** The panel row; `direct` comes from the registry through the pool (D93). */
  private projectChat(chat: PooledChatInfo): PooledChatInfo {
    return shownTitle(chat)
  }

  /** Read the current readiness snapshot without starting discovery or any process. */
  @Remote
  backends(): BackendStatusSnapshot {
    return this.withLiveReports(this.backendStatus?.snapshot() ?? { backends: [], checking: false, dispatchEnabled: false })
  }

  /** An explicit user action; the readiness service owns the probe limits and cleanup. */
  @Remote
  async checkBackends(): Promise<BackendStatusSnapshot> {
    return this.backendStatus ? this.withLiveReports(await this.backendStatus.check()) : this.backends()
  }

  private withLiveReports(snapshot: BackendStatusSnapshot): BackendStatusSnapshot {
    const live = this.pool.liveBackendReports()
    if (!live.size) return snapshot
    return { ...snapshot, backends: snapshot.backends.map(row => {
      const report = live.get(row.id)
      return report ? { ...row, report } : row
    }) }
  }

  /**
   * One session's workflows (D29): running in this pool instance, and the newest finished ones.
   * @param ownerSessionId - the DSH session the panel shows.
   */
  @Remote
  workflows(ownerSessionId: string): SessionWorkflows {
    if (typeof ownerSessionId !== 'string' || ownerSessionId === '') {
      throw new RemoteError('gateway/bad-request', 'acp-resume: ownerSessionId must be a non-empty string', {})
    }
    return this.pool.listWorkflows(ownerSessionId)
  }

  /**
   * Live lifecycle events for one DSH session. The stream starts with the
   * matching snapshot and then pushes each new event; a client can filter by
   * `types` on its side.
   */
  @Remote({ mode: 'stream' })
  async *watchEvents(ownerSessionId: string, signal: AbortSignal): AsyncIterable<AcpEvent> {
    if (this.workflowRuntime === undefined) return
    if (typeof ownerSessionId !== 'string' || ownerSessionId === '') {
      throw new RemoteError('gateway/bad-request', 'acp-resume: ownerSessionId must be a non-empty string', {})
    }
    yield* this.workflowRuntime.bus.watch({ ownerSessionId }, signal)
  }

  /**
   * One run's full state: a running/recent pool entry, or a suspended
   * checkpoint. `ownerSessionId` narrows the pool search; without it a
   * suspended checkpoint can still be resolved by run id.
   */
  @Remote
  workflowRun(runId: string, ownerSessionId?: string): WorkflowRunView {
    if (typeof runId !== 'string' || runId === '') {
      throw new RemoteError('gateway/bad-request', 'acp-resume: runId must be a non-empty string', {})
    }
    if (ownerSessionId !== undefined) {
      if (typeof ownerSessionId !== 'string' || ownerSessionId === '') {
        throw new RemoteError('gateway/bad-request', 'acp-resume: ownerSessionId must be a non-empty string when given', {})
      }
      const workflows = this.pool.listWorkflows(ownerSessionId)
      const running = workflows.running.find(run => run.runId === runId)
      if (running !== undefined) {
        return {
          runId,
          template: running.template,
          ownerSessionId,
          status: 'running',
          startedAt: running.startedAt,
          steps: running.steps,
        }
      }
      const recent = workflows.recent.find(run => run.runId === runId)
      if (recent !== undefined) {
        return {
          runId,
          template: recent.template,
          ownerSessionId,
          status: recent.status,
          startedAt: recent.startedAt,
          ...(recent.endedAt === undefined ? {} : { endedAt: recent.endedAt }),
          ...(recent.error === undefined ? {} : { error: recent.error }),
          steps: recent.steps,
        }
      }
    }
    const checkpoint = this.workflowRuntime?.checkpoints.load(runId)
    if (checkpoint !== undefined) {
      return {
        runId,
        template: checkpoint.template,
        ownerSessionId: checkpoint.ownerSessionId,
        status: checkpoint.blocked !== undefined ? 'blocked' : 'suspended',
        startedAt: checkpoint.startedAt,
        endedAt: checkpoint.updatedAt,
        steps: checkpoint.done.map(step => ({
          id: step.id,
          members: 'results' in step
            ? Object.entries(step.results).map(([role, value]) => ({ role, ...(typeof value === 'string' ? { outcome: 'completed' } : { outcome: 'failed' }) }))
            : [],
        })),
        pendingAsk: checkpoint.pendingAsk,
      }
    }
    return { runId, status: 'unknown', steps: [] }
  }

  /** Full untruncated output for one member, or undefined when it was not stored. */
  @Remote
  workflowOutput(runId: string, stepId: string, role: string): WorkflowMemberOutput | undefined {
    if (this.workflowRuntime === undefined) return undefined
    if (typeof runId !== 'string' || runId === '' || typeof stepId !== 'string' || stepId === '' || typeof role !== 'string' || role === '') {
      throw new RemoteError('gateway/bad-request', 'acp-resume: runId, stepId and role must be non-empty strings', {})
    }
    return this.workflowRuntime.outputs.read(runId, stepId, role)
  }

  /** Abort a running run, or discard a suspended checkpoint. */
  @Remote
  cancelWorkflow(runId: string): { readonly cancelled: boolean } {
    if (this.workflowRuntime === undefined) return { cancelled: false }
    if (typeof runId !== 'string' || runId === '') {
      throw new RemoteError('gateway/bad-request', 'acp-resume: runId must be a non-empty string', {})
    }
    const cancelled = this.workflowRuntime.cancel(runId)
    const checkpoint = this.workflowRuntime.checkpoints.load(runId)
    if (checkpoint !== undefined) {
      this.workflowRuntime.checkpoints.remove(runId)
      this.workflowRuntime.emit({
        type: 'workflow.finished',
        ownerSessionId: checkpoint.ownerSessionId,
        runId,
        template: checkpoint.template,
        stepId: checkpoint.pendingAsk?.sourceStep,
        data: { status: 'aborted', reason: 'cancelled by the user' },
      })
    }
    return { cancelled: cancelled || checkpoint !== undefined }
  }

  /**
   * Resume a suspended run from the DSH page. The answer is injected into the
   * checkpoint and the workflow continues; the result is the same JSON shape
   * as `acp_workflow`.
   */
  @Remote
  async resumeWorkflow(
    runId: string,
    gateId: string,
    action: string,
    choice: string,
    text: string,
    sessionId?: string,
  ): Promise<WorkflowResult> {
    if (this.workflowRuntime === undefined) {
      throw new RemoteError('gateway/bad-request', 'acp-resume: workflow runtime is unavailable', {})
    }
    if (typeof runId !== 'string' || runId === '' || typeof gateId !== 'string' || gateId === '') {
      throw new RemoteError('gateway/bad-request', 'acp-resume: runId and gateId must be non-empty strings', {})
    }
    const checkpoint = this.workflowRuntime.checkpoints.load(runId)
    if (checkpoint === undefined) throw new RemoteError('gateway/bad-request', `acp-resume: workflow ${runId} has no suspended checkpoint`, {})
    if (checkpoint.pendingAsk?.gateId !== gateId) throw new RemoteError('gateway/bad-request', `acp-resume: workflow ${runId} is waiting on a different gate`, {})
    if (sessionId !== undefined && sessionId !== '' && checkpoint.ownerSessionId !== sessionId) {
      throw new RemoteError('gateway/bad-request', `acp-resume: workflow ${runId} belongs to another DSH session`, {})
    }
    const normalized = action === 'reject' ? 'reject' : action === 'rerun' ? 'rerun' : 'approve'
    return await resumeWorkflowFromCheckpoint(
      this.pool,
      this.workflowRuntime,
      checkpoint,
      normalized,
      typeof choice === 'string' ? choice : '',
      typeof text === 'string' ? text : '',
    )
  }

  /** Webhook sinks and their last delivery, for the integration panel. */
  @Remote
  sinks(): readonly { id: string; name?: string; enabled: boolean; url: string; events?: readonly string[]; last?: EventDelivery }[] {
    return this.eventSinks?.sinksView() ?? []
  }

  /** Newest webhook deliveries, newest first. */
  @Remote
  deliveries(limit: number): readonly EventDelivery[] {
    if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1) {
      throw new RemoteError('gateway/bad-request', 'acp-resume: limit must be a positive integer', {})
    }
    return this.eventSinks?.deliveries(limit) ?? []
  }

  /** Send one test event to a sink. */
  @Remote
  async testSink(sinkId: string): Promise<EventDelivery> {
    if (this.eventSinks === undefined) throw new RemoteError('gateway/bad-request', 'acp-resume: event sinks are not configured', {})
    if (typeof sinkId !== 'string' || sinkId === '') throw new RemoteError('gateway/bad-request', 'acp-resume: sinkId must be a non-empty string', {})
    return await this.eventSinks.testSink(sinkId)
  }

  /** Re-deliver one recorded event payload. */
  @Remote
  async retryDelivery(deliveryId: string): Promise<EventDelivery> {
    if (this.eventSinks === undefined) throw new RemoteError('gateway/bad-request', 'acp-resume: event sinks are not configured', {})
    if (typeof deliveryId !== 'string' || deliveryId === '') throw new RemoteError('gateway/bad-request', 'acp-resume: deliveryId must be a non-empty string', {})
    return await this.eventSinks.retryDelivery(deliveryId)
  }

  /**
   * Every backend's quota (D28), through the shared usage cache.
   * @param refresh - skip the cache; omitted means use it.
   */
  @Remote
  async usage(refresh: boolean): Promise<readonly BackendUsage[]> {
    if (refresh !== undefined && typeof refresh !== 'boolean') {
      throw new RemoteError('gateway/bad-request', 'acp-resume: refresh must be a boolean', {})
    }
    if (this.usageService === undefined) return []
    return this.usageService.read(refresh === true ? { refresh: true } : {})
  }

  /** Every durable chat, live or released, as the pool reports it. */
  @Remote
  list(): readonly PooledChatInfo[] {
    return this.pool.listChats().map(chat => this.projectChat(chat))
  }

  /**
   * Open a new direct ACP chat from the right sidebar without going through the main model (D89).
   * Enforces D44 `requireSessionId`, resolves the owning session's workspace directory, starts either
   * a standalone backend chat or an unbound team role, and records new chats as direct in the
   * registry (D93) so sidebar sends default to `notifyOwner: false` (no main-session background
   * job) across restarts. Without a known workspace the chat opens in the user's home directory,
   * never the host process directory (the DSH profile directory in the desktop app).
   */
  @Remote
  async start(sessionId?: string, options?: PanelStartOptions): Promise<PanelStartResult> {
    const owner = this.requireSessionId(sessionId)
    if (options !== undefined && (typeof options !== 'object' || options === null || Array.isArray(options))) {
      throw new RemoteError('gateway/bad-request', 'acp-resume: start options must be an object', {})
    }
    const rawBackend = options?.backend
    const rawRole = options?.role
    if (rawBackend !== undefined && typeof rawBackend !== 'string') {
      throw new RemoteError('gateway/bad-request', 'acp-resume: backend must be a string', {})
    }
    if (rawRole !== undefined && typeof rawRole !== 'string') {
      throw new RemoteError('gateway/bad-request', 'acp-resume: role must be a string', {})
    }
    const backend = rawBackend?.trim() || undefined
    const role = rawRole?.trim() || undefined
    if (backend !== undefined && role !== undefined) {
      throw new RemoteError('gateway/bad-request', 'acp-resume: specify either backend or role, not both', {})
    }
    const dir = await this.workspaceDir(owner)
    try {
      if (role !== undefined) {
        if (!this.rolesEnabled()) {
          throw new RemoteError('gateway/bad-request', 'acp-resume: roles feature is disabled', {})
        }
        if (dir === undefined) {
          throw new RemoteError('acp-resume/workspace-required', 'workspace directory is unavailable for this session', {})
        }
        const route = this.pool.roleRoute(role, { ownerSessionId: owner, workspaceDir: dir })
        const alreadyBound = route.chatId !== undefined
        const permissionResolver = this.panelChat?.permissionResolverFor?.(owner)
        const chat = await this.pool.startForRole(role, { ownerSessionId: owner, workspaceDir: dir }, undefined, permissionResolver)
        if (!alreadyBound) this.pool.markDirect(chat.chatId)
        return {
          chatId: chat.chatId,
          backend: chat.backend,
          backendDisplay: chat.backendDisplay,
          role: chat.role ?? role,
          ...(chat.fallbackNotice === undefined ? {} : { fallbackNotice: chat.fallbackNotice }),
        }
      }
      // D93: the host process directory is the DSH profile directory in the desktop app; never start an agent there.
      const cwd = dir ?? homedir()
      const chat = await this.pool.start(cwd, undefined, {
        ownerSessionId: owner,
        ...(backend === undefined ? {} : { backend }),
        direct: true,
      })
      return {
        chatId: chat.chatId,
        backend: chat.backend,
        backendDisplay: chat.backendDisplay,
        ...(chat.fallbackNotice === undefined ? {} : { fallbackNotice: chat.fallbackNotice }),
      }
    } catch (error: unknown) {
      throw this.mapStartError(error)
    }
  }

  /**
   * Defined workspace role names for the viewing DSH session's active team
   * (D47 2026-11-27; D57 keeps this Remote signature for older clients).
   * @param sessionId - the DSH session viewing the panel.
   */
  @Remote
  async teamRoles(sessionId: string): Promise<readonly string[]> {
    const state = await this.buildTeamState(this.requireSessionId(sessionId))
    return state.definedRoles
  }

  /**
   * Full workspace team state for the viewing DSH session (D57, read-only):
   * valid teams with per-session provisioned/running counts, resolved active
   * team, its defined roles, and any invalid team file summaries.
   */
  @Remote
  async teamState(sessionId: string): Promise<SessionTeamState> {
    return this.buildTeamState(this.requireSessionId(sessionId))
  }

  /**
   * Read the active team as structured roles and workflow templates. The
   * orchestration plugin uses this instead of keeping its own role/step tables.
   */
  @Remote
  async teamConfig(sessionId: string): Promise<TeamConfigView> {
    const owner = this.requireSessionId(sessionId)
    const dir = await this.workspaceDir(owner)
    if (dir === undefined) {
      throw new RemoteError('gateway/bad-request', 'acp-resume: workspace team config was not found', {})
    }
    const workspace = readWorkspaceTeams(dir)
    const activeId =
      this.pool.resolveActiveTeam(owner, workspace) ??
      (workspace.teams.some(team => team.id === DEFAULT_TEAM_ID)
        ? DEFAULT_TEAM_ID
        : workspace.teams.length === 1
          ? workspace.teams[0]!.id
          : undefined)
    if (activeId === undefined) {
      throw new RemoteError('gateway/bad-request', 'acp-resume: no active team selected', {})
    }
    const active = workspace.teams.find(team => team.id === activeId)
    if (active === undefined) {
      throw new RemoteError('gateway/bad-request', `acp-resume: unknown team ${activeId}`, {})
    }
    return teamConfigView(active)
  }

  /**
   * Switch the viewing DSH session's in-memory active team (D57). Validates
   * `sessionId` at D44 tier A and requires `teamId` to name a valid team in
   * this session's workspace.
   */
  @Remote
  async setTeam(sessionId: string, teamId: string): Promise<SessionTeamState> {
    const owner = this.requireSessionId(sessionId)
    if (typeof teamId !== 'string' || !teamId.trim()) {
      throw new RemoteError('gateway/bad-request', 'acp-resume: teamId must be a non-empty string', {})
    }
    if (!this.rolesEnabled()) {
      throw new RemoteError('gateway/bad-request', 'acp-resume: roles feature is disabled', {})
    }
    const dir = await this.workspaceDir(owner)
    if (dir === undefined) {
      throw new RemoteError('gateway/bad-request', `acp-resume: unknown team ${teamId}`, {})
    }
    const workspace = readWorkspaceTeams(dir)
    if (!workspace.teams.some(team => team.id === teamId)) {
      throw new RemoteError('gateway/bad-request', `acp-resume: unknown team ${teamId}`, {})
    }
    this.pool.setActiveTeam(owner, teamId)
    return this.buildTeamStateFrom(owner, workspace)
  }

  private async workspaceDir(owner: string): Promise<string | undefined> {
    let dir: string | undefined
    try {
      dir = await this.workspaceDirFor?.(owner)
    } catch {
      return undefined
    }
    return typeof dir === 'string' && dir.trim() !== '' ? dir : undefined
  }

  private async buildTeamState(owner: string): Promise<SessionTeamState> {
    if (!this.rolesEnabled()) return { teams: [], definedRoles: [] }
    const dir = await this.workspaceDir(owner)
    if (dir === undefined) return { teams: [], definedRoles: [] }
    return this.buildTeamStateFrom(owner, readWorkspaceTeams(dir))
  }

  private buildTeamStateFrom(owner: string, workspace: ReturnType<typeof readWorkspaceTeams>): SessionTeamState {
    const roster = this.pool.listRoster(owner)
    const chatsById = new Map(this.pool.listChats().map(c => [c.chatId, c]))
    const provisioned = new Map<string, number>()
    const running = new Map<string, number>()
    for (const entry of roster) {
      const teamId = entryTeam(entry)
      provisioned.set(teamId, (provisioned.get(teamId) ?? 0) + 1)
      if (chatsById.get(entry.chatId)?.inFlight !== undefined) {
        running.set(teamId, (running.get(teamId) ?? 0) + 1)
      }
    }
    const teams: PanelTeamOption[] = workspace.teams.map(team => ({
      id: team.id,
      ...(team.label === undefined ? {} : { label: team.label }),
      roleCount: team.roles.length,
      provisionedCount: provisioned.get(team.id) ?? 0,
      runningCount: running.get(team.id) ?? 0,
    }))
    const activeTeam = this.pool.resolveActiveTeam(owner, workspace)
    const active = activeTeam === undefined ? undefined : workspace.teams.find(t => t.id === activeTeam)
    const definedRoles = definedRoleNames(active?.roles)
    const errors = workspace.errors.length === 0 ? undefined : workspace.errors.map(e => ({ id: e.id, error: e.error }))
    return {
      ...(activeTeam === undefined ? {} : { activeTeam }),
      teams,
      definedRoles,
      ...(errors === undefined ? {} : { errors }),
    }
  }

  /** Report whether the viewing session fell back from `acp-dispatcher` during startup (D60). */
  @Remote
  async presetStatus(sessionId: string): Promise<SessionPresetFallback> {
    return await this.presetFallback.read(this.requireSessionId(sessionId))
  }

  /** Switch a fallen-back blank session back to `acp-dispatcher` via DSH's `agentPresets.select` (D60). */
  @Remote
  async restoreDispatcher(sessionId: string): Promise<SessionPresetFallback> {
    return await this.presetFallback.restore(this.requireSessionId(sessionId))
  }

  /** Release the chat's process; its record stays and the next send reconnects. */
  @Remote
  async close(chatId: string, sessionId?: string): Promise<null> {
    await this.pool.close(this.ownedChat(chatId, sessionId))
    return null
  }

  /**
   * Release the chat's process and delete its record; it cannot reconnect afterwards.
   * With `remote` (D54) the remote session is deleted too; a failure there keeps every local record.
   * Older callers omit the third argument and get the original behaviour.
   */
  @Remote
  async purge(chatId: string, sessionId?: string, remote?: boolean): Promise<{ readonly remote?: 'deleted' | 'already-gone' }> {
    const id = this.ownedChat(chatId, sessionId)
    return await this.pool.remove(id, remote === true ? { remote: true } : {})
  }

  /**
   * One chat's registry row plus its newest turn-log entries as previews.
   * @param chatId - a known chat.
   * @param limit - how many newest entries to return (integer 1–{@link MAX_TURNS_LIMIT}); omitted means {@link DEFAULT_TURNS_LIMIT}.
   */
  @Remote
  turns(chatId: string, limit: number): ChatTurns {
    const id = this.knownChat(chatId)
    const count = limit === undefined ? DEFAULT_TURNS_LIMIT : limit
    if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 1 || count > MAX_TURNS_LIMIT) {
      throw new RemoteError('gateway/bad-request', `acp-resume: limit must be an integer from 1 to ${MAX_TURNS_LIMIT}`, {})
    }
    const all = this.pool.turnEntries(id)
    const chat = this.projectChat(this.pool.chatInfo(id) as PooledChatInfo)
    return {
      chat,
      entries: [
        ...(chat.inFlight === undefined ? [] : [{ kind: 'running' as const, message: chat.inFlight.message, startedAt: chat.inFlight.startedAt }]),
        ...all.slice(-count).map(summarize),
      ],
      total: all.length,
    }
  }

  /**
   * One turn-log entry in full (message and answer untruncated up to the log's caps).
   * @param chatId - a known chat.
   * @param seq - the entry's seq from a `turns` answer.
   */
  @Remote
  turn(chatId: string, seq: number): LogEntry {
    const id = this.knownChat(chatId)
    if (typeof seq !== 'number' || !Number.isSafeInteger(seq)) {
      throw new RemoteError('gateway/bad-request', 'acp-resume: seq must be an integer', {})
    }
    const entry = this.pool.turnEntries(id).find(candidate => candidate.seq === seq)
    if (entry === undefined) {
      throw new RemoteError('acp-resume/unknown-turn', `acp-resume: chat ${id} has no log entry ${seq}`, { chatId: id, seq })
    }
    return entry
  }

  /** Read-only like turns/turn. Keep sessionId in the SRC wire signature for existing viewers. */
  // A bare @Remote is unary under SRC reflection; watch requires the stream carrier.
  @Remote({ mode: 'stream' })
  async *watch(chatId: string, sessionId: string, signal: AbortSignal): AsyncIterable<LiveFrame> {
    const id = this.knownChat(chatId)
    if (signal.aborted) return
    const live = this.pool.subscribeLive(id)
    signal.addEventListener('abort', live.close, { once: true })
    try { yield* live.frames } finally {
      signal.removeEventListener('abort', live.close)
      live.close()
    }
  }

  /** Read the reported options available to this seat without calling the backend. */
  @Remote
  chatOptions(chatId: string, sessionId?: string): ChatOptions {
    return this.pool.chatOptions(this.ownedChat(chatId, sessionId))
  }

  /** Change the model on the existing idle connection and wait for backend confirmation. */
  @Remote
  async setChatModel(chatId: string, model: string, sessionId?: string): Promise<null> {
    const id = this.ownedChat(chatId, sessionId)
    return this.settingResult(this.pool.setChatModel(id, model))
  }

  /** Change effort within the catalog offered for the current model. */
  @Remote
  async setChatEffort(chatId: string, effort: string, sessionId?: string): Promise<null> {
    const id = this.ownedChat(chatId, sessionId)
    return this.settingResult(this.pool.setChatEffort(id, effort))
  }

  /**
   * Send a new message to an idle or released chat directly from the right sidebar (D85/D89/D94).
   * Enforces D44 seat ownership and D6 single-flight.
   * - Default (`notifyOwner` omitted or `false`, D94): run `pool.send` directly without mounting a
   *   host job so both dispatched and direct chats stay quiet on idle/cold main sessions without
   *   waking the main model. `permission: ask` bridges when the owning Agent is live and fails closed when cold.
   * - Explicit opt-in (`notifyOwner: true`): mount an `acp-user-chat` sync job on the owning DSH
   *   session with explicit non-dispatch label/notice semantics; cold owners are rejected honestly
   *   with `acp-resume/owner-not-live` without silently degrading.
   */
  @Remote
  async send(chatId: string, message: string, sessionId?: string, notifyOwner?: boolean): Promise<PanelSendResult> {
    const id = this.ownedChat(chatId, sessionId)
    const owner = this.requireSessionId(sessionId)
    if (typeof message !== 'string' || message.trim() === '') {
      throw new RemoteError('gateway/bad-request', 'acp-resume: message must be a non-empty string', {})
    }
    if (notifyOwner !== undefined && typeof notifyOwner !== 'boolean') {
      throw new RemoteError('gateway/bad-request', 'acp-resume: notifyOwner must be a boolean', {})
    }
    const shouldNotify = notifyOwner === true
    if (shouldNotify) {
      const jobs = this.panelChat?.jobs?.()
      if (jobs === undefined) {
        throw new RemoteError('acp-resume/job-unavailable', 'background jobs are unavailable for this session', {})
      }
      this.assertSendable(id)
      const sendMeta = await this.prepareSendMeta(owner, id)
      this.assertSendable(id)
      const info = this.pool.chatInfo(id)
      const chatDisplay = info?.role ?? info?.label ?? id
      const label = jobLabel(`${PANEL_SYNC_LABEL_PREFIX} ${chatDisplay}`, message)
      const leadingNotice = formatPanelSendNotice(message)
      const permissionResolver = this.panelChat?.permissionResolverFor?.(owner)
      const controller = new AbortController()
      const ownerId = owner as NonNullable<Parameters<ChatJobsFace['start']>[0]['owner']>
      try {
        const jobId = jobs.start({
          kind: PANEL_SYNC_JOB_KIND,
          label,
          owner: ownerId,
          run: job => ({
            done: runTurnAsJob(
              hooks => this.pool.send(id, message, controller.signal, { ...hooks, ...sendMeta }),
              controller.signal,
              job,
              permissionResolver,
              leadingNotice,
            ),
            cancel: (reason) => { controller.abort(new Error(reason ?? 'acp-resume: chat job killed')) },
          }),
        })
        return { jobId }
      } catch (error: unknown) {
        const code = error !== null && typeof error === 'object' ? Reflect.get(error, 'code') : undefined
        if (code === 'JOB_OWNER_NOT_LIVE') {
          throw new RemoteError('acp-resume/owner-not-live', 'owner session is not live', { chatId: id, ownerSessionId: owner })
        }
        if (code === 'JOB_CONTROLLER_UNAVAILABLE' || code === 'JOB_OWNER_REGISTRY_UNAVAILABLE') {
          throw new RemoteError('acp-resume/job-unavailable', 'background jobs are unavailable for this session', {})
        }
        if (code === 'JOB_LIMIT_REACHED') {
          throw new RemoteError('acp-resume/job-limit', 'background job limit reached for this session', {})
        }
        throw new RemoteError('gateway/bad-request', 'could not start background turn', {})
      }
    }

    // D89/D94 quiet direct send path: single-flight guard + direct pool.send without mounting a host job.
    this.assertSendable(id)
    const sendMeta = await this.prepareSendMeta(owner, id)
    // Re-check after awaiting the hook: a concurrent send may have claimed the chat meanwhile.
    this.assertSendable(id)
    const permissionResolver = this.panelChat?.permissionResolverFor?.(owner)
    const controller = new AbortController()
    this.directControllers.add(controller)
    const pending = this.pool.send(id, message, controller.signal, { permissionResolver, ...sendMeta })
    void pending.catch(() => undefined).finally(() => {
      this.directControllers.delete(controller)
    })
    return { direct: true }
  }

  /** Single-flight refusal mapped to the panel's error codes (D6/D89/D93). */
  private assertSendable(chatId: string): void {
    try {
      this.pool.assertSendable(chatId)
    } catch (error: unknown) {
      if (this.pool.chatInfo(chatId)?.inFlight !== undefined
        || (error instanceof Error && error.message.includes('already has a prompt in flight'))) {
        throw new RemoteError('acp-resume/chat-busy', 'chat already has a turn in flight', { chatId })
      }
      throw new RemoteError('gateway/bad-request', 'chat cannot accept a new message right now', {})
    }
  }

  /**
   * Ask the host for fresh transient send metadata before a direct sidebar
   * send. A hook failure becomes a clear bad-request without echoing the raw
   * error, so short-lived grants cannot leak through error text.
   */
  private async prepareSendMeta(owner: string, chatId: string): Promise<Pick<PoolSendHooks, 'turnMeta' | 'requestMeta'>> {
    const prepare = this.panelChat?.prepareDirectSend
    if (prepare === undefined) return {}
    const info = this.pool.chatInfo(chatId)
    if (info === undefined) return {}
    let prepared
    try {
      prepared = await prepare(owner, info)
    } catch {
      throw new RemoteError('gateway/bad-request', 'acp-resume: failed to refresh managed agent authorization for this chat; rediscover the expert and retry', {})
    }
    if (prepared === undefined) return {}
    return {
      ...(prepared.turnMeta === undefined ? {} : { turnMeta: prepared.turnMeta }),
      ...(prepared.requestMeta === undefined ? {} : { requestMeta: prepared.requestMeta }),
    }
  }

  /**
   * Queue a mid-turn steering instruction into a running chat from the right sidebar (D85).
   * Enforces D44 seat ownership, bypasses the main model, and reuses the running turn's job.
   */
  @Remote
  async steer(chatId: string, message: string, sessionId?: string): Promise<{ readonly queued: boolean; readonly messageId?: string }> {
    const id = this.ownedChat(chatId, sessionId)
    if (typeof message !== 'string' || message.trim() === '') {
      throw new RemoteError('gateway/bad-request', 'acp-resume: message must be a non-empty string', {})
    }
    if (this.pool.chatInfo(id)?.inFlight === undefined) {
      throw new RemoteError('acp-resume/no-in-flight', 'chat has no turn in flight', { chatId: id })
    }
    try {
      const result = await this.pool.steer(id, message)
      return { queued: result.queued, ...(result.messageId === undefined ? {} : { messageId: result.messageId }) }
    } catch (error: unknown) {
      if (error instanceof AcpSteerUnsupportedError) {
        throw new RemoteError('acp-resume/steer-unsupported', 'backend does not support mid-turn steering', { chatId: id })
      }
      if (error instanceof Error && error.message.includes('has no turn in flight')) {
        throw new RemoteError('acp-resume/no-in-flight', 'chat has no turn in flight', { chatId: id })
      }
      throw new RemoteError('gateway/bad-request', 'could not steer running turn', {})
    }
  }

  private mapStartError(error: unknown): RemoteError {
    if (error instanceof RemoteError) return error
    const text = error instanceof Error ? error.message : ''
    if (text.includes('unknown backend')) {
      return new RemoteError('acp-resume/unknown-backend', 'requested backend is not configured', {})
    }
    if (text.includes('Sign in') || text.includes('login-required') || text.includes('-32000')) {
      return new RemoteError('acp-resume/login-required', 'backend requires login before opening a chat', {})
    }
    if (text.includes('not found') || text.includes('ENOENT')) {
      return new RemoteError('acp-resume/backend-unavailable', 'backend executable is unavailable', {})
    }
    if (text.includes('in flight') || text.includes('already being provisioned')) {
      return new RemoteError('acp-resume/chat-busy', 'role is already starting a chat', {})
    }
    return new RemoteError('acp-resume/start-failed', 'could not start direct ACP chat', {})
  }

  private async settingResult(operation: Promise<void>): Promise<null> {
    try { await operation; return null } catch (error) {
      throw new RemoteError('gateway/bad-request', error instanceof Error ? error.message : 'could not change the session setting', {})
    }
  }

  private requireSessionId(sessionId: unknown): string {
    if (typeof sessionId !== 'string' || !sessionId.trim()) {
      throw new RemoteError('gateway/bad-request', 'current DSH sessionId is required; upgrade the ACP Resume plugin and reopen the panel', {})
    }
    return sessionId
  }

  private ownedChat(chatId: unknown, sessionId: unknown): string {
    const id = this.knownChat(chatId)
    const owner = this.requireSessionId(sessionId)
    if (this.pool.chatOwner(id) !== owner) throw new RemoteError('gateway/bad-request', `chat ${id} belongs to another DSH session`, {})
    return id
  }

  private knownChat(chatId: unknown): string {
    if (typeof chatId !== 'string' || chatId === '') {
      throw new RemoteError('gateway/bad-request', 'acp-resume: chatId must be a non-empty string', {})
    }
    if (!this.pool.knows(chatId)) {
      throw new RemoteError('acp-resume/unknown-chat', `acp-resume: unknown chat ${chatId}`, { chatId })
    }
    return chatId
  }
}
