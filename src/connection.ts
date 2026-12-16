/**
 * ACP connection primitives for the persistent session pool: spawn an agent
 * process, open its remote session (`session/new`, or `session/load` reconnect
 * gated on the advertised `loadSession` capability), run prompt turns with the
 * official settlement semantics (stop-reason mapping, unattended permission
 * policy, cancellation, an optional per-turn text observer for streaming, and
 * an optional per-turn structured event observer that receives every turn
 * update mapped by {@link acpTurnEvent}, D58), and tear down with the official ladder. Startup
 * failures reject with {@link AcpConnectionError} carrying fixed safe facts.
 * This is the pool's sister implementation of run.ts; the one-shot provider
 * keeps using run.ts verbatim (D11), so roughly 200 lines are deliberately
 * duplicated.
 *
 * @module dsh-acp-resume/connection
 */

import { randomUUID } from 'node:crypto'
import { Readable as NodeReadable, Writable as NodeWritable } from 'node:stream'
import {
  client as createAcpClientApp,
  methods,
  ndJsonStream,
  PROTOCOL_VERSION,
  RequestError,
  type ClientCapabilities,
  type ContentBlock as AcpContentBlock,
  type SessionUpdate,
  type StopReason,
  type ToolCallContent as AcpToolCallContent,
  type ToolCallLocation as AcpToolCallLocation,
  type ToolKind,
} from '@agentclientprotocol/sdk'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { SubagentStopReason } from '@deepseek-ai/dsh-subagent'
import type { SubprocessHandle, SubprocessOutcome } from '@deepseek-ai/dsh-subprocess'
import { acpStopReason, acpContentText, disposeAcpChild, type AcpRunSpec, type PermissionPolicy } from './run.js'
import type { SessionChoices } from './chat-options.js'
import { readSessionChoices, readAcpSettings } from './acp-reported-settings.js'
import type { ReportedSettings } from './backend-status.js'
import { ACP_CLIENT_INFO } from './client-info.js'
import { COMMAND_NOT_FOUND_GUIDANCE, isCommandNotFound } from './command-not-found.js'
import { classifyFailure, type FailureKind } from './failure-class.js'
import { permissionWasAllowed, resolvePermissionRequest, type PermissionRequestResolver } from './permission-request.js'
import { deliverEvent, type PlanEntry, type ToolContent, type ToolLocation, type ToolPatch, type TurnContentBlock, type TurnEvent, type TurnEventSink } from './turn-events.js'
import { redactSecrets, truncateUtf8 } from './redact.js'
import {
  extractStructuredResult,
  extractStructuredTask,
  validateStructuredResult,
  validateStructuredTask,
  type StructuredAgentResult,
} from './structured-protocol.js'

export type { PermissionPolicy }

/** How `steer()` delivers a mid-turn instruction on an ACP connection (D51). */
export type AcpSteerMode = 'ext' | 'prompt-handoff' | 'unsupported'

/** Queue lane for in-turn steering: immediate `'steering'` or end-of-turn `'followUp'`. */
export type AcpSteerQueue = 'steering' | 'followUp'

/** Startup step that failed. */
/**
 * {@link AcpRunSpec} plus the pool-only per-session settings applied after
 * `session/new` / `session/load`: `sessionModel` by `session/set_model` (on
 * -32601/-32603: `session/set_config_option(model)`), then `sessionEffort` by
 * the backend-specific config option (D34/D40), and backend steer transport (D51).
 */
export type AcpSessionSpec = AcpRunSpec & {
  sessionModel?: string
  sessionEffort?: string
  /** ACP config option for session effort; Kiro's effortLevel is the legacy default. */
  effortOptionId?: 'effortLevel' | 'thought_level'
  /** Steer transport: `'ext'` (default `_session/steer`), `'prompt-handoff'` (agy >= 1.5.0), or `'unsupported'`. */
  steerMode?: AcpSteerMode
  /** Hard wall-clock cap for one prompt turn; defaults to 10 minutes. */
  turnTimeoutMs?: number
  /**
   * Managed-agent ACP `_meta` payloads. `sessionNew` is sent with session/new,
   * `sessionLoad` (or `sessionNew` when absent) with session/load; the
   * per-turn structured task is passed to `prompt()`.
   */
  requestMeta?: {
    readonly sessionNew?: Readonly<Record<string, unknown>>
    readonly sessionLoad?: Readonly<Record<string, unknown>>
  }
  /** Require the managed_agent_v1 capability at initialize and read structured results. */
  structuredResult?: boolean
}

export type AcpStartupStage = 'initialize' | 'new-session' | 'load-session'

/** Failure class of a startup or prompt error. */
export type AcpFailureCategory = 'protocol' | 'schema' | 'transport' | 'process-exit' | 'process-start' | 'unknown'

/**
 * Structured startup failure. `message` holds only fixed safe facts; the
 * internal error, when any, is kept in `cause`.
 */
export class AcpConnectionError extends Error {
  /** Startup step that failed. */
  readonly stage: AcpStartupStage
  /** Failure class (`protocol` = the agent rejected the request). */
  readonly category: AcpFailureCategory
  /** JSON-RPC error code of an agent rejection, when one was received. */
  readonly jsonRpcCode?: number

  constructor(
    message: string,
    options: { stage: AcpStartupStage; category: AcpFailureCategory; jsonRpcCode?: number; cause?: unknown },
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'AcpConnectionError'
    this.stage = options.stage
    this.category = options.category
    if (options.jsonRpcCode !== undefined) this.jsonRpcCode = options.jsonRpcCode
  }
}

/**
 * The agent does not support mid-turn steering (either `_session/steer`
 * returned JSON-RPC `-32601 Method not found`, or this backend/version is
 * configured as unsupported). Recognizable by class, not by message.
 */
export class AcpSteerUnsupportedError extends Error {
  constructor(options?: { cause?: unknown }, message = 'acp-resume: this backend does not support mid-turn steering') {
    super(message, options)
    this.name = 'AcpSteerUnsupportedError'
  }
}

/** Reply to a queued steering or in-turn follow-up message. */
export interface AcpSteerResult {
  /** The agent accepted the message into its queue. */
  readonly queued: boolean
  /** The agent's id for the queued message, when it returns one. */
  readonly messageId?: string
  /** Queue lane requested (`steering` or `followUp`). */
  readonly queue?: AcpSteerQueue
}

/** JSON-RPC "Method not found". */
const METHOD_NOT_FOUND = -32601
/** JSON-RPC "Internal error"; kiro v3 answers `session/set_model` with it. */
const INTERNAL_ERROR = -32603
/**
 * Attempts and spacing for `set_config_option(effortLevel)`. Right after
 * `session/new` / `session/load`, kiro v3 answers the set but keeps the old
 * value until its model settles (probe 2026-11-25: applied on attempt 1–9,
 * ≤ 240 ms); the reply's `configOptions` shows whether it took.
 */
const EFFORT_ATTEMPTS = 20
const EFFORT_RETRY_MS = 50
const MAX_LINE_BYTES = Math.max(64 * 1024, Number.parseInt(process.env.ACP_MAX_LINE_BYTES ?? '', 10) || 1024 * 1024)
const TURN_TEXT_MAX_BYTES = Math.max(64 * 1024, Number.parseInt(process.env.ACP_TURN_TEXT_MAX_BYTES ?? '', 10) || 512 * 1024)
const DEFAULT_TURN_TIMEOUT_MS = Math.max(0, Number.parseInt(process.env.ACP_TURN_TIMEOUT_MS ?? '', 10) || 600_000)

/** `currentValue` of config option `id` in a `set_config_option` reply; `null` = the reply lists options without it; `undefined` = the reply lists none. */
function configOptionValue(reply: unknown, id: string): string | null | undefined {
  const options: unknown = typeof reply === 'object' && reply !== null ? Reflect.get(reply, 'configOptions') : undefined
  if (!Array.isArray(options)) return undefined
  const option: unknown = options.find((o: unknown) => typeof o === 'object' && o !== null && Reflect.get(o, 'id') === id)
  if (option === undefined) return null
  const value: unknown = Reflect.get(option as object, 'currentValue')
  return typeof value === 'string' ? value : null
}

/** Terminal elements of one settled prompt turn. */
export interface AcpTurnResult {
  /** Assistant text blocks of this turn only. */
  readonly output: readonly ContentBlock[]
  readonly stopReason: SubagentStopReason
  /** Fixed safe diagnostic line, when the turn needs one. */
  readonly diagnostic: string | undefined
  /** Host-classified failure reason when `stopReason === 'error'` (D50); absent otherwise. */
  readonly failureKind?: FailureKind
  /** Validated structured result submitted once in the final response `_meta`. */
  readonly structuredResult?: StructuredAgentResult
}

/** Direct connection callers pass a callback; the pool reuses its live chat as the sink. */
export type TextSink = ((text: string) => void) | { receiveText(text: string): void }

/** Deliver a chunk in arrival order and contain failures from observers. */
export function deliverText(sink: TextSink | undefined, text: string): void {
  try {
    if (typeof sink === 'function') sink(text)
    else sink?.receiveText(text)
  } catch { /* Observation cannot change the outcome of a turn. */ }
}

/** A live connection to one remote ACP session in one spawned process. */
export interface AcpConnection {
  /** Parent-minted lifecycle id (unique across the runtime). */
  readonly id: SessionId
  /** The remote session id inside the child server. */
  readonly remoteSessionId: string
  /** True once the child's fate is known (exited, or `done` rejected); false while live. */
  readonly processSettled: boolean
  readonly sessionChoices?: SessionChoices
  setSelection?(field: 'model' | 'effort', value: string): Promise<void>
  /** Latest backend report on this live connection (D41). */
  readonly settingsReport?: ReportedSettings & { readonly at: number }
  /** Configured steer transport for this live connection, when explicitly known (D51). */
  readonly steerMode?: AcpSteerMode
  /** Present only when the agent declared `session/delete` at handshake (D54); absent means not supported. */
  readonly remoteDelete?: 'supported'
  /** Turn-feature capabilities reported by the agent at handshake (D58 Step 4). */
  readonly agentCapabilities?: AcpAgentCapabilities
  /** Latest session title reported by `session_info_update` on this connection (`null` = explicitly cleared, `undefined` = unreported; D58 Step 4). */
  readonly sessionTitle?: string | null
  /**
   * Run one prompt turn to its terminal. Never rejects on a child-level
   * failure: a cancelled turn settles `aborted`, a remote failure settles
   * `error` with the safe diagnostic, mirroring the one-shot contract.
   * @param blocks - ACP prompt content blocks (text only today).
   * @param signal - cancellation channel for this turn.
   * @param onText - optional observer of this turn's assistant text chunks, in
   *   arrival order; their concatenation equals the settled output. Chunks after
   *   settlement are not delivered; a throwing observer is contained.
   * @param onEvent - optional observer of this turn's structured events (D58),
   *   numbered from 1 per turn, each delivered before the matching text chunk
   *   reaches `onText`. Same settlement and containment rules as `onText`;
   *   omitting it leaves the turn exactly as before.
   * @returns this turn's text, stop reason, and optional diagnostic.
   */
  prompt(blocks: readonly AcpContentBlock[], signal: AbortSignal, onText?: TextSink, permissionResolver?: PermissionRequestResolver, onEvent?: TurnEventSink, turnMeta?: Readonly<Record<string, unknown>>): Promise<AcpTurnResult>
  /**
   * Queue a steering or in-turn follow-up message into the running turn using
   * the connection's steer mechanism (`_session/steer` / `_session/steering`,
   * concurrent `session/prompt` handoff for agy >= 1.5.0, or Codex `turn/steer`).
   * Does not start or settle a turn.
   * @throws {AcpSteerUnsupportedError} the backend does not support the requested queue mode.
   */
  steer(message: string, queue?: AcpSteerQueue): Promise<AcpSteerResult>
  /**
   * Codex connections only (D28): the read-only `account/read` reply, raw.
   * Absent on ACP connections.
   */
  readonly readAccount?: () => Promise<unknown>
  /**
   * Codex connections only (D28): the read-only `account/rateLimits/read`
   * reply (`excludeResetCreditDetails: true`), raw. Absent on ACP connections.
   */
  readonly readRateLimits?: () => Promise<unknown>
  /** Observe the process outcome for failure classification (bounded by the spec grace). */
  observeOutcome(signal?: AbortSignal): Promise<SubprocessOutcome | undefined>
  /** Best-effort `session/cancel` notification for the remote session. */
  notifyCancel(): void
  /** Send `session/cancel`, then tear the process down with the official ladder. Idempotent. */
  dispose(): Promise<void>
}

/** How to establish the remote session when opening a connection. */
export type OpenAcpMode =
  | { readonly mode: 'new' }
  | { readonly mode: 'load'; readonly sessionId: string }

/** The readiness check stops after initialize; it cannot allocate a session. */
export type AcpOpenMode = OpenAcpMode | { readonly mode: 'probe' }

/**
 * ACP client capabilities advertised at `initialize` (D58 Step 4).
 * Verified against `@agentclientprotocol/sdk@1.4.0` `ClientCapabilities` and live `kiro-cli 3.8.2`:
 * `plan: {}` opts in to `plan_update`/`plan_removed`, `session.compaction: {}` opts in to
 * `compaction_update`/`compaction_summary_chunk`. `fs` and `terminal` stay unadvertised.
 */
export const ACP_CLIENT_CAPABILITIES: ClientCapabilities = {
  plan: {},
  session: { compaction: {} },
}

/**
 * Turn-feature capabilities an agent optionally advertises at `initialize` (D58 Step 4).
 * Neither field is standardized in ACP SDK 1.4.0 `AgentCapabilities` (agents gate updates on
 * {@link ACP_CLIENT_CAPABILITIES} instead), so each flag is `true` only when explicitly advertised.
 */
export interface AcpAgentCapabilities {
  readonly plan: boolean
  readonly compaction: boolean
}

/**
 * Session-management capabilities an agent declared at handshake (D54). Both are optional:
 * an agent without `delete` (agy, older kiro-cli) simply reports none.
 */
export interface AcpSessionManagement {
  readonly list: boolean
  readonly delete: boolean
}

/**
 * An admin connection (D54) stops after `initialize` and only exposes session management:
 * `session/list` and `session/delete`. It owns no prompt and allocates no session, so it can be
 * opened for a chat whose process was already released.
 */
export interface AcpAdminConnection {
  readonly capabilities: AcpSessionManagement
  readonly agentCapabilities?: AcpAgentCapabilities
  listSessions(cwd: string, cursor?: string): Promise<{ readonly sessions: readonly { readonly sessionId: string }[]; readonly nextCursor?: string }>
  deleteSession(sessionId: string): Promise<void>
  dispose(): Promise<void>
}

/** One remote session as `session/list` returns it; only the id is needed here. */
interface ListedSession { readonly sessionId?: unknown }

const hasOwn = (value: unknown, key: string): boolean => typeof value === 'object' && value !== null && key in value
const isCapabilityAdvertised = (container: unknown, key: string): boolean => {
  if (!hasOwn(container, key)) return false
  const value: unknown = Reflect.get(container as object, key)
  return value !== undefined && value !== null && value !== false
}
const readSessionManagement = (init: unknown): AcpSessionManagement => {
  const caps = typeof init === 'object' && init !== null ? Reflect.get(init, 'agentCapabilities') : undefined
  const session = typeof caps === 'object' && caps !== null ? Reflect.get(caps, 'sessionCapabilities') : undefined
  return { list: hasOwn(session, 'list'), delete: hasOwn(session, 'delete') }
}
const readAgentCapabilities = (init: unknown): AcpAgentCapabilities => {
  const caps = typeof init === 'object' && init !== null ? Reflect.get(init, 'agentCapabilities') : undefined
  const session = typeof caps === 'object' && caps !== null ? Reflect.get(caps, 'sessionCapabilities') : undefined
  return {
    plan: isCapabilityAdvertised(caps, 'plan'),
    compaction: isCapabilityAdvertised(session, 'compaction'),
  }
}

/** Update kinds whose ACP `content` is ONE block; vendors that send an array of blocks get one message per block. */
const CHUNK_UPDATE = /^[a-z]+_(?:message|thought)_chunk$/

/**
 * Normalize vendor `session/update` wire variants before the strict ACP SDK parser.
 * A flat update (fields beside `sessionId`, no `update` key) moves every
 * non-`sessionId` field into `update`. Only `*_message_chunk` /
 * `*_thought_chunk` content arrays are split; other kinds (`tool_call`,
 * `tool_call_update`, …) carry an array by spec and pass through intact.
 */
export function normalizeInboundMessage(line: unknown): unknown[] | undefined {
  if (typeof line !== 'object' || line === null || Reflect.get(line, 'method') !== 'session/update') return [line]
  const params = Reflect.get(line, 'params')
  if (typeof params !== 'object' || params === null) return undefined
  const update = Reflect.get(params, 'update')
  const flat = update === undefined && Reflect.has(params, 'sessionUpdate')
  let normalized: unknown = update
  let cleanParams: object = params
  if (flat) {
    const { sessionId, ...fields } = params as Record<string, unknown>
    normalized = fields
    cleanParams = { sessionId }
  }
  if (typeof normalized !== 'object' || normalized === null) return undefined
  const kind = Reflect.get(normalized, 'sessionUpdate')
  if (typeof kind !== 'string') return undefined
  const contents = Reflect.get(normalized, 'content')
  if (CHUNK_UPDATE.test(kind) && Array.isArray(contents)) {
    return contents.map(content => ({ ...line, params: { ...cleanParams, update: { ...normalized, content } } }))
  }
  return [{ ...line, params: { ...cleanParams, update: normalized } }]
}

/** ACP content block → protocol-agnostic content item (annotations and `_meta` dropped). */
function turnContent(block: AcpContentBlock): TurnContentBlock {
  switch (block.type) {
    case 'text': return { type: 'text', text: block.text }
    case 'image': return { type: 'image', mimeType: block.mimeType, data: block.data, ...(typeof block.uri === 'string' ? { uri: block.uri } : {}) }
    case 'audio': return { type: 'audio', mimeType: block.mimeType, data: block.data }
    case 'resource_link': return {
      type: 'resource_link', uri: block.uri, name: block.name,
      ...(typeof block.title === 'string' ? { title: block.title } : {}),
      ...(typeof block.description === 'string' ? { description: block.description } : {}),
      ...(typeof block.mimeType === 'string' ? { mimeType: block.mimeType } : {}),
      ...(typeof block.size === 'number' ? { size: block.size } : {}),
    }
    case 'resource': {
      const resource = block.resource
      return {
        type: 'resource', uri: resource.uri,
        ...(typeof resource.mimeType === 'string' ? { mimeType: resource.mimeType } : {}),
        ...('text' in resource && typeof resource.text === 'string' ? { text: resource.text } : {}),
        ...('blob' in resource && typeof resource.blob === 'string' ? { blob: resource.blob } : {}),
      }
    }
  }
}

function toolContent(items: readonly AcpToolCallContent[]): ToolContent[] {
  return items.map((item): ToolContent => {
    switch (item.type) {
      case 'content': return { type: 'content', block: turnContent(item.content) }
      case 'diff': return { type: 'diff', path: item.path, oldText: typeof item.oldText === 'string' ? item.oldText : null, newText: item.newText }
      case 'terminal': return { type: 'terminal', terminalId: item.terminalId }
    }
  })
}

function toolLocations(items: readonly AcpToolCallLocation[]): ToolLocation[] {
  return items.map(item => ({ path: item.path, ...(typeof item.line === 'number' ? { line: item.line } : {}) }))
}

function planEntries(entries: readonly { content: string; status?: PlanEntry['status']; priority?: PlanEntry['priority'] }[]): PlanEntry[] {
  return entries.map(entry => ({
    content: entry.content,
    ...(entry.status === undefined ? {} : { status: entry.status }),
    ...(entry.priority === undefined ? {} : { priority: entry.priority }),
  }))
}

/** Extract Kiro's vendor context-window occupancy from `session_info_update._meta.kiro` (`kind: 'context_usage'`, D87). */
function kiroContextUsage(update: Extract<SessionUpdate, { sessionUpdate: 'session_info_update' }>): { readonly usedPercent: number; readonly threshold?: number } | undefined {
  const meta = update._meta
  if (!isRecord(meta)) return undefined
  const kiro = meta.kiro
  if (!isRecord(kiro) || kiro.kind !== 'context_usage') return undefined
  const nested = isRecord(kiro.contextUsage) ? kiro.contextUsage : undefined
  const rawPercent = nested?.usagePercentage ?? kiro.usagePercentage
  if (typeof rawPercent !== 'number' || !Number.isFinite(rawPercent) || rawPercent < 0) return undefined
  const rawThreshold = nested?.summarizationThreshold ?? kiro.summarizationThreshold
  const threshold = typeof rawThreshold === 'number' && Number.isFinite(rawThreshold) && rawThreshold > 0 && rawThreshold <= 100
    ? rawThreshold
    : undefined
  return { usedPercent: rawPercent, ...(threshold === undefined ? {} : { threshold }) }
}

/**
 * Map one ACP `session/update` to a protocol-agnostic {@link TurnEvent} (D58).
 * ACP v1 fields are `Option`s, so `null` means "not reported" exactly like an
 * absent field (Zed's v1 path does the same): a mapped `tool_update` patch
 * never clears a field. `available_commands_update`, `current_mode_update` and
 * `config_option_update` are connection metadata, handled elsewhere, and map to
 * `undefined`. Content items keep their binary data; the turn log strips it.
 * @param update - an update the SDK has already validated.
 * @param seq - the event's position in this turn, from 1.
 */
export function acpTurnEvent(update: SessionUpdate, seq: number): TurnEvent | undefined {
  switch (update.sessionUpdate) {
    case 'agent_message_chunk':
    case 'agent_thought_chunk':
    case 'user_message_chunk': {
      const source = update.sessionUpdate === 'agent_message_chunk' ? 'agent' : update.sessionUpdate === 'agent_thought_chunk' ? 'thought' : 'user'
      const content = update.content
      if (content.type !== 'text') return { kind: 'content', seq, source, block: turnContent(content) }
      return { kind: source === 'agent' ? 'text' : source === 'thought' ? 'thought' : 'user_text', seq, text: content.text }
    }
    case 'tool_call': return {
      kind: 'tool_call', seq, toolCallId: update.toolCallId, status: update.status ?? 'pending', title: update.title,
      ...(update.kind === undefined ? {} : { toolKind: update.kind }),
      ...(typeof update.name === 'string' ? { name: update.name } : {}),
      ...(update.rawInput === undefined || update.rawInput === null ? {} : { rawInput: update.rawInput }),
      ...(update.rawOutput === undefined || update.rawOutput === null ? {} : { rawOutput: update.rawOutput }),
      ...(update.content === undefined ? {} : { content: toolContent(update.content) }),
      ...(update.locations === undefined ? {} : { locations: toolLocations(update.locations) }),
    }
    case 'tool_call_update': {
      const patch: ToolPatch = {
        ...(update.status == null ? {} : { status: update.status }),
        ...(update.title == null ? {} : { title: update.title }),
        ...(update.kind == null ? {} : { toolKind: update.kind }),
        ...(update.name == null ? {} : { name: update.name }),
        ...(update.rawInput == null ? {} : { rawInput: update.rawInput }),
        ...(update.rawOutput == null ? {} : { rawOutput: update.rawOutput }),
        ...(update.content == null ? {} : { content: toolContent(update.content) }),
        ...(update.locations == null ? {} : { locations: toolLocations(update.locations) }),
      }
      return { kind: 'tool_update', seq, toolCallId: update.toolCallId, patch }
    }
    case 'plan': return { kind: 'plan', seq, plan: { type: 'items', entries: planEntries(update.entries) } }
    case 'plan_update': {
      const plan = update.plan
      switch (plan.type) {
        case 'items': return { kind: 'plan', seq, plan: { type: 'items', planId: plan.planId, entries: planEntries(plan.entries) } }
        case 'markdown': return { kind: 'plan', seq, plan: { type: 'markdown', planId: plan.planId, content: plan.content } }
        case 'file': return { kind: 'plan', seq, plan: { type: 'file', planId: plan.planId, uri: plan.uri } }
      }
      return undefined
    }
    case 'plan_removed': return { kind: 'plan', seq, plan: { type: 'removed', planId: update.planId } }
    case 'usage_update': return {
      kind: 'usage',
      seq,
      usage: {
        kind: 'tokens',
        used: update.used,
        size: update.size,
        ...(update.cost == null ? {} : { cost: { amount: update.cost.amount, currency: update.cost.currency } }),
      },
    }
    case 'compaction_update': {
      const hasSummary = update.summary !== undefined
      const summary = update.summary == null ? '' : update.summary.map(acpContentText).join('')
      return {
        kind: 'compaction', seq, compactionId: update.compactionId, status: update.status,
        ...(hasSummary ? { summary } : {}),
        ...(typeof update.error === 'string' ? { error: update.error } : {}),
      }
    }
    case 'compaction_summary_chunk': {
      const text = acpContentText(update.content)
      return text === '' ? undefined : { kind: 'compaction', seq, compactionId: update.compactionId, text }
    }
    case 'session_info_update': {
      const kiroUsage = kiroContextUsage(update)
      if (kiroUsage !== undefined) {
        return { kind: 'usage', seq, usage: { kind: 'percent', ...kiroUsage } }
      }
      return {
        kind: 'info', seq,
        ...(typeof update.title === 'string' ? { title: update.title } : {}),
        ...(typeof update.updatedAt === 'string' ? { updatedAt: update.updatedAt } : {}),
      }
    }
    default: return undefined
  }
}

/** Safe token pattern for emitting protocol identifiers without echoing raw payloads (D31). */
const SAFE_PROTOCOL_TOKEN = /^[A-Za-z0-9_.-]{1,64}$/

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function isContentBlock(value: unknown): boolean {
  if (!isRecord(value)) return false
  const type = value.type
  if (type === 'text') return typeof value.text === 'string'
  if (type === 'image' || type === 'audio') return typeof value.data === 'string' && typeof value.mimeType === 'string'
  if (type === 'resource_link') return typeof value.name === 'string' && typeof value.uri === 'string'
  if (type === 'resource') {
    const resource = value.resource
    return isRecord(resource)
      && typeof resource.uri === 'string'
      && (typeof resource.text === 'string' || typeof resource.blob === 'string')
  }
  return false
}

function isPlanUpdateContent(value: unknown): boolean {
  if (!isRecord(value) || typeof value.planId !== 'string') return false
  if (value.type === 'items') return value.entries !== undefined
  if (value.type === 'file') return typeof value.uri === 'string'
  if (value.type === 'markdown') return typeof value.content === 'string'
  return false
}

/**
 * Validate a normalized inbound JSON-RPC message against `@agentclientprotocol/sdk@1.4.0`'s
 * `zSessionNotification` contract so unknown vendor `sessionUpdate` literals or malformed
 * notifications are dropped before SDK `acp.js:680` / `jsonrpc.js:948` throw a `ZodError`
 * (which SDK `jsonrpc.js:788` catches by dumping raw `message.raw` to `console.error`,
 * bypassing `onError` and risking raw payload leakage, D31/D52). Returns `undefined` when
 * valid or non-`session/update`; otherwise returns a safe reason string containing zero
 * raw payload values.
 */
export function validateSessionUpdate(message: unknown): string | undefined {
  if (!isRecord(message) || message.method !== 'session/update') return undefined
  const params = message.params
  if (!isRecord(params) || typeof params.sessionId !== 'string') return 'missing sessionId'
  const update = params.update
  if (!isRecord(update) || typeof update.sessionUpdate !== 'string') return 'missing sessionUpdate'
  const kind = update.sessionUpdate
  const safeKind = SAFE_PROTOCOL_TOKEN.test(kind) ? kind : 'invalid'
  switch (kind) {
    case 'user_message_chunk':
    case 'agent_message_chunk':
    case 'agent_thought_chunk':
      return isContentBlock(update.content) ? undefined : `${safeKind}: invalid content`
    case 'tool_call':
      return typeof update.toolCallId === 'string' && typeof update.title === 'string'
        ? undefined
        : `${safeKind}: missing toolCallId or title`
    case 'tool_call_update':
      return typeof update.toolCallId === 'string' ? undefined : `${safeKind}: missing toolCallId`
    case 'plan':
      return update.entries !== undefined ? undefined : `${safeKind}: missing entries`
    case 'plan_update':
      return isPlanUpdateContent(update.plan) ? undefined : `${safeKind}: invalid plan`
    case 'plan_removed':
      return typeof update.planId === 'string' ? undefined : `${safeKind}: missing planId`
    case 'available_commands_update':
      return update.availableCommands !== undefined ? undefined : `${safeKind}: missing availableCommands`
    case 'current_mode_update':
      return typeof update.currentModeId === 'string' ? undefined : `${safeKind}: missing currentModeId`
    case 'config_option_update':
      return update.configOptions !== undefined ? undefined : `${safeKind}: missing configOptions`
    case 'session_info_update':
      return undefined
    case 'usage_update':
      return typeof update.used === 'number' && Number.isFinite(update.used)
        && typeof update.size === 'number' && Number.isFinite(update.size)
        ? undefined
        : `${safeKind}: invalid used or size`
    case 'compaction_update':
      return typeof update.compactionId === 'string' && typeof update.status === 'string'
        ? undefined
        : `${safeKind}: missing compactionId or status`
    case 'compaction_summary_chunk':
      return typeof update.compactionId === 'string' && isContentBlock(update.content)
        ? undefined
        : `${safeKind}: invalid compactionId or content`
    default:
      return `unknown sessionUpdate "${safeKind}"`
  }
}

function normalizeAcpInbound(
  source: ReadableStream<Uint8Array>,
  onDrop?: (reason: string) => void,
): ReadableStream<Uint8Array> {
  const decoder = new TextDecoder()
  const encoder = new TextEncoder()
  let pending = ''
  const normalize = (chunk: Uint8Array, controller: TransformStreamDefaultController<Uint8Array>, flush = false): void => {
    pending += decoder.decode(chunk, { stream: !flush })
    if (Buffer.byteLength(pending, 'utf8') > MAX_LINE_BYTES) {
      onDrop?.(`inbound ACP line exceeded ${MAX_LINE_BYTES} bytes`)
      controller.error(new Error(`acp-resume: inbound line exceeded ${MAX_LINE_BYTES} bytes`))
      return
    }
    const lines = pending.split('\n')
    pending = flush ? '' : (lines.pop() ?? '')
    for (const line of lines) {
      if (line === '') continue
      try {
        const messages = normalizeInboundMessage(JSON.parse(line))
        if (messages === undefined) {
          onDrop?.('malformed session/update envelope')
          continue
        }
        for (const message of messages) {
          const invalid = validateSessionUpdate(message)
          if (invalid !== undefined) {
            onDrop?.(invalid)
            continue
          }
          controller.enqueue(encoder.encode(`${JSON.stringify(message)}\n`))
        }
      } catch { controller.enqueue(encoder.encode(`${line}\n`)) }
    }
    if (flush && pending !== '') { controller.enqueue(encoder.encode(pending)); pending = '' }
  }
  return source.pipeThrough(new TransformStream({ transform(chunk, controller) { normalize(chunk, controller) }, flush(controller) { normalize(new Uint8Array(), controller, true) } }))
}

/** Extract sanitized schema paths from a ZodError without echoing raw payload values (D31/D52). */
function zodIssuePaths(error: unknown): readonly string[] | undefined {
  if (!(error instanceof Error) || error.name !== 'ZodError') return undefined
  const rawIssues: unknown = Reflect.get(error, 'issues')
  if (!Array.isArray(rawIssues)) return []
  const seen = new Set<string>()
  for (const issue of rawIssues) {
    if (!isRecord(issue)) continue
    const path = issue.path
    if (!Array.isArray(path) || path.length === 0) {
      seen.add('root')
    } else {
      const parts = path
        .map(seg => typeof seg === 'number' ? String(seg) : (typeof seg === 'string' && SAFE_PROTOCOL_TOKEN.test(seg) ? seg : '?'))
        .slice(0, 8)
      seen.add(parts.join('.'))
    }
    if (seen.size >= 5) break
  }
  return [...seen]
}

/** Fixed safe failure text derived only from structured facts (mirrors run.ts, extended by D52). */
function failureDiagnostic(facts: {
  stage: string
  category: string
  jsonRpcCode?: number
  schemaIssues?: readonly string[]
  stopReason?: string
  outcome?: SubprocessOutcome
}): string {
  const fields = [
    'provider: ACP',
    `stage: ${facts.stage}`,
    `category: ${facts.category}`,
  ]
  if (facts.jsonRpcCode !== undefined) fields.push(`code: ${facts.jsonRpcCode}`)
  if (facts.schemaIssues !== undefined && facts.schemaIssues.length > 0) {
    fields.push(`issues: ${facts.schemaIssues.join(',')}`)
  }
  if (facts.stopReason !== undefined) fields.push(`stop reason: ${facts.stopReason}`)
  if (facts.outcome?.exitCode !== null && facts.outcome?.exitCode !== undefined) {
    fields.push(`exit code: ${facts.outcome.exitCode}`)
  }
  if (facts.outcome?.signal !== null && facts.outcome?.signal !== undefined) {
    fields.push(`signal: ${facts.outcome.signal}`)
  }
  return `Subagent failure (${fields.join('; ')})`
}

/** Build a startup error whose message is the fixed safe facts line. */
function connectionError(
  facts: { stage: AcpStartupStage; category: AcpFailureCategory; outcome?: SubprocessOutcome; jsonRpcCode?: number },
  cause?: unknown,
): AcpConnectionError {
  return new AcpConnectionError(
    `acp-resume: ${failureDiagnostic({ stage: facts.stage, category: facts.category, ...(facts.outcome === undefined ? {} : { outcome: facts.outcome }) })}${facts.category === 'process-start' && isCommandNotFound(cause) ? `\n${COMMAND_NOT_FOUND_GUIDANCE}` : ''}`,
    {
      stage: facts.stage,
      category: facts.category,
      ...(facts.jsonRpcCode === undefined ? {} : { jsonRpcCode: facts.jsonRpcCode }),
      ...(cause === undefined ? {} : { cause }),
    },
  )
}

/** Lower-cased phrases an agent uses when the remote session it was asked to load does not exist (kiro/agy, Codex `no rollout found`). */
const MISSING_SESSION_PHRASES = ['session not found', 'no such session', 'unknown session', 'no rollout', 'thread not found'] as const

/** Cause text of the `load` refused by the client's capability gate. */
const LOAD_CAPABILITY_MISSING = 'ACP agent does not advertise the loadSession capability'

/** Whether an error's message, `data`, or `details` names a missing remote session (case-insensitive). */
function mentionsSessionNotFound(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const parts: string[] = [error.message]
  for (const key of ['data', 'details']) {
    const value: unknown = Reflect.get(error, key)
    if (value === undefined) continue
    if (typeof value === 'string') {
      parts.push(value)
      continue
    }
    try { parts.push(JSON.stringify(value)) } catch { /* unserializable detail carries no signal */ }
  }
  return parts.some(part => MISSING_SESSION_PHRASES.some(phrase => part.toLowerCase().includes(phrase)))
}

/**
 * Whether a reconnect failure proves the saved remote session cannot be
 * loaded (D6): a `load-session` protocol rejection whose cause names a missing
 * session, or the client gate's missing `loadSession` capability. Any other
 * load rejection (internal error, auth, rate limit) is not proof.
 */
export function isLoadSessionMissing(error: unknown): error is AcpConnectionError {
  if (!(error instanceof AcpConnectionError) || error.stage !== 'load-session' || error.category !== 'protocol') return false
  const cause: unknown = error.cause
  if (cause instanceof Error && cause.message === LOAD_CAPABILITY_MISSING) return true
  return mentionsSessionNotFound(cause)
}

/** Permission decision fact (mirrors run.ts). */
interface AcpPermissionDecision {
  readonly policy: PermissionPolicy
  readonly request: ToolKind | 'unknown'
  readonly decision: 'allowed' | 'denied'
}

const ACP_TOOL_KINDS: ReadonlySet<string> = new Set([
  'read', 'edit', 'delete', 'move', 'search',
  'execute', 'think', 'fetch', 'switch_mode', 'other',
])

function permissionRequestKind(kind: ToolKind | null | undefined): ToolKind | 'unknown' {
  const candidate = kind ?? 'unknown'
  return ACP_TOOL_KINDS.has(candidate) ? candidate : 'unknown'
}

function permissionDiagnostic(permission: AcpPermissionDecision): string {
  const source = permission.policy === 'ask' ? 'ACP user permission decision' : 'ACP unattended decision'
  return `${source} (policy: ${permission.policy}; request: ${permission.request}; decision: ${permission.decision})`
}

/** Map one remote terminal reason to the optional safe failure line it needs (mirrors run.ts). */
function terminalDiagnostic(
  reason: StopReason,
  permission: AcpPermissionDecision | undefined,
): string | undefined {
  switch (reason) {
    case 'end_turn':
      return undefined
    case 'max_turn_requests':
      return `Subagent failure (provider: ACP; stage: prompt; category: remote-limit; stop reason: max_turn_requests)`
        + (permission === undefined ? '' : `\n${permissionDiagnostic(permission)}`)
    case 'max_tokens':
    case 'refusal':
    case 'cancelled':
      return permission === undefined ? undefined : permissionDiagnostic(permission)
    default:
      return failureDiagnostic({ stage: 'prompt', category: 'unknown', stopReason: 'unknown' })
        + (permission === undefined ? '' : `\n${permissionDiagnostic(permission)}`)
  }
}

function toError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value))
}

function hasProcessErrorCode(error: Error | undefined): error is Error {
  return error !== undefined && typeof Reflect.get(error, 'code') === 'string'
}

/**
 * Open one ACP connection: spawn the child, wire the client app, run the
 * startup transaction (`initialize` then `session/new` or `session/load`),
 * and return the live connection. Any startup failure first cleans up the
 * process, then rejects with an {@link AcpConnectionError}: an agent rejection
 * (including `load` of an unknown remote session) or a `load` against an agent
 * without the `loadSession` capability is `protocol`; a closed stream is
 * `transport` or `process-exit`; a failed spawn is `process-start`. Local
 * cancellation rejects with a plain abort error.
 * @param spec - resolved spawn spec (command/args/cwd, env, permission policy, graces).
 * @param open - establish a fresh session or reconnect a saved one.
 * @param signal - optional cancellation for the startup window.
 */
export async function openAcpConnection(spec: AcpSessionSpec, open: AcpOpenMode, signal?: AbortSignal): Promise<AcpConnection> {
  if (signal?.aborted) throw new Error('subagent request was aborted before the ACP child started')
  const id = brandString<SessionId>(randomUUID())

  let child: SubprocessHandle
  try {
    child = spec.spawn({
      argv: [spec.command, ...spec.args],
      cwd: spec.cwd,
      stdio: { stdin: 'pipe', stdout: 'pipe', stderr: open.mode === 'probe' ? 'pipe' : 'inherit' },
      graceMs: spec.disposeGraceMs,
      env: spec.env,
    })
  } catch (error: unknown) {
    try { spec.onError?.(toError(error), 'error') } catch { /* sink cannot replace the failure */ }
    throw connectionError({ stage: 'initialize', category: 'process-start' }, error)
  }
  if (open.mode === 'probe') child.stderr?.resume()
  if (child.stdin === undefined || child.stdout === undefined) {
    const error = new Error('subprocess implementation dropped a piped protocol stream')
    try { spec.onError?.(error, 'error') } catch { /* sink cannot replace the failure */ }
    // The child is already running: release it through the dispose ladder before rejecting.
    // Nothing else observes `done` on this path; keep its rejection from going unhandled.
    child.done.catch(() => { /* the startup rejection below already reports this attempt */ })
    await disposeAcpChild(child, spec.disposeEofGraceMs).catch((cleanupError: unknown) => {
      // Startup classification owns the rejection; a failed cleanup is still reported.
      try { spec.onError?.(toError(cleanupError), 'error') } catch { /* sink cannot replace the failure */ }
    })
    throw connectionError({ stage: 'initialize', category: 'process-start' }, error)
  }

  let processOutcome: SubprocessOutcome | undefined
  let processFailure: Error | undefined
  const processDone = child.done.then(
    (outcome) => {
      processOutcome = outcome
      return outcome
    },
    (error: unknown) => {
      processFailure = toError(error)
      throw processFailure
    },
  )
  const processRejected: Promise<never> = processDone.then(
    () => new Promise<never>(() => {}),
    (err: unknown) => Promise.reject(toError(err)),
  )
  processRejected.catch(() => { /* observed by the startup race; never unhandled */ })

  const observeOutcome = async (observeSignal?: AbortSignal): Promise<SubprocessOutcome | undefined> => {
    if (processOutcome !== undefined) return processOutcome
    const timeout = AbortSignal.timeout(Math.ceil(spec.disposeGraceMs))
    const bound = observeSignal === undefined ? timeout : AbortSignal.any([observeSignal, timeout])
    const aborted = Promise.withResolvers<undefined>()
    const onObservationAbort = (): void => { aborted.resolve(undefined) }
    bound.addEventListener('abort', onObservationAbort, { once: true })
    if (bound.aborted) onObservationAbort()
    try {
      return await Promise.race([processDone, aborted.promise])
    } catch {
      return processOutcome
    } finally {
      bound.removeEventListener('abort', onObservationAbort)
    }
  }

  // Turn-scoped text: reset at each prompt start so a pooled connection reports
  // THIS turn's answer, not the connection's accumulated history.
  let turnText = ''
  let turnTextTruncated = false
  let turnTextTruncatedNotice = false
  // Turn isolation: ACP update notifications carry no turn identity, so chunks
  // arriving AFTER a settled turn (a cancelled turn's late tail) must not enter
  // the next turn's output. Only chunks observed while a turn is in flight accumulate.
  let acceptingUpdates = false
  // The in-flight turn's text observer; cleared with acceptingUpdates.
  let turnTextObserver: TextSink | undefined
  // The in-flight turn's structured event observer and its event count (D58); cleared with acceptingUpdates.
  let turnEventObserver: TurnEventSink | undefined
  let turnEventSeq = 0
  let latestPermission: AcpPermissionDecision | undefined
  const flags = { cancelled: false }

  // Permission requests are meaningful only while a prompt owns this connection.
  let activePermissionResolver: PermissionRequestResolver | undefined
  let activePermissionSignal: AbortSignal | undefined
  let remoteSessionId: string | undefined
  let remoteDelete: 'supported' | undefined
  let agentCapabilities: AcpAgentCapabilities | undefined
  let sessionTitle: string | null | undefined
  let settingsReport: AcpConnection['settingsReport']
  let sessionChoices: SessionChoices | undefined
  let onChoices: (() => void) | undefined
  const observeSettings = (reply: unknown): void => {
    const choices = readSessionChoices(reply)
    if (choices) { sessionChoices = choices; onChoices?.() }
    const settings = readAcpSettings(reply)
    if (settings !== undefined) settingsReport = { ...settings, at: Date.now() }
  }
  let kiroCompactionThreshold: number | undefined
  const observeSessionInfo = (update: Extract<SessionUpdate, { sessionUpdate: 'session_info_update' }>): void => {
    const kiroUsage = kiroContextUsage(update)
    if (kiroUsage?.threshold !== undefined) kiroCompactionThreshold = kiroUsage.threshold
    if (update.title === null) {
      sessionTitle = null
    } else if (typeof update.title === 'string') {
      const trimmed = update.title.trim()
      if (trimmed !== '') sessionTitle = trimmed
    }
  }
  const clientApp = createAcpClientApp({ name: 'dsh-acp-resume' })
    .onNotification(methods.client.session.update, ({ params }) => {
      const update = params.update
      if (params.sessionId === remoteSessionId && update.sessionUpdate === 'config_option_update') {
        observeSettings(update)
      } else if (update.sessionUpdate === 'session_info_update' && (remoteSessionId === undefined || params.sessionId === remoteSessionId)) {
        observeSessionInfo(update)
      }
      if (!acceptingUpdates) return Promise.resolve()
      const text = update.sessionUpdate === 'agent_message_chunk' ? redactSecrets(acpContentText(update.content)) : ''
      if (text !== '') {
        const used = Buffer.byteLength(turnText, 'utf8')
        if (used < TURN_TEXT_MAX_BYTES) {
          const room = TURN_TEXT_MAX_BYTES - used
          const piece = truncateUtf8(text, room)
          turnText += piece.text
          if (piece.truncated) turnTextTruncated = true
        } else {
          turnTextTruncated = true
        }
        if (turnTextTruncated && !turnTextTruncatedNotice) {
          turnTextTruncatedNotice = true
          turnText = `${turnText}\n[truncated: turn output exceeded ${TURN_TEXT_MAX_BYTES} bytes]`
        }
      }
      // Structured observers see the event before the text observer sees its chunk,
      // so a viewer opened from the text observer already holds that chunk.
      const eventObserver = turnEventObserver
      if (eventObserver !== undefined) {
        try {
          let event = acpTurnEvent(update, turnEventSeq + 1)
          // Kiro emits `summarizationThreshold` right after `session/new` (and after prompt settle),
          // omitting it on in-turn `context_usage` updates: carry the session threshold forward (D87).
          if (event?.kind === 'usage' && event.usage.kind === 'percent' && event.usage.threshold === undefined && kiroCompactionThreshold !== undefined) {
            event = { ...event, usage: { ...event.usage, threshold: kiroCompactionThreshold } }
          }
          if (event !== undefined) {
            turnEventSeq = event.seq
            deliverEvent(eventObserver, event)
          }
        } catch { /* A mapping fault must not reach the SDK, which would log the raw message. */ }
      }
      if (text !== '' && turnTextObserver !== undefined) deliverText(turnTextObserver, text)
      // The connection itself still returns only the answer text.
      return Promise.resolve()
    })
    .onRequest(methods.client.session.requestPermission, async ({ params }) => {
      const response = await resolvePermissionRequest(
        spec.permission,
        params,
        activePermissionSignal ?? new AbortController().signal,
        activePermissionResolver,
      )
      latestPermission = {
        policy: spec.permission,
        request: permissionRequestKind(params.toolCall.kind),
        decision: permissionWasAllowed(params, response) ? 'allowed' : 'denied',
      }
      return response
    })

  const connection = clientApp.connect(ndJsonStream(
    NodeWritable.toWeb(child.stdin) as WritableStream<Uint8Array>,
    normalizeAcpInbound(
      NodeReadable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
      (reason) => {
        try { spec.onError?.(new Error(`ignored incompatible ACP session/update: ${reason}`), 'error') } catch { /* sink cannot fail inbound handling */ }
      },
    ),
  ))
  const agent = connection.agent

  let startupStage: AcpStartupStage = 'initialize'
  let signalCancelSettled!: () => void
  const cancelSettled = new Promise<void>((resolve) => { signalCancelSettled = resolve })
  // Raw best-effort `session/cancel`; no flag gate, so dispose can always send it.
  const sendRemoteCancel = (): void => {
    if (remoteSessionId === undefined) return
    try {
      void agent.notify(methods.agent.session.cancel, { sessionId: remoteSessionId }).catch(() => { /* child gone / no session */ })
    } catch { /* connection already closed */ }
  }
  const requestCancel = (): void => {
    if (flags.cancelled) return
    flags.cancelled = true
    signalCancelSettled()
    sendRemoteCancel()
  }
  const onAbort = (): void => { requestCancel() }
  signal?.addEventListener('abort', onAbort, { once: true })

  let processDisposal: Promise<void> | undefined
  const dispose = (): Promise<void> => (processDisposal ??= (async () => {
    // Cooperative cancel first (official dispose order); the ladder stays authoritative.
    sendRemoteCancel()
    try {
      await disposeAcpChild(child, spec.disposeEofGraceMs)
    } catch (error: unknown) {
      try { spec.onError?.(toError(error), 'error') } catch { /* sink cannot replace the failure */ }
      throw new Error(
        `acp-resume: ${failureDiagnostic({ stage: 'teardown', category: processOutcome === undefined ? 'unknown' : 'process-exit', ...(processOutcome === undefined ? {} : { outcome: processOutcome }) })}`,
        { cause: error },
      )
    }
  })())

  try {
    await Promise.race([
      (async (): Promise<void> => {
        const init = await agent.request(methods.agent.initialize, {
          protocolVersion: PROTOCOL_VERSION,
          clientCapabilities: ACP_CLIENT_CAPABILITIES,
          clientInfo: ACP_CLIENT_INFO,
        })
        const initMeta: unknown = typeof init === 'object' && init !== null ? Reflect.get(init, '_meta') : undefined
        const requiresManaged = spec.structuredResult === true
          || (typeof spec.requestMeta?.sessionNew === 'object' && spec.requestMeta.sessionNew !== null
            && 'managed_agent_v1' in spec.requestMeta.sessionNew)
        if (requiresManaged) {
          const managedCap = typeof initMeta === 'object' && initMeta !== null
            ? Reflect.get(initMeta, 'managed_agent_v1')
            : undefined
          const supported = typeof managedCap === 'object' && managedCap !== null
            && Reflect.get(managedCap, 'supported') === true
            && Reflect.get(managedCap, 'protocol_version') === '1.0'
          if (!supported) {
            throw connectionError(
              { stage: 'initialize', category: 'protocol' },
              new Error('ACP_MANAGED_CAPABILITY_MISSING: managed_agent_v1 v1.0 was not advertised by the backend'),
            )
          }
        }
        remoteDelete = readSessionManagement(init).delete ? 'supported' : undefined
        agentCapabilities = readAgentCapabilities(init)
        if (open.mode === 'probe') {
          remoteSessionId = ''
          return
        }
        if (open.mode === 'new') {
          startupStage = 'new-session'
          const sessionNewMeta = spec.requestMeta?.sessionNew
          const session = await agent.request(methods.agent.session.new, {
            cwd: spec.cwd,
            mcpServers: [],
            ...(sessionNewMeta === undefined ? {} : { _meta: sessionNewMeta }),
          })
          const returned: unknown = Reflect.get(session, 'sessionId')
          if (typeof returned !== 'string') {
            throw connectionError(
              { stage: 'new-session', category: 'protocol' },
              new Error('ACP child published without a session id'),
            )
          }
          remoteSessionId = returned
          observeSettings(session)
        } else {
          startupStage = 'load-session'
          if (init.agentCapabilities?.loadSession !== true) {
            throw connectionError(
              { stage: 'load-session', category: 'protocol' },
              new Error(LOAD_CAPABILITY_MISSING),
            )
          }
          remoteSessionId = open.sessionId
          // Reconnect a persisted remote session. The load call repeats the
          // client-owned session inputs (cwd), matching the measured kiro-cli
          // v2 wire: { sessionId, cwd, mcpServers }.
          const loadMeta = spec.requestMeta?.sessionLoad ?? spec.requestMeta?.sessionNew
          const loaded = await agent.request(methods.agent.session.load, {
            sessionId: open.sessionId,
            cwd: spec.cwd,
            mcpServers: [],
            ...(loadMeta === undefined ? {} : { _meta: loadMeta }),
          })
          observeSettings(loaded)
        }
        const warn = (message: string): void => {
          try { spec.onError?.(new Error(message), 'error') } catch { /* sink cannot replace the failure */ }
        }
        if (spec.sessionModel !== undefined && remoteSessionId !== undefined) {
          // agy takes no `--model`; switch per session. A failure leaves the agent's default model.
          try {
            observeSettings(await agent.request('session/set_model', { sessionId: remoteSessionId, modelId: spec.sessionModel }))
          } catch (error: unknown) {
            if (error instanceof RequestError && (error.code === METHOD_NOT_FOUND || error.code === INTERNAL_ERROR)) {
              // kiro v3 answers set_model with -32603 (probe-verified); other agents with -32601. Fall back to the ACP config option.
              // Param shape {sessionId, configId, value} verified by probe against kiro v3.
              try {
                observeSettings(await agent.request('session/set_config_option', { sessionId: remoteSessionId, configId: 'model', value: spec.sessionModel }))
              } catch (fallbackError: unknown) {
                warn(`session/set_config_option(model=${spec.sessionModel}) failed after session/set_model was rejected (-32601/-32603): ${toError(fallbackError).message}`)
              }
            } else {
              warn(`session/set_model(${spec.sessionModel}) failed: ${toError(error).message}`)
            }
          }
        }
        if (spec.sessionEffort !== undefined && remoteSessionId !== undefined) {
          // agy 1.5.13 applies the first set immediately but loses xhigh on load (D40).
          // Kiro can report its previous value while the model settles (D34).
          const effort = spec.sessionEffort
          const optionId = spec.effortOptionId ?? 'effortLevel'
          const attempts = optionId === 'thought_level' ? 1 : EFFORT_ATTEMPTS
          const operation = `session/set_config_option(${optionId}=${effort})`
          try {
            let current: string | null | undefined
            for (let attempt = 1; attempt <= attempts; attempt += 1) {
              if (flags.cancelled) break
              const reply = await agent.request('session/set_config_option', { sessionId: remoteSessionId, configId: optionId, value: effort })
              observeSettings(reply)
              current = configOptionValue(reply, optionId)
              // Preserve Kiro compatibility with agents that return no option list.
              if (current === undefined || current === effort) break
              if (attempt < attempts) await new Promise(resolve => setTimeout(resolve, EFFORT_RETRY_MS))
            }
            if (!flags.cancelled && current === undefined && optionId === 'thought_level') {
              warn(`${operation} not confirmed: the reply contains no configOptions`)
            } else if (!flags.cancelled && current !== undefined && current !== effort) {
              warn(current === null
                ? `${operation} not applied: the session's model lists no ${optionId} option (it may not support effort)`
                : `${operation} not applied: ${optionId} stayed ${current} (the model may not offer that level)`)
            }
          } catch (error: unknown) {
            warn(`${operation} failed: ${toError(error).message}`)
          }
        }
        if (flags.cancelled) throw new Error('subagent cancelled before the ACP session started')
      })(),
      processRejected,
      cancelSettled.then((): never => { throw new Error('subagent cancelled before the ACP session started') }),
    ])
  } catch (error: unknown) {
    signal?.removeEventListener('abort', onAbort)
    const cancelledBeforeCleanup = flags.cancelled
    // A process-level failure before initialize is authoritative even when
    // ACP stdout closed first. Wait once for its bounded observation before
    // interpreting the first protocol error, then prefer `processFailure`.
    const observedOutcome = !cancelledBeforeCleanup && startupStage === 'initialize' && !(error instanceof AcpConnectionError)
      ? await observeOutcome()
      : undefined
    let failure: AcpConnectionError | undefined
    if (!cancelledBeforeCleanup) {
      const startupProcessFailure = startupStage === 'initialize' && hasProcessErrorCode(processFailure)
        ? processFailure
        : undefined
      if (startupProcessFailure !== undefined) {
        failure = connectionError({ stage: 'initialize', category: 'process-start' }, startupProcessFailure)
      } else if (error instanceof AcpConnectionError) {
        failure = error
      } else if (error instanceof RequestError) {
        failure = connectionError({ stage: startupStage, category: 'protocol', jsonRpcCode: error.code }, error)
      } else if (mentionsSessionNotFound(error)) {
        failure = connectionError({ stage: startupStage, category: 'protocol' }, error)
      } else if (processFailure !== undefined) {
        failure = connectionError({ stage: startupStage, category: 'process-start' }, processFailure)
      } else {
        failure = observedOutcome === undefined
          ? connectionError({ stage: startupStage, category: 'transport' }, error)
          : connectionError({ stage: startupStage, category: 'process-exit', outcome: observedOutcome }, error)
      }
    }
    const reported = startupStage === 'initialize' && hasProcessErrorCode(processFailure) ? processFailure : error
    try { spec.onError?.(toError(reported), 'error') } catch { /* sink cannot replace the failure */ }
    await dispose().catch((cleanupError: unknown) => {
      // Startup classification owns the rejection; a failed cleanup is still reported.
      try { spec.onError?.(toError(cleanupError), 'error') } catch { /* sink cannot replace the failure */ }
    })
    if (failure === undefined) {
      throw new Error('subagent request was aborted before the ACP child started')
    }
    throw failure
  }
  signal?.removeEventListener('abort', onAbort)
  if (remoteSessionId === undefined) throw new Error('unreachable: ACP startup fulfilled without a session id')
  const sessionId = remoteSessionId
  const STEER_ACCEPT_WINDOW_MS = 150
  type PromptReply = { stopReason: StopReason; _meta?: unknown }
  interface ActiveTurn {
    generation: number
    settled: boolean
    pendingSteers: number
    activeRequest: Promise<PromptReply>
    steerChain: Promise<void>
    readonly cancelled: Promise<void>
    wake: () => void
  }
  let activeTurn: ActiveTurn | undefined

  return {
    id,
    remoteSessionId: sessionId,
    ...(spec.steerMode === undefined ? {} : { steerMode: spec.steerMode }),
    ...(remoteDelete === undefined ? {} : { remoteDelete }),
    ...(agentCapabilities === undefined ? {} : { agentCapabilities }),
    get sessionTitle() { return sessionTitle },
    get sessionChoices() { return sessionChoices },
    async setSelection(field, value) {
      const previous = sessionChoices
      const confirmed = (): boolean => {
        const selected = sessionChoices?.[field]
        return previous !== sessionChoices && !!selected && selected !== 'not-offered' && selected.current === value
      }
      const notification = Promise.withResolvers<void>()
      onChoices = () => { if (confirmed()) notification.resolve() }
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        let reply: unknown
        if (field === 'model') {
          try { reply = await agent.request('session/set_model', { sessionId, modelId: value }) }
          catch (error) {
            if (!(error instanceof RequestError) || (error.code !== METHOD_NOT_FOUND && error.code !== INTERNAL_ERROR)) throw error
            reply = await agent.request('session/set_config_option', { sessionId, configId: 'model', value })
          }
        } else {
          const configId = sessionChoices?.effortId
          if (!configId) throw new Error('this model does not offer reasoning effort')
          reply = await agent.request('session/set_config_option', { sessionId, configId, value })
        }
        observeSettings(reply)
        // agy acknowledges set_model with {} and publishes the updated catalog separately.
        if (!confirmed() && !readSessionChoices(reply)) {
          timer = setTimeout(() => notification.resolve(), 3000)
          await notification.promise
        }
        if (!confirmed()) throw new Error(`backend did not confirm ${field} "${value}"`)
      } finally {
        if (timer) clearTimeout(timer)
        onChoices = undefined
      }
    },
    get settingsReport() { return settingsReport },
    get processSettled(): boolean {
      return processOutcome !== undefined || processFailure !== undefined
    },
    observeOutcome,
    notifyCancel: requestCancel,
    dispose,
    async steer(message: string, queue: AcpSteerQueue = 'steering'): Promise<AcpSteerResult> {
      const parseSteerReply = (reply: unknown): AcpSteerResult => {
        const messageId: unknown = typeof reply === 'object' && reply !== null ? Reflect.get(reply, 'messageId') : undefined
        const queuedField: unknown = typeof reply === 'object' && reply !== null ? Reflect.get(reply, 'queued') : undefined
        const outcome: unknown = typeof reply === 'object' && reply !== null ? Reflect.get(reply, 'outcome') : undefined
        // OMP `_session/steering` reports `{ outcome: 'promptRequired' }` when the turn already settled;
        // legacy `_session/steer` returns `{ queued: true/false }` or an empty object on acceptance.
        const queued = outcome === 'promptRequired' ? false : queuedField !== false
        return {
          queued,
          queue,
          ...(typeof messageId === 'string' ? { messageId } : {}),
        }
      }

      if (spec.steerMode === 'unsupported') {
        throw new AcpSteerUnsupportedError(
          undefined,
          queue === 'followUp'
            ? 'acp-resume: this backend does not support in-turn follow-up queuing'
            : 'acp-resume: this backend does not support mid-turn steering',
        )
      }
      if (queue === 'followUp') {
        if (spec.steerMode === 'prompt-handoff') {
          throw new AcpSteerUnsupportedError(undefined, 'acp-resume: this backend does not support in-turn follow-up queuing')
        }
        let reply: unknown
        try {
          reply = await agent.request('_session/steering', {
            sessionId,
            prompt: [{ type: 'text', text: message }],
            message,
            queue: 'followUp',
            _meta: { steering: { queue: 'followUp' } },
          })
        } catch (error: unknown) {
          if (error instanceof RequestError && error.code === METHOD_NOT_FOUND) {
            throw new AcpSteerUnsupportedError({ cause: error }, 'acp-resume: this backend does not support in-turn follow-up queuing')
          }
          throw error
        }
        return parseSteerReply(reply)
      }
      if (spec.steerMode === 'prompt-handoff') {
        const turn = activeTurn
        if (turn === undefined || turn.settled) {
          throw new Error('acp-resume: no turn is in flight to steer')
        }
        const runHandoff = async (): Promise<AcpSteerResult> => {
          if (turn.settled || activeTurn !== turn) {
            throw new Error('acp-resume: no turn is in flight to steer')
          }
          const prevReq = turn.activeRequest
          turn.pendingSteers += 1
          let acceptTimer: ReturnType<typeof setTimeout> | undefined
          try {
            const nextReq = agent.request(methods.agent.session.prompt, {
              sessionId,
              prompt: [{ type: 'text', text: message }],
            }) as Promise<PromptReply>
            // Swallow late rejection if this request is later abandoned on cancel or error.
            nextReq.catch(() => {})
            let nextError: unknown
            const nextFailed = nextReq.then(
              () => 'resolved' as const,
              (error: unknown) => { nextError = error; return 'rejected' as const },
            )
            const prevSettled = prevReq.then(
              () => 'handoff' as const,
              () => 'prev-failed' as const,
            )
            const windowElapsed = new Promise<'window'>((resolve) => {
              acceptTimer = setTimeout(() => resolve('window'), STEER_ACCEPT_WINDOW_MS)
              acceptTimer.unref?.()
            })
            const race = await Promise.race([
              nextFailed,
              prevSettled,
              windowElapsed,
              turn.cancelled.then(() => 'cancelled' as const),
            ])
            if (race === 'rejected') {
              // The agent rejected the concurrent steer prompt without taking over the running turn:
              // leave turn.generation and turn.activeRequest untouched and propagate to steer() caller.
              throw nextError
            }
            if (race === 'prev-failed' || race === 'cancelled') {
              throw new Error('acp-resume: turn ended before the steering message was accepted')
            }
            turn.generation += 1
            turn.activeRequest = nextReq
            return { queued: true, queue: 'steering' }
          } finally {
            clearTimeout(acceptTimer)
            turn.pendingSteers -= 1
            turn.wake()
          }
        }
        const chained = turn.steerChain.then(runHandoff, runHandoff)
        turn.steerChain = chained.then(() => undefined, () => undefined)
        return chained
      }
      let reply: unknown
      try {
        reply = await agent.request('_session/steer', { sessionId, message })
      } catch (error: unknown) {
        if (error instanceof RequestError && error.code === METHOD_NOT_FOUND) {
          // Fallback to OMP / community `_session/steering` extension when legacy `_session/steer` is absent.
          try {
            reply = await agent.request('_session/steering', {
              sessionId,
              prompt: [{ type: 'text', text: message }],
              message,
              queue: 'steering',
              _meta: { steering: { queue: 'steering' } },
            })
          } catch (fallbackError: unknown) {
            if (fallbackError instanceof RequestError && fallbackError.code === METHOD_NOT_FOUND) {
              throw new AcpSteerUnsupportedError({ cause: fallbackError })
            }
            throw fallbackError
          }
        } else {
          throw error
        }
      }
      return parseSteerReply(reply)
    },
    async prompt(blocks: readonly AcpContentBlock[], promptSignal: AbortSignal, onText?: TextSink, permissionResolver?: PermissionRequestResolver, onEvent?: TurnEventSink, turnMeta?: Readonly<Record<string, unknown>>): Promise<AcpTurnResult> {
      if (activeTurn !== undefined && !activeTurn.settled) {
        throw new Error('acp-resume: a prompt is already in flight on this connection')
      }
      // Per-turn state: a notifyCancel between turns or a previous turn's
      // permission decision must not leak into this turn.
      flags.cancelled = false
      latestPermission = undefined
      turnText = ''
      turnTextTruncated = false
      turnTextTruncatedNotice = false
      turnTextObserver = onText
      turnEventObserver = onEvent
      turnEventSeq = 0
      activePermissionResolver = permissionResolver
      const turnTimeoutMs = Math.max(0, Math.trunc(spec.turnTimeoutMs ?? DEFAULT_TURN_TIMEOUT_MS))
      const timeoutSignal = turnTimeoutMs > 0 ? AbortSignal.timeout(turnTimeoutMs) : undefined
      const effectiveSignal = timeoutSignal === undefined ? promptSignal : AbortSignal.any([promptSignal, timeoutSignal])
      activePermissionSignal = effectiveSignal
      acceptingUpdates = true
      let turnCancelled = false
      let turnCancelSettled!: () => void
      const turnCancel = new Promise<void>((resolve) => { turnCancelSettled = resolve })
      const onTurnAbort = (): void => {
        turnCancelled = true
        turnCancelSettled()
        requestCancel()
      }
      effectiveSignal.addEventListener('abort', onTurnAbort, { once: true })
      if (effectiveSignal.aborted) onTurnAbort()
      let turn: ActiveTurn | undefined
      const settleTurn = (): void => {
        acceptingUpdates = false
        turnTextObserver = undefined
        turnEventObserver = undefined
        activePermissionResolver = undefined
        activePermissionSignal = undefined
        if (turn !== undefined) {
          turn.settled = true
          turn.wake()
          if (activeTurn === turn) activeTurn = undefined
        }
      }
      const turnOutput = (): readonly ContentBlock[] => turnText === '' ? [] : [{ type: 'text', text: turnText }]
      let diagnostic: string | undefined
      try {
        // An already-aborted turn never reaches the agent.
        if (turnCancelled) throw new Error('subagent cancelled before the ACP prompt was sent')
        const initialRequest = agent.request(methods.agent.session.prompt, {
          sessionId,
          prompt: [...blocks],
          ...(turnMeta === undefined ? {} : { _meta: turnMeta }),
        }) as Promise<PromptReply>
        initialRequest.catch(() => {})
        let wakeSignal = Promise.withResolvers<void>()
        turn = {
          generation: 0,
          settled: false,
          pendingSteers: 0,
          activeRequest: initialRequest,
          steerChain: Promise.resolve(),
          cancelled: turnCancel,
          wake: () => {
            const current = wakeSignal
            wakeSignal = Promise.withResolvers<void>()
            current.resolve()
          },
        }
        activeTurn = turn
        let promptResult: PromptReply
        while (true) {
          const gen = turn.generation
          const req = turn.activeRequest
          const handedOff = wakeSignal.promise
          const outcome = await Promise.race([
            req.then(
              (reply) => ({ kind: 'reply' as const, gen, reply }),
              (error: unknown) => ({ kind: 'error' as const, gen, error }),
            ),
            handedOff.then(() => ({ kind: 'handoff' as const })),
            turnCancel.then(() => ({ kind: 'cancel' as const })),
          ])
          if (outcome.kind === 'cancel') {
            throw new Error('subagent cancelled while the ACP prompt was running')
          }
          if (outcome.kind === 'handoff') {
            req.catch(() => {})
            continue
          }
          if (outcome.kind === 'reply') {
            while (turn.pendingSteers > 0 && outcome.gen === turn.generation && !turnCancelled) {
              await Promise.race([wakeSignal.promise, turnCancel])
            }
            if (turnCancelled) throw new Error('subagent cancelled while the ACP prompt was running')
          }
          if (outcome.gen !== turn.generation) {
            // Stale generation (e.g. agy immediately replied `end_turn` to P1 on receiving P2) — ignore.
            continue
          }
          if (outcome.kind === 'error') {
            throw outcome.error
          }
          promptResult = outcome.reply
          break
        }
        settleTurn()
        const stopReason = acpStopReason(promptResult.stopReason)
        diagnostic = terminalDiagnostic(promptResult.stopReason, latestPermission)
        let structuredResult: StructuredAgentResult | undefined
        const expectsStructured = spec.structuredResult === true
          || (turnMeta !== undefined && typeof turnMeta === 'object' && 'structured_result_v1' in turnMeta)
        if (expectsStructured) {
          const structured = extractStructuredResult(promptResult._meta)
          if (structured === undefined) {
            return {
              output: turnOutput(),
              stopReason: 'error',
              diagnostic: 'structured_result_missing: final response did not include _meta.structured_result_v1.result',
            }
          }
          const expectedTask = extractStructuredTask(turnMeta)
          const errors = [
            ...(expectedTask === undefined ? [] : validateStructuredTask(expectedTask)),
            ...validateStructuredResult(structured, expectedTask),
          ]
          if (errors.length > 0) {
            return {
              output: turnOutput(),
              stopReason: 'error',
              diagnostic: `structured_result_invalid: ${errors[0]!.path} ${errors[0]!.message}`,
            }
          }
          structuredResult = structured
        }
        return { output: turnOutput(), stopReason, diagnostic, ...(structuredResult === undefined ? {} : { structuredResult }) }
      } catch (error: unknown) {
        settleTurn()
        if (turnCancelled || flags.cancelled) {
          return { output: turnOutput(), stopReason: 'aborted', diagnostic }
        }
        const outcome = await observeOutcome(effectiveSignal)
        // A cancel arriving while exit facts were awaited still owns the turn.
        if (turnCancelled || flags.cancelled) {
          return { output: turnOutput(), stopReason: 'aborted', diagnostic }
        }
        let promptFacts: Parameters<typeof failureDiagnostic>[0]
        if (outcome !== undefined) {
          promptFacts = { stage: 'process', category: 'process-exit', outcome }
        } else if (error instanceof RequestError) {
          promptFacts = { stage: 'prompt', category: 'protocol', jsonRpcCode: error.code }
        } else {
          const schemaIssues = zodIssuePaths(error)
          promptFacts = schemaIssues !== undefined
            ? { stage: 'prompt', category: 'schema', schemaIssues }
            : { stage: 'prompt', category: 'transport' }
        }
        diagnostic = failureDiagnostic(promptFacts)
          + (latestPermission === undefined ? '' : `\n${permissionDiagnostic(latestPermission)}`)
        const reportedError = processFailure ?? toError(error)
        const failureKind = classifyFailure(reportedError)
        try { spec.onError?.(reportedError, 'error') } catch { /* sink cannot replace the failure */ }
        return { output: turnOutput(), stopReason: 'error', diagnostic, ...(failureKind === undefined ? {} : { failureKind }) }
      } finally {
        effectiveSignal.removeEventListener('abort', onTurnAbort)
      }
    },
  }
}

/**
 * Open an admin connection for session management only (D54): spawn, `initialize`, expose
 * `session/list` and `session/delete` for as long as the caller keeps the handle, then dispose.
 * It never allocates a session and never prompts, so it is safe for a chat whose process was
 * already released. The caller bounds the whole lifetime through `signal`.
 * @param spec - the backend's spawn spec (command, args, env, cwd, dispose grace).
 * @param signal - aborts the handshake or an in-flight admin request and tears the child down.
 */
export async function openAcpAdmin(spec: AcpSessionSpec, signal?: AbortSignal): Promise<AcpAdminConnection> {
  if (signal?.aborted) throw new Error('admin request was aborted before the ACP child started')
  let child: SubprocessHandle
  try {
    child = spec.spawn({
      argv: [spec.command, ...spec.args],
      cwd: spec.cwd,
      stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' },
      graceMs: spec.disposeGraceMs,
      env: spec.env,
    })
  } catch (error: unknown) {
    try { spec.onError?.(toError(error), 'error') } catch { /* sink cannot replace the failure */ }
    throw connectionError({ stage: 'initialize', category: 'process-start' }, error)
  }
  child.stderr?.resume()
  if (child.stdin === undefined || child.stdout === undefined) {
    await disposeAcpChild(child, spec.disposeEofGraceMs).catch(() => {})
    throw connectionError({ stage: 'initialize', category: 'process-start' }, new Error('subprocess implementation dropped a piped protocol stream'))
  }
  const clientApp = createAcpClientApp({ name: 'dsh-acp-resume' })
  const connection = clientApp.connect(ndJsonStream(
    NodeWritable.toWeb(child.stdin) as WritableStream<Uint8Array>,
    normalizeAcpInbound(NodeReadable.toWeb(child.stdout) as ReadableStream<Uint8Array>),
  ))
  const agent = connection.agent
  let processDisposal: Promise<void> | undefined
  const dispose = (): Promise<void> => (processDisposal ??= disposeAcpChild(child, spec.disposeEofGraceMs).catch((error: unknown) => {
    try { spec.onError?.(toError(error), 'error') } catch { /* sink cannot replace the failure */ }
    throw new Error(`acp-resume: ${failureDiagnostic({ stage: 'teardown', category: 'process-exit' })}`, { cause: error })
  }))
  const onAbort = (): void => { void dispose() }
  signal?.addEventListener('abort', onAbort, { once: true })
  try {
    const init = await agent.request(methods.agent.initialize, {
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: ACP_CLIENT_CAPABILITIES,
      clientInfo: ACP_CLIENT_INFO,
    })
    const capabilities = readSessionManagement(init)
    const agentCapabilities = readAgentCapabilities(init)
    return {
      capabilities,
      agentCapabilities,
      async listSessions(cwd: string, cursor?: string) {
        if (!capabilities.list) throw new Error('acp-resume: this backend does not support session/list')
        const reply = await agent.request(methods.agent.session.list, { cwd, ...(cursor === undefined ? {} : { cursor }) }) as { sessions?: unknown; nextCursor?: unknown }
        const sessions = Array.isArray(reply.sessions) ? (reply.sessions as ListedSession[]).filter(row => typeof row.sessionId === 'string').map(row => ({ sessionId: row.sessionId as string })) : []
        return { sessions, ...(typeof reply.nextCursor === 'string' ? { nextCursor: reply.nextCursor } : {}) }
      },
      async deleteSession(sessionId: string) {
        if (!capabilities.delete) throw new Error('acp-resume: this backend does not support session/delete')
        await agent.request(methods.agent.session.delete, { sessionId })
      },
      dispose,
    }
  } catch (error: unknown) {
    await dispose().catch(() => {})
    signal?.removeEventListener('abort', onAbort)
    if (error instanceof AcpConnectionError) throw error
    throw connectionError({ stage: 'initialize', category: 'transport' }, error)
  }
}
