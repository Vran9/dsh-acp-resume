import { Context } from '@temporalio/activity'
import { ApplicationFailure } from '@temporalio/common'
import type { TemporalResultStatus } from './manifest.js'

export interface InvokeMemberInput {
  tenant: string
  runId: string
  callId: string
  memberId: string
  stepKey: string
  role: string
  attempt: number
  generation: number
  prompt?: string
  input?: Record<string, unknown>
  meta?: Record<string, unknown>
}

export interface MemberActivityResult {
  memberId: string
  stepKey: string
  callId: string
  attempt: number
  status: TemporalResultStatus
  summary?: string
  output?: unknown
  reason?: string
  errorKind?: string
  errorCode?: string
  errorMessage?: string
  repairCount?: number
  artifacts?: unknown[]
}

export interface WorkAgentQueryResponse {
  found: boolean
  status: 'absent' | 'accepted' | 'running' | 'terminal' | 'unknown'
  callId?: string
  attempt?: number
  result?: unknown
}

const TERMINAL: TemporalResultStatus[] = ['completed', 'blocked', 'needs_input', 'failed', 'cancelled']

function gatewayUrl(): string {
  return (process.env.WORK_AGENT_GATEWAY_URL ?? '').replace(/\/$/, '')
}

function timeoutMs(): number {
  const value = Number(process.env.WORK_AGENT_ACTIVITY_TIMEOUT_MS ?? 120000)
  return Number.isFinite(value) && value > 0 ? value : 120000
}

function isResultStatus(value: unknown): value is TemporalResultStatus {
  return typeof value === 'string' && (TERMINAL as string[]).includes(value)
}

/** Strictly validate the Work Agent Result payload before returning it to Workflow history. */
export function validateMemberResult(raw: unknown, expected: InvokeMemberInput): MemberActivityResult {
  if (!raw || typeof raw !== 'object') throw ApplicationFailure.create({ type: 'InvalidMemberResult', nonRetryable: true, message: 'result must be an object' })
  const value = raw as Record<string, unknown>
  const status = value['status']
  if (!isResultStatus(status)) throw ApplicationFailure.create({ type: 'InvalidMemberResult', nonRetryable: true, message: `invalid result status ${String(status)}` })
  if (value['call_id'] !== undefined && value['call_id'] !== expected.callId) {
    throw ApplicationFailure.create({ type: 'InvalidMemberResult', nonRetryable: true, message: 'result call_id mismatch' })
  }
  if (value['attempt'] !== undefined && Number(value['attempt']) !== expected.attempt) {
    throw ApplicationFailure.create({ type: 'InvalidMemberResult', nonRetryable: true, message: 'result attempt mismatch' })
  }
  const summary = typeof value['summary'] === 'string' ? value['summary'].trim() : undefined
  const hasOutput = value['output'] !== undefined && value['output'] !== null
  if (status === 'completed' && (!summary || !hasOutput)) {
    throw ApplicationFailure.create({ type: 'InvalidMemberResult', nonRetryable: true, message: 'completed result requires summary and output' })
  }
  if ((status === 'blocked' || status === 'needs_input') && (hasOutput || typeof value['reason'] !== 'string' || !value['reason'].trim())) {
    throw ApplicationFailure.create({ type: 'InvalidMemberResult', nonRetryable: true, message: `${status} result requires reason and forbids output` })
  }
  if (status === 'cancelled' && hasOutput) {
    throw ApplicationFailure.create({ type: 'InvalidMemberResult', nonRetryable: true, message: 'cancelled result forbids output' })
  }
  const error = value['error'] && typeof value['error'] === 'object' ? value['error'] as Record<string, unknown> : undefined
  if (status === 'failed' && (!error || typeof error['kind'] !== 'string' || typeof error['code'] !== 'string' || typeof error['message'] !== 'string')) {
    throw ApplicationFailure.create({ type: 'InvalidMemberResult', nonRetryable: true, message: 'failed result requires error.kind/code/message' })
  }
  return {
    memberId: expected.memberId,
    stepKey: expected.stepKey,
    callId: expected.callId,
    attempt: expected.attempt,
    status,
    ...(summary ? { summary } : {}),
    ...(hasOutput ? { output: value['output'] } : {}),
    ...(typeof value['reason'] === 'string' ? { reason: value['reason'] } : {}),
    ...(error ? {
      errorKind: String(error['kind']),
      errorCode: String(error['code']),
      errorMessage: String(error['message']),
    } : {}),
    ...(typeof value['repair_count'] === 'number' ? { repairCount: value['repair_count'] } : {}),
    ...(Array.isArray(value['artifacts']) ? { artifacts: value['artifacts'] } : {}),
  }
}

function classifyGatewayError(status: number, body: string): Error {
  if (status === 409 || status === 429 || status >= 500) {
    return new Error(`work agent gateway transient error ${status}: ${body.slice(0, 300)}`)
  }
  return ApplicationFailure.create({
    type: 'HardError',
    nonRetryable: true,
    message: `work agent gateway rejected request ${status}: ${body.slice(0, 300)}`,
  })
}

async function postJson(path: string, body: unknown): Promise<unknown> {
  const base = gatewayUrl()
  if (!base) throw ApplicationFailure.create({ type: 'GatewayNotConfigured', nonRetryable: true, message: 'WORK_AGENT_GATEWAY_URL is not configured' })
  const response = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(process.env.WORK_AGENT_GATEWAY_TOKEN ? { authorization: `Bearer ${process.env.WORK_AGENT_GATEWAY_TOKEN}` } : {}) },
    body: JSON.stringify(body),
  })
  const text = await response.text()
  if (!response.ok) throw classifyGatewayError(response.status, text)
  try {
    return text ? JSON.parse(text) : {}
  } catch {
    throw ApplicationFailure.create({ type: 'HardError', nonRetryable: true, message: 'work agent gateway returned non-JSON response' })
  }
}

function localStubResult(input: InvokeMemberInput): MemberActivityResult {
  return {
    memberId: input.memberId,
    stepKey: input.stepKey,
    callId: input.callId,
    attempt: input.attempt,
    status: 'completed',
    summary: `local-stub:${input.memberId}`,
    output: { stub: true, member_id: input.memberId, step_key: input.stepKey, run_id: input.runId },
  }
}

/**
 * Temporal Activity: query-before-invoke against the Work Agent gateway.
 * - terminal existing call: reuse committed result, never invoke again
 * - accepted/running existing call: poll until terminal, never invoke a duplicate
 * - unknown call state: stop (non-retryable) for reconciliation
 * - absent: invoke with the stable call_id from Workflow history
 * The local stub is deliberately opt-in via TEMPORAL_ALLOW_LOCAL_STUB=1.
 */
export async function invokeMemberActivity(input: InvokeMemberInput): Promise<MemberActivityResult> {
  if (!input.tenant || !input.runId || !input.callId || !input.memberId) {
    throw ApplicationFailure.create({ type: 'InvalidInput', nonRetryable: true, message: 'tenant/runId/callId/memberId are required' })
  }
  if (!gatewayUrl()) {
    if (process.env.TEMPORAL_ALLOW_LOCAL_STUB === '1') return localStubResult(input)
    throw ApplicationFailure.create({ type: 'GatewayNotConfigured', nonRetryable: true, message: 'WORK_AGENT_GATEWAY_URL is required (or TEMPORAL_ALLOW_LOCAL_STUB=1 for local test only)' })
  }
  const deadline = Date.now() + timeoutMs()
  for (;;) {
    const query = await postJson('/v1/calls/query', { tenant: input.tenant, run_id: input.runId, call_id: input.callId }) as WorkAgentQueryResponse
    if (query.found && query.status === 'terminal') {
      return validateMemberResult(query.result, input)
    }
    if (query.status === 'unknown' || (!query.found && query.status !== 'absent')) {
      throw ApplicationFailure.create({ type: 'CallUnknown', nonRetryable: true, message: `call ${input.callId} state is unknown; refuses to invoke duplicate` })
    }
    if (!query.found || query.status === 'absent') break
    if (Date.now() >= deadline) throw new Error(`timed out waiting for attached call ${input.callId}`)
    Context.current().heartbeat({ callId: input.callId, phase: 'attach-wait' })
    await Context.current().sleep(1000)
  }
  const created = await postJson('/v1/calls/invoke', {
    tenant: input.tenant,
    run_id: input.runId,
    call_id: input.callId,
    member_id: input.memberId,
    step_key: input.stepKey,
    role: input.role,
    attempt: input.attempt,
    generation: input.generation,
    prompt: input.prompt,
    input: input.input,
    meta: input.meta,
  })
  Context.current().heartbeat({ callId: input.callId, phase: 'invoked' })
  if (created && typeof created === 'object' && (created as Record<string, unknown>)['status'] !== undefined) {
    return validateMemberResult(created, input)
  }
  if (created && typeof created === 'object' && typeof (created as Record<string, unknown>)['result'] === 'object') {
    return validateMemberResult((created as Record<string, unknown>)['result'], input)
  }
  throw ApplicationFailure.create({ type: 'InvalidMemberResult', nonRetryable: true, message: 'gateway invoke response did not contain a valid Result' })
}

export interface ReportEventInput {
  source: 'acp' | 'control'
  tenant?: string
  eventType: string
  eventId: string
  runId: string
  traceId?: string
  memberId?: string
  stepKey?: string
  callId?: string
  attempt?: number
  generation?: number
  gateId?: string
  payload?: Record<string, unknown>
}

/** Temporal Activity: deliver an execution fact to the configured execution backend. */
export async function reportEventActivity(input: ReportEventInput): Promise<{ receipt: Record<string, unknown> }> {
  const url = process.env.DSH_EXECUTION_EVENTS_URL
    || process.env.EXECUTION_EVENTS_URL
    || process.env.AD_DISPATCH_EXECUTION_EVENTS_URL
  if (!url) {
    if (process.env.TEMPORAL_ALLOW_LOCAL_STUB === '1') return { receipt: { local_stub: true } }
    throw ApplicationFailure.create({ type: 'GatewayNotConfigured', nonRetryable: true, message: 'DSH_EXECUTION_EVENTS_URL (or AD_DISPATCH_EXECUTION_EVENTS_URL) is not configured' })
  }
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  const token = process.env.DSH_EXECUTION_TOKEN
    || process.env.DSH_EXECUTION_BEARER_TOKEN
    || process.env.AD_DISPATCH_TOKEN
  if (token) {
    const tokenHeader = process.env.DSH_EXECUTION_TOKEN_HEADER || 'Authorization'
    headers[tokenHeader] = tokenHeader.toLowerCase() === 'authorization' ? `Bearer ${token}` : token
  }
  const tenantHeader = process.env.DSH_EXECUTION_TENANT_HEADER || 'x-ad-dispatch-tenant'
  if (input.tenant && tenantHeader.toLowerCase() !== 'none') headers[tenantHeader] = input.tenant
  const response = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      source: input.source,
      event: {
        protocol_version: '1.0',
        report_version: 2,
        event_id: input.eventId,
        event_type: input.eventType,
        occurred_at: new Date().toISOString(),
        run_id: input.runId,
        ...(input.traceId ? { trace_id: input.traceId } : {}),
        ...(input.memberId ? { member_id: input.memberId } : {}),
        ...(input.stepKey ? { step_key: input.stepKey } : {}),
        ...(input.callId ? { call_id: input.callId } : {}),
        ...(input.attempt ? { attempt: input.attempt } : {}),
        ...(input.generation ? { generation: input.generation } : {}),
        ...(input.gateId ? { gate_id: input.gateId } : {}),
        payload: input.payload ?? {},
      },
    }),
  })
  const text = await response.text()
  let json: Record<string, unknown> | undefined
  try { json = text ? JSON.parse(text) as Record<string, unknown> : {} } catch { json = undefined }
  if (!response.ok || !json || json['code'] !== 0 || typeof json['data'] !== 'object' || json['data'] === null) {
    if (response.status === 429 || response.status >= 500) throw new Error(`execution event delivery transient error ${response.status}: ${text.slice(0, 200)}`)
    throw ApplicationFailure.create({ type: 'HardError', nonRetryable: true, message: `execution event rejected ${response.status}: ${text.slice(0, 300)}` })
  }
  const receipt = json['data'] as Record<string, unknown>
  if (receipt['run_id'] !== input.runId || receipt['event_id'] !== input.eventId || typeof receipt['duplicate'] !== 'boolean' || typeof receipt['seq'] !== 'number' || !['applied', 'pending', 'history'].includes(String(receipt['disposition']))) {
    throw ApplicationFailure.create({ type: 'HardError', nonRetryable: true, message: 'execution backend returned invalid V3 receipt' })
  }
  return { receipt }
}
