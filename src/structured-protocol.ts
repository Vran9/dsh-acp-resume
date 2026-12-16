/**
 * Structured Task/Result protocol helpers (managed agent v1).
 * Mirrors the Go/TypeScript shared schema fixture contract for the fields the
 * orchestration layer validates: correlation, status-specific payload rules
 * and stable error paths. Worker-side output-schema validation remains the
 * responsibility of the work agent.
 */
export const STRUCTURED_PROTOCOL_VERSION = '1.0'
export const MANAGED_AGENT_CAPABILITY = 'managed_agent_v1'
export const STRUCTURED_RESULT_CAPABILITY = 'structured_result_v1'

export interface StructuredFieldError {
  readonly path: string
  readonly keyword: string
  readonly expected?: string
  readonly actual_type?: string
  readonly message: string
}

export interface StructuredTaskMeta {
  readonly protocol_version: string
  readonly run_id: string
  readonly call_id: string
  readonly attempt: number
  readonly agent_id: string
  readonly agent_version: number
  readonly job_id: string
  readonly job_revision: number
  readonly capability_id: string
  readonly schema_version: number
  readonly input: Record<string, unknown>
}

export interface StructuredAgentResult {
  readonly protocol_version: string
  readonly run_id: string
  readonly call_id: string
  readonly attempt: number
  readonly status: 'completed' | 'blocked' | 'needs_input' | 'failed' | 'cancelled'
  readonly summary: string
  readonly output: Record<string, unknown> | null
  readonly artifacts: readonly unknown[]
  readonly error: { readonly kind: string; readonly code: string; readonly message: string; readonly fields?: readonly StructuredFieldError[] } | null
  readonly reason?: string
  readonly repair_count?: number
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Extract the structured result from a final ACP response `_meta`. */
export function extractStructuredResult(meta: unknown): StructuredAgentResult | undefined {
  if (!isObject(meta)) return undefined
  const envelope = meta[STRUCTURED_RESULT_CAPABILITY]
  if (!isObject(envelope)) return undefined
  const result = envelope['result']
  if (!isObject(result)) return undefined
  return result as unknown as StructuredAgentResult
}

/** Extract the structured task from a prompt request `_meta`. */
export function extractStructuredTask(meta: unknown): StructuredTaskMeta | undefined {
  if (!isObject(meta)) return undefined
  const envelope = meta[STRUCTURED_RESULT_CAPABILITY]
  if (!isObject(envelope)) return undefined
  const task = envelope['task']
  if (!isObject(task)) return undefined
  return task as unknown as StructuredTaskMeta
}

/** Validate job/resource fields common to managed packages. */
export function validateStructuredTask(task: unknown): StructuredFieldError[] {
  const errs: StructuredFieldError[] = []
  const add = (path: string, keyword: string, message: string): void => {
    errs.push({ path, keyword, actual_type: 'invalid', message })
  }
  if (!isObject(task)) {
    add('$', 'type', 'structured task metadata must be an object')
    return errs
  }
  if (task['protocol_version'] !== STRUCTURED_PROTOCOL_VERSION) add('$.protocol_version', 'const', `protocol_version must be ${STRUCTURED_PROTOCOL_VERSION}`)
  if (typeof task['run_id'] !== 'string' || !task['run_id'].trim()) add('$.run_id', 'required', 'run_id is required')
  if (typeof task['call_id'] !== 'string' || !task['call_id'].trim()) add('$.call_id', 'required', 'call_id is required')
  if (!(typeof task['attempt'] === 'number' && Number.isInteger(task['attempt']) && task['attempt'] >= 1)) add('$.attempt', 'minimum', 'attempt must be >= 1')
  if (typeof task['agent_id'] !== 'string' || !task['agent_id'].trim()) add('$.agent_id', 'required', 'agent_id is required')
  if (!(typeof task['agent_version'] === 'number' && task['agent_version'] >= 1)) add('$.agent_version', 'minimum', 'agent_version must be >= 1')
  if (!(typeof task['job_revision'] === 'number' && task['job_revision'] >= 1)) add('$.job_revision', 'minimum', 'job_revision must be >= 1')
  if (!isObject(task['input'])) add('$.input', 'type', 'input must be an object')
  return errs
}

/**
 * Validate status-specific result rules and correlation against the task
 * carried by the same final response. Never accepts a non-success payload as
 * consumable output.
 */
export function validateStructuredResult(result: unknown, expectedTask?: StructuredTaskMeta): StructuredFieldError[] {
  const errs: StructuredFieldError[] = []
  const add = (path: string, keyword: string, message: string): void => {
    errs.push({ path, keyword, actual_type: 'invalid', message })
  }
  if (!isObject(result)) {
    add('$', 'type', 'structured result must be an object')
    return errs
  }
  if (result['protocol_version'] !== STRUCTURED_PROTOCOL_VERSION) add('$.protocol_version', 'const', 'protocol_version mismatch')
  if (expectedTask !== undefined) {
    if (result['run_id'] !== expectedTask.run_id || result['call_id'] !== expectedTask.call_id || result['attempt'] !== expectedTask.attempt) {
      add('$.correlation', 'const', 'run_id/call_id/attempt must match the task')
    }
  } else {
    if (typeof result['run_id'] !== 'string' || !result['run_id'].trim()) add('$.run_id', 'required', 'run_id is required')
    if (typeof result['call_id'] !== 'string' || !result['call_id'].trim()) add('$.call_id', 'required', 'call_id is required')
    if (typeof result['attempt'] !== 'number' || result['attempt'] < 1) add('$.attempt', 'minimum', 'attempt must be >= 1')
  }
  const hasOutput = result['output'] !== null && result['output'] !== undefined
  switch (result['status']) {
    case 'completed':
      if (typeof result['summary'] !== 'string' || !result['summary'].trim()) add('$.summary', 'minLength', 'completed result requires a non-empty summary')
      if (result['error'] !== null && result['error'] !== undefined) add('$.error', 'const', 'completed result must not carry error')
      if (!isObject(result['output'])) add('$.output', 'type', 'completed result requires output object')
      break
    case 'blocked':
    case 'needs_input':
      if (typeof result['reason'] !== 'string' || !result['reason'].trim()) add('$.reason', 'required', `${String(result['status'])} requires reason`)
      if (hasOutput) add('$.output', 'const', 'non-success result must not carry consumable output')
      break
    case 'failed': {
      const error = result['error']
      if (!isObject(error) || typeof error['kind'] !== 'string' || !error['kind'].trim()
        || typeof error['code'] !== 'string' || !error['code'].trim()
        || typeof error['message'] !== 'string' || !error['message'].trim()) {
        add('$.error', 'required', 'failed result requires kind, code and message')
      }
      if (hasOutput) add('$.output', 'const', 'failed result must not carry consumable output')
      break
    }
    case 'cancelled':
      if (hasOutput) add('$.output', 'const', 'cancelled result must not carry consumable output')
      break
    default:
      add('$.status', 'enum', 'status must be completed, blocked, needs_input, failed or cancelled')
  }
  return errs
}

/** Build the prompt request `_meta` for a structured task. */
export function structuredPromptMeta(task: StructuredTaskMeta): Record<string, unknown> {
  return { [STRUCTURED_RESULT_CAPABILITY]: { task } }
}

/** Build the session/new `_meta` for a managed binding. */
export function managedSessionMeta(binding: Record<string, unknown>): Record<string, unknown> {
  return { [MANAGED_AGENT_CAPABILITY]: binding }
}
