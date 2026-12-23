/**
 * Model-facing persistent-chat tools over the {@link AcpSessionPool}: start a
 * durable conversation, send follow-up messages (reconnecting or degrading to
 * a fresh session when the remote one is gone), list durable chats, and
 * release a chat's process while keeping its record, and steer a running
 * turn with a queued extra instruction (`steer`, over the private
 * `_session/steer` request; an agent without it yields a clear tool error, and
 * the model-facing copy names no protocol method or engine). Tool copy speaks to the
 * model, not to the UI. The send tool comes in two variants (D17): with a job
 * registry (`ctx.jobs`) it registers the turn as a background job and returns
 * the job id at once, streaming the answer into the job's output and settling
 * the job `completed` / `failed` / `killed`; without one it awaits the answer
 * inline, and a turn that did not end `completed` is thrown as a tool error
 * (official convention: non-completed ⇒ isError). Either way a degraded fresh
 * session is a success flagged by a leading note line.
 *
 * @module dsh-acp-resume/tools
 */

import { randomUUID } from 'node:crypto'
import { isAbsolute, resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { assertUsableCwd } from '@deepseek-ai/dsh-subagent'
import type { JobHandle, JobOutcome, JobRegistry } from '@deepseek-ai/dsh-jobs'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { AcpSteerUnsupportedError, type AcpSteerQueue } from './connection.js'
import { QUOTA_TOOL_GUIDANCE, UPSTREAM_TOOL_GUIDANCE } from './failure-class.js'
import { freshSessionNotice, type AcpSessionPool, type PoolSendHooks, type PoolSendResult, type PooledChatInfo, type RoleCallContext, type RoleSendOptions } from './pool.js'
import type { PermissionRequestResolver } from './permission-request.js'
import { runWorkflow, templateDigest, workflowPlan, type WorkflowObserver, type WorkflowPlanItem, type WorkflowResult } from './workflow-engine.js'
import { normalizeContextInputs, parseContextData, renderLedgerPrompt, summarizeContext, workflowIdFor, type ContextArtifact, type ContextDecision } from './workflow-context.js'
import { WorkflowRecorder, type RunStopReason } from './workflow-record.js'
import { DEFAULT_TEAM_ID, describeTeamConfig, normalizeInstanceName, readTeamConfig, readWorkspaceTeams } from './team-config.js'
import type { UsageService } from './usage.js'
import { describeBackendSnapshot, type BackendStatusService } from './backend-readiness.js'
import { DEFAULT_WORKFLOW_LIMITS, type CheckpointRequest, type PendingAsk, type WorkflowCheckpoint } from './workflow-checkpoint.js'
import type { WorkflowRuntime } from './workflow-runtime.js'
import type { Template } from './team-config.js'
import type { TemporalWorkflowBridge } from './temporal-bridge.js'

declare module '@deepseek-ai/dsh-jobs' {
  interface JobKindMap {
    'acp-chat': 'acp-chat'
    'acp-user-chat': 'acp-user-chat'
  }
}

/** Read-only status for the model: never probes or creates a session. */
export function backendStatusTool(service: BackendStatusService, toolPrefix = 'acp_chat_') {
  return defineTool({
    name: `${toolPrefix.replace(/chat_$/, '')}backend_status`,
    description: 'Read the automatic ACP backend check: supported versions, ready backends, the new-chat default, and any needed action. This read does not launch a CLI. If detection is running, say so. For changes or recovery, direct the user to Right sidebar → ACP chats → Recheck backends next to Backend status (右侧栏 → ACP 会话 → 后端状态旁的「重新检测后端」). This does not delete chats, log users out, or change settings.',
    parameters: {},
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { text: { type: 'string', required: true } } },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    isConcurrencySafe: () => true,
    async execute() { return { text: describeBackendSnapshot(service.snapshot()) } },
  })
}

/** The registry face the job-backed send needs: `ctx.jobs` in a host. */
export type ChatJobsFace = Pick<JobRegistry, 'start'>

type ToolDefinitionOf = ReturnType<typeof defineTool>

/** Leading line on a degraded send; maps the D6 recovery reason to its fixed notice. */
function resultFreshSessionNotice(result: PoolSendResult): string {
  return freshSessionNotice(result.freshSessionReason ?? 'load-rejected')
}

const EMPTY_OUTPUT = '(agent returned no text)'

/** Longest diagnostic excerpt carried into a thrown send error. */
const DIAGNOSTIC_EXCERPT_MAX = 300

/** Minimal registry face the tools need; the host provides the real service. */
export interface ToolsRegistryFace {
  register(definition: ToolDefinitionOf): () => void
}

/** Longest message excerpt carried in a job label. */
const LABEL_EXCERPT_MAX = 60

/** `12s` / `12m` / `3h` / `2d` since `then`; clock skew reads as `0s`. */
function formatElapsed(then: number, now: number): string {
  const seconds = Math.max(0, Math.floor((now - then) / 1000))
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m`
  const hours = Math.floor(minutes / 60)
  if (hours < 48) return `${hours}h`
  return `${Math.floor(hours / 24)}d`
}

/** Longest label accepted by the start tool. */
const LABEL_MAX = 80

type ListedChat = Pick<PooledChatInfo, 'chatId' | 'remoteSessionId' | 'cwd' | 'label' | 'backend' | 'active' | 'lastActive' | 'inFlight' | 'steer'>

/** `running (<since prompt start>)` while a turn is in flight, `idle (<since last turn>)` with a live process, else `released`. */
function chatState(chat: ListedChat, now: number): string {
  if (chat.inFlight !== undefined) return `running (${formatElapsed(chat.inFlight.startedAt, now)})`
  if (chat.active) return `idle (${formatElapsed(chat.lastActive, now)})`
  return `released (last active ${formatElapsed(chat.lastActive, now)} ago; reconnects on next send)`
}

/** One list row, led by `role <name> | ` for a chat in the session's roster (D27). The owner is omitted: the list is already filtered to the calling session (D20). */
function describeChat(chat: ListedChat, now: number, role?: string): string {
  const label = chat.label === undefined ? '' : ` | label ${JSON.stringify(chat.label)}`
  return `${role === undefined ? '' : `role ${role} | `}${chat.chatId}${label} | backend ${chat.backend} | ${chatState(chat, now)} | remote ${chat.remoteSessionId} | last active ${new Date(chat.lastActive).toISOString()} | cwd ${chat.cwd} | steer ${chat.steer}`
}

/** First line of the diagnostic, capped; empty when there is none. */
function diagnosticExcerpt(diagnostic: string | undefined): string {
  const firstLine = diagnostic?.trim().split('\n', 1)[0]?.trim() ?? ''
  if (firstLine === '') return ''
  const capped = firstLine.length > DIAGNOSTIC_EXCERPT_MAX ? `${firstLine.slice(0, DIAGNOSTIC_EXCERPT_MAX)}…` : firstLine
  return `: ${capped}`
}

/** One-line account of a non-completed turn: the tool error's headline and the job's terminal detail. */
function turnFailureHeadline(result: PoolSendResult): string {
  switch (result.stopReason) {
    case 'aborted':
      return 'the agent stopped before finishing; the chat may hold a partial turn — check its state before resending'
    case 'error': {
      const base = `the agent failed before it finished${diagnosticExcerpt(result.diagnostic)}`
      if (result.failureKind === 'quota') return `${QUOTA_TOOL_GUIDANCE}; ${base}`
      if (result.failureKind === 'upstream-unavailable') return `${UPSTREAM_TOOL_GUIDANCE}; ${base}`
      return base
    }
    case 'max-tokens':
      return 'the agent ran out of room before it finished its answer'
    case 'refusal':
      return 'the agent declined to answer'
    default:
      return `the agent ended its turn without finishing (stop reason: ${result.stopReason})${diagnosticExcerpt(result.diagnostic)}`
  }
}

/** Error for a non-completed send: headline, then any partial output the agent produced. */
function failedTurnError(result: PoolSendResult): Error {
  const fresh = result.freshSession ? `\n${resultFreshSessionNotice(result)}` : ''
  const partial = result.output.trim() === '' ? '' : `\npartial output received:\n${result.output}`
  return new Error(`${turnFailureHeadline(result)}${fresh}${partial}`)
}

/** `<name>: <first message line, capped>`: the job's one-line label. */
export function jobLabel(name: string, message: string): string {
  const firstLine = message.trim().split('\n', 1)[0]?.trim() ?? ''
  const chars = Array.from(firstLine)
  const excerpt = chars.length > LABEL_EXCERPT_MAX ? `${chars.slice(0, LABEL_EXCERPT_MAX).join('')}…` : firstLine
  return excerpt === '' ? name : `${name}: ${excerpt}`
}

/** A chat's label, else its id: the job label's name for a chatId send. */
function chatName(pool: AcpSessionPool, chatId: string): string {
  return pool.chatInfo(chatId)?.label ?? chatId
}

/**
 * Run one pooled turn as a job's work. The answer streams into the job's
 * output (an optional leading notice first, e.g. for sidebar-originated sends
 * per D85, then the matching fresh-session note when the saved session was replaced);
 * the outcome maps the stop reason: `completed` → completed, `aborted` →
 * killed, anything else → failed, with the failure headline as detail. A
 * send that rejects (reconnect failure, single-flight race, failed role
 * provisioning) fails the job, or ends it killed when the job's own
 * cancellation caused it. Never rejects.
 */
export async function runTurnAsJob(
  send: (hooks: PoolSendHooks) => Promise<PoolSendResult>,
  signal: AbortSignal,
  job: JobHandle,
  permissionResolver: PermissionRequestResolver | undefined,
  leadingNotice?: string,
): Promise<JobOutcome> {
  try {
    if (leadingNotice !== undefined && leadingNotice !== '') job.append(leadingNotice)
    const result = await send({
      onBackendFallback: (notice) => { job.append(`[${notice}]\n`) },
      onFreshSession: (reason) => { job.append(`${freshSessionNotice(reason)}\n`) },
      onText: (text) => { job.append(text) },
      ...(permissionResolver === undefined ? {} : { permissionResolver }),
    })
    if (result.stopReason === 'completed') {
      if (result.output.trim() === '') job.append(EMPTY_OUTPUT)
      return { status: 'completed' }
    }
    return { status: result.stopReason === 'aborted' ? 'killed' : 'failed', detail: turnFailureHeadline(result) }
  } catch (error: unknown) {
    const detail = error instanceof Error ? error.message : String(error)
    return { status: signal.aborted ? 'killed' : 'failed', detail }
  }
}

function unknownChatError(toolPrefix: string, chatId: string): Error {
  return new Error(`unknown chat ${chatId}; call ${toolPrefix}list to see known chats`)
}

/**
 * How the tools reach D27 workspace roles. Present only when Config
 * `workflow` is on; absent, the tool definitions are exactly the pre-D27 ones.
 */
export interface RoleSupport {
  /** The calling session's working directory, where the `.agents/acp-team.yml` search starts. */
  readonly workspaceDirFor: (agent: Agent) => string
  /** Non-fatal conditions, e.g. a workflow progress record that could not be written. */
  readonly onWarn?: (message: string) => void
  /**
   * Workflow templates are on (D33 `workflow`): `acp_workflow` exists and
   * `<prefix>list` names the templates. The plugin always sets it; absent
   * (direct callers such as tests) means on.
   */
  readonly templates?: boolean
}

/** A tool call's target: a chat by id, or a role (with optional parallel instance, D90) in the calling session's roster. */
type Target =
  | { readonly kind: 'chat'; readonly chatId: string }
  | { readonly kind: 'role'; readonly role: string; readonly instance?: string; readonly context: RoleCallContext }

/** Resolve `chatId` / `role` (exactly one) into a target; role needs a calling session, and `instance` applies only to role calls (D90). */
function targetOf(
  args: { readonly chatId?: string | undefined; readonly role?: string | undefined; readonly instance?: string | undefined },
  agent: Agent | undefined,
  roles: RoleSupport | undefined,
): Target {
  const chatId = args.chatId === undefined || args.chatId === '' ? undefined : args.chatId
  const role = args.role === undefined || args.role === '' ? undefined : args.role
  const rawInstance = args.instance === undefined || args.instance === '' ? undefined : args.instance
  if (chatId !== undefined && role !== undefined) throw new Error('pass either chatId or role, not both')
  if (role !== undefined) {
    if (roles === undefined) throw new Error('role is not available: the roles feature is off (Config roles: false); pass chatId instead')
    if (agent === undefined) throw new Error('role needs a calling DSH session (rosters are per session); pass chatId instead')
    const instance = normalizeInstanceName(rawInstance)
    return {
      kind: 'role',
      role,
      ...(instance === undefined ? {} : { instance }),
      context: { ownerSessionId: agent.id, workspaceDir: roles.workspaceDirFor(agent) },
    }
  }
  if (chatId === undefined) throw new Error(roles === undefined ? 'chatId is required' : 'pass chatId or role')
  if (rawInstance !== undefined) {
    throw new Error('instance applies only to a role call (it names a parallel instance of a workspace role); pass role instead of chatId')
  }
  return { kind: 'chat', chatId }
}

/** Resolve the calling session's active team id (explicit memory choice, else restart derivation / workspace default, D57). */
function activeTeamIdFor(pool: AcpSessionPool, context: RoleCallContext): string | undefined {
  const explicit = pool.activeTeam(context.ownerSessionId)
  if (explicit !== undefined) return explicit
  return pool.resolveActiveTeam(context.ownerSessionId, readWorkspaceTeams(context.workspaceDir))
}

/** One-line workspace team summary appended to `acp_chat_list` (D27 / D57); byte-identical for single-default workspaces. */
function describeWorkspaceForList(pool: AcpSessionPool, ownerSessionId: string, dir: string, includeTemplates: boolean): string | undefined {
  const workspace = readWorkspaceTeams(dir)
  if (workspace.root === undefined) return undefined
  const isSingleDefault = workspace.teams.length === 1 && workspace.teams[0]!.id === DEFAULT_TEAM_ID && workspace.errors.length === 0
  if (isSingleDefault || (workspace.teams.length === 0 && workspace.errors.length === 1 && workspace.errors[0]!.id === DEFAULT_TEAM_ID)) {
    return describeTeamConfig(readTeamConfig(dir), includeTemplates)
  }
  if (workspace.teams.length === 0) {
    return workspace.errors.map(e => `workspace config error: ${e.path}: ${e.error}`).join('\n') || undefined
  }
  const activeId = pool.resolveActiveTeam(ownerSessionId, workspace)
  if (activeId === undefined) {
    return `workspace teams (select one in the sidebar): ${workspace.teams.map(t => t.id).join(', ')}`
  }
  const active = workspace.teams.find(t => t.id === activeId)!
  const roles = active.roles.map(r => r.name).join(', ') || '(none)'
  const templates = includeTemplates ? `; templates: ${active.templates.map(t => t.name).join(', ') || '(none)'}` : ''
  const others = workspace.teams.filter(t => t.id !== active.id).map(t => t.id)
  const otherPart = others.length === 0 ? '' : `; other teams: ${others.join(', ')}`
  return `workspace team ${active.id}: roles: ${roles}${templates}${otherPart}`
}

/** The team list tool's name for a chat tool prefix (`acp_team_list` by default). */
export function teamListName(toolPrefix: string): string {
  return `${toolPrefix.replace(/chat_$/, '')}team_list`
}

/** Appended to every `role` parameter description: roles exist only with a workspace team file (D33). */
function roleScope(toolPrefix: string): string {
  return ` Only when the workspace defines roles (see ${teamListName(toolPrefix)}).`
}

function roleParameter(toolPrefix: string) {
  return {
    type: 'string',
    description: 'A role defined in the workspace .agents/acp-team.yml, instead of chatId. **To give work to a team role, pass this — never start a chat whose label merely spells the role\'s name: a label is not a binding, so such a chat is not a team member and the team panel lists it under other chats while the role stays idle.** '
      + 'The first reference in this session creates the role\'s chat from its blueprint (and sends its seeding message); later references reuse that chat.' + roleScope(toolPrefix),
  } as const
}

/** Send parameters; with roles, `chatId` becomes optional and `role`, `instance`, `cwd` are added. */
function sendParameters(toolPrefix: string, roles: RoleSupport | undefined) {
  const message = {
    type: 'string',
    required: true,
    description: 'The message to send. Include any context the chat needs; it remembers its own prior turns.',
  } as const
  if (roles === undefined) {
    return { chatId: { type: 'string', required: true, description: `The chatId returned by ${toolPrefix}start.` }, message } as const
  }
  return {
    chatId: { type: 'string', description: `The chatId returned by ${toolPrefix}start; omit when passing role.` },
    role: roleParameter(toolPrefix),
    instance: {
      type: 'string',
      description: 'With role only: optional instance name (1-32 letters, digits, "_" or "-") to open or address a separate parallel instance of the same role '
        + '(for example, one per project directory with cwd). Omit to use the role\'s default instance.',
    },
    message,
    cwd: {
      type: 'string',
      description: 'With role only: absolute working directory for the role\'s chat when this send creates it, instead of the role\'s configured cwd. '
        + `Once that role instance has a chat, the same path is accepted and a different path fails; pass instance to open a separate instance, or release with ${toolPrefix}close first to move it. `
        + `Not for chatId sends: a chat's working directory is fixed when it starts (pass cwd to ${toolPrefix}start instead).`,
    },
  } as const
}

/**
 * The parameter shape the send body is typed against. The role-less schema is
 * narrower at runtime (no `role`, `chatId` required), which the body handles.
 */
type SendParameters = {
  readonly chatId: { readonly type: 'string'; readonly description: string }
  readonly role: { readonly type: 'string'; readonly description: string }
  readonly instance: { readonly type: 'string'; readonly description: string }
  readonly message: { readonly type: 'string'; readonly required: true; readonly description: string }
  readonly cwd: { readonly type: 'string'; readonly description: string }
}

/** Steer parameters; with roles, `chatId` becomes optional and `role` / `instance` are added. */
function steerParameters(toolPrefix: string, roles: RoleSupport | undefined): SteerParameters {
  const message = { type: 'string', required: true, description: 'The instruction to add to the running turn.' } as const
  const mode = {
    type: 'string',
    description: 'Delivery lane within the running turn: "steer" (default, inject at next tool/message boundary) or "followup" (queue to run right after the current work finishes without interrupting it).',
  } as const
  if (roles === undefined) {
    return { chatId: { type: 'string', required: true, description: `The chatId of a chat with a turn in flight (from ${toolPrefix}start).` }, message, mode } as unknown as SteerParameters
  }
  return {
    chatId: { type: 'string', description: `The chatId of a chat with a turn in flight (from ${toolPrefix}start); omit when passing role.` },
    role: { type: 'string', description: 'A workspace role of this session whose turn is in flight, instead of chatId.' + roleScope(toolPrefix) },
    instance: { type: 'string', description: 'With role only: optional instance name when steering a named parallel instance of that role.' },
    message,
    mode,
  }
}

/** The steer body's parameter shape; the role-less schema is narrower at runtime. */
type SteerParameters = {
  readonly chatId: { readonly type: 'string'; readonly description: string }
  readonly role: { readonly type: 'string'; readonly description: string }
  readonly instance: { readonly type: 'string'; readonly description: string }
  readonly message: { readonly type: 'string'; readonly required: true; readonly description: string }
  readonly mode: { readonly type: 'string'; readonly description: string }
}

/** Stop parameters (D59); with roles, `chatId` becomes optional and `role` / `instance` are added. */
function stopParameters(toolPrefix: string, roles: RoleSupport | undefined): StopParameters {
  if (roles === undefined) {
    return { chatId: { type: 'string', required: true, description: `The chatId whose running turn to stop (from ${toolPrefix}start).` } } as unknown as StopParameters
  }
  return {
    chatId: { type: 'string', description: `The chatId whose running turn to stop (from ${toolPrefix}start); omit when passing role.` },
    role: { type: 'string', description: 'A workspace role of this session whose running turn to stop, instead of chatId.' + roleScope(toolPrefix) },
    instance: { type: 'string', description: 'With role only: optional instance name when stopping a named parallel instance of that role.' },
  }
}

/** The stop body's parameter shape; the role-less schema is narrower at runtime. */
type StopParameters = {
  readonly chatId: { readonly type: 'string'; readonly description: string }
  readonly role: { readonly type: 'string'; readonly description: string }
  readonly instance: { readonly type: 'string'; readonly description: string }
}

/** Close parameters; with roles, `chatId` becomes optional and `role` / `instance` are added. */
function closeParameters(toolPrefix: string, roles: RoleSupport | undefined): CloseParameters {
  const purge = { type: 'boolean', description: 'Also delete the local chat record (default false: keep it for reconnect).' } as const
  if (roles === undefined) return { chatId: { type: 'string', required: true, description: 'The chatId to release.' }, purge } as unknown as CloseParameters
  return {
    chatId: { type: 'string', description: 'The chatId to release; omit when passing role.' },
    role: { type: 'string', description: 'A workspace role of this session to release and unbind, instead of chatId.' + roleScope(toolPrefix) },
    instance: { type: 'string', description: 'With role only: optional instance name when releasing and unbinding a named parallel instance of that role.' },
    purge,
  }
}

/** The close body's parameter shape; the role-less schema is narrower at runtime. */
type CloseParameters = {
  readonly chatId: { readonly type: 'string'; readonly description: string }
  readonly role: { readonly type: 'string'; readonly description: string }
  readonly instance: { readonly type: 'string'; readonly description: string }
  readonly purge: { readonly type: 'boolean'; readonly description: string }
}

const ROLE_SEND_NOTE = ' Address a workspace role with role instead of chatId: the first reference sets up its chat, later ones reuse it.'
  + ' To set that chat up in a specific workspace directory, pass cwd with the first reference; pass instance alongside role to open a separate parallel instance of the same role.'

/** The dispatch card's data (D63 / D90), persisted with the tool result as `presentationMeta`; the model never sees it. */
export interface DispatchCardMeta {
  /** The chat the message went to; absent only when the call named neither a chat nor a resolvable role. */
  readonly chatId?: string
  readonly role?: string
  /** Optional parallel instance name of the role (D90). */
  readonly instance?: string
  /** Display name of the role's team, set only outside the workspace's default team. */
  readonly team?: string
  /** The working directory a role send asked for (D64), as passed. */
  readonly cwd?: string
  readonly jobId?: string
}

/** The workflow card's data (D63). */
export interface WorkflowCardMeta {
  readonly template: string
  /** The run's working directory (D65-B), as passed. */
  readonly cwd?: string
  readonly jobId?: string
}

/** A string argument, or undefined when it is absent or empty. */
function stringArg(args: unknown, key: string): string | undefined {
  const value: unknown = typeof args === 'object' && args !== null ? Reflect.get(args, key) : undefined
  return typeof value === 'string' && value !== '' ? value : undefined
}

/**
 * Send results. The model reads only `text`. A send addressed by role also
 * reports the chat it reached (`chatId`, `role`, and `team` outside the
 * default team), so the dispatch card can open it; a send by chatId keeps
 * its earlier value.
 */
const SEND_OUTPUT = {
  schema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      text: { type: 'string', required: true },
      jobId: { type: 'string' },
      chatId: { type: 'string' },
      role: { type: 'string' },
      instance: { type: 'string' },
      team: { type: 'string' },
    },
  },
  render: (_args: unknown, value: { text: string }) => [{ type: 'text' as const, text: value.text }],
  presentationMeta: (args: unknown, value: { chatId?: string; role?: string; instance?: string; team?: string; jobId?: string }) => {
    const chatId = value.chatId ?? stringArg(args, 'chatId')
    const role = value.role ?? stringArg(args, 'role')
    const instance = role === undefined ? undefined : (value.instance ?? stringArg(args, 'instance'))
    const cwd = role === undefined ? undefined : stringArg(args, 'cwd')
    const meta: DispatchCardMeta = {
      ...(chatId === undefined ? {} : { chatId }),
      ...(role === undefined ? {} : { role }),
      ...(instance === undefined ? {} : { instance }),
      ...(value.team === undefined ? {} : { team: value.team }),
      ...(cwd === undefined ? {} : { cwd }),
      ...(value.jobId === undefined ? {} : { jobId: value.jobId }),
    }
    return { ...meta }
  },
} as const

/** Workflow results; the card names the template and opens the panel's workflow section. */
const WORKFLOW_OUTPUT = {
  schema: SEND_OUTPUT.schema,
  render: SEND_OUTPUT.render,
  presentationMeta: (args: unknown, value: { jobId?: string }) => {
    const cwd = stringArg(args, 'cwd')
    const meta: WorkflowCardMeta = {
      template: stringArg(args, 'template') ?? '',
      ...(cwd === undefined ? {} : { cwd }),
      ...(value.jobId === undefined ? {} : { jobId: value.jobId }),
    }
    return { ...meta }
  },
} as const

const PLAIN_TEXT_OUTPUT = {
  schema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      text: { type: 'string', required: true },
    },
  },
  render: (_args: unknown, value: { text: string }) => [{ type: 'text' as const, text: value.text }],
} as const

/** The display name of a role's team when it is not the workspace's default team (D63); undefined otherwise. */
function nonDefaultTeamName(context: RoleCallContext, teamId: string | undefined): string | undefined {
  if (teamId === undefined || teamId === DEFAULT_TEAM_ID) return undefined
  const team = readWorkspaceTeams(context.workspaceDir).teams.find(candidate => candidate.id === teamId)
  return team?.label ?? teamId
}

/** A role's name for job labels: `[team] role/instance` outside the default team or instance (D63 / D90). */
function roleDisplay(role: string, team: string | undefined, instance?: string): string {
  const base = instance === undefined ? role : `${role}/${instance}`
  return team === undefined ? base : `[${team}] ${base}`
}

/** Human-readable role reference for tool receipts and error messages (D90). */
function roleTargetLabel(role: string, instance?: string): string {
  return instance === undefined ? `role ${role}` : `role ${role} (instance ${instance})`
}

/**
 * The send tool. With `jobs` it is job-backed: preflight (unknown chat,
 * in-flight turn, foreign agent record; for a role, an undefined role or one
 * being set up) throws as a tool error, otherwise the turn is registered as an
 * `acp-chat` job owned by the calling agent's session and the call returns its
 * id at once; a registry refusal (owner job limit, no job controller) is thrown
 * as the tool error. `job_kill` (or owner teardown) aborts the turn: local
 * `aborted` settlement, best-effort `session/cancel`, connection released (D6).
 * Without `jobs` it awaits the answer inline. With `roles` (D27) the call may
 * name a role instead of a chatId; an uninstantiated role is provisioned first.
 * @param pool - the pool the tool drives.
 * @param toolPrefix - name prefix shared by the six tools.
 * @param jobs - the job registry, when the host composes one.
 * @param permissionResolverFor - binds one model call's user-confirmation bridge when `permission: ask` is configured.
 * @param roles - workspace role access; absent keeps the pre-D27 definition.
 */
export function chatSendTool(
  pool: AcpSessionPool,
  toolPrefix: string,
  jobs?: ChatJobsFace,
  permissionResolverFor?: (agent: Agent | undefined) => PermissionRequestResolver | undefined,
  roles?: RoleSupport,
  allowChatJobWait = false,
): ToolDefinitionOf {
  const name = `${toolPrefix}send`
  const parameters = sendParameters(toolPrefix, roles) as unknown as SendParameters
  const roleNote = roles === undefined ? '' : ROLE_SEND_NOTE
  /**
   * D64: the requested working directory of a role send. A chat's cwd is fixed
   * when it starts, so a chatId send that names one is refused rather than
   * silently ignored.
   */
  const cwdOf = (args: unknown, target: Target): string | undefined => {
    const cwd = stringArg(args, 'cwd')
    if (cwd !== undefined && target.kind === 'chat') {
      throw new Error(`cwd applies only to a role send (it sets where the role's chat is created); chat ${target.chatId} keeps the working directory it started in. For another directory start a new chat with ${toolPrefix}start`)
    }
    return cwd
  }
  const preflight = (target: Target, cwd: string | undefined): void => {
    if (target.kind === 'role') pool.assertRoleSendable(target.role, target.context, cwd, target.instance)
    else if (!pool.knows(target.chatId)) throw unknownChatError(toolPrefix, target.chatId)
  }
  const sendTo = (target: Target, message: string, signal: AbortSignal, hooks: PoolSendHooks, options: RoleSendOptions = {}): Promise<PoolSendResult> =>
    target.kind === 'role'
      ? pool.sendByRole(target.role, message, target.context, signal, hooks, {
          ...options,
          ...(target.instance === undefined ? {} : { instance: target.instance }),
        })
      : pool.send(target.chatId, message, signal, hooks)
  /** Where a role send goes (team, and its chat unless the send sets it up), resolved as the send itself resolves it. */
  const routeOf = (target: Target): { readonly team?: string; readonly chatId?: string } => {
    if (target.kind !== 'role') return {}
    const route = pool.roleRoute(target.role, target.context, target.instance)
    const team = nonDefaultTeamName(target.context, route.teamId)
    return { ...(team === undefined ? {} : { team }), ...(route.chatId === undefined ? {} : { chatId: route.chatId }) }
  }
  if (jobs === undefined) {
    return defineTool({
      name,
      description: `Send one message to a persistent chat started with ${toolPrefix}start and await its final answer. `
        + 'The chat keeps full conversation context. One prompt may be in flight per chat; wait for each answer, '
        + `or, when the instruction is for the running turn itself, pass it to ${toolPrefix}steer instead (it takes effect at the agent's next tool or message boundary; see that tool for which backends support it). `
        + 'Different chats may run in parallel; never send twice to the same chat in one turn. '
        + 'If the saved remote session had to be replaced, the answer comes from a fresh session and its first line says so. '
        + `If the agent did not finish its turn, the tool fails and includes any partial output.${roleNote}`,
      parameters,
      output: SEND_OUTPUT,
      isConcurrencySafe: () => true,
      async execute(args, exec) {
        exec.signal.throwIfAborted()
        const target = targetOf(args, exec.agent, roles)
        const cwd = cwdOf(args, target)
        preflight(target, cwd)
        const permissionResolver = permissionResolverFor?.(exec.agent)
        const { team } = routeOf(target)
        const result = await sendTo(target, args.message, exec.signal, {
          ...(permissionResolver === undefined ? {} : { permissionResolver }),
        }, cwd === undefined ? {} : { cwd })
        if (result.stopReason !== 'completed') throw failedTurnError(result)
        const body = result.output.trim() === '' ? EMPTY_OUTPUT : result.output
        const fallback = 'fallbackNotice' in result && typeof result.fallbackNotice === 'string' ? `[${result.fallbackNotice}]\n` : ''
        const text = `${fallback}${result.freshSession ? `${resultFreshSessionNotice(result)}\n${body}` : body}`
        // D63 / D90: a role send names the chat (and optional instance) it reached, for the dispatch card.
        return target.kind === 'chat'
          ? { text }
          : {
              text,
              chatId: result.chatId,
              role: target.role,
              ...(target.instance === undefined ? {} : { instance: target.instance }),
              ...(team === undefined ? {} : { team }),
            }
      },
    })
  }
  return defineTool({
    name,
    description: `Send one message to a persistent chat started with ${toolPrefix}start. Returns at once with a background job id; `
      + 'the agent\'s answer streams into that job. When the turn finishes you are woken in-session; then read the answer with job_output without wait. '
      + `${INBOX_WAIT_GUIDANCE} Ending your turn while the job runs is correct and counts as collecting it. `
      + (allowChatJobWait ? '' : 'job_output with wait on a running turn is refused, and reading again before the notification only returns no new output. ')
      + `A send to a chat whose previous job is still running is rejected; send again after that job's completion notice, `
      + `or, when the instruction is for the running turn itself, pass it to ${toolPrefix}steer instead (it takes effect at the agent's next tool or message boundary; see that tool for which backends support it). `
      + 'Stop it with job_kill. The chat keeps full conversation context; different chats may run in parallel. '
      + 'If the remote session was lost, the answer comes from a fresh session and its first line says so. '
      + 'If the agent did not finish its turn, the job ends failed (or killed, when cancelled) with the reason in its status, '
      + `and any partial answer stays readable with job_output.${roleNote}`,
    parameters,
    output: SEND_OUTPUT,
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      const { message } = args
      const target = targetOf(args, exec.agent, roles)
      const permissionResolver = permissionResolverFor?.(exec.agent)
      const cwd = cwdOf(args, target)
      preflight(target, cwd)
      if (target.kind === 'chat') pool.assertSendable(target.chatId)
      const { team, chatId: roleChat } = routeOf(target)
      // D63: the card needs the chat before the job runs; a role not set up yet gets its chat's id now.
      const newChatId = target.kind === 'role' && roleChat === undefined ? `chat-${randomUUID()}` : undefined
      // The job owns the turn's cancellation from here on: the tool call ends
      // when the id is returned, so its own signal must not reach the turn.
      const controller = new AbortController()
      const jobId = jobs.start({
        kind: 'acp-chat',
        label: jobLabel(target.kind === 'role' ? roleDisplay(target.role, team, target.instance) : chatName(pool, target.chatId), message),
        toolCall: { callId: exec.callId, rootCallId: exec.rootCallId },
        ...(exec.agent === undefined ? {} : { owner: exec.agent.id }),
        // The starter runs synchronously inside start(), and pool.send (or
        // sendByRole: its routing or provisioning claim) takes the chat before
        // its first await, so the preflight above and the claim leave no gap
        // for a parallel send on the same chat or role.
        run: job => ({
          done: runTurnAsJob(hooks => sendTo(target, message, controller.signal, hooks, {
            ...(newChatId === undefined ? {} : { newChatId }),
            ...(cwd === undefined ? {} : { cwd }),
          }), controller.signal, job, permissionResolver),
          cancel: (reason) => { controller.abort(new Error(reason ?? 'acp-resume: chat job killed')) },
        }),
      })
      const what = target.kind === 'role' ? roleTargetLabel(target.role, target.instance) : `chat ${target.chatId}`
      // The tool description carries the rest (ending the turn collects it, job_kill stops it); repeat only what this call decides.
      const text = `message sent to ${what}; the answer runs as background job ${jobId}. `
        + `You are woken in-session when it finishes. Do not send to this ${target.kind} again until then. ${BACKGROUND_RECEIPT_GUIDANCE}`
      if (target.kind === 'chat') return { text, jobId }
      const chatId = roleChat ?? newChatId
      return {
        text,
        jobId,
        role: target.role,
        ...(target.instance === undefined ? {} : { instance: target.instance }),
        ...(chatId === undefined ? {} : { chatId }),
        ...(team === undefined ? {} : { team }),
      }
    },
  })
}

/**
 * The start, list, close, steer, and stop tools (send is built by {@link chatSendTool}).
 * @param pool - the pool the tools drive.
 * @param toolPrefix - name prefix shared by the six tools.
 * @param backends - configured backends; more than one adds start's `backend` parameter (D24).
 * @param roles - workspace role access (D27): close takes `role`, list shows role columns; absent keeps the pre-D27 definitions.
 */
export interface BackendChoice { readonly name: string; readonly description: string }

export function chatStaticTools(pool: AcpSessionPool, toolPrefix: string, backends: readonly BackendChoice[] = [], roles?: RoleSupport, exposeBackend = false, defaultBackend?: string, automaticPriority = false): ToolDefinitionOf[] {
  const unknownChat = (chatId: string): Error => unknownChatError(toolPrefix, chatId)

  const backendDescription = ` Candidate backends; check the backend status tool for which are ready:\n${backends.map(backend => `${backend.name}: ${backend.description}`).join('\n')}`
  // Keep the legacy single-backend definition literal: D24 promises byte-for-byte
  // compatibility for models that cached the 0.1.20 tool schema.
  const start = backends.length <= 1 && !exposeBackend
    ? defineTool({
      name: `${toolPrefix}start`,
      description: 'Start a persistent chat session with the external ACP agent (for example kiro-cli). '
        + `Returns a chatId you pass to ${toolPrefix}send. The conversation context usually survives between messages, `
        + `process release, and host restarts; if the agent lost the session, the next ${toolPrefix}send says so.`,
      parameters: {
        cwd: { type: 'string', required: true, description: 'Absolute working directory for the chat session (the agent works here).' },
        label: { type: 'string', description: `Optional short name for the chat (at most ${LABEL_MAX} characters), shown by ${toolPrefix}list so you can tell chats apart later. A label is only a display name: it does not bind a team role. To dispatch a role defined in the workspace, pass role to ${toolPrefix}send instead of starting a labelled chat here.` },
      },
      output: {
        schema: { type: 'object', additionalProperties: false, properties: { chatId: { type: 'string', required: true }, remoteSessionId: { type: 'string', required: true } } },
        render: (_args, value) => [{ type: 'text', text: `chat started: ${value.chatId}; send messages with ${toolPrefix}send` }],
      },
      isConcurrencySafe: () => true,
      async execute(args, exec) {
        exec.signal.throwIfAborted()
        const label = args.label?.trim() ?? ''
        if (label.length > LABEL_MAX) throw new Error(`label is ${label.length} characters; keep it at most ${LABEL_MAX}`)
        const ownerSessionId = exec.agent?.id
        const chat = await pool.start(args.cwd, exec.signal, {
          ...(label === '' ? {} : { label }),
          ...(ownerSessionId === undefined ? {} : { ownerSessionId }),
        })
        return { chatId: chat.chatId, remoteSessionId: chat.remoteSessionId }
      },
    })
    : defineTool({
      name: `${toolPrefix}start`,
      description: 'Start a persistent chat session with the configured external ACP agent. '
        + `Returns a chatId you pass to ${toolPrefix}send. The conversation context usually survives between messages, `
        + `process release, and host restarts; if the agent lost the session, the next ${toolPrefix}send says so.${backendDescription}`,
      parameters: {
        cwd: { type: 'string', required: true, description: 'Absolute working directory for the chat session (the agent works here).' },
        label: { type: 'string', description: `Optional short name for the chat (at most ${LABEL_MAX} characters), shown by ${toolPrefix}list so you can tell chats apart later. A label is only a display name: it does not bind a team role. To dispatch a role defined in the workspace, pass role to ${toolPrefix}send instead of starting a labelled chat here.` },
        backend: { type: 'string', ...(exposeBackend && defaultBackend === undefined ? { required: true as const } : {}), description: exposeBackend && defaultBackend === undefined
          ? `Select a ready backend explicitly: ${backends.map(backend => backend.name).join(', ')}`
          : automaticPriority
            ? `Optional backend name. Omit to use configured Kiro; only if its executable is missing does the plugin try ready Codex, then Antigravity. Candidate names: ${backends.map(backend => backend.name).join(', ')}`
            : `Optional backend name; omit for ${defaultBackend ?? 'default'}. Candidate names: ${backends.map(backend => backend.name).join(', ')}` },
      },
      output: {
        schema: { type: 'object', additionalProperties: false, properties: { chatId: { type: 'string', required: true }, remoteSessionId: { type: 'string', required: true }, backend: { type: 'string', required: true }, cwd: { type: 'string', required: true }, fallbackNotice: { type: 'string' } } },
        // A fallback (D31: the default's executable was not found) is named at the end, so neither the model nor the user mistakes it for kiro.
        render: (_args, value) => [{ type: 'text', text: `chat started: ${value.chatId} (backend: ${value.backend}, cwd: ${value.cwd}); send messages with ${toolPrefix}send${value.fallbackNotice === undefined ? '' : `. ${value.fallbackNotice}`}` }],
      },
      isConcurrencySafe: () => true,
      async execute(args, exec) {
        exec.signal.throwIfAborted()
        const label = args.label?.trim() ?? ''
        if (label.length > LABEL_MAX) throw new Error(`label is ${label.length} characters; keep it at most ${LABEL_MAX}`)
        const ownerSessionId = exec.agent?.id
        if (args.backend !== undefined && !backends.some(backend => backend.name === args.backend)) {
          throw new Error(`unknown backend ${args.backend}; available backends: ${backends.map(backend => backend.name).join(', ')}`)
        }
        const chat = await pool.start(args.cwd, exec.signal, {
          ...(label === '' ? {} : { label }),
          ...(args.backend === undefined ? {} : { backend: args.backend }),
          ...(ownerSessionId === undefined ? {} : { ownerSessionId }),
        })
        return { chatId: chat.chatId, remoteSessionId: chat.remoteSessionId, backend: chat.backend, cwd: chat.cwd, ...(chat.fallbackNotice === undefined ? {} : { fallbackNotice: chat.fallbackNotice }) }
      },
    })

  const list = defineTool({
    name: `${toolPrefix}list`,
    description: `List persistent ACP chats created by the current DSH session: ${roles === undefined ? '' : 'role (for chats set up for a workspace role), '}chatId, label (if any), backend, state `
      + '(running with elapsed time, idle with a live process, or released), remote session id, last activity, '
      + `working directory, and steer capability (supported, unsupported, or unknown). Released chats reconnect on their next ${toolPrefix}send.`
      + (roles === undefined ? '' : ` A last line names the workspace roles${roles.templates === false ? '' : ' and templates'} defined in .agents/acp-team.yml, or the reason that file is invalid.`),
    parameters: {},
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          text: { type: 'string', required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    isConcurrencySafe: () => true,
    async execute(_args, exec) {
      exec.signal.throwIfAborted()
      const ownerSessionId = exec.agent?.id
      // Headless calls have no DSH session identity, so filtering would make a
      // misleading empty list. Normal model calls always use strict ownership.
      const chats = ownerSessionId === undefined
        ? pool.listChats()
        : pool.listChats().filter(chat => chat.ownerSessionId === ownerSessionId)
      const now = Date.now()
      const workspaceDir = roles === undefined || exec.agent === undefined ? undefined : roles.workspaceDirFor(exec.agent)
      const activeTeamId = workspaceDir === undefined || ownerSessionId === undefined
        ? undefined
        : activeTeamIdFor(pool, { ownerSessionId, workspaceDir })
      const roleColumn = (chatId: string): string | undefined => {
        if (roles === undefined) return undefined
        const binding = pool.bindingOf(chatId, ownerSessionId)
        if (binding === undefined) return undefined
        const effectiveActive = activeTeamId ?? DEFAULT_TEAM_ID
        const scoped = binding.team === effectiveActive ? binding.role : `${binding.team}/${binding.role}`
        return binding.instance === undefined ? scoped : `${scoped} (instance ${binding.instance})`
      }
      const rows = chats.length === 0
        ? 'no persistent chats'
        : chats.map(chat => describeChat(chat, now, roleColumn(chat.chatId))).join('\n')
      // D27 / D57: name what the workspace offers, so the model need not guess role and template names.
      const workspace = workspaceDir === undefined || ownerSessionId === undefined
        ? undefined
        : describeWorkspaceForList(pool, ownerSessionId, workspaceDir, roles!.templates !== false)
      return { text: workspace === undefined ? rows : `${rows}\n${workspace}` }
    },
  })

  const close = defineTool({
    name: `${toolPrefix}close`,
    description: 'Release a persistent chat\'s agent process. Not needed between messages; idle chats are released automatically. '
      + 'If the chat has a turn in flight, it is cancelled first and allowed to settle before the process is released. '
      + `By default the chat record is KEPT: a later ${toolPrefix}send reconnects it with context restored. `
      + 'Set purge to also delete the local record when the conversation is over '
      + '(the remote session record, if any, lives in the external agent\'s own store: the user can remove it together with the local record from the sidebar\'s "Delete, including the remote session", or by hand — e.g. kiro-cli chat --list-sessions / --delete-session). This tool never deletes the remote session; that is a user action.'
      + (roles === undefined ? '' : ' Passing role instead of chatId also unbinds the role in this session, so its next reference sets up a new chat '
        + 'from the current workspace blueprint (use it after the blueprint changed).'),
    parameters: closeParameters(toolPrefix, roles),
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          text: { type: 'string', required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      const target = targetOf(args, exec.agent, roles)
      if (target.kind === 'role') {
        const teamId = activeTeamIdFor(pool, target.context)
        const chatId = await pool.releaseRole(target.role, target.context.ownerSessionId, args.purge === true, teamId, target.instance)
        return {
          text: `${roleTargetLabel(target.role, target.instance)} released (chat ${chatId}${args.purge === true ? ', record deleted' : ''}) and unbound; `
            + `its next reference sets up a new chat from the workspace blueprint`,
        }
      }
      const chatId = target.chatId
      if (!pool.knows(chatId)) throw unknownChat(chatId)
      if (args.purge === true) {
        await pool.remove(chatId)
        return { text: `chat ${chatId} released and its record deleted` }
      }
      await pool.close(chatId)
      return { text: `chat ${chatId} released; its record is kept and a later ${toolPrefix}send reconnects it` }
    },
  })

  const steer = defineTool({
    name: `${toolPrefix}steer`,
    description: 'Queue an extra instruction into a chat\'s RUNNING turn without waiting for it. '
      + 'With mode "steer" (default), the agent takes the queued message in at its next tool or message boundary; it does not interrupt the current step. '
      + 'With mode "followup", the message is queued to run right after the current work finishes within the same turn without interrupting active steps. '
      + `To stop the turn immediately use ${toolPrefix}stop instead. `
      + `Only works while a turn is in flight (after ${toolPrefix}send, before it finishes); otherwise use ${toolPrefix}send. `
      + 'Requires a backend that supports mid-turn steering (only some backends do); '
      + `availability depends on the chat's backend — check the steer field returned by ${toolPrefix}list`
      + `${roles === undefined ? '' : ` or ${teamListName(toolPrefix)}`}. `
      + `If this backend does not, the tool fails with "does not support mid-turn steering" — do not probe to find out; let the turn finish (you will be notified) or stop it with ${toolPrefix}stop and send again.`
      + (roles === undefined ? '' : ' Pass role instead of chatId to steer the running turn of a workspace role in this session.'),
    parameters: steerParameters(toolPrefix, roles),
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          text: { type: 'string', required: true },
          queued: { type: 'boolean', required: true },
          messageId: { type: 'string' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    // Steering claims no turn and only appends to the agent's queue, so it may run beside other calls.
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      const target = targetOf(args, exec.agent, roles)
      // A role steers its roster chat in the session's active team; a role without one has no turn to steer.
      const chatId = target.kind === 'chat'
        ? target.chatId
        : pool.resolveRole(target.role, target.context.ownerSessionId, activeTeamIdFor(pool, target.context), target.instance)
      if (chatId === undefined) {
        const who = target.kind === 'role' ? roleTargetLabel(target.role, target.instance) : 'role '
        throw new Error(`${who} has no chat in this session, so it has no turn to steer; use ${toolPrefix}send`)
      }
      if (!pool.knows(chatId)) throw unknownChat(chatId)
      const rawMode = args.mode
      if (rawMode !== undefined && rawMode !== 'steer' && rawMode !== 'followup') {
        throw new Error(`invalid mode "${rawMode}"; expected "steer" or "followup"`)
      }
      const queue: AcpSteerQueue = rawMode === 'followup' ? 'followUp' : 'steering'
      let result
      try {
        result = await pool.steer(chatId, args.message, queue)
      } catch (error: unknown) {
        if (error instanceof AcpSteerUnsupportedError) {
          throw new Error(
            queue === 'followUp'
              ? 'this backend does not support in-turn follow-up queuing; '
                + `use mode "steer" if supported, or let the turn finish and call ${toolPrefix}send again`
              : 'this backend does not support mid-turn steering; '
                + `let the turn finish (you will be notified), or stop it with ${toolPrefix}stop and send again`,
            { cause: error },
          )
        }
        throw error
      }
      const id = result.messageId === undefined ? '' : ` (messageId ${result.messageId})`
      const text = result.queued
        ? (queue === 'followUp'
          ? `follow-up message queued for chat ${chatId}${id}; it will run right after the current work finishes in the same turn`
          : `steering message queued for chat ${chatId}${id}; it takes effect at the next tool or message boundary of the running turn`)
        : `the agent did not queue the ${queue === 'followUp' ? 'follow-up' : 'steering'} message for chat ${chatId}${id} (the running turn may have already settled; use ${toolPrefix}send if needed)`
      return { text, queued: result.queued, ...(result.messageId === undefined ? {} : { messageId: result.messageId }) }
    },
  })

  const stop = defineTool({
    name: `${toolPrefix}stop`,
    description: 'Stop a chat\'s running turn now. The agent may leave work half-done; the chat stays resumable '
      + '(next send reconnects). For a running background job, job_kill does the same; either way the job ends killed. '
      + 'Idempotent: a chat with no turn in flight returns `stopped: false`.'
      + (roles === undefined ? '' : ' Pass role instead of chatId to stop the running turn of a workspace role in this session.'),
    parameters: stopParameters(toolPrefix, roles),
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          text: { type: 'string', required: true },
          stopped: { type: 'boolean', required: true },
          stopReason: { type: 'string' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    // Stopping releases the chat's process (D6), as close does.
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      const target = targetOf(args, exec.agent, roles)
      const chatId = target.kind === 'chat'
        ? target.chatId
        : pool.resolveRole(target.role, target.context.ownerSessionId, activeTeamIdFor(pool, target.context), target.instance)
      // As steer: a role without a chat may still be setting one up, and that turn will run, so "nothing stopped" would mislead.
      if (chatId === undefined) {
        const who = target.kind === 'role' ? roleTargetLabel(target.role, target.instance) : 'role '
        throw new Error(`${who} has no chat in this session, so it has no turn to stop`)
      }
      if (!pool.knows(chatId)) throw unknownChat(chatId)
      const result = await pool.stopTurn(chatId)
      if (!result.stopped) return { text: `chat ${chatId} has no turn in flight; nothing was stopped`, stopped: false }
      return {
        text: `the running turn of chat ${chatId} was stopped (aborted) and its process released; `
          + `the record is kept and a later ${toolPrefix}send reconnects it`,
        stopped: true,
        stopReason: result.stopReason,
      }
    },
  })

  return [start, list, close, steer, stop]
}

/** Options after dispatching a background job (D17/D22). */
const INBOX_WAIT_GUIDANCE = 'If available, wait_agent can wait in this turn for the completion notice or new user input.'
const BACKGROUND_RECEIPT_GUIDANCE = `Send any other independent tasks. ${INBOX_WAIT_GUIDANCE} After the notice, read the result with job_output without wait.`

/** Name of the workflow tool (D27); fixed, not under the chat tools' prefix. */
export const WORKFLOW_TOOL = 'acp_workflow'
export const WORKFLOW_CONTEXT_TOOL = 'acp_workflow_context'
export const WORKFLOW_CALL_TOOL = 'acp_workflow_call'
/** Resume a workflow that stopped at an ask boundary. */
export const WORKFLOW_RESUME_TOOL = 'acp_workflow_resume'

/** Default per-step rework cap when neither the step nor template declares `maxRework`. */
export const DEFAULT_MAX_REWORK = 3

/** Workflow status → the official run stop reason. */
const RUN_STOP_REASON: Readonly<Record<WorkflowResult['status'], RunStopReason>> = {
  completed: 'completed',
  failed: 'error',
  aborted: 'cancelled',
  suspended: 'completed',
  blocked: 'completed',
}

/**
 * A run's observer, combining three independent sinks: the pool's D29 tracker
 * (panel; it mints the run id), the official progress records in the calling
 * session for a model-direct call (no `parent`, as the official workflow
 * tool), and the job's progress line per step. `finish` closes the tracker and
 * the records with the run's result.
 */
function workflowObserver(
  pool: AcpSessionPool,
  name: string,
  exec: { readonly parent?: unknown; readonly agent?: Agent },
  ownerSessionId: string,
  onWarn: ((message: string) => void) | undefined,
  job?: { readonly id: string; updateProgress(line: string): void },
  runtime?: WorkflowRuntime,
  runMeta: Readonly<Record<string, unknown>> = {},
  requestedRunId?: string,
  resumed = false,
  plan?: readonly WorkflowPlanItem[],
): { observer: WorkflowObserver; finish: (result: WorkflowResult) => void; runId: string } {
  const tracker = pool.trackWorkflow(ownerSessionId, name, job?.id, { ...(requestedRunId === undefined ? {} : { runId: requestedRunId }), resume: resumed })
  const runId = tracker.runId
  const recorder = exec.parent === undefined && exec.agent !== undefined ? new WorkflowRecorder(exec.agent.session, onWarn, tracker.runId) : undefined
  recorder?.start(name)
  // The tracker's member seq is the engine's handle; the recorder keeps its own, mapped here.
  const recorderSeq = new Map<number, number>()
  const members = new Map<number, { role: string; stepId: string; startedAt: number; meta: Readonly<Record<string, unknown>> }>()
  const tracked = tracker.observer
  const emit = (input: Parameters<WorkflowRuntime['emit']>[0]): void => {
    try {
      runtime?.emit({ ownerSessionId, runId, template: name, meta: runMeta, ...input })
    } catch {
      /* an event sink cannot break the run */
    }
  }
  if (!resumed) {
    emit({
      type: 'workflow.started',
      data: {
        ...(job === undefined ? {} : { jobId: job.id }),
        ...(plan === undefined ? {} : { plan }),
      },
    })
  }
  return {
    runId,
    observer: {
      stepStart: (id, title) => {
        tracked.stepStart?.(id)
        job?.updateProgress(id)
        emit({ type: 'workflow.step.started', stepId: id, data: title === undefined ? {} : { title } })
      },
      memberStart: (role, stepId, chatId, stepMeta) => {
        const seq = tracked.memberStart?.(role, stepId) ?? 0
        const memberMeta = { ...runMeta, ...(stepMeta ?? {}) }
        members.set(seq, { role, stepId, startedAt: Date.now(), meta: memberMeta })
        if (recorder !== undefined) recorderSeq.set(seq, recorder.memberStart(role, stepId))
        emit({
          type: 'workflow.member.started',
          stepId,
          role,
          ...(chatId === undefined ? {} : { chatId }),
          meta: memberMeta,
          data: {},
        })
        return seq
      },
      memberEnd: (seq, outcome, chatId, detail) => {
        const member = members.get(seq)
        tracked.memberEnd?.(seq, outcome, chatId)
        const mapped = recorderSeq.get(seq)
        if (mapped !== undefined) recorder?.memberEnd(mapped, outcome)
        emit({
          type: 'workflow.member.finished',
          ...(member === undefined ? {} : { stepId: member.stepId, role: member.role }),
          ...(chatId === undefined ? {} : { chatId }),
          ...(member === undefined ? {} : { meta: member.meta }),
          data: { outcome, ...(detail === undefined ? {} : { ...detail }) },
        })
        if (member !== undefined && detail !== undefined && detail.output !== undefined) {
          try {
            runtime?.outputs.save({
              runId,
              stepId: member.stepId,
              role: member.role,
              ownerSessionId,
              ...(chatId === undefined ? {} : { chatId }),
              output: detail.output,
              ...(detail.stopReason === undefined ? {} : { stopReason: detail.stopReason }),
              ...(detail.diagnostic === undefined ? {} : { diagnostic: detail.diagnostic }),
              ...(detail.failureKind === undefined ? {} : { failureKind: detail.failureKind }),
              ...(detail.error === undefined ? {} : { error: detail.error }),
              ...(detail.startedAt === undefined ? {} : { startedAt: detail.startedAt }),
              ...(detail.endedAt === undefined ? {} : { endedAt: detail.endedAt }),
              ...(detail.blocks === undefined ? {} : { blocks: detail.blocks }),
              ...(detail.usage === undefined ? {} : { usage: detail.usage }),
              ...(detail.plan === undefined ? {} : { plan: detail.plan }),
              ...(member.meta === undefined ? {} : { meta: member.meta }),
            })
          } catch {
            /* output storage is diagnostic */
          }
        }
      },
      stepEnd: (stepId, result) => {
        emit({ type: 'workflow.step.finished', stepId, data: { result } })
      },
      suspended: (ask) => {
        emit({ type: 'workflow.suspended', stepId: ask.sourceStep, data: { ask } })
      },
      blocked: (blocked, ask) => {
        emit({ type: 'workflow.blocked', stepId: blocked.stepId, ...(blocked.role === undefined ? {} : { role: blocked.role }), data: { blocked, ask } })
      },
    },
    finish: (result) => {
      tracker.finish(result)
      recorder?.finish(RUN_STOP_REASON[result.status])
      emit({
        type: 'workflow.finished',
        data: {
          status: result.status,
          ...(result.error === undefined ? {} : { error: result.error }),
          steps: result.steps,
          ...(result.blocked === undefined ? {} : { blocked: result.blocked }),
          ...(result.pendingAsk === undefined ? {} : { pendingAsk: result.pendingAsk }),
          ...(result.pauseKind === undefined ? {} : { pauseKind: result.pauseKind }),
          ...(result.selection === undefined ? {} : { selection: result.selection }),
        },
      })
      runtime?.unregister(runId)
      if (result.status !== 'suspended' && result.status !== 'blocked') runtime?.checkpoints.remove(runId)
    },
  }
}

/** The run's JSON output, followed by nothing else, so a model can parse it. */
function workflowText(result: WorkflowResult): string {
  return JSON.stringify(result, undefined, 2)
}

function pendingAskOf(checkpoint: WorkflowCheckpoint): PendingAsk {
  if (checkpoint.pendingAsk === undefined) throw new Error(`workflow ${checkpoint.runId} is not waiting on a human gate`)
  return checkpoint.pendingAsk
}

function resumeTemplate(checkpoint: WorkflowCheckpoint, pool: AcpSessionPool, context: RoleCallContext) {
  if (checkpoint.plan === undefined) {
    if (checkpoint.v === 2) throw new Error(`workflow ${checkpoint.runId} checkpoint is missing its immutable plan snapshot`)
    return pool.templateFor(checkpoint.template, context)
  }
  if (templateDigest(checkpoint.plan.template) !== checkpoint.plan.digest) {
    throw new Error(`workflow ${checkpoint.runId} immutable plan digest mismatch`)
  }
  return checkpoint.plan.template
}

function remainingDecisionBudget(checkpoint: WorkflowCheckpoint): number {
  const limit = checkpoint.limits?.maxDecisions ?? DEFAULT_WORKFLOW_LIMITS.maxDecisions
  return limit - (checkpoint.decisions ?? []).filter(decision => decision.valid !== false).length
}

function validateResumeAction(raw: unknown): 'approve' | 'rerun' | 'reject' | 'rework' | 'select' | 'pause' {
  if (raw === 'approve' || raw === 'rerun' || raw === 'reject' || raw === 'rework' || raw === 'select' || raw === 'pause') return raw
  throw new Error('acp_workflow_resume action is required and must be approve, rerun, reject, rework, select, or pause')
}


function resumeDecision(
  checkpoint: WorkflowCheckpoint,
  action: string,
  choice: string,
  answer: string,
  cardId: string,
): ContextDecision {
  const ask = pendingAskOf(checkpoint)
  const meta = ask.meta ?? {}
  const pick = (key: string): string | undefined => {
    const value = meta[key]
    return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
  }
  const stepId = ask.sourceStep
  const stepKey = pick('step_key')
  const title = pick('title')
  return {
    gateId: ask.gateId,
    stepId,
    ...(stepKey === undefined ? {} : { stepKey }),
    ...(title === undefined ? {} : { title }),
    ...(choice === '' ? {} : { choice }),
    ...(answer === '' ? {} : { answer }),
    action,
    ...(cardId === '' ? {} : { cardId }),
    at: Date.now(),
  }
}

function invalidateStepArtifacts(checkpoint: WorkflowCheckpoint, stepId: string): WorkflowCheckpoint['artifacts'] {
  return (checkpoint.artifacts ?? []).map(artifact => {
    // Temporary calls (call:*) keep their independent evidence across reruns/rework.
    if (artifact.stepId.startsWith('call:')) return artifact
    return artifact.stepId === stepId ? { ...artifact, valid: false } : artifact
  })
}

function invalidateArtifactsForRework(
  checkpoint: WorkflowCheckpoint,
  template: { readonly steps: readonly { readonly id: string }[] },
  targetIndex: number,
): WorkflowCheckpoint['artifacts'] {
  const order = new Map(template.steps.map((step, index) => [step.id, index]))
  const invalidatedSteps = new Set(template.steps.slice(targetIndex).map(step => step.id))
  return (checkpoint.artifacts ?? []).map(artifact => {
    if (artifact.stepId.startsWith('call:')) return artifact
    const index = order.get(artifact.stepId)
    return index !== undefined && index >= targetIndex || invalidatedSteps.has(artifact.stepId)
      ? { ...artifact, valid: false }
      : artifact
  })
}

function invalidateDecisionsForRework(
  checkpoint: WorkflowCheckpoint,
  template: { readonly steps: readonly { readonly id: string }[] },
  targetIndex: number,
): NonNullable<WorkflowCheckpoint['decisions']> {
  const invalidSteps = new Set(template.steps.slice(targetIndex).map(step => step.id))
  return (checkpoint.decisions ?? []).map(decision => invalidSteps.has(decision.stepId) ? { ...decision, valid: false } : decision)
}

/**
 * The `acp_workflow` tool (D27): run a workspace template over the session's
 * roles. Preflight (calling session, template defined, params complete)
 * throws as a tool error. With `jobs` the run is an `acp-chat` job (D17: the
 * id returns at once, the completion notice wakes the model, the D22 gate
 * refuses blocking waits) whose output is the run's JSON; `job_kill` cancels
 * every in-flight role turn (D6 cancel path). Without `jobs` the call awaits
 * the run, and a run that did not complete is thrown with its JSON. A
 * model-direct call also writes the official `tool-workflow/*` progress
 * records into the calling session (D27, 2026-11-20); the job variant also
 * reports the current step as the job's progress line.
 * @param pool - the pool the roles run on.
 * @param roles - workspace role access; the tool exists only with roles.
 * @param jobs - the job registry, when the host composes one.
 * @param permissionResolverFor - binds one call's user-confirmation bridge for `permission: ask` backends.
 */
export function temporalRoleMetaForTemplate(workspaceDir: string, templateName: string): Record<string, Record<string, unknown>> {
  try {
    const workspace = readWorkspaceTeams(workspaceDir)
    const team = workspace.teams.find(candidate => candidate.templates.some(template => template.name === templateName)) ?? workspace.teams[0]
    const result: Record<string, Record<string, unknown>> = {}
    for (const role of team?.roles ?? []) result[role.name] = { ...(role.meta ?? {}) }
    return result
  } catch {
    return {}
  }
}

export function chatWorkflowTool(
  pool: AcpSessionPool,
  roles: RoleSupport,
  jobs?: ChatJobsFace,
  permissionResolverFor?: (agent: Agent | undefined) => PermissionRequestResolver | undefined,
  runtime?: WorkflowRuntime,
  temporal?: TemporalWorkflowBridge,
): ToolDefinitionOf {
  const prepare = (args: { readonly template: string; readonly inputs?: unknown; readonly meta?: unknown; readonly cwd?: string; readonly version?: number; readonly manifestHash?: string }, agent: Agent | undefined) => {
    if (agent === undefined) throw new Error('acp_workflow needs a calling DSH session (rosters are per session)')
    const context: RoleCallContext = { ownerSessionId: agent.id, workspaceDir: roles.workspaceDirFor(agent) }
    const template = pool.templateFor(args.template, context, typeof args.version === 'number' && Number.isFinite(args.version) ? args.version : undefined, typeof args.manifestHash === 'string' ? args.manifestHash : undefined)
    const meta = args.meta !== undefined && typeof args.meta === 'object' && args.meta !== null && !Array.isArray(args.meta)
      ? args.meta as Readonly<Record<string, unknown>>
      : {}
    const inputs = normalizeContextInputs(args.inputs)
    // D65-B: one directory for the whole run, checked before anything runs; a bound role elsewhere fails at its step.
    const raw = args.cwd === undefined || args.cwd === '' ? undefined : args.cwd
    if (raw !== undefined && !isAbsolute(raw)) throw new Error(`acp_workflow cwd must be an absolute path: ${raw}`)
    const cwd = raw === undefined ? undefined : assertUsableCwd('acp-resume', 'acp_workflow cwd', resolve(raw))
    return { context, template, inputs, meta, cwd }
  }
  return defineTool({
    name: WORKFLOW_TOOL,
    description: 'Run a workflow template defined in the workspace .agents/acp-team.yml over this session\'s roles. '
      + 'Steps run in order: a parallel step sends its prompt to each listed role at once (a role\'s chat is set up on first use), '
      + 'later steps see earlier results, and a merge step either returns everything to you or has one role merge it. '
      + 'Pass run-start material via inputs as [{ key, title?, format?, data }] or [{ key, title?, format?, data_file, json_pointer? }]; data_file reads JSON from an absolute path (optionally selecting one JSON pointer) so callers can avoid re-emitting large opaque payloads. The engine renders inputs, earlier artifacts and human decisions into every step automatically. '
      + 'Pass cwd (absolute) to run the whole workflow in one workspace directory: a role the run sets up is created there, '
      + 'and a role that already works in another directory fails in its step (release it with acp_chat_close role=… first). '
      + 'A role that failed shows as {error} inside its step; the run only fails when every role in a step failed. '
      + 'Roles keep their chats (and memory) after the run; follow up with acp_chat_send role=…, or acp_chat_close role=… to reset. '
      + 'Progress is shown to the user as a workflow card when you call it directly. '
      + (jobs === undefined
        ? 'The call waits for the run and returns its JSON result; a run that did not complete fails with its partial JSON.'
        : 'Returns at once with a background job id; the result comes with job_output: you are woken in-session when it finishes, then read the JSON result with job_output without wait. '
          + `${INBOX_WAIT_GUIDANCE} Ending your turn while it runs is also correct. Stop it with job_kill.`),
    parameters: {
      template: { type: 'string', required: true, description: 'Template name from the workspace team file.' },
      inputs: { type: 'array', items: { type: 'json' }, description: 'Run-start context inputs: [{ key, title?, format?, data }] or [{ key, title?, format?, data_file, json_pointer? }].' },
      meta: { type: 'object', additionalProperties: true, description: 'Optional JSON metadata passed through events and checkpoints.' },
      version: { type: 'number', description: 'Optional immutable published flow version to load from .agents/orchestrate-versions/vN.' },
      manifestHash: { type: 'string', description: 'Optional manifest hash expected for the selected immutable version.' },
      cwd: { type: 'string', description: 'Absolute working directory for every role of this run, as the send tool\'s cwd: used when a role\'s chat is created; a role already bound to a different directory fails in its step. Omit to keep each role\'s own.' },
    },
    output: WORKFLOW_OUTPUT,
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      const { context, template, inputs, meta, cwd } = prepare(args, exec.agent)
      const permissionResolver = permissionResolverFor?.(exec.agent)
      const controller = new AbortController()
      const rawInputs = Array.isArray(args.inputs) ? args.inputs as readonly unknown[] : []
      const contextHint = rawInputs
        .map(item => item && typeof item === 'object' ? (item as Record<string, unknown>)['data_file'] : undefined)
        .find((value): value is string => typeof value === 'string' && /(^|[\\/])context\.json$/i.test(value))
      const temporalMeta = contextHint && meta['context_file'] === undefined ? { ...meta, context_file: contextHint } : meta
      if (temporal !== undefined && await temporal.appliesTo(temporalMeta) === true) {
        const roleMeta = temporalRoleMetaForTemplate(context.workspaceDir, template.name)
        const startPromise = temporal.start({ template, meta: temporalMeta, inputs, roleMeta }, controller.signal)
        if (jobs === undefined) {
          const result = await startPromise
          if (result.status === 'failed' || result.status === 'aborted') {
            throw new Error(`workflow ${template.name} ${result.status}: ${result.error ?? ''}\n${workflowText(result)}`)
          }
          return { text: workflowText(result) }
        }
        const jobId = jobs.start({
          kind: 'acp-chat',
          label: jobLabel(`workflow ${template.name}`, ''),
          toolCall: { callId: exec.callId, rootCallId: exec.rootCallId },
          ...(exec.agent === undefined ? {} : { owner: exec.agent.id }),
          run: (job) => ({
            done: startPromise.then((result): JobOutcome => {
              job.append(workflowText(result))
              if (result.status === 'completed' || result.status === 'suspended' || result.status === 'blocked') return { status: 'completed' }
              return { status: result.status === 'aborted' ? 'killed' : 'failed', detail: result.error ?? result.status }
            }),
            cancel: (reason) => { controller.abort(new Error(reason ?? 'acp-resume: workflow job killed')) },
          }),
        })
        return {
          text: `workflow ${template.name} started as background job ${jobId}. You are woken in-session when it finishes. ${BACKGROUND_RECEIPT_GUIDANCE}`,
          jobId,
        }
      }
      if (jobs === undefined) {
        const { observer, finish, runId } = workflowObserver(pool, template.name, exec, context.ownerSessionId, roles.onWarn, undefined, runtime, meta, undefined, false, workflowPlan(template))
        runtime?.register(runId, controller)
        const result = await runWorkflow(pool, template, context, controller.signal, observer, permissionResolver, {
          runId,
          meta,
          inputs,
          ...(cwd === undefined ? {} : { cwd }),
          onCheckpoint: checkpoint => runtime?.checkpoints.save(checkpoint),
          ...(runtime === undefined ? {} : { onStepIntent: intent => runtime.journal.writeIntent(intent) }),
        })
        finish(result)
        if (result.status === 'failed' || result.status === 'aborted') {
          throw new Error(`workflow ${template.name} ${result.status}: ${result.error ?? ''}\n${workflowText(result)}`)
        }
        return { text: workflowText(result) }
      }
      const jobId = jobs.start({
        kind: 'acp-chat',
        label: jobLabel(`workflow ${template.name}`, ''),
        toolCall: { callId: exec.callId, rootCallId: exec.rootCallId },
        ...(exec.agent === undefined ? {} : { owner: exec.agent.id }),
        run: (job) => {
          const { observer, finish, runId } = workflowObserver(pool, template.name, exec, context.ownerSessionId, roles.onWarn, job, runtime, meta, undefined, false, workflowPlan(template))
          runtime?.register(runId, controller)
          return {
            done: runWorkflow(pool, template, context, controller.signal, observer, permissionResolver, {
              runId,
              meta,
              inputs,
              ...(cwd === undefined ? {} : { cwd }),
              onCheckpoint: checkpoint => runtime?.checkpoints.save(checkpoint),
              ...(runtime === undefined ? {} : { onStepIntent: intent => runtime.journal.writeIntent(intent) }),
            }).then((result): JobOutcome => {
              finish(result)
              job.append(workflowText(result))
              if (result.status === 'completed' || result.status === 'suspended' || result.status === 'blocked') return { status: 'completed' }
              return { status: result.status === 'aborted' ? 'killed' : 'failed', detail: result.error ?? result.status }
            }),
            cancel: (reason) => { controller.abort(new Error(reason ?? 'acp-resume: workflow job killed')) },
          }
        },
      })
      return {
        text: `workflow ${template.name} started as background job ${jobId}. You are woken in-session when it finishes. ${BACKGROUND_RECEIPT_GUIDANCE}`,
        jobId,
      }
    },
  })
}

/**
 * Resume a workflow that suspended at an `ask` boundary. The tool is
 * intentionally separate from `acp_workflow`: the model sees the suspended
 * JSON, asks the person, and calls this tool with the chosen option/text.
 * With jobs, the resumed leg runs as a background job like `acp_workflow`.
 */
export function chatWorkflowResumeTool(
  pool: AcpSessionPool,
  roles: RoleSupport,
  jobs?: ChatJobsFace,
  permissionResolverFor?: (agent: Agent | undefined) => PermissionRequestResolver | undefined,
  runtime?: WorkflowRuntime,
  temporal?: TemporalWorkflowBridge,
): ToolDefinitionOf {
  const prepare = (
    args: { readonly runId: string; readonly gateId?: string; readonly decisionId?: string; readonly selectedMemberIds?: readonly string[]; readonly reason?: string; readonly action?: string; readonly choice?: string; readonly text?: string; readonly cardId?: string | number; readonly targetStep?: string; readonly freshSession?: boolean; readonly requestId?: string },
    agent: Agent | undefined,
  ) => {
    if (runtime === undefined) throw new Error('acp_workflow_resume needs workflow runtime storage')
    const checkpoint = runtime.checkpoints.load(args.runId)
    if (checkpoint === undefined) throw new Error(`workflow ${args.runId} has no suspended checkpoint`)
    if (agent === undefined) throw new Error('acp_workflow_resume needs a calling DSH session')
    if (agent.id !== checkpoint.ownerSessionId) throw new Error(`workflow ${args.runId} belongs to another session`)
    const context: RoleCallContext = { ownerSessionId: checkpoint.ownerSessionId, workspaceDir: checkpoint.workspaceDir }
    const template = resumeTemplate(checkpoint, pool, context)
    const action = validateResumeAction(args.action)
    if (action === 'pause') throw new Error('pause is only supported by the temporal execution engine')
    if (remainingDecisionBudget(checkpoint) <= 0) throw new Error(`workflow ${args.runId} reached the decision limit (${checkpoint.limits?.maxDecisions ?? DEFAULT_WORKFLOW_LIMITS.maxDecisions})`)
    if (action === 'select') {
      const pending = checkpoint.pendingSelection
      if (pending === undefined || checkpoint.boundary?.kind !== 'selection') {
        throw new Error(`workflow ${args.runId} is not waiting on an optional-work selection`)
      }
      const boundaryId = typeof args.decisionId === 'string' && args.decisionId.trim() !== ''
        ? args.decisionId.trim()
        : (typeof args.gateId === 'string' ? args.gateId.trim() : '')
      if (boundaryId !== pending.decisionId) throw new Error(`workflow ${args.runId} is waiting on a different selection boundary`)
      const rawSelected = Array.isArray(args.selectedMemberIds) ? args.selectedMemberIds : []
      const selected: string[] = []
      const candidates = new Map(pending.candidates.map(candidate => [candidate.memberId, candidate]))
      for (const item of rawSelected) {
        if (typeof item !== 'string' || item.trim() === '') throw new Error('selectedMemberIds must contain non-empty member ids')
        const id = item.trim()
        if (!candidates.has(id)) throw new Error(`invalid selection candidate: ${id}`)
        if (selected.includes(id)) throw new Error(`duplicate selection candidate: ${id}`)
        selected.push(id)
      }
      const reason = typeof args.reason === 'string' ? args.reason.trim() : (typeof args.text === 'string' ? args.text.trim() : '')
      const optionalCandidates = pending.candidates.filter(candidate => !candidate.required)
      const choseOptional = selected.some(id => optionalCandidates.some(candidate => candidate.memberId === id))
      if (!choseOptional && reason === '') {
        throw new Error('empty selection requires a reason explaining why no optional work was selected')
      }
      const selectionDecision: ContextDecision = {
        kind: 'selection', decisionId: pending.decisionId, stepId: pending.stepId,
        title: '可选工作选择', selectedMemberIds: selected, reason,
        requestId: typeof args.requestId === 'string' && args.requestId.trim() !== '' ? args.requestId.trim() : undefined,
        action: 'select', at: Date.now(), valid: true,
      }
      const { pendingSelection: _clearedSelection, boundary: _clearedBoundary, blocked: _clearedBlocked, ...baseSelection } = checkpoint
      const decisions = [...(checkpoint.decisions ?? []), selectionDecision]
      const resume: WorkflowCheckpoint = {
        ...baseSelection, decisions,
        nextStepIndex: template.steps.findIndex(step => step.id === pending.stepId),
        nextStepId: pending.stepId,
        updatedAt: Date.now(),
      }
      return { checkpoint: resume, context, template, action, answer: reason, choice: '', cardId: '', stepId: pending.stepId }
    }
    const pendingAsk = pendingAskOf(checkpoint)
    if (typeof args.gateId !== 'string' || args.gateId.trim() === '' || pendingAsk.gateId !== args.gateId.trim()) {
      throw new Error(`workflow ${args.runId} is waiting on a different gate`)
    }
    if (checkpoint.blocked !== undefined && action === 'approve') {
      throw new Error(`workflow ${args.runId} is blocked on step ${checkpoint.blocked.stepId}; blocked work cannot be approved or skipped (use rerun, rework, supplement, or reject)`)
    }
    const choice = typeof args.choice === 'string' ? args.choice.trim() : ''
    const freeText = typeof args.text === 'string' ? args.text.trim() : ''
    const cardId = typeof args.cardId === 'string'
      ? args.cardId.trim()
      : typeof args.cardId === 'number' && Number.isFinite(args.cardId)
        ? String(args.cardId)
        : ''
    const answer = [choice, freeText]
      .filter(value => value !== '')
      .join('\n')
    const stepId = pendingAskOf(checkpoint).sourceStep
    const answers: Record<string, string> = {
      ...checkpoint.answers,
      [stepId]: answer,
      [`${stepId}_answer`]: answer,
      [`${stepId}_action`]: action,
      ...(choice === '' ? {} : { [`${stepId}_choice`]: choice }),
      ...(cardId === '' ? {} : { [`${stepId}_card_id`]: cardId }),
    }
    let decisions = [...(checkpoint.decisions ?? []), resumeDecision(checkpoint, action, choice, answer, cardId)]
    const { blocked: _clearedBlocked, ...baseCheckpoint } = checkpoint
    let resume: WorkflowCheckpoint = baseCheckpoint
    if (action === 'rework') {
      const targetStep = typeof args.targetStep === 'string' ? args.targetStep.trim() : ''
      if (targetStep === '') throw new Error('rework needs a targetStep: the step id to re-run from')
      const index = template.steps.findIndex(step => step.id === targetStep)
      if (index < 0) throw new Error(`workflow ${args.runId} has no step ${targetStep}`)
      if (freeText === '' && choice === '') throw new Error('rework needs a reason: pass text (why the step is being re-run)')
      decisions = [...invalidateDecisionsForRework(checkpoint, template, index), resumeDecision(checkpoint, action, choice, answer, cardId)]
      const target = template.steps[index]!
      const limit = target.maxRework ?? template.maxRework ?? DEFAULT_MAX_REWORK
      const nextAttempt = (checkpoint.attempts?.[targetStep] ?? 0) + 1
      if (nextAttempt > limit) {
        throw new Error(`step ${targetStep} reached maxRework limit (${limit}); ask the person or reject instead`)
      }
      const attempts = { ...(checkpoint.attempts ?? {}), [targetStep]: nextAttempt }
      const useFreshSession = args.freshSession === true || (args.freshSession !== false && nextAttempt >= 2)
      resume = {
        ...baseCheckpoint,
        done: checkpoint.done.filter(step => template.steps.findIndex(candidate => candidate.id === step.id) < index),
        nextStepIndex: index,
        nextStepId: target.id,
        answers,
        attempts,
        decisions,
        artifacts: invalidateArtifactsForRework(checkpoint, template, index),
        rework: {
          targetStep,
          reason: freeText === '' ? choice : freeText,
          attempt: nextAttempt,
          ...(freeText === '' ? {} : { supplement: choice }),
          ...(useFreshSession ? { freshSession: true } : {}),
        },
        updatedAt: Date.now(),
      }
    } else if (action === 'rerun') {
      const index = template.steps.findIndex(step => step.id === stepId)
      if (index < 0) throw new Error(`workflow ${args.runId} has no step ${stepId}`)
      resume = {
        ...baseCheckpoint,
        done: checkpoint.done.filter(step => step.id !== stepId),
        nextStepIndex: index,
        nextStepId: stepId,
        answers,
        decisions,
        artifacts: invalidateStepArtifacts(checkpoint, stepId),
        updatedAt: Date.now(),
      }
    } else {
      resume = { ...baseCheckpoint, answers, decisions, updatedAt: Date.now() }
    }
    return { checkpoint: resume, context, template, action, answer, choice, cardId, stepId }
  }
  return defineTool({
    name: WORKFLOW_RESUME_TOOL,
    description: 'Resume a workflow that suspended at a human ask boundary or a selection boundary. For human gates pass runId, gateId, and action approve/rerun/reject/rework with the person\'s choice/text. For pauseKind=selection pass runId, decisionId, action=select, selectedMemberIds and a public reason (required for empty selection). '
      + 'rework re-runs the workflow from any earlier targetStep (needs text: why), truncating results from that step onward while keeping earlier ones. '
      + 'The result is the same JSON shape as acp_workflow, including status suspended when another ask is reached.',
    parameters: {
      runId: { type: 'string', required: true, description: 'runId from the suspended acp_workflow result.' },
      gateId: { type: 'string', description: 'pendingAsk.gateId for human gates (omit for selection boundaries and use decisionId).' },
      decisionId: { type: 'string', description: 'Selection boundary decisionId returned by a pauseKind=selection suspension.' },
      selectedMemberIds: { type: 'array', items: { type: 'string' }, description: 'For action select: candidate member IDs chosen from the selection boundary.' },
      reason: { type: 'string', description: 'For action select: public short reason (required when selecting nothing).' },
      action: { type: 'string', enum: ['approve', 'rerun', 'reject', 'rework', 'select', 'pause'], description: 'Required action: approve, rerun, reject, rework, select, or pause (Temporal execution pause). Missing actions are rejected.' },
      requestId: { type: 'string', description: 'Optional caller-supplied idempotency key; duplicates reuse the completed result and conflicting concurrent requests are rejected.' },
      expectedGeneration: { type: 'number', description: 'Optional frozen execution generation from a platform control command; stale generations are rejected by the execution engine.' },
      choice: { type: 'string', description: 'The chosen option text.' },
      text: { type: 'string', description: 'Optional free-text answer or supplement (the rework reason).' },
      cardId: { type: 'string', description: 'Optional caller card/decision id exposed as {<stepId>_card_id}.' },
      targetStep: { type: 'string', description: 'For action rework: the step id to re-run from; its and downstream results are discarded.' },
      freshSession: { type: 'boolean', description: 'For action rework: reset the target step role session(s) before re-running so prior failed turns do not pollute context. Automatically enabled from attempt 2 onward unless set to false.' },
    },
    output: SEND_OUTPUT,
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      if (temporal !== undefined && await temporal.appliesTo(undefined, args.runId) === true) {
        const controller = new AbortController()
        const expectedGeneration = typeof (args as Record<string, unknown>)['expectedGeneration'] === 'number'
          ? Number((args as Record<string, unknown>)['expectedGeneration'])
          : undefined
        const resumePromise = temporal.resume({
          runId: args.runId,
          ...(args.action === undefined ? {} : { action: args.action }),
          ...(args.targetStep === undefined ? {} : { targetStep: args.targetStep }),
          ...(args.text === undefined ? {} : { text: args.text }),
          ...(args.choice === undefined ? {} : { choice: args.choice }),
          ...(args.gateId === undefined ? {} : { gateId: args.gateId }),
          ...(args.requestId === undefined ? {} : { requestId: args.requestId }),
          ...(expectedGeneration === undefined ? {} : { expectedGeneration }),
        }, controller.signal)
        if (jobs === undefined) {
          const result = await resumePromise
          if (result.status === 'failed' || result.status === 'aborted') {
            throw new Error(`workflow ${args.runId} ${result.status}: ${result.error ?? ''}\n${workflowText(result)}`)
          }
          return { text: workflowText(result) }
        }
        const jobId = jobs.start({
          kind: 'acp-chat',
          label: jobLabel('workflow resume', ''),
          toolCall: { callId: exec.callId, rootCallId: exec.rootCallId },
          ...(exec.agent === undefined ? {} : { owner: exec.agent.id }),
          run: (job) => ({
            done: resumePromise.then((result): JobOutcome => {
              job.append(workflowText(result))
              if (result.status === 'completed' || result.status === 'suspended' || result.status === 'blocked') return { status: 'completed' }
              return { status: result.status === 'aborted' ? 'killed' : 'failed', detail: result.error ?? result.status }
            }),
            cancel: (reason) => { controller.abort(new Error(reason ?? 'acp-resume: workflow resume killed')) },
          }),
        })
        return {
          text: `workflow resume started as background job ${jobId}. ${BACKGROUND_RECEIPT_GUIDANCE}`,
          jobId,
        }
      }
      const requestId = typeof args.requestId === 'string' && args.requestId.trim() !== '' ? args.requestId.trim() : undefined
      if (requestId !== undefined && runtime !== undefined) {
        const prior = runtime.checkpoints.loadRequestRecord(args.runId, requestId)
        if (prior?.state === 'completed') return { text: JSON.stringify(prior.result, undefined, 2) }
        if (prior !== undefined) throw new Error(`workflow ${args.runId} request ${requestId} is already accepted; wait for it to finish instead of resending`)
      }
      const prepared = prepare(args, exec.agent)
      if (requestId !== undefined && runtime !== undefined) {
        const acceptedAt = Date.now()
        const accepted = runtime.checkpoints.withLock(args.runId, () => {
          const prior = runtime.checkpoints.loadRequestRecord(args.runId, requestId)
          if (prior?.state === 'completed') return { prior }
          if (prior !== undefined) return { prior }
          const current = runtime.checkpoints.load(args.runId)
          if (current === undefined) throw new Error(`workflow ${args.runId} has no suspended checkpoint`)
          const record: CheckpointRequest = { requestId, action: prepared.action, state: 'accepted', acceptedAt, updatedAt: acceptedAt }
          const saved = runtime.checkpoints.saveWithinLock({
            ...prepared.checkpoint,
            revision: (current.revision ?? 0) + 1,
            requests: { ...(current.requests ?? {}), [requestId]: record },
            activeRequest: { requestId, action: prepared.action, acceptedAt, leaseUntil: acceptedAt + 120_000 },
            updatedAt: acceptedAt,
          })
          return { saved }
        })
        if (accepted.prior !== undefined) {
          if (accepted.prior.state === 'completed') return { text: JSON.stringify(accepted.prior.result, undefined, 2) }
          throw new Error(`workflow ${args.runId} request ${requestId} is already accepted; wait for it to finish instead of resending`)
        }
        prepared.checkpoint = accepted.saved!
      }
      const finishRequest = (result: unknown) => {
        if (requestId !== undefined && runtime !== undefined) {
          runtime.checkpoints.saveRequestRecord(args.runId, { requestId, action: prepared.action, state: 'completed', acceptedAt: Date.now(), updatedAt: Date.now(), result })
        }
      }
      if (prepared.action === 'reject') {
        runtime?.checkpoints.remove(prepared.checkpoint.runId)
        finishRequest({
          template: prepared.checkpoint.template,
          status: 'aborted',
          runId: prepared.checkpoint.runId,
          answers: prepared.checkpoint.answers,
        })
        runtime?.emit({
          type: 'workflow.finished',
          ownerSessionId: prepared.checkpoint.ownerSessionId,
          runId: prepared.checkpoint.runId,
          template: prepared.checkpoint.template,
          stepId: prepared.stepId,
          meta: prepared.checkpoint.meta,
          data: {
            status: 'aborted',
            reason: 'rejected by the person',
            action: 'reject',
            ...(prepared.choice === '' ? {} : { choice: prepared.choice }),
            ...(prepared.cardId === '' ? {} : { cardId: prepared.cardId }),
          },
        })
        return {
          text: JSON.stringify({
            template: prepared.checkpoint.template,
            status: 'aborted',
            runId: prepared.checkpoint.runId,
            answers: prepared.checkpoint.answers,
          }, undefined, 2),
        }
      }
      const permissionResolver = permissionResolverFor?.(exec.agent)
      const controller = new AbortController()
      const start = (job?: { readonly id: string; updateProgress(line: string): void }) => {
        const { observer, finish, runId } = workflowObserver(
          pool,
          prepared.template.name,
          exec,
          prepared.checkpoint.ownerSessionId,
          roles.onWarn,
          job,
          runtime,
          prepared.checkpoint.meta,
          prepared.checkpoint.runId,
          true,
        )
        runtime?.register(runId, controller)
        runtime?.emit({
          type: 'workflow.resumed',
          ownerSessionId: prepared.checkpoint.ownerSessionId,
          runId,
          template: prepared.template.name,
          stepId: prepared.stepId,
          meta: prepared.checkpoint.meta,
          data: { action: prepared.action, answer: prepared.answer },
        })
        if (prepared.action === 'select') {
          const lastDecision = [...(prepared.checkpoint.decisions ?? [])].reverse().find(item => item.kind === 'selection' && item.stepId === prepared.stepId)
          runtime?.emit({
            type: 'workflow.selection',
            ownerSessionId: prepared.checkpoint.ownerSessionId,
            runId,
            template: prepared.template.name,
            stepId: prepared.stepId,
            meta: prepared.checkpoint.meta,
            data: {
              decisionId: lastDecision?.decisionId,
              selectedMemberIds: lastDecision?.selectedMemberIds ?? [],
              reason: lastDecision?.reason ?? '',
            },
          })
        }
        if (prepared.action === 'rework') {
          runtime?.emit({
            type: 'workflow.rework',
            ownerSessionId: prepared.checkpoint.ownerSessionId,
            runId,
            template: prepared.template.name,
            stepId: prepared.checkpoint.rework?.targetStep,
            meta: prepared.checkpoint.meta,
            data: {
              target_step: prepared.checkpoint.rework?.targetStep,
              attempt: prepared.checkpoint.rework?.attempt,
              reason: prepared.checkpoint.rework?.reason,
              ...(prepared.checkpoint.rework?.freshSession === true ? { fresh_session: true } : {}),
              ...(prepared.checkpoint.rework?.supplement === undefined ? {} : { supplement: prepared.checkpoint.rework.supplement }),
            },
          })
        }
        return {
          runId,
          done: (async () => {
            if (prepared.action === 'rework' && prepared.checkpoint.rework?.freshSession === true) {
              await resetReworkTargetRoles(pool, prepared.template, prepared.checkpoint.rework.targetStep, prepared.context.ownerSessionId)
            }
            const result = await runWorkflow(pool, prepared.template, prepared.context, controller.signal, observer, permissionResolver, {
              runId,
              meta: prepared.checkpoint.meta,
              checkpoint: prepared.checkpoint,
              answers: prepared.checkpoint.answers,
              attempts: prepared.checkpoint.attempts,
              onCheckpoint: checkpoint => runtime?.checkpoints.save(checkpoint),
              ...(runtime === undefined ? {} : { onStepIntent: intent => runtime.journal.writeIntent(intent) }),
            })
            finish(result)
            finishRequest(result)
            return result
          })(),
        }
      }
      if (jobs === undefined) {
        const { done } = start()
        const result = await done
        if (result.status === 'failed' || result.status === 'aborted') {
          throw new Error(`workflow ${prepared.template.name} ${result.status}: ${result.error ?? ''}\n${workflowText(result)}`)
        }
        return { text: workflowText(result) }
      }
      const jobId = jobs.start({
        kind: 'acp-chat',
        label: jobLabel(`workflow ${prepared.template.name} resume`, ''),
        toolCall: { callId: exec.callId, rootCallId: exec.rootCallId },
        ...(exec.agent === undefined ? {} : { owner: exec.agent.id }),
        run: (job) => {
          const { done } = start(job)
          return {
            done: done.then((result): JobOutcome => {
              job.append(workflowText(result))
              if (result.status === 'completed' || result.status === 'suspended' || result.status === 'blocked') return { status: 'completed' }
              return { status: result.status === 'aborted' ? 'killed' : 'failed', detail: result.error ?? result.status }
            }),
            cancel: (reason) => { controller.abort(new Error(reason ?? 'acp-resume: workflow resume killed')) },
          }
        },
      })
      return {
        text: `workflow ${prepared.template.name} resume started as background job ${jobId}. ${BACKGROUND_RECEIPT_GUIDANCE}`,
        jobId,
      }
    },
  })
}

export function chatWorkflowContextTool(runtime?: WorkflowRuntime): ToolDefinitionOf {
  return defineTool({
    name: WORKFLOW_CONTEXT_TOOL,
    description: 'Read the structured run context of a suspended or blocked ledger-mode workflow: run inputs, completed step artifacts, and human decisions. Use it before deciding rework, asking a human, or calling an extra work step. Returns JSON.',
    parameters: {
      runId: { type: 'string', required: true, description: 'runId from a suspended/blocked acp_workflow or acp_workflow_resume result.' },
      scope: { type: 'string', enum: ['all', 'inputs', 'artifacts', 'decisions'], description: 'Optional section to return (default all).' },
      stepId: { type: 'string', description: 'Optional: only return artifacts/decisions for this step id.' },
    },
    output: PLAIN_TEXT_OUTPUT,
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      if (runtime === undefined) throw new Error('acp_workflow_context needs workflow runtime storage')
      const checkpoint = runtime.checkpoints.load(args.runId)
      if (checkpoint === undefined) throw new Error(`workflow ${args.runId} has no active context (completed or unknown runId)`)
      if (exec.agent === undefined || exec.agent.id !== checkpoint.ownerSessionId) throw new Error(`workflow ${args.runId} belongs to another session`)
      const scope = args.scope ?? 'all'
      if (scope !== 'all' && scope !== 'inputs' && scope !== 'artifacts' && scope !== 'decisions') {
        throw new Error('scope must be all, inputs, artifacts, or decisions')
      }
      const stepFilter = typeof args.stepId === 'string' ? args.stepId.trim() : ''
      const inputs = checkpoint.inputs ?? []
      const artifacts = (checkpoint.artifacts ?? []).filter(artifact => stepFilter === '' || artifact.stepId === stepFilter || artifact.stepKey === stepFilter)
      const decisions = (checkpoint.decisions ?? []).filter(decision => stepFilter === '' || decision.stepId === stepFilter || decision.stepKey === stepFilter)
      return {
        text: JSON.stringify({
          runId: checkpoint.runId,
          template: checkpoint.template,
          status: checkpoint.blocked !== undefined ? 'blocked' : 'suspended',
          context: {
            inputs: scope === 'all' || scope === 'inputs' ? inputs : [],
            artifacts: scope === 'all' || scope === 'artifacts' ? artifacts : [],
            decisions: scope === 'all' || scope === 'decisions' ? decisions : [],
          },
        }, undefined, 2),
      }
    },
  })
}

export function chatWorkflowCallTool(
  pool: AcpSessionPool,
  permissionResolverFor?: (agent: Agent | undefined) => PermissionRequestResolver | undefined,
  runtime?: WorkflowRuntime,
): ToolDefinitionOf {
  return defineTool({
    name: WORKFLOW_CALL_TOOL,
    description: 'Invoke an additional work step on the same run context ledger, including a role not listed in the template. Pass the runId of a suspended or blocked workflow, the workspace role name, and an ad-hoc instruction. The engine renders the standard context envelope (run inputs, existing artifacts, human decisions), sends the turn to the role, appends the output as an artifact to the ledger, and returns JSON.',
    parameters: {
      runId: { type: 'string', required: true, description: 'runId of the suspended/blocked workflow whose context ledger to extend.' },
      role: { type: 'string', required: true, description: 'Workspace role name from .agents/acp-team.yml roles.' },
      instruction: { type: 'string', required: true, description: 'Ad-hoc task instruction for this call.' },
      stepKey: { type: 'string', description: 'Optional business step key for the prompt header and artifact; defaults to the role name.' },
      title: { type: 'string', description: 'Optional display title for the context artifact.' },
    },
    output: PLAIN_TEXT_OUTPUT,
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      if (runtime === undefined) throw new Error('acp_workflow_call needs workflow runtime storage')
      const toolCheckpoint = runtime.checkpoints.load(args.runId)
      if (toolCheckpoint === undefined) {
        throw new Error(`workflow ${args.runId} has no active checkpoint; acp_workflow_call needs a suspended or blocked workflow`)
      }
      if (exec.agent === undefined || exec.agent.id !== toolCheckpoint.ownerSessionId) {
        throw new Error(`workflow ${args.runId} belongs to another session`)
      }
      const role = typeof args.role === 'string' ? args.role.trim() : ''
      const instruction = typeof args.instruction === 'string' ? args.instruction.trim() : ''
      if (role === '') throw new Error('acp_workflow_call role is required')
      if (instruction === '') throw new Error('acp_workflow_call instruction is required')
      const stepKey = typeof args.stepKey === 'string' && args.stepKey.trim() !== '' ? args.stepKey.trim() : role
      const title = typeof args.title === 'string' && args.title.trim() !== '' ? args.title.trim() : `${role}（临时调用）`
      const limit = toolCheckpoint.limits?.maxDynamicCalls ?? DEFAULT_WORKFLOW_LIMITS.maxDynamicCalls
      let checkpoint: WorkflowCheckpoint
      let callId: string
      try {
        checkpoint = runtime.checkpoints.withLock(args.runId, () => {
          const fresh = runtime.checkpoints.load(args.runId)
          if (fresh === undefined) throw new Error(`workflow ${args.runId} has no active checkpoint`)
          if (exec.agent === undefined || exec.agent.id !== fresh.ownerSessionId) throw new Error(`workflow ${args.runId} belongs to another session`)
          const used = fresh.counters?.dynamicCalls ?? 0
          if (used >= limit) throw new Error(`workflow ${args.runId} reached the dynamic call limit (${limit})`)
          const nextCallId = `call:${stepKey}:${used + 1}`
          const accepted: WorkflowCheckpoint = {
            ...fresh,
            revision: (fresh.revision ?? 0) + 1,
            counters: {
              ...(fresh.counters ?? { dynamicCalls: 0, decisions: 0, calls: 0, startedAt: Date.now() }),
              dynamicCalls: used + 1,
              calls: (fresh.counters?.calls ?? 0) + 1,
            },
            updatedAt: Date.now(),
          }
          runtime.checkpoints.saveWithinLock(accepted)
          return accepted
        })
        callId = `call:${stepKey}:${checkpoint.counters?.dynamicCalls ?? 1}`
      } catch (error: unknown) {
        throw error instanceof Error ? error : new Error(String(error))
      }
      runtime.emit({
        type: 'workflow.call.started',
        ownerSessionId: checkpoint.ownerSessionId,
        runId: checkpoint.runId,
        template: checkpoint.template,
        stepId: callId,
        role,
        meta: checkpoint.meta,
        data: { callId, stepKey, stepId: callId, title, instruction, attempt: 1 },
      })
      const inputs = checkpoint.inputs ?? []
      const artifacts = checkpoint.artifacts ?? []
      const decisions = checkpoint.decisions ?? []
      const workflowId = workflowIdFor(checkpoint.meta ?? {}, inputs, checkpoint.runId)
      const prompt = renderLedgerPrompt({ task: instruction, stepId: callId, stepKey, workflowId, inputs, artifacts, decisions })
      const context: RoleCallContext = { ownerSessionId: checkpoint.ownerSessionId, workspaceDir: checkpoint.workspaceDir }
      const permissionResolver = permissionResolverFor?.(exec.agent)
      const hooks: PoolSendHooks = permissionResolver === undefined ? {} : { permissionResolver }
      let sent: PoolSendResult
      try {
        sent = await pool.sendByRole(role, prompt, context, exec.signal, hooks)
      } catch (error: unknown) {
        runtime.emit({ type: 'workflow.call.finished', ownerSessionId: checkpoint.ownerSessionId, runId: checkpoint.runId, template: checkpoint.template, stepId: callId, role, meta: checkpoint.meta, data: { callId, status: 'failed', reason: error instanceof Error ? error.message : String(error) } })
        throw error
      }
      if (sent.stopReason !== 'completed') {
        const reason = `role ${role} did not complete: ${sent.stopReason}${sent.diagnostic === undefined ? '' : `: ${sent.diagnostic}`}`
        runtime.emit({ type: 'workflow.call.finished', ownerSessionId: checkpoint.ownerSessionId, runId: checkpoint.runId, template: checkpoint.template, stepId: callId, role, meta: checkpoint.meta, data: { callId, status: 'failed', reason } })
        throw new Error(reason)
      }
      const parsed = parseContextData(sent.output)
      const feedback = typeof parsed.data === 'object' && parsed.data !== null && !Array.isArray(parsed.data)
        ? parsed.data as Record<string, unknown>
        : undefined
      const feedbackStatus = typeof feedback?.['status'] === 'string' ? feedback['status'].trim() : ''
      if (feedbackStatus === 'blocked' || feedbackStatus === 'needs_input' || feedbackStatus === 'failed') {
        const reason = typeof feedback?.['reason'] === 'string' && feedback['reason'].trim() !== ''
          ? feedback['reason'].trim()
          : `role ${role} reported status ${feedbackStatus}`
        runtime.emit({ type: 'workflow.call.finished', ownerSessionId: checkpoint.ownerSessionId, runId: checkpoint.runId, template: checkpoint.template, stepId: callId, role, meta: checkpoint.meta, data: { callId, status: feedbackStatus, reason } })
        throw new Error(`role ${role} reported status=${feedbackStatus}: ${reason}`)
      }
      const artifact: ContextArtifact = {
        stepId: callId,
        callId,
        stepKey,
        title,
        role,
        status: 'completed',
        format: parsed.format,
        data: parsed.data,
        completedAt: Date.now(),
        attempt: checkpoint.counters?.dynamicCalls ?? 1,
        round: checkpoint.counters?.dynamicCalls ?? 1,
        valid: true,
      }
      let updatedArtifacts: readonly ContextArtifact[] = [...artifacts, artifact]
      runtime.checkpoints.withLock(args.runId, () => {
        const latest = runtime.checkpoints.load(args.runId)
        if (latest === undefined) throw new Error(`workflow ${args.runId} checkpoint disappeared after call`)
        updatedArtifacts = [...(latest.artifacts ?? []), artifact]
        runtime.checkpoints.saveWithinLock({ ...latest, revision: (latest.revision ?? 0) + 1, artifacts: updatedArtifacts, updatedAt: Date.now() })
      })
      runtime.emit({ type: 'workflow.call.finished', ownerSessionId: checkpoint.ownerSessionId, runId: checkpoint.runId, template: checkpoint.template, stepId: callId, role, meta: checkpoint.meta, data: { callId, status: 'completed', stepKey, title, format: parsed.format } })
      return {
        text: JSON.stringify({
          runId: checkpoint.runId,
          role,
          stepKey,
          callId,
          artifact,
          context: summarizeContext(inputs, updatedArtifacts, decisions),
        }, undefined, 2),
      }
    },
  })
}

/**
 * Resume a checkpoint from a non-model caller (the panel or an external RPC).
 * It shares the same event/output/checkpoint sinks as the tool, but has no
 * official DSH progress record because it has no calling session.
 */
export async function resumeWorkflowFromCheckpoint(
  pool: AcpSessionPool,
  runtime: WorkflowRuntime,
  checkpoint: WorkflowCheckpoint,
  action: 'approve' | 'rerun' | 'reject' | 'rework' | 'select',
  choice: string,
  text: string,
  permissionResolver?: PermissionRequestResolver,
  cardId?: string,
  targetStep?: string,
  freshSession?: boolean,
): Promise<WorkflowResult> {
  const context: RoleCallContext = { ownerSessionId: checkpoint.ownerSessionId, workspaceDir: checkpoint.workspaceDir }
  const template = resumeTemplate(checkpoint, pool, context)
  const normalizedAction = validateResumeAction(action)
  if (checkpoint.blocked !== undefined && normalizedAction === 'approve') {
    throw new Error(`workflow ${checkpoint.runId} is blocked on step ${checkpoint.blocked.stepId}; blocked work cannot be approved or skipped`)
  }
  const trimmedChoice = choice.trim()
  const trimmedCardId = typeof cardId === 'string' ? cardId.trim() : ''
  const answer = [trimmedChoice, text.trim()].filter(value => value !== '').join('\n')
  const stepId = pendingAskOf(checkpoint).sourceStep
  const answers: Record<string, string> = {
    ...checkpoint.answers,
    [stepId]: answer,
    [`${stepId}_answer`]: answer,
    [`${stepId}_action`]: action,
    ...(trimmedChoice === '' ? {} : { [`${stepId}_choice`]: trimmedChoice }),
    ...(trimmedCardId === '' ? {} : { [`${stepId}_card_id`]: trimmedCardId }),
  }
  if (action === 'reject') {
    runtime.checkpoints.remove(checkpoint.runId)
    runtime.emit({
      type: 'workflow.finished',
      ownerSessionId: checkpoint.ownerSessionId,
      runId: checkpoint.runId,
      template: checkpoint.template,
      stepId,
      meta: checkpoint.meta,
      data: {
        status: 'aborted',
        reason: 'rejected by the person',
        action: 'reject',
        ...(trimmedChoice === '' ? {} : { choice: trimmedChoice }),
        ...(trimmedCardId === '' ? {} : { cardId: trimmedCardId }),
      },
    })
    return {
      template: checkpoint.template,
      status: 'aborted',
      steps: checkpoint.done,
      runId: checkpoint.runId,
            answers,
    }
  }
  const decisions = [...(checkpoint.decisions ?? []), resumeDecision(checkpoint, action, trimmedChoice, answer, trimmedCardId)]
  const { blocked: _clearedBlocked, ...baseCheckpoint } = checkpoint
  let resume: WorkflowCheckpoint = baseCheckpoint
  if (action === 'rework') {
    const trimmedTarget = (targetStep ?? '').trim()
    if (trimmedTarget === '') throw new Error('rework needs a targetStep: the step id to re-run from')
    const index = template.steps.findIndex(step => step.id === trimmedTarget)
    if (index < 0) throw new Error(`workflow ${checkpoint.runId} has no step ${trimmedTarget}`)
    if (text.trim() === '' && trimmedChoice === '') throw new Error('rework needs a reason: pass text (why the step is being re-run)')
    const target = template.steps[index]!
    const limit = target.maxRework ?? template.maxRework ?? DEFAULT_MAX_REWORK
    const nextAttempt = (checkpoint.attempts?.[trimmedTarget] ?? 0) + 1
    if (nextAttempt > limit) {
      throw new Error(`step ${trimmedTarget} reached maxRework limit (${limit}); ask the person or reject instead`)
    }
    const attempts = { ...(checkpoint.attempts ?? {}), [trimmedTarget]: nextAttempt }
    const useFreshSession = freshSession === true || (freshSession !== false && nextAttempt >= 2)
    resume = {
      ...baseCheckpoint,
      done: checkpoint.done.filter(step => template.steps.findIndex(candidate => candidate.id === step.id) < index),
      nextStepIndex: index,
      nextStepId: target.id,
      answers,
      attempts,
      decisions,
      artifacts: invalidateArtifactsForRework(checkpoint, template, index),
      rework: {
        targetStep: trimmedTarget,
        reason: text.trim() === '' ? trimmedChoice : text.trim(),
        attempt: nextAttempt,
        ...(text.trim() === '' ? {} : { supplement: trimmedChoice }),
        ...(useFreshSession ? { freshSession: true } : {}),
      },
      updatedAt: Date.now(),
    }
  } else if (action === 'rerun') {
    const index = template.steps.findIndex(step => step.id === pendingAskOf(checkpoint).sourceStep)
    if (index < 0) throw new Error(`workflow ${checkpoint.runId} has no step ${pendingAskOf(checkpoint).sourceStep}`)
    resume = {
      ...baseCheckpoint,
      done: checkpoint.done.filter(step => step.id !== pendingAskOf(checkpoint).sourceStep),
      nextStepIndex: index,
      nextStepId: pendingAskOf(checkpoint).sourceStep,
      answers,
      decisions,
      artifacts: invalidateStepArtifacts(checkpoint, pendingAskOf(checkpoint).sourceStep),
      updatedAt: Date.now(),
    }
  } else {
    resume = { ...baseCheckpoint, answers, decisions, updatedAt: Date.now() }
  }
  const controller = new AbortController()
  const { observer, finish, runId } = workflowObserver(
    pool,
    template.name,
    {},
    checkpoint.ownerSessionId,
    undefined,
    undefined,
    runtime,
    checkpoint.meta,
    checkpoint.runId,
    true,
  )
  runtime.register(runId, controller)
  runtime.emit({
    type: 'workflow.resumed',
    ownerSessionId: checkpoint.ownerSessionId,
    runId,
    template: template.name,
    stepId: pendingAskOf(checkpoint).sourceStep,
    meta: checkpoint.meta,
    data: { action, answer },
  })
  if (action === 'rework') {
    runtime.emit({
      type: 'workflow.rework',
      ownerSessionId: checkpoint.ownerSessionId,
      runId,
      template: template.name,
      stepId: resume.rework?.targetStep,
      meta: checkpoint.meta,
      data: {
        target_step: resume.rework?.targetStep,
        attempt: resume.rework?.attempt,
        reason: resume.rework?.reason,
        ...(resume.rework?.freshSession === true ? { fresh_session: true } : {}),
        ...(resume.rework?.supplement === undefined ? {} : { supplement: resume.rework.supplement }),
      },
    })
  }
  if (action === 'rework' && resume.rework?.freshSession === true) {
    await resetReworkTargetRoles(pool, template, resume.rework.targetStep, context.ownerSessionId)
  }
  const result = await runWorkflow(pool, template, context, controller.signal, observer, permissionResolver, {
    runId,
    meta: checkpoint.meta,
    checkpoint: resume,
    answers,
    attempts: resume.attempts,
    onCheckpoint: saved => runtime.checkpoints.save(saved),
    onStepIntent: intent => runtime.journal.writeIntent(intent),
  })
  finish(result)
  return result
}

async function resetReworkTargetRoles(
  pool: AcpSessionPool,
  template: { readonly steps: readonly import('./team-config.js').Step[] },
  targetStepId: string,
  ownerSessionId: string,
): Promise<void> {
  if (typeof pool.releaseRole !== 'function') return
  const step = template.steps.find(candidate => candidate.id === targetStepId)
  if (step === undefined) return
  const roles = 'parallel' in step
    ? step.parallel.map(member => member.role)
    : step.merge.mode === 'role'
      ? [step.merge.role]
      : []
  for (const role of new Set(roles)) {
    try {
      await pool.releaseRole(role, ownerSessionId, true)
    } catch {
      /* role may not have a provisioned chat yet; fresh send will provision it */
    }
  }
}

/**
 * The team list tool (D32): every role of the caller's workspace team file in
 * written order, with its summary and its live state in the calling session's
 * roster — `not provisioned`, `idle`, or `running (<elapsed>)`, read from the
 * pool at call time (never cached). Without a calling session the roster is
 * unknown (rosters are per session), so every state is `unknown`. The name
 * follows the tool prefix as `acp_backend_status` does (`acp_team_list` by default).
 * @param pool - roster and in-flight state.
 * @param roles - workspace access; the tool exists only with the roles feature on (Config roles, D33).
 * @param toolPrefix - the chat tools' prefix.
 */
export function teamListTool(pool: AcpSessionPool, roles: RoleSupport, toolPrefix = 'acp_chat_'): ToolDefinitionOf {
  return defineTool({
    name: teamListName(toolPrefix),
    description: 'List the workspace ACP team from .agents/acp-team.yml, read-only: one line per role with its summary, whether it can take work now '
      + '(not provisioned: its chat is set up on first use; idle: send to it; running: it has a turn in flight, so steer it or wait for its completion notice), '
      + 'and the steer capability (supported, unsupported, or unknown) of provisioned roles. '
      + 'Use it before choosing a role. Workers do not talk to each other directly: when one needs another\'s result, put it in your dispatch message.',
    parameters: {},
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { text: { type: 'string', required: true } } },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    isConcurrencySafe: () => true,
    async execute(_args, exec) {
      exec.signal.throwIfAborted()
      const agent = exec.agent
      const answer = (text: string) => ({ text: agent === undefined ? `${text}\nroles need a calling session` : text })
      const dir = agent === undefined ? process.cwd() : roles.workspaceDirFor(agent)
      const workspace = readWorkspaceTeams(dir)
      if (workspace.root === undefined || (workspace.teams.length === 0 && workspace.errors.length === 0)) {
        return answer(`no workspace team config (.agents/acp-team.yml) found from ${dir}; pass chatId instead; roles need an .agents/acp-team.yml in the workspace`)
      }
      if (workspace.teams.length === 0) {
        return answer(workspace.errors.map(err => `workspace config error: ${err.path}: ${err.error}`).join('\n'))
      }
      const activeId = agent === undefined
        ? (workspace.teams.some(t => t.id === DEFAULT_TEAM_ID) ? DEFAULT_TEAM_ID : workspace.teams.length === 1 ? workspace.teams[0]!.id : undefined)
        : pool.resolveActiveTeam(agent.id, workspace)
      const invalidLine = workspace.errors.length === 0
        ? undefined
        : `invalid team configs: ${workspace.errors.map(e => `${e.id} (${e.error})`).join('; ')}`
      if (activeId === undefined) {
        const available = workspace.teams.map(t => `${t.id}${t.label === undefined ? '' : ` (${t.label})`} (${t.roles.length} ${t.roles.length === 1 ? 'role' : 'roles'})`).join(', ')
        const lines = [
          'no active team selected (no default .agents/acp-team.yml)',
          `available teams in workspace: ${available} — ask the user to select a team in the right sidebar`,
          ...(invalidLine === undefined ? [] : [invalidLine]),
        ]
        return answer(lines.join('\n'))
      }
      const active = workspace.teams.find(t => t.id === activeId)!
      const isSingleDefault = workspace.teams.length === 1 && active.id === DEFAULT_TEAM_ID && workspace.errors.length === 0
      if (isSingleDefault && active.roles.length === 0) {
        return answer(`no roles defined in ${active.path}; define roles there, or pass chatId instead`)
      }
      const roster = agent === undefined ? undefined : pool.listRoster(agent.id, active.id)
      const now = Date.now()
      const state = (role: string): string => {
        if (roster === undefined) return 'unknown'
        const entry = roster.find(e => e.role === role)
        if (entry === undefined) return 'not provisioned'
        const info = pool.chatInfo(entry.chatId)
        const inFlight = info?.inFlight
        const liveState = inFlight === undefined ? 'idle' : `running (${formatElapsed(inFlight.startedAt, now)})`
        return `${liveState} · steer ${info?.steer ?? 'unknown'}`
      }
      const roleLines = active.roles.length === 0
        ? [`(no roles defined in ${active.path})`]
        : active.roles.map(r => `${r.name} · ${r.summary ?? '(no summary)'} · ${state(r.name)}`)
      if (isSingleDefault) return answer(roleLines.join('\n'))
      const others = workspace.teams.filter(t => t.id !== active.id)
      const lines = [
        `active team: ${active.id}${active.label === undefined ? '' : ` (${active.label})`}`,
        ...roleLines,
        ...(others.length === 0 ? [] : [
          `other teams in workspace: ${others.map(t => `${t.id}${t.label === undefined ? '' : ` (${t.label})`} (${t.roles.length} ${t.roles.length === 1 ? 'role' : 'roles'})`).join(', ')} — ask the user to switch team in the right sidebar`,
        ]),
        ...(invalidLine === undefined ? [] : [invalidLine]),
      ]
      return answer(lines.join('\n'))
    },
  })
}

/** Name of the backend usage tool (D28); fixed, not under the chat tools' prefix. */
export const USAGE_TOOL = 'acp_backend_usage'

/**
 * The `acp_backend_usage` tool (D28): read-only quota of the configured
 * backends. Codex backends report plan and the most-used window; ACP backends
 * report `unsupported`. Results are cached (5 minutes); `refresh` forces a new read.
 * @param usage - the plugin's usage service.
 */
export function chatUsageTool(usage: UsageService): ToolDefinitionOf {
  return defineTool({
    name: USAGE_TOOL,
    description: 'Show the quota usage of the configured ACP backends, read-only and free to call. '
      + 'Codex backends report their plan and the most-used limit window: usedPercent (may exceed 100), windowMins, and resetsAt (unix seconds). '
      + 'Other backends report status unsupported. Results are cached for 5 minutes (fetchedAt says when they were read); pass refresh to read again. '
      + 'Use it before dispatching large work to a backend, or when a backend starts failing.',
    parameters: {
      backend: { type: 'string', description: 'One backend name (as acp_chat_start takes it); omit for all backends.' },
      refresh: { type: 'boolean', description: 'Skip the cache and read now (default false).' },
    },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { text: { type: 'string', required: true } } },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      const result = await usage.read({
        ...(args.backend === undefined || args.backend === '' ? {} : { backend: args.backend }),
        ...(args.refresh === true ? { refresh: true } : {}),
      })
      return { text: JSON.stringify(result, undefined, 2) }
    },
  })
}

/**
 * Register the six chat tools under `toolPrefix` (`acp_chat_` by default:
 * acp_chat_start / acp_chat_send / acp_chat_list / acp_chat_close / acp_chat_steer / acp_chat_stop).
 * @param ctx - host context; owns the registrations' lifetime via `ctx.effect`.
 * @param tools - the tools registry the six definitions are registered into.
 * @param pool - the pool the tools drive.
 * @param toolPrefix - name prefix for all six tools.
 * @param jobs - the job registry; when given, send is the job-backed variant.
 * @param roles - workspace role access (D27): adds `role` parameters and the `acp_workflow` tool; absent keeps the pre-D27 definitions.
 * @param permissionResolverFor - binds one call's user-confirmation bridge for `permission: ask` backends.
 */
export function asyncPlanTool():ToolDefinitionOf {
  return defineTool({
    name:'acp_plan',
    description:'Discover roles, preview dsh.plan/v1, register dynamic chat work, or start the trusted frozen plan by runId. accepted and submitted are asynchronous receipts only. Use status on explicit request. Only human card answers can approve.',
    parameters:{
      action:{type:'string',required:true,enum:['discover','preview','register','start','status','retry_report','resume','request_rework','cancel','pause']},
      runId:{type:'string'},plan:{type:'string'},messageId:{type:'string'},taskIndex:{type:'number'},gateId:{type:'string'},decisionId:{type:'string'},
      expectedGeneration:{type:'number'},targetMemberId:{type:'string'},reason:{type:'string'},answer:{type:'string'},title:{type:'string'},
    },
    output:PLAIN_TEXT_OUTPUT,
    isConcurrencySafe:()=>false,
    async execute(args,exec){
      exec.signal.throwIfAborted()
      const {planRequest}=await import('./async-plan.js')
      const request = args.action === 'register'
        ? { ...args, messageId: undefined, taskIndex: undefined }
        : args
      return {text:JSON.stringify(await planRequest(request,exec.agent?.id ?? ''))}
    },
  })
}

export function registerChatTools(
  ctx: Context,
  tools: ToolsRegistryFace,
  pool: AcpSessionPool,
  toolPrefix: string,
  jobs?: ChatJobsFace,
  roles?: RoleSupport,
  permissionResolverFor?: (agent: Agent | undefined) => PermissionRequestResolver | undefined,
  runtime?: WorkflowRuntime,
  temporal?: TemporalWorkflowBridge,
): void {
  const [start, list, close, steer, stop] = chatStaticTools(pool, toolPrefix, [], roles)
  const workflow = roles === undefined
    ? []
    : [
        ...(roles.templates === false ? [] : [
          chatWorkflowTool(pool, roles, jobs, permissionResolverFor, runtime, temporal),
          chatWorkflowResumeTool(pool, roles, jobs, permissionResolverFor, runtime, temporal),
          chatWorkflowContextTool(runtime),
          chatWorkflowCallTool(pool, permissionResolverFor, runtime),
        ]),
        teamListTool(pool, roles, toolPrefix),
      ]
  for (const definition of [start, chatSendTool(pool, toolPrefix, jobs, permissionResolverFor, roles), list, close, steer, stop, ...workflow, asyncPlanTool()]) {
    ctx.effect(() => tools.register(definition))
  }
}
