/**
 * Codex app-server connection for the persistent session pool (D25). Codex CLI
 * does not speak ACP: `codex app-server` exposes a private JSON-RPC 2.0 protocol
 * over stdio with a thread/turn/item model. This module spawns that process,
 * implements its own newline-delimited JSON-RPC transport (no ACP SDK), opens a
 * thread (`thread/start`, or `thread/resume` for reconnect, always with
 * `ephemeral: false` so the thread persists), runs turns (`turn/start`, result
 * delivered by `item/*` notifications and settled by `turn/completed`), and maps
 * Codex terminals onto the ACP stop-reason vocabulary. It returns an object of
 * the same shape as {@link AcpConnection}, so the pool can drive either protocol.
 * Native extras ACP lacks: `turn/steer` (appends to the running turn without
 * interrupting it, needs the in-flight `expectedTurnId`) and `turn/interrupt`.
 * `item/<kind>/requestApproval` server requests are answered by the spec's
 * policy (`allow` → `accept`, `reject` → `decline`, `ask` → the host user via the
 * turn's permission resolver, see codex-approval.ts; no bridge and approvals
 * arriving outside a turn → `cancel`), each in its method's reply shape
 * (`{ decision }`, `{ permissions, scope }` for permissions grants, D92).
 * The streamed text observer sees every `agentMessage` delta of the in-flight
 * turn; the settled output is the `final_answer` item text when present, else
 * the concatenated deltas. Startup failures reject with the shared
 * {@link AcpConnectionError} (same stages and categories, so pool degradation
 * rules apply unchanged). The one-shot provider (run.ts) is not involved.
 *
 * @module dsh-acp-resume/connection-codex
 */

import { randomUUID } from 'node:crypto'
import { StringDecoder } from 'node:string_decoder'
import type { ContentBlock as AcpContentBlock } from '@agentclientprotocol/sdk'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { SubagentStopReason } from '@deepseek-ai/dsh-subagent'
import type { SubprocessHandle, SubprocessOutcome } from '@deepseek-ai/dsh-subprocess'
import { ACP_CLIENT_INFO } from './client-info.js'
import {
  AcpConnectionError,
  AcpSteerUnsupportedError,
  deliverText, type TextSink,
  type AcpConnection,
  type AcpFailureCategory,
  type AcpStartupStage,
  type AcpSteerQueue,
  type AcpSteerResult,
  type AcpTurnResult,
  type OpenAcpMode,
} from './connection.js'
import {
  ERROR_NOTE_MAX,
  TOOL_CONTENT_MAX,
  deliverEvent,
  head,
  tail,
  type PlanEntry,
  type ToolContent,
  type ToolKindName,
  type ToolLocation,
  type ToolPatch,
  type ToolStatus,
  type TurnContentBlock,
  type TurnEvent,
  type TurnEventSink,
} from './turn-events.js'
import { COMMAND_NOT_FOUND_GUIDANCE, isCommandNotFound } from './command-not-found.js'
import { classifyFailure, type FailureKind } from './failure-class.js'
import { acpStopReason, disposeAcpChild, type AcpRunSpec } from './run.js'
import { isCodexApprovalMethod, resolveCodexApprovalResponse } from './codex-approval.js'
import type { PermissionRequestResolver } from './permission-request.js'

interface CodexConnectionSpec extends AcpRunSpec {
  /** Set on new threads; omit it on resume to keep the thread's existing model. */
  readonly codexModel?: string
  /** `read-only` | `workspace-write` | `danger-full-access`. Default `read-only`. */
  readonly sandbox?: string
  /** `never` | `untrusted` | `on-request` | `on-failure`. Default `never`. */
  readonly approvalPolicy?: string
  /** Reasoning effort passed on every `turn/start`, when set. */
  readonly codexEffort?: string
}

/** The Codex spawn and thread settings with a selected model for a new thread. */
export interface CodexSessionSpec extends CodexConnectionSpec {
  readonly codexModel: string
}

/** Readiness-only connection: no thread, turn, login or usage methods. */
interface CodexProbeConnection {
  readAccount(): Promise<unknown>
  readConfig(): Promise<unknown>
  listModels(cursor?: string): Promise<unknown>
  dispose(): Promise<void>
}

/** JSON-RPC error reply from the Codex server. */
class CodexRpcError extends Error {
  readonly code: number
  readonly data?: unknown
  constructor(code: number, message: string, data?: unknown) {
    super(message)
    this.name = 'CodexRpcError'
    this.code = code
    if (data !== undefined) this.data = data
  }
}

/** JSON-RPC "Method not found". */
const METHOD_NOT_FOUND = -32601

/**
 * Codex turn terminal → harness stop reason. Same table as the ACP mapping
 * (completed→end_turn, interrupted→cancelled, contextWindowExceeded→max_tokens);
 * `failed` and any unknown status settle as `error`.
 */
function codexStopReason(status: string | undefined, errorInfo: string | undefined): SubagentStopReason {
  if (status === 'completed') return acpStopReason('end_turn')
  if (status === 'interrupted') return acpStopReason('cancelled')
  if (errorInfo === 'contextWindowExceeded') return acpStopReason('max_tokens')
  return 'error'
}

function toError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value))
}

function hasProcessErrorCode(error: Error | undefined): error is Error {
  return error !== undefined && typeof Reflect.get(error, 'code') === 'string'
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function finiteNum(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/** One Codex app-server JSON-RPC notification passed to {@link codexTurnEvent}. */
export interface CodexNotification {
  readonly method: string
  readonly params: Record<string, unknown>
}

export interface CodexEventAccumulator {
  readonly commandOutput: Map<string, string>
  readonly fileDiffs: Map<string, ToolContent[]>
  readonly fileOutput: Map<string, string>
  /** Compaction id seen in this turn (`contextCompaction` item id reused by `thread/compacted`, D58 A6). */
  compactionId: string | undefined
}

/** Create a per-turn accumulator for {@link codexTurnEvent} (streaming deltas & compaction dedup). */
export function createCodexEventAccumulator(): CodexEventAccumulator {
  return { commandOutput: new Map(), fileDiffs: new Map(), fileOutput: new Map(), compactionId: undefined }
}

const CODEX_STREAM_CAP = TOOL_CONTENT_MAX * 2

function appendCapped(map: Map<string, string>, id: string, delta: string): string {
  const next = (map.get(id) ?? '') + delta
  const capped = next.length > CODEX_STREAM_CAP ? tail(next, TOOL_CONTENT_MAX) : next
  map.set(id, capped)
  return capped
}

function codexToolStatus(status: unknown, fallback: ToolStatus): ToolStatus {
  switch (status) {
    case 'inProgress': return 'in_progress'
    case 'completed': return 'completed'
    case 'failed':
    case 'declined': return 'failed'
    default: return fallback
  }
}

const UNIFIED_HUNK = /^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/
const HAS_UNIFIED_HUNK = /^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/m
const BINARY_DIFF = /^Binary files .+ differ$/m

/**
 * Convert one Codex `FileUpdateChange` into protocol-agnostic `diff` tool
 * content items (`{ path, oldText, newText }`, one per hunk so DSH `DiffBlock`
 * renders `⋯` gaps cleanly). Codex 0.170.0 sends raw new text for `add` and
 * hunk-only unified diff (`@@ -a,b +c,d @@`) for `update`. Binary notices
 * stay plain text; `add`/`delete` only invoke hunk parsing when a real `@@`
 * hunk header is present (so raw frontmatter starting with `---` is kept).
 */
function parseCodexDiff(path: string, kindType: string | undefined, diff: string): ToolContent[] {
  if (BINARY_DIFF.test(diff) && !HAS_UNIFIED_HUNK.test(diff)) {
    return [{ type: 'content', block: { type: 'text', text: diff.trimEnd() } }]
  }
  if (kindType === 'add' && !HAS_UNIFIED_HUNK.test(diff)) {
    return [{ type: 'diff', path, oldText: null, newText: diff }]
  }
  if (kindType === 'delete' && !HAS_UNIFIED_HUNK.test(diff)) {
    return [{ type: 'diff', path, oldText: diff, newText: '' }]
  }
  const rawLines = diff.endsWith('\n') ? diff.slice(0, -1).split('\n') : diff.split('\n')
  const hunks: ToolContent[] = []
  let inHunk = false
  let oldLines: string[] = []
  let newLines: string[] = []
  const flush = (): void => {
    if (!inHunk) return
    if (oldLines.length > 0 || newLines.length > 0) {
      const oldText = kindType === 'add' && oldLines.length === 0 ? null : oldLines.join('\n')
      hunks.push({ type: 'diff', path, oldText, newText: newLines.join('\n') })
    }
    oldLines = []
    newLines = []
  }
  for (const line of rawLines) {
    if (UNIFIED_HUNK.test(line)) {
      flush()
      inHunk = true
      continue
    }
    if (!inHunk) continue
    if (line.startsWith('\\')) continue
    if (line.startsWith(' ')) {
      const body = line.slice(1)
      oldLines.push(body)
      newLines.push(body)
    } else if (line.startsWith('-')) {
      oldLines.push(line.slice(1))
    } else if (line.startsWith('+')) {
      newLines.push(line.slice(1))
    } else if (line === '') {
      oldLines.push('')
      newLines.push('')
    }
  }
  flush()
  if (hunks.length > 0) return hunks
  if (diff === '') return []
  return [{ type: 'diff', path, oldText: kindType === 'delete' ? diff : null, newText: kindType === 'delete' ? '' : diff }]
}

function codexFileChanges(raw: unknown): { diffs: ToolContent[]; locations: ToolLocation[]; paths: string[] } {
  const diffs: ToolContent[] = []
  const locations: ToolLocation[] = []
  const paths: string[] = []
  if (!Array.isArray(raw)) return { diffs, locations, paths }
  for (const entry of raw) {
    const rec = asRecord(entry)
    if (rec === undefined) continue
    const path = str(rec['path'])
    const diff = str(rec['diff'])
    if (path === undefined || diff === undefined) continue
    const kind = asRecord(rec['kind'])
    const kindType = str(kind?.['type'])
    const movePath = str(kind?.['move_path'])
    const isMove = movePath !== undefined && movePath !== '' && movePath !== path
    const target = isMove ? movePath : path
    const displayPath = isMove ? `${path} → ${movePath}` : path
    paths.push(displayPath)
    locations.push({ path: target })
    const items = parseCodexDiff(target, kindType, diff)
    if (isMove && items.length === 0) {
      diffs.push({ type: 'content', block: { type: 'text', text: `Renamed ${displayPath}` } })
    } else {
      diffs.push(...items)
    }
  }
  return { diffs, locations, paths }
}

function fileChangeTitle(paths: readonly string[]): string {
  if (paths.length === 1) return `Edit ${paths[0]}`
  if (paths.length > 1) return `Edit ${paths.length} files`
  return 'File change'
}

function codexMcpContent(raw: unknown): ToolContent[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined
  const out: ToolContent[] = []
  for (const entry of raw) {
    const rec = asRecord(entry)
    if (rec === undefined) continue
    const type = str(rec['type'])
    let block: TurnContentBlock | undefined
    if (type === 'text' && typeof rec['text'] === 'string') {
      block = { type: 'text', text: rec['text'] }
    } else if (type === 'image' && typeof rec['data'] === 'string' && typeof rec['mimeType'] === 'string') {
      block = { type: 'image', mimeType: rec['mimeType'], data: rec['data'] }
    } else if (type === 'audio' && typeof rec['data'] === 'string' && typeof rec['mimeType'] === 'string') {
      block = { type: 'audio', mimeType: rec['mimeType'], data: rec['data'] }
    } else if (type === 'resource_link' && typeof rec['uri'] === 'string' && typeof rec['name'] === 'string') {
      block = {
        type: 'resource_link', uri: rec['uri'], name: rec['name'],
        ...(typeof rec['title'] === 'string' ? { title: rec['title'] } : {}),
        ...(typeof rec['description'] === 'string' ? { description: rec['description'] } : {}),
        ...(typeof rec['mimeType'] === 'string' ? { mimeType: rec['mimeType'] } : {}),
        ...(typeof rec['size'] === 'number' ? { size: rec['size'] } : {}),
      }
    } else if (type === 'resource') {
      const res = asRecord(rec['resource'])
      const uri = str(res?.['uri'])
      if (uri !== undefined) {
        block = {
          type: 'resource', uri,
          ...(typeof res?.['mimeType'] === 'string' ? { mimeType: res['mimeType'] } : {}),
          ...(typeof res?.['text'] === 'string' ? { text: res['text'] } : {}),
          ...(typeof res?.['blob'] === 'string' ? { blob: res['blob'] } : {}),
        }
      }
    }
    if (block !== undefined) out.push({ type: 'content', block })
  }
  return out.length > 0 ? out : undefined
}

function codexPlanStatus(status: unknown): PlanEntry['status'] {
  if (status === 'inProgress' || status === 'in_progress') return 'in_progress'
  if (status === 'completed') return 'completed'
  return 'pending'
}

/**
 * Map one Codex app-server notification to a protocol-agnostic {@link TurnEvent}
 * (D58 Step 5). Unmapped notifications (including `turn/diff/updated`, which
 * duplicates `fileChange` patches) return `undefined` silently.
 * When `acc` is supplied (in-flight turn), streaming command/file outputs are
 * accumulated per item so `TurnTimeline`'s whole-content replacement preserves
 * earlier chunks, and `contextCompaction` / `thread/compacted` share one id.
 */
export function codexTurnEvent(notification: CodexNotification, seq: number, acc?: CodexEventAccumulator): TurnEvent | undefined {
  const { method, params } = notification
  switch (method) {
    case 'item/agentMessage/delta': {
      const delta = str(params['delta'])
      return delta === undefined || delta === '' ? undefined : { kind: 'text', seq, text: delta }
    }
    case 'item/reasoning/summaryTextDelta':
    case 'item/reasoning/textDelta': {
      const delta = str(params['delta'])
      return delta === undefined || delta === '' ? undefined : { kind: 'thought', seq, text: delta }
    }
    case 'item/reasoning/summaryPartAdded': {
      const index = finiteNum(params['summaryIndex'])
      return index !== undefined && index > 0 ? { kind: 'thought', seq, text: '\n\n' } : undefined
    }
    case 'item/started': {
      const item = asRecord(params['item'])
      if (item === undefined) return undefined
      const type = str(item['type'])
      const id = str(item['id'])
      if (id === undefined) return undefined
      if (type === 'commandExecution') {
        const command = str(item['command']) ?? ''
        const cwd = str(item['cwd'])
        const toolKind: ToolKindName = 'execute'
        return {
          kind: 'tool_call', seq, toolCallId: id, status: codexToolStatus(item['status'], 'in_progress'),
          title: command || 'Command', toolKind, name: 'commandExecution',
          rawInput: { command, ...(cwd === undefined ? {} : { cwd }) },
        }
      }
      if (type === 'fileChange') {
        const { diffs, locations, paths } = codexFileChanges(item['changes'])
        if (acc !== undefined && diffs.length > 0) acc.fileDiffs.set(id, diffs)
        const toolKind: ToolKindName = 'edit'
        return {
          kind: 'tool_call', seq, toolCallId: id, status: codexToolStatus(item['status'], 'in_progress'),
          title: fileChangeTitle(paths), toolKind, name: 'fileChange',
          ...(diffs.length === 0 ? {} : { content: diffs }),
          ...(locations.length === 0 ? {} : { locations }),
        }
      }
      if (type === 'mcpToolCall') {
        const server = str(item['server']) ?? ''
        const tool = str(item['tool']) ?? ''
        const title = server !== '' && tool !== '' ? `${server}/${tool}` : (tool || server || 'MCP tool')
        const toolKind: ToolKindName = 'other'
        return {
          kind: 'tool_call', seq, toolCallId: id, status: codexToolStatus(item['status'], 'in_progress'),
          title, toolKind, ...(tool === '' ? {} : { name: tool }),
          ...(item['arguments'] === undefined ? {} : { rawInput: item['arguments'] }),
        }
      }
      if (type === 'webSearch') {
        const query = str(item['query']) ?? ''
        const action = item['action']
        const toolKind: ToolKindName = 'search'
        return {
          kind: 'tool_call', seq, toolCallId: id, status: 'in_progress',
          title: query || 'Web search', toolKind, name: 'webSearch',
          rawInput: { query, ...(action == null ? {} : { action }) },
        }
      }
      if (type === 'contextCompaction') {
        const compactionId = acc?.compactionId ?? id
        if (acc !== undefined && acc.compactionId === undefined) acc.compactionId = compactionId
        return { kind: 'compaction', seq, compactionId, status: 'in_progress' }
      }
      return undefined
    }
    case 'item/commandExecution/outputDelta': {
      const itemId = str(params['itemId'])
      const delta = str(params['delta'])
      if (itemId === undefined || delta === undefined || delta === '') return undefined
      const output = acc === undefined ? delta : appendCapped(acc.commandOutput, itemId, delta)
      return { kind: 'tool_update', seq, toolCallId: itemId, patch: { content: [{ type: 'terminal', terminalId: itemId, output }] } }
    }
    case 'item/fileChange/patchUpdated': {
      const itemId = str(params['itemId'])
      if (itemId === undefined) return undefined
      const { diffs, locations, paths } = codexFileChanges(params['changes'])
      if (diffs.length === 0 && locations.length === 0) return undefined
      if (acc !== undefined) acc.fileDiffs.set(itemId, diffs)
      const prevOut = acc?.fileOutput.get(itemId)
      const content: ToolContent[] = [
        ...diffs,
        ...(prevOut === undefined || prevOut === '' ? [] : [{ type: 'content' as const, block: { type: 'text' as const, text: prevOut } }]),
      ]
      const patch: ToolPatch = {
        ...(paths.length === 0 ? {} : { title: fileChangeTitle(paths) }),
        ...(content.length === 0 ? {} : { content }),
        ...(locations.length === 0 ? {} : { locations }),
      }
      return { kind: 'tool_update', seq, toolCallId: itemId, patch }
    }
    case 'item/fileChange/outputDelta': {
      const itemId = str(params['itemId'])
      const delta = str(params['delta'])
      if (itemId === undefined || delta === undefined || delta === '') return undefined
      const text = acc === undefined ? delta : appendCapped(acc.fileOutput, itemId, delta)
      const diffs = acc?.fileDiffs.get(itemId) ?? []
      const content: ToolContent[] = [...diffs, { type: 'content', block: { type: 'text', text } }]
      return { kind: 'tool_update', seq, toolCallId: itemId, patch: { content } }
    }
    case 'item/completed': {
      const item = asRecord(params['item'])
      if (item === undefined) return undefined
      const type = str(item['type'])
      const id = str(item['id'])
      if (id === undefined) return undefined
      if (type === 'commandExecution') {
        const status = codexToolStatus(item['status'], 'completed')
        const output = str(item['aggregatedOutput']) ?? acc?.commandOutput.get(id)
        acc?.commandOutput.delete(id)
        const exitCode = finiteNum(item['exitCode'])
        const durationMs = finiteNum(item['durationMs'])
        const rawOutput: Record<string, unknown> = {
          ...(exitCode === undefined ? {} : { exitCode }),
          ...(durationMs === undefined ? {} : { durationMs }),
        }
        const patch: ToolPatch = {
          status,
          ...(output === undefined || output === '' ? {} : { content: [{ type: 'terminal', terminalId: id, output }] }),
          ...(Object.keys(rawOutput).length === 0 ? {} : { rawOutput }),
        }
        return { kind: 'tool_update', seq, toolCallId: id, patch }
      }
      if (type === 'fileChange') {
        const status = codexToolStatus(item['status'], 'completed')
        const parsed = codexFileChanges(item['changes'])
        const diffs = parsed.diffs.length > 0 ? parsed.diffs : (acc?.fileDiffs.get(id) ?? [])
        const out = acc?.fileOutput.get(id)
        acc?.fileDiffs.delete(id)
        acc?.fileOutput.delete(id)
        const content: ToolContent[] = [
          ...diffs,
          ...(out === undefined || out === '' ? [] : [{ type: 'content' as const, block: { type: 'text' as const, text: out } }]),
        ]
        const rawStatus = str(item['status'])
        const patch: ToolPatch = {
          status,
          ...(parsed.paths.length === 0 ? {} : { title: fileChangeTitle(parsed.paths) }),
          ...(content.length === 0 ? {} : { content }),
          ...(parsed.locations.length === 0 ? {} : { locations: parsed.locations }),
          ...(rawStatus === undefined ? {} : { rawOutput: { status: rawStatus } }),
        }
        return { kind: 'tool_update', seq, toolCallId: id, patch }
      }
      if (type === 'mcpToolCall') {
        const status = codexToolStatus(item['status'], 'completed')
        const err = asRecord(item['error'])
        const errMsg = str(err?.['message'])
        const cappedErr = errMsg === undefined ? undefined : head(errMsg, ERROR_NOTE_MAX)
        const res = asRecord(item['result'])
        const content: ToolContent[] | undefined = cappedErr !== undefined
          ? [{ type: 'content', block: { type: 'text', text: cappedErr } }]
          : codexMcpContent(res?.['content'])
        let rawOutput: Record<string, unknown> | undefined
        if (err !== undefined) {
          const cleanErr: Record<string, unknown> = {}
          for (const [k, v] of Object.entries(err)) {
            if (k === 'content') continue
            if (k === 'message' && typeof v === 'string') cleanErr[k] = head(v, ERROR_NOTE_MAX)
            else if (typeof v === 'number' || typeof v === 'boolean' || typeof v === 'string') cleanErr[k] = v
          }
          if (Object.keys(cleanErr).length > 0) rawOutput = cleanErr
        } else if (res !== undefined) {
          const cleanRes: Record<string, unknown> = {}
          if (res['structuredContent'] !== undefined) cleanRes['structuredContent'] = res['structuredContent']
          if (typeof res['isError'] === 'boolean') cleanRes['isError'] = res['isError']
          if (Object.keys(cleanRes).length > 0) rawOutput = cleanRes
        }
        const patch: ToolPatch = {
          status,
          ...(content === undefined ? {} : { content }),
          ...(rawOutput === undefined ? {} : { rawOutput }),
        }
        return { kind: 'tool_update', seq, toolCallId: id, patch }
      }
      if (type === 'webSearch') {
        const results = item['results']
        const patch: ToolPatch = {
          status: 'completed',
          ...(results == null ? {} : { rawOutput: results }),
        }
        return { kind: 'tool_update', seq, toolCallId: id, patch }
      }
      if (type === 'contextCompaction') {
        const compactionId = acc?.compactionId ?? id
        if (acc !== undefined && acc.compactionId === undefined) acc.compactionId = compactionId
        return { kind: 'compaction', seq, compactionId, status: 'completed' }
      }
      return undefined
    }
    case 'turn/plan/updated': {
      const rawPlan = params['plan']
      if (!Array.isArray(rawPlan)) return undefined
      const entries: PlanEntry[] = []
      for (const entry of rawPlan) {
        const rec = asRecord(entry)
        const step = str(rec?.['step'])
        if (step === undefined) continue
        entries.push({ content: step, status: codexPlanStatus(rec?.['status']) })
      }
      return { kind: 'plan', seq, plan: { type: 'items', entries } }
    }
    case 'thread/tokenUsage/updated': {
      const usage = asRecord(params['tokenUsage'])
      if (usage === undefined) return undefined
      const last = asRecord(usage['last'])
      const total = asRecord(usage['total'])
      // Context-window occupancy is `last.totalTokens` (per-request context); `total` is cumulative across requests.
      const used = finiteNum(last?.['totalTokens']) ?? finiteNum(total?.['totalTokens'])
      const size = finiteNum(usage['modelContextWindow'])
      if (used === undefined || size === undefined || size <= 0) return undefined
      return { kind: 'usage', seq, usage: { kind: 'tokens', used, size } }
    }
    case 'thread/compacted': {
      const compactionId = acc?.compactionId ?? str(params['turnId']) ?? str(params['threadId']) ?? 'compaction'
      if (acc !== undefined && acc.compactionId === undefined) acc.compactionId = compactionId
      return { kind: 'compaction', seq, compactionId, status: 'completed' }
    }
    default:
      return undefined
  }
}

/** Fixed safe failure text from structured facts only (mirrors connection.ts, provider named Codex). */
function failureDiagnostic(facts: { stage: string; category: string; stopReason?: string; outcome?: SubprocessOutcome }): string {
  const fields = ['provider: Codex', `stage: ${facts.stage}`, `category: ${facts.category}`]
  if (facts.stopReason !== undefined) fields.push(`stop reason: ${facts.stopReason}`)
  if (facts.outcome?.exitCode !== null && facts.outcome?.exitCode !== undefined) fields.push(`exit code: ${facts.outcome.exitCode}`)
  if (facts.outcome?.signal !== null && facts.outcome?.signal !== undefined) fields.push(`signal: ${facts.outcome.signal}`)
  return `Subagent failure (${fields.join('; ')})`
}

function connectionError(
  facts: { stage: AcpStartupStage; category: AcpFailureCategory; jsonRpcCode?: number },
  cause?: unknown,
): AcpConnectionError {
  return new AcpConnectionError(
    `acp-resume: ${failureDiagnostic(facts)}${facts.category === 'process-start' && isCommandNotFound(cause) ? `\n${COMMAND_NOT_FOUND_GUIDANCE}` : ''}`,
    {
      stage: facts.stage,
      category: facts.category,
      ...(facts.jsonRpcCode === undefined ? {} : { jsonRpcCode: facts.jsonRpcCode }),
      ...(cause === undefined ? {} : { cause }),
    },
  )
}

/** Join the text blocks of an ACP prompt into Codex user-input items. */
function toCodexInput(blocks: readonly AcpContentBlock[]): Array<{ type: 'text'; text: string; text_elements: [] }> {
  const text = blocks.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n')
  return [{ type: 'text', text, text_elements: [] }]
}

/** Terminal payload captured from a `turn/completed` notification. */
interface CodexTurnTerminal {
  readonly status: string | undefined
  readonly errorInfo: string | undefined
  readonly errorMessage?: string
  readonly errorDetails?: unknown
}

/** Per-turn state; replaced wholesale at each prompt start. */
interface TurnState {
  /** Known after the `turn/start` reply; notifications seen earlier wait in `early`. */
  turnId: string | undefined
  early: Array<{ method: string; params: Record<string, unknown> }>
  deltas: string
  finalAnswer: string | undefined
  observer: TextSink | undefined
  /** Structured observer (D58 Step 5). Maps Codex notifications to protocol-agnostic TurnEvents. */
  events: TurnEventSink | undefined
  eventSeq: number
  readonly eventAcc: CodexEventAccumulator
  resolveTerminal: (terminal: CodexTurnTerminal) => void
}

/** Open a new/existing thread, or initialize only for usage reads (D28). */
export type CodexOpenMode = OpenAcpMode | { readonly mode: 'usage' }
type CodexProbeMode = { readonly mode: 'probe' }

/**
 * Spawn `codex app-server`, initialize, then start/resume a thread or return a usage connection.
 * Startup failures dispose the child before rejecting: spawn failures are `process-start`,
 * closed streams are `transport` or `process-exit`, and server rejections are `protocol`.
 * Local cancellation rejects with a plain abort error. Configured starts and D6 recovery
 * may omit the model to use the app-server default; resume keeps the saved thread's model.
 */
export function openCodexConnection(spec: CodexConnectionSpec, open: CodexOpenMode, signal?: AbortSignal): Promise<AcpConnection>
/** Initialize only for readiness (D31), with no capability to start turns. */
export function openCodexConnection(spec: AcpRunSpec, open: CodexProbeMode, signal?: AbortSignal): Promise<CodexProbeConnection>
export async function openCodexConnection(spec: CodexConnectionSpec, open: CodexOpenMode | CodexProbeMode, signal?: AbortSignal): Promise<AcpConnection | CodexProbeConnection> {
  if (signal?.aborted) throw new Error('subagent request was aborted before the Codex child started')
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
  const stdin = child.stdin
  const stdout = child.stdout
  if (stdin === undefined || stdout === undefined) {
    const error = new Error('subprocess implementation dropped a piped protocol stream')
    try { spec.onError?.(error, 'error') } catch { /* sink cannot replace the failure */ }
    child.done.catch(() => { /* the startup rejection below already reports this attempt */ })
    await disposeAcpChild(child, spec.disposeEofGraceMs).catch((cleanupError: unknown) => {
      try { spec.onError?.(toError(cleanupError), 'error') } catch { /* sink cannot replace the failure */ }
    })
    throw connectionError({ stage: 'initialize', category: 'process-start' }, error)
  }

  let processOutcome: SubprocessOutcome | undefined
  let processFailure: Error | undefined
  const processDone = child.done.then(
    (outcome) => { processOutcome = outcome; return outcome },
    (error: unknown) => { processFailure = toError(error); throw processFailure },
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

  // ---- JSON-RPC line transport -------------------------------------------
  let nextRequestId = 1
  const pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>()
  let streamClosed = false
  const writeLine = (message: unknown): void => {
    stdin.write(`${JSON.stringify(message)}\n`)
  }
  const request = (method: string, params: unknown): Promise<unknown> => {
    if (streamClosed) return Promise.reject(new Error('Codex app-server stream is closed'))
    const requestId = nextRequestId++
    return new Promise<unknown>((resolve, reject) => {
      pending.set(requestId, { resolve, reject })
      try {
        writeLine({ jsonrpc: '2.0', id: requestId, method, params })
      } catch (error: unknown) {
        pending.delete(requestId)
        reject(toError(error))
      }
    })
  }
  const notify = (method: string, params?: unknown): void => {
    try { writeLine(params === undefined ? { jsonrpc: '2.0', method } : { jsonrpc: '2.0', method, params }) } catch { /* child gone */ }
  }
  const failPending = (error: Error): void => {
    for (const entry of pending.values()) entry.reject(error)
    pending.clear()
  }

  // ---- per-turn state and server messages --------------------------------
  let turn: TurnState | undefined
  const flags = { cancelled: false }

  // Approvals are meaningful only while a prompt owns this connection.
  let approvalResolver: PermissionRequestResolver | undefined
  let approvalSignal: AbortSignal | undefined

  const emitEvent = (state: TurnState, method: string, params: Record<string, unknown>): void => {
    if (state.events === undefined) return
    try {
      const event = codexTurnEvent({ method, params }, state.eventSeq + 1, state.eventAcc)
      if (event === undefined) return
      state.eventSeq += 1
      deliverEvent(state.events, event)
    } catch { /* Observation cannot change the outcome of a turn. */ }
  }

  const applyTurnEvent = (state: TurnState, method: string, params: Record<string, unknown>): void => {
    if (method === 'item/agentMessage/delta') {
      const delta = str(params['delta'])
      if (delta === undefined || delta === '') return
      state.deltas += delta
      // Before the text observer, as on ACP connections: a viewer it opens already holds the delta.
      emitEvent(state, method, params)
      if (state.observer !== undefined) {
        deliverText(state.observer, delta)
      }
      return
    }
    if (method === 'turn/completed') {
      const turnInfo = asRecord(params['turn']) ?? params
      const turnError = asRecord(turnInfo['error'])
      // codexErrorInfo is a bare string for unit variants, or a one-key object for data variants.
      const info = turnError?.['codexErrorInfo']
      const errorInfo = typeof info === 'string' ? info : Object.keys(asRecord(info) ?? {})[0]
      const errorMessage = str(turnError?.['message'])
      const errorDetails = turnError?.['additionalDetails'] ?? turnError?.['details']
      state.resolveTerminal({
        status: str(turnInfo['status']),
        errorInfo,
        ...(errorMessage === undefined ? {} : { errorMessage }),
        ...(errorDetails === undefined ? {} : { errorDetails }),
      })
      return
    }
    if (method === 'item/completed') {
      const item = asRecord(params['item'])
      if (item !== undefined && item['type'] === 'agentMessage' && item['phase'] === 'final_answer') {
        const text = str(item['text'])
        if (text !== undefined) state.finalAnswer = text
      }
    }
    emitEvent(state, method, params)
  }

  const handleNotification = (method: string, params: Record<string, unknown>): void => {
    const state = turn
    if (state === undefined) return
    // Turn isolation: events carry turnId; a late tail of a settled turn never reaches the next one.
    const eventTurnId = str(params['turnId']) ?? str(asRecord(params['turn'])?.['id'])
    if (state.turnId === undefined) {
      state.early.push({ method, params })
      return
    }
    if (eventTurnId !== undefined && eventTurnId !== state.turnId) return
    applyTurnEvent(state, method, params)
  }

  const handleServerRequest = (requestId: unknown, method: string, params: Record<string, unknown>): void => {
    if (isCodexApprovalMethod(method)) {
      void resolveCodexApprovalResponse(spec.permission, method, params, turn === undefined ? undefined : approvalSignal, approvalResolver)
        .then(result => { writeLine({ jsonrpc: '2.0', id: requestId, result }) })
        .catch(() => { /* child gone: nothing left to answer */ })
    } else {
      // Unknown server request: answer so the server never waits on us.
      writeLine({ jsonrpc: '2.0', id: requestId, error: { code: METHOD_NOT_FOUND, message: 'Method not found' } })
    }
  }

  const handleLine = (line: string): void => {
    let message: Record<string, unknown> | undefined
    try { message = asRecord(JSON.parse(line)) } catch { return }
    if (message === undefined) return
    const method = str(message['method'])
    const messageId = message['id']
    if (method !== undefined) {
      if (messageId !== undefined && messageId !== null) {
        try { handleServerRequest(messageId, method, asRecord(message['params']) ?? {}) } catch { /* child gone */ }
      } else {
        handleNotification(method, asRecord(message['params']) ?? {})
      }
      return
    }
    if (typeof messageId !== 'number') return
    const entry = pending.get(messageId)
    if (entry === undefined) return
    pending.delete(messageId)
    const rpcError = asRecord(message['error'])
    if (rpcError !== undefined) {
      entry.reject(new CodexRpcError(typeof rpcError['code'] === 'number' ? rpcError['code'] : -32603, str(rpcError['message']) ?? 'Codex request failed', rpcError['data']))
    } else {
      entry.resolve(message['result'])
    }
  }

  const decoder = new StringDecoder('utf8')
  let buffered = ''
  stdout.on('data', (chunk: Buffer | string) => {
    buffered += typeof chunk === 'string' ? chunk : decoder.write(chunk)
    const lines = buffered.split('\n')
    buffered = lines.pop() ?? ''
    for (const line of lines) if (line.trim() !== '') handleLine(line)
  })
  const onStreamEnd = (): void => {
    if (streamClosed) return
    streamClosed = true
    failPending(new Error('Codex app-server stream closed'))
  }
  stdout.on('end', onStreamEnd)
  stdout.on('close', onStreamEnd)
  stdout.on('error', onStreamEnd)
  // A broken stdin pipe surfaces as a write error; the stream-closed path owns classification.
  stdin.on('error', () => { /* observed through stdout end / process exit */ })

  // ---- cancellation and disposal -----------------------------------------
  let remoteThreadId: string | undefined
  let signalCancelSettled!: () => void
  const cancelSettled = new Promise<void>((resolve) => { signalCancelSettled = resolve })
  const sendInterrupt = (): void => {
    if (remoteThreadId === undefined || turn?.turnId === undefined) return
    void request('turn/interrupt', { threadId: remoteThreadId, turnId: turn.turnId }).catch(() => { /* turn already over / child gone */ })
  }
  const requestCancel = (): void => {
    if (flags.cancelled) return
    flags.cancelled = true
    signalCancelSettled()
    sendInterrupt()
  }
  const onAbort = (): void => { requestCancel() }
  signal?.addEventListener('abort', onAbort, { once: true })

  let processDisposal: Promise<void> | undefined
  const dispose = (): Promise<void> => (processDisposal ??= (async () => {
    sendInterrupt()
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

  // ---- startup ------------------------------------------------------------
  const threadParams = {
    ...(spec.codexModel === undefined ? {} : { model: spec.codexModel }),
    approvalPolicy: spec.approvalPolicy ?? 'never',
    sandbox: spec.sandbox ?? 'read-only',
  }
  let startupStage: AcpStartupStage = 'initialize'
  try {
    await Promise.race([
      (async (): Promise<void> => {
        await request('initialize', { clientInfo: ACP_CLIENT_INFO })
        notify('initialized')
        if (open.mode === 'usage' || open.mode === 'probe') {
          remoteThreadId = ''
        } else if (open.mode === 'new') {
          startupStage = 'new-session'
          const reply = asRecord(await request('thread/start', { cwd: spec.cwd, ...threadParams, ephemeral: false }))
          const threadId = str(asRecord(reply?.['thread'])?.['id'])
          if (threadId === undefined) {
            throw connectionError({ stage: 'new-session', category: 'protocol' }, new Error('Codex thread/start returned no thread id'))
          }
          remoteThreadId = threadId
        } else {
          startupStage = 'load-session'
          remoteThreadId = open.sessionId
          await request('thread/resume', { threadId: open.sessionId, ...threadParams })
        }
        if (flags.cancelled) throw new Error('subagent cancelled before the Codex thread started')
      })(),
      processRejected,
      cancelSettled.then((): never => { throw new Error('subagent cancelled before the Codex thread started') }),
    ])
  } catch (error: unknown) {
    signal?.removeEventListener('abort', onAbort)
    const cancelledBeforeCleanup = flags.cancelled
    const observedOutcome = !cancelledBeforeCleanup && startupStage === 'initialize' && !(error instanceof AcpConnectionError)
      ? await observeOutcome()
      : undefined
    let failure: AcpConnectionError | undefined
    if (!cancelledBeforeCleanup) {
      if (startupStage === 'initialize' && hasProcessErrorCode(processFailure)) {
        failure = connectionError({ stage: 'initialize', category: 'process-start' }, processFailure)
      } else if (error instanceof AcpConnectionError) {
        failure = error
      } else if (error instanceof CodexRpcError) {
        failure = connectionError({ stage: startupStage, category: 'protocol', jsonRpcCode: error.code }, error)
      } else if (processFailure !== undefined) {
        failure = connectionError({ stage: startupStage, category: 'process-start' }, processFailure)
      } else {
        failure = observedOutcome === undefined
          ? connectionError({ stage: startupStage, category: 'transport' }, error)
          : connectionError({ stage: startupStage, category: 'process-exit' }, error)
      }
    }
    const reported = startupStage === 'initialize' && hasProcessErrorCode(processFailure) ? processFailure : error
    try { spec.onError?.(toError(reported), 'error') } catch { /* sink cannot replace the failure */ }
    await dispose().catch((cleanupError: unknown) => {
      try { spec.onError?.(toError(cleanupError), 'error') } catch { /* sink cannot replace the failure */ }
    })
    if (failure === undefined) throw new Error('subagent request was aborted before the Codex child started')
    throw failure
  }
  signal?.removeEventListener('abort', onAbort)
  if (remoteThreadId === undefined) throw new Error('unreachable: Codex startup fulfilled without a thread id')
  const threadId = remoteThreadId

  if (open.mode === 'probe') {
    return {
      readAccount: () => request('account/read', { refreshToken: false }),
      readConfig: () => request('config/read', { includeLayers: false }),
      listModels: (cursor) => request('model/list', { limit: 100, ...(cursor === undefined ? {} : { cursor }) }),
      dispose,
    }
  }

  return {
    id,
    remoteSessionId: threadId,
    get processSettled(): boolean {
      return processOutcome !== undefined || processFailure !== undefined
    },
    observeOutcome,
    notifyCancel: requestCancel,
    dispose,
    // D28 read-only allowlist: exactly these two account methods, never a generic request.
    readAccount: () => request('account/read', {}),
    readRateLimits: () => request('account/rateLimits/read', { excludeResetCreditDetails: true }),
    async steer(message: string, queue: AcpSteerQueue = 'steering'): Promise<AcpSteerResult> {
      if (queue === 'followUp') {
        throw new AcpSteerUnsupportedError(undefined, 'acp-resume: this backend does not support in-turn follow-up queuing')
      }
      const expectedTurnId = turn?.turnId
      if (expectedTurnId === undefined) throw new Error('acp-resume: no Codex turn is in flight to steer')
      let reply: unknown
      try {
        reply = await request('turn/steer', {
          threadId,
          input: [{ type: 'text', text: message, text_elements: [] }],
          expectedTurnId,
        })
      } catch (error: unknown) {
        if (error instanceof CodexRpcError && error.code === METHOD_NOT_FOUND) throw new AcpSteerUnsupportedError({ cause: error })
        throw error
      }
      const messageId = str(asRecord(reply)?.['turnId'])
      return { queued: true, ...(messageId === undefined ? {} : { messageId }) }
    },
    async prompt(blocks: readonly AcpContentBlock[], promptSignal: AbortSignal, onText?: TextSink, permissionResolver?: PermissionRequestResolver, onEvent?: TurnEventSink): Promise<AcpTurnResult> {
      flags.cancelled = false
      approvalResolver = permissionResolver
      approvalSignal = promptSignal
      let turnCancelled = false
      let turnCancelSettled!: () => void
      const turnCancel = new Promise<void>((resolve) => { turnCancelSettled = resolve })
      const terminal = Promise.withResolvers<CodexTurnTerminal>()
      const state: TurnState = {
        turnId: undefined,
        early: [],
        deltas: '',
        finalAnswer: undefined,
        observer: onText,
        events: onEvent,
        eventSeq: 0,
        eventAcc: createCodexEventAccumulator(),
        resolveTerminal: terminal.resolve,
      }
      turn = state
      const onTurnAbort = (): void => {
        turnCancelled = true
        turnCancelSettled()
        requestCancel()
      }
      let onTurnStreamClose: (() => void) | undefined
      promptSignal.addEventListener('abort', onTurnAbort, { once: true })
      if (promptSignal.aborted) onTurnAbort()
      const settleTurn = (): void => {
        state.observer = undefined
        state.events = undefined
        if (turn === state) { turn = undefined; approvalResolver = undefined; approvalSignal = undefined }
      }
      const turnOutput = (): readonly ContentBlock[] => {
        const text = state.finalAnswer ?? state.deltas
        return text === '' ? [] : [{ type: 'text', text }]
      }
      try {
        if (turnCancelled) throw new Error('subagent cancelled before the Codex turn was sent')
        const turnStart = request('turn/start', {
          threadId,
          input: toCodexInput(blocks),
          ...(spec.codexEffort === undefined ? {} : { effort: spec.codexEffort }),
        })
        // Cancelled before the turn id arrived: the race below has already settled `aborted`
        // and sendInterrupt had no id, so interrupt the late-started turn here. Registered
        // before the race, so on a normal reply it runs first and sees turnCancelled false.
        void turnStart.then((reply) => {
          if (!turnCancelled || state.turnId !== undefined) return
          const lateTurnId = str(asRecord(asRecord(reply)?.['turn'])?.['id'])
          if (lateTurnId === undefined) return
          void request('turn/interrupt', { threadId, turnId: lateTurnId }).catch(() => { /* child gone */ })
        }, () => { /* failure is observed by the race below */ })
        const started = asRecord(await Promise.race([
          turnStart,
          turnCancel.then((): never => { throw new Error('subagent cancelled while the Codex turn was starting') }),
        ]))
        const turnId = str(asRecord(started?.['turn'])?.['id'])
        if (turnId === undefined) throw new Error('Codex turn/start returned no turn id')
        state.turnId = turnId
        // Replay what arrived before the id was known (same-turn only; others are dropped).
        for (const event of state.early) {
          const eventTurnId = str(event.params['turnId']) ?? str(asRecord(event.params['turn'])?.['id'])
          if (eventTurnId === undefined || eventTurnId === turnId) applyTurnEvent(state, event.method, event.params)
        }
        state.early = []
        if (flags.cancelled) sendInterrupt()
        const end = await Promise.race([
          terminal.promise,
          turnCancel.then((): never => { throw new Error('subagent cancelled while the Codex turn was running') }),
          processRejected,
          new Promise<never>((_resolve, reject) => {
            onTurnStreamClose = () => { reject(new Error('Codex app-server stream closed during the turn')) }
            stdout.once('close', onTurnStreamClose)
            if (streamClosed) onTurnStreamClose()
          }),
        ])
        settleTurn()
        const stopReason = codexStopReason(end.status, end.errorInfo)
        const diagnostic = stopReason === 'error'
          ? failureDiagnostic({ stage: 'prompt', category: 'protocol', stopReason: end.status ?? 'unknown' })
          : undefined
        let failureKind: FailureKind | undefined
        if (stopReason === 'error') {
          const turnError = Object.assign(
            new Error(end.errorMessage ?? `Codex turn failed (${end.errorInfo ?? end.status ?? 'unknown'})`),
            {
              ...(end.errorInfo === undefined ? {} : { codexErrorInfo: end.errorInfo }),
              ...(end.errorDetails === undefined ? {} : { details: end.errorDetails }),
            },
          )
          failureKind = classifyFailure(turnError)
          try { spec.onError?.(turnError, 'error') } catch { /* sink cannot replace the failure */ }
        }
        return { output: turnOutput(), stopReason, diagnostic, ...(failureKind === undefined ? {} : { failureKind }) }
      } catch (error: unknown) {
        settleTurn()
        if (turnCancelled || flags.cancelled) return { output: turnOutput(), stopReason: 'aborted', diagnostic: undefined }
        const outcome = await observeOutcome(promptSignal)
        if (turnCancelled || flags.cancelled) return { output: turnOutput(), stopReason: 'aborted', diagnostic: undefined }
        const diagnostic = failureDiagnostic(outcome === undefined
          ? { stage: 'prompt', category: 'transport' }
          : { stage: 'process', category: 'process-exit', outcome })
        const reportedError = processFailure ?? toError(error)
        const failureKind = classifyFailure(reportedError)
        try { spec.onError?.(reportedError, 'error') } catch { /* sink cannot replace the failure */ }
        return { output: turnOutput(), stopReason: 'error', diagnostic, ...(failureKind === undefined ? {} : { failureKind }) }
      } finally {
        promptSignal.removeEventListener('abort', onTurnAbort)
        // Per-turn listener: left attached, each turn adds one (MaxListenersExceededWarning at turn 11).
        if (onTurnStreamClose !== undefined) stdout.removeListener('close', onTurnStreamClose)
      }
    },
  }
}
