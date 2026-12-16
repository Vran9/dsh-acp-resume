/**
 * V3 communication protocol helpers shared by the ACP client, managed sink and
 * execution worker. This mirrors ad-dispatch/internal/orchestrate/protocol/v3.go
 * and dsh-agent/general-runtime/protocol.ts; fixtures live in tests/fixtures/v3.
 */
import { createHash } from 'node:crypto'

export const PROTOCOL_VERSION = '1.0'
export const REPORT_VERSION_V2 = 2

export const ENGINE_LEGACY = 'legacy'
export const ENGINE_TEMPORAL = 'temporal'

export const COMMAND_TYPES = ['dispatch', 'redispatch', 'trial', 'report', 'control'] as const
export const DISPOSITIONS = ['applied', 'pending', 'history'] as const
export const ERROR_KINDS = [
  'transient', 'rate_limited', 'timeout', 'runtime_lost', 'invalid_output',
  'blocked', 'needs_input', 'permanent', 'cancelled', 'effect_unknown',
] as const

export type CommandType = (typeof COMMAND_TYPES)[number]
export type Disposition = (typeof DISPOSITIONS)[number]
export type ErrorKind = (typeof ERROR_KINDS)[number]

export interface V3FieldError {
  path: string
  keyword: string
  expected?: string
  actual_type?: string
  message: string
}

export interface V3Command {
  protocol_version: string
  report_version: number
  command_id: string
  trace_id: string
  run_id: string
  type: CommandType
  business: { type: string; id: string }
  workflow?: { flow_id: string; version: number; manifest_hash: string }
  input?: Record<string, unknown>
  input_ref?: string
  input_sha256?: string
  trigger: { type: string; user_id?: string }
  source_run_id?: string
  subject?: string
  engine?: string
  mode?: string
  control?: {
    action: string
    target?: string
    node_id?: string
    call_id?: string
    expected_generation: number
    reason?: string
    request_id?: string
  }
  strategy_version?: string
}

export interface V3ExecutionEvent {
  protocol_version: string
  report_version: number
  source?: string
  event_id: string
  event_type: string
  occurred_at: string
  trace_id?: string
  run_id: string
  node_id?: string
  parent_node_id?: string
  step_key?: string
  member_id?: string
  call_id?: string
  attempt?: number
  gate_id?: string
  generation?: number
  payload?: Record<string, unknown>
}

export interface V3Receipt {
  protocol_version?: string
  run_id: string
  event_id: string
  seq: number
  duplicate: boolean
  disposition: Disposition
  reason_code?: string
}

export interface RetryPolicy {
  readonly transientMaxAttempts: number
  readonly rateLimitMaxAttempts: number
  readonly timeoutMaxAttempts: number
  readonly backoffMs: number
  readonly backoffMaxMs: number
  readonly reportTransientMaxAttempts: number
  readonly maxRepair: number
  readonly verifyAttempts: number
}

export const DEFAULT_RETRY_POLICY: RetryPolicy = {
  transientMaxAttempts: 4,
  rateLimitMaxAttempts: 5,
  timeoutMaxAttempts: 3,
  backoffMs: 5_000,
  backoffMaxMs: 1_800_000,
  reportTransientMaxAttempts: 3,
  maxRepair: 1,
  verifyAttempts: 5,
}

/** Reject duplicate object keys at every depth (same contract as the Go/TS fixtures). */
export function parseStrictJSON(text: string): unknown {
  let i = 0
  const n = text.length
  const ws = () => { while (i < n && /\s/.test(text[i]!)) i++ }
  const str = (): string => {
    if (text[i] !== '"') throw new SyntaxError(`expected string at ${i}`)
    const start = i++
    while (i < n) {
      if (text[i] === '\\') { i += 2; continue }
      if (text[i] === '"') { i++; return JSON.parse(text.slice(start, i)) as string }
      i++
    }
    throw new SyntaxError('unterminated string')
  }
  const value = (): unknown => {
    ws()
    if (i >= n) throw new SyntaxError('unexpected end of JSON')
    const ch = text[i]
    if (ch === '{') {
      i++
      const out: Record<string, unknown> = {}
      const seen = new Set<string>()
      ws()
      if (text[i] === '}') { i++; return out }
      for (;;) {
        ws()
        const key = str()
        if (seen.has(key)) throw new SyntaxError(`duplicate json key: ${JSON.stringify(key)}`)
        seen.add(key)
        ws()
        if (text[i] !== ':') throw new SyntaxError(`expected ':' at ${i}`)
        i++
        out[key] = value()
        ws()
        if (text[i] === ',') { i++; continue }
        if (text[i] === '}') { i++; return out }
        throw new SyntaxError(`expected ',' or '}' at ${i}`)
      }
    }
    if (ch === '[') {
      i++
      const arr: unknown[] = []
      ws()
      if (text[i] === ']') { i++; return arr }
      for (;;) {
        arr.push(value())
        ws()
        if (text[i] === ',') { i++; continue }
        if (text[i] === ']') { i++; return arr }
        throw new SyntaxError(`expected ',' or ']' at ${i}`)
      }
    }
    if (ch === '"') return str()
    for (const lit of ['true', 'false', 'null']) {
      if (text.startsWith(lit, i)) { i += lit.length; return lit === 'true' ? true : lit === 'false' ? false : null }
    }
    const m = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(text.slice(i))
    if (m) { i += m[0].length; return Number(m[0]) }
    throw new SyntaxError(`unexpected token at ${i}`)
  }
  const v = value()
  ws()
  if (i !== n) throw new SyntaxError(`unexpected trailing content at ${i}`)
  return v
}

export function canonicalStringify(value: unknown): string {
  if (value === null) return 'null'
  if (typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value)
  if (typeof value === 'number') return Number.isFinite(value) ? JSON.stringify(value) : 'null'
  if (Array.isArray(value)) return '[' + value.map(v => canonicalStringify(v)).join(',') + ']'
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>
    return '{' + Object.keys(obj).filter(k => obj[k] !== undefined).sort()
      .map(k => JSON.stringify(k) + ':' + canonicalStringify(obj[k])).join(',') + '}'
  }
  return 'null'
}

export function canonicalDigest(value: unknown): string {
  return createHash('sha256').update(canonicalStringify(value), 'utf8').digest('hex')
}

/** Derive the globally unique inbox key (16-byte SHA-256 prefix hex). */
export function receiptKey(tenant: string, source: string, runId: string, eventId: string): string {
  const raw = `${tenant.length}:${tenant}|${source.length}:${source}|${runId.length}:${runId}|${eventId.length}:${eventId}`
  return createHash('sha256').update(raw, 'utf8').digest('hex').slice(0, 32)
}

export function eventDigest(event: V3ExecutionEvent): string {
  const cp = { ...event, source: '' }
  return canonicalDigest(cp)
}

export function validateV3Command(c: unknown): V3FieldError[] {
  const errs: V3FieldError[] = []
  const add = (path: string, keyword: string, message: string) => errs.push({ path, keyword, actual_type: 'invalid', message })
  if (typeof c !== 'object' || c === null || Array.isArray(c)) {
    add('$', 'type', 'command must be an object')
    return errs
  }
  const cmd = c as Partial<V3Command>
  if (cmd.protocol_version !== PROTOCOL_VERSION) add('$.protocol_version', 'const', `protocol_version must be ${PROTOCOL_VERSION}`)
  if (cmd.report_version !== 1 && cmd.report_version !== 2) add('$.report_version', 'enum', 'report_version must be 1 or 2')
  for (const field of ['command_id', 'trace_id', 'run_id'] as const) {
    if (typeof cmd[field] !== 'string' || !cmd[field]!.trim()) add(`$.${field}`, 'required', `${field} is required`)
  }
  if (typeof cmd.type !== 'string' || !(COMMAND_TYPES as readonly string[]).includes(cmd.type)) {
    add('$.type', 'enum', 'unsupported command type')
    return errs
  }
  if (cmd.type === 'control') {
    const control = cmd.control
    if (!control || typeof control !== 'object') { add('$.control', 'required', 'control command requires control'); return errs }
    if (!['pause', 'resume', 'cancel', 'retry_now', 'rerun', 'request_rework'].includes(control.action)) add('$.control.action', 'enum', 'unsupported control action')
    if (!Number.isInteger(control.expected_generation) || control.expected_generation < 0) add('$.control.expected_generation', 'minimum', 'expected_generation must be a non-negative integer')
    if (cmd.engine !== undefined && cmd.engine !== ENGINE_LEGACY && cmd.engine !== ENGINE_TEMPORAL) add('$.engine', 'enum', 'engine must be legacy or temporal')
    return errs
  }
  if (!cmd.business || typeof cmd.business.type !== 'string' || !cmd.business.type.trim() || typeof cmd.business.id !== 'string' || !cmd.business.id.trim()) {
    add('$.business', 'required', 'business.type and business.id are required')
  }
  if (!cmd.trigger || typeof cmd.trigger.type !== 'string' || !cmd.trigger.type.trim()) add('$.trigger.type', 'required', 'trigger.type is required')
  if (cmd.workflow) {
    if (!cmd.workflow.flow_id || !Number.isInteger(cmd.workflow.version) || cmd.workflow.version < 1 || !cmd.workflow.manifest_hash) {
      add('$.workflow', 'required', 'workflow requires flow_id, positive version and manifest_hash')
    }
  }
  const hasInput = cmd.input !== undefined && cmd.input !== null
  const hasRef = typeof cmd.input_ref === 'string' && cmd.input_ref.trim() !== ''
  if (!hasInput && !hasRef) add('$.input', 'required', 'input or input_ref is required')
  if (hasInput && hasRef) add('$.input_ref', 'const', 'input and input_ref are mutually exclusive')
  if (hasRef && (typeof cmd.input_sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(cmd.input_sha256))) add('$.input_sha256', 'required', 'input_ref requires 64-hex input_sha256')
  if (cmd.type === 'redispatch' && (!cmd.source_run_id || !cmd.source_run_id.trim())) add('$.source_run_id', 'required', 'redispatch requires source_run_id')
  return errs
}

export function validateV3Event(e: unknown): V3FieldError[] {
  const errs: V3FieldError[] = []
  const add = (path: string, keyword: string, message: string) => errs.push({ path, keyword, actual_type: 'invalid', message })
  if (typeof e !== 'object' || e === null || Array.isArray(e)) { add('$', 'type', 'event must be an object'); return errs }
  const ev = e as Partial<V3ExecutionEvent>
  if (ev.protocol_version !== PROTOCOL_VERSION) add('$.protocol_version', 'const', `protocol_version must be ${PROTOCOL_VERSION}`)
  if (ev.report_version !== REPORT_VERSION_V2) add('$.report_version', 'const', 'managed execution events require report_version=2')
  for (const field of ['event_id', 'event_type', 'run_id', 'occurred_at'] as const) {
    if (typeof ev[field] !== 'string' || !ev[field]!.trim()) add(`$.${field}`, 'required', `${field} is required`)
  }
  if (ev.source !== undefined && !['control', 'acp', 'legacy'].includes(ev.source)) add('$.source', 'enum', 'unsupported source')
  return errs
}

/** Validate a managed webhook receipt. Generic sinks do not call this. */
export function validateManagedReceipt(
  status: number,
  bodyText: string,
  expected: { readonly runId?: string; readonly eventId?: string },
): { readonly ok: boolean; readonly retryable: boolean; readonly reason?: string; readonly receipt?: V3Receipt } {
  if (status < 200 || status >= 300) {
    const retryable = status === 429 || (status >= 500 && status !== 50007)
    return { ok: false, retryable, reason: `HTTP ${status}` }
  }
  let parsed: unknown
  try { parsed = parseStrictJSON(bodyText) } catch { return { ok: false, retryable: false, reason: 'invalid JSON response' } }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return { ok: false, retryable: false, reason: 'response must be a JSON object' }
  const envelope = parsed as Record<string, unknown>
  if (envelope.code !== 0) {
    const code = envelope.code
    const numeric = typeof code === 'number' ? code : Number.NaN
    const retryable = numeric === 50001 || numeric === 429 || (numeric >= 50000 && numeric < 60000 && numeric !== 50007 && numeric !== 40029)
    return { ok: false, retryable, reason: `business code ${String(code)}` }
  }
  const data = envelope.data
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return { ok: false, retryable: false, reason: 'response data missing' }
  const r = data as Partial<V3Receipt>
  if (typeof r.run_id !== 'string' || !r.run_id) return { ok: false, retryable: false, reason: 'receipt run_id missing' }
  if (typeof r.event_id !== 'string' || !r.event_id) return { ok: false, retryable: false, reason: 'receipt event_id missing' }
  if (expected.runId !== undefined && r.run_id !== expected.runId) return { ok: false, retryable: false, reason: 'receipt run_id mismatch' }
  if (expected.eventId !== undefined && r.event_id !== expected.eventId) return { ok: false, retryable: false, reason: 'receipt event_id mismatch' }
  if (typeof r.seq !== 'number' || !Number.isInteger(r.seq) || r.seq < 0) return { ok: false, retryable: false, reason: 'receipt seq invalid' }
  if (typeof r.duplicate !== 'boolean') return { ok: false, retryable: false, reason: 'receipt duplicate invalid' }
  if (!(DISPOSITIONS as readonly string[]).includes(String(r.disposition))) return { ok: false, retryable: false, reason: 'receipt disposition invalid' }
  return { ok: true, retryable: false, receipt: r as V3Receipt }
}

// --- Shared result validation for Workflow CommitCall -----------------------

export interface MemberResultLike {
  readonly protocol_version?: string
  readonly run_id?: string
  readonly call_id?: string
  readonly attempt?: number
  readonly status?: string
  readonly summary?: string
  readonly output?: Record<string, unknown> | null
  readonly artifacts?: readonly Record<string, unknown>[]
  readonly error?: {
    readonly kind?: string
    readonly code?: string
    readonly message?: string
    readonly source?: string
    readonly retry_after_ms?: number
    readonly effect_state?: string
    readonly fields?: readonly unknown[]
  } | null
  readonly reason?: string
  readonly repair_count?: number
}

export function validateMemberResult(
  result: unknown,
  expected?: { readonly runId: string; readonly callId: string; readonly attempt: number },
): V3FieldError[] {
  const errs: V3FieldError[] = []
  const add = (path: string, keyword: string, message: string) => errs.push({ path, keyword, actual_type: 'invalid', message })
  if (typeof result !== 'object' || result === null || Array.isArray(result)) { add('$', 'type', 'result must be an object'); return errs }
  const r = result as MemberResultLike
  if (r.protocol_version !== undefined && r.protocol_version !== PROTOCOL_VERSION) add('$.protocol_version', 'const', 'protocol_version mismatch')
  if (expected) {
    if (r.run_id !== undefined && r.run_id !== expected.runId) add('$.run_id', 'const', 'run_id mismatch')
    if (r.call_id !== undefined && r.call_id !== expected.callId) add('$.call_id', 'const', 'call_id mismatch')
    if (r.attempt !== undefined && r.attempt !== expected.attempt) add('$.attempt', 'const', 'attempt mismatch')
  }
  const hasOutput = r.output !== null && r.output !== undefined
  switch (r.status) {
    case 'completed':
      if (typeof r.summary !== 'string' || !r.summary.trim()) add('$.summary', 'minLength', 'completed result requires non-empty summary')
      if (!r.output || typeof r.output !== 'object' || Array.isArray(r.output)) add('$.output', 'type', 'completed result requires output object')
      if (r.error !== null && r.error !== undefined) add('$.error', 'const', 'completed result must not carry error')
      break
    case 'blocked':
    case 'needs_input':
      if (typeof r.reason !== 'string' || !r.reason.trim()) add('$.reason', 'required', `${r.status} requires reason`)
      if (hasOutput) add('$.output', 'const', 'non-success result must not carry consumable output')
      break
    case 'failed':
      if (!r.error || !r.error.kind?.trim() || !r.error.code?.trim() || !r.error.message?.trim()) {
        add('$.error', 'required', 'failed result requires error.kind/code/message')
      }
      if (hasOutput) add('$.output', 'const', 'failed result must not carry consumable output')
      break
    case 'cancelled':
      if (hasOutput) add('$.output', 'const', 'cancelled result must not carry consumable output')
      break
    default:
      add('$.status', 'enum', 'status must be completed, blocked, needs_input, failed or cancelled')
  }
  if (r.repair_count !== undefined && (!Number.isInteger(r.repair_count) || r.repair_count < 0 || r.repair_count > 1)) {
    add('$.repair_count', 'maximum', 'repair_count must be 0 or 1')
  }
  return errs
}
