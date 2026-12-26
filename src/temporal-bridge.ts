/**
 * V3 Temporal bridge for the ACP workflow tools.
 *
 * The DSH plugin stays a lightweight client: it derives the frozen platform
 * run identity from the AutoLoop context file (or explicit tool meta), starts
 * or attaches the stable Temporal Workflow, and signals control decisions.
 * The independent Worker owns deterministic execution; this module never
 * executes template steps itself.
 */
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Template } from './team-config.js'
import type { WorkflowResult } from './workflow-engine.js'

export interface TemporalManifestMember {
  member_id: string
  step_key: string
  role: string
  parallel_group?: string
  depends_on?: string[]
  prompt?: string
  optional?: boolean
  meta?: Record<string, unknown>
}

export interface TemporalWorkflowInput {
  capability?: string
  planHash?: string
  subject?: string
  tenant: string
  runId: string
  traceId?: string
  manifest: { members: TemporalManifestMember[] }
  reportToAd?: boolean
  input?: Record<string, unknown>
  context?: { artifacts?: unknown[]; decisions?: unknown[] }
  limits?: { maxRework?: number; maxTotalCalls?: number }
  preseeded_outputs?: Record<string, unknown>
  override_when_stages?: string[]
}

export interface TemporalBlockedInfo {
  memberId: string
  stepKey: string
  role: string
  reason: string
  resumeStatus: 'blocked' | 'needs_input' | 'failed'
}

export interface TemporalWorkflowStatus {
  runId: string
  traceId?: string
  status: 'running' | 'paused' | 'blocked' | 'completed' | 'failed' | 'cancelled'
  generation: number
  reworkCount?: number
  paused?: boolean
  cancelled?: boolean
  blocked?: TemporalBlockedInfo
  outcomes?: Record<string, { status?: string; summary?: string; output?: unknown; reason?: string; errorMessage?: string; callId?: string; memberId?: string; stepKey?: string; role?: string; attempt?: number }>
  invalidated?: string[]
  lastError?: string
  syncError?: string
}

export interface TemporalSubplanSignal {
  stages: unknown[]
  result: string
  subplan_hash: string
  manifest: { members: TemporalManifestMember[] }
}

export interface TemporalControlSignal {
  gateId?: string
  cardId?: string
  proof?: string
  decisionId: string
  action: 'pause' | 'resume' | 'cancel' | 'retry_now' | 'rerun' | 'request_rework'
  expectedGeneration: number
  targetMemberId?: string
  reason?: string
  answer?: string
  subplan?: TemporalSubplanSignal
  /** Opaque, gate-bound evidence records from the trusted execution backend. */
  artifacts?: unknown[]
}

export interface TemporalStartResult {
  workflowId: string
  temporalRunId: string
  existed: boolean
}

export interface TemporalClientLike {
  retryReport?(tenant:string, runId:string, eventId:string): Promise<void>
  start(input: TemporalWorkflowInput): Promise<TemporalStartResult>
  query(tenant: string, runId: string): Promise<TemporalWorkflowStatus>
  signal(tenant: string, runId: string, control: TemporalControlSignal): Promise<void>
}

export interface TemporalBridgeOptions {
  client?: TemporalClientLike
  env?: NodeJS.ProcessEnv
  pollIntervalMs?: number
  waitTimeoutMs?: number
  tenant?: string
  reportToAd?: boolean
  fetch?: typeof fetch
  /** Directory for the durable temporal run/template marker (defaults to DSH_TEMPORAL_STATE_DIR). */
  stateDir?: string
}

export interface TemporalRunMeta {
  tenant: string
  runId: string
  traceId?: string
  input: Record<string, unknown>
  artifacts?: unknown[]
  decisions?: unknown[]
  limits?: { maxRework?: number; maxTotalCalls?: number }
}

export interface TemporalWorkflowBridge {
  /** Whether this workflow invocation must run through Temporal instead of the local engine. */
  appliesTo(meta?: Readonly<Record<string, unknown>>, runId?: string): boolean | Promise<boolean>
  start(request: {
    template: Template
    meta?: Readonly<Record<string, unknown>>
    inputs?: readonly unknown[]
    roleMeta?: Readonly<Record<string, Readonly<Record<string, unknown>>>>
  }, signal?: AbortSignal): Promise<WorkflowResult>
  resume(args: {
    runId: string
    action?: string
    targetStep?: string
    text?: string
    choice?: string
    gateId?: string
    requestId?: string
    expectedGeneration?: number
  }, signal?: AbortSignal): Promise<WorkflowResult>
}

interface ResolvedContext {
  runId?: string
  traceId?: string
  engine?: string
  reportVersion?: number
  input?: Record<string, unknown>
  artifacts?: unknown[]
  decisions?: unknown[]
  limits?: { maxRework?: number; maxTotalCalls?: number }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function str(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function readContextFile(env: NodeJS.ProcessEnv, meta?: Readonly<Record<string, unknown>>): Record<string, unknown> | undefined {
  const path = metaString(meta, 'context_file', 'contextFile')
    || str(env['AGENT_AUTOLOOP_CONTEXT'])
    || str(env['DSH_ACP_CONTEXT_FILE'])
  if (!path) return undefined
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'))
    return isRecord(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

export function resolveTemporalContext(env: NodeJS.ProcessEnv = process.env, meta?: Readonly<Record<string, unknown>>): ResolvedContext {
  const context = readContextFile(env, meta)
  if (!context) return {}
  const scope = isRecord(context['workflow_context']) ? context['workflow_context'] : undefined
  const command = isRecord(context['v2_command']) ? context['v2_command'] : undefined
  const exec = isRecord(context['execution_context']) ? context['execution_context'] : undefined
  const snapshot = scope && isRecord(scope['snapshot']) ? scope['snapshot'] : undefined
  const inputRaw = snapshot?.['input'] ?? exec?.['input'] ?? command?.['input']
  const artifactsRaw = snapshot?.['artifacts'] ?? exec?.['artifacts']
  const decisionsRaw = exec?.['decisions']
  const limitsRaw = snapshot?.['limits'] ?? exec?.['limits']
  const runId = str(scope?.['run_id']) || str(exec?.['run_id']) || str(command?.['run_id']) || undefined
  const engine = str(scope?.['engine']) || str(exec?.['engine']) || str(command?.['engine']) || undefined
  const reportVersionRaw = scope?.['report_version'] ?? exec?.['report_version'] ?? command?.['report_version']
  const reportVersion = typeof reportVersionRaw === 'number' ? reportVersionRaw : undefined
  const limits = isRecord(limitsRaw)
    ? {
        ...(typeof limitsRaw['max_rework'] === 'number' ? { maxRework: limitsRaw['max_rework'] } : {}),
        ...(typeof limitsRaw['maxTotalCalls'] === 'number' ? { maxTotalCalls: limitsRaw['maxTotalCalls'] } : {}),
        ...(typeof limitsRaw['max_total_calls'] === 'number' ? { maxTotalCalls: limitsRaw['max_total_calls'] } : {}),
      }
    : undefined
  return {
    ...(runId ? { runId } : {}),
    ...(str(scope?.['trace_id']) || str(command?.['trace_id']) ? { traceId: str(scope?.['trace_id']) || str(command?.['trace_id']) } : {}),
    ...(engine ? { engine } : {}),
    ...(reportVersion !== undefined ? { reportVersion } : {}),
    ...(isRecord(inputRaw) ? { input: inputRaw } : {}),
    ...(Array.isArray(artifactsRaw) ? { artifacts: artifactsRaw } : {}),
    ...(Array.isArray(decisionsRaw) ? { decisions: decisionsRaw } : {}),
    ...(limits && Object.keys(limits).length > 0 ? { limits } : {}),
  }
}

export function stableTemporalWorkflowId(tenant: string, runId: string): string {
  const raw = `${tenant.length}:${tenant}|${runId.length}:${runId}`
  return `wf_${createHash('sha256').update(raw, 'utf8').digest('hex').slice(0, 40)}`
}

function metaString(meta: Readonly<Record<string, unknown>> | undefined, ...keys: string[]): string {
  if (!meta) return ''
  for (const key of keys) {
    const value = str(meta[key])
    if (value) return value
  }
  return ''
}

function configuredTenant(env: NodeJS.ProcessEnv): string {
  return str(env['DSH_EXECUTION_TENANT'])
    || str(env['DSH_TEMPORAL_TENANT'])
    || str(env['TEMPORAL_NAMESPACE'])
    || 'default'
}

function executionEngineForced(env: NodeJS.ProcessEnv): boolean {
  const engine = str(env['DSH_EXECUTION_ENGINE']) || str(env['DSH_ACP_EXECUTION_ENGINE'])
  return engine === 'temporal' || str(env['DSH_ACP_TEMPORAL_ENABLED']) === '1'
}

export function resolveTemporalRunMeta(
  meta: Readonly<Record<string, unknown>> | undefined,
  env: NodeJS.ProcessEnv = process.env,
  tenantDefault = 'default',
): TemporalRunMeta | undefined {
  const context = resolveTemporalContext(env, meta)
  const engine = metaString(meta, 'engine') || context.engine || ''
  const forced = executionEngineForced(env)
  if (!forced && engine !== 'temporal') return undefined
  const runId = metaString(meta, 'control_run_id', 'controlRunId', 'run_id', 'runId')
    || context.runId
    || metaString(meta, 'workflow_id', 'workflowId')
  if (!runId) throw new Error('temporal workflow requires a platform run_id in the frozen context or meta')
  const tenant = metaString(meta, 'tenant') || configuredTenant(env) || tenantDefault
  const traceId = metaString(meta, 'trace_id', 'traceId') || context.traceId
  return {
    tenant,
    runId,
    ...(traceId ? { traceId } : {}),
    input: context.input ?? {},
    ...(context.artifacts ? { artifacts: context.artifacts } : {}),
    ...(context.decisions ? { decisions: context.decisions } : {}),
    ...(context.limits ? { limits: context.limits } : {}),
  }
}

/** Compile a parsed workspace template into the frozen member/dependency manifest. */
export function compileTemporalManifest(
  template: Template,
  roleMeta: Readonly<Record<string, Readonly<Record<string, unknown>>>> = {},
): { members: TemporalManifestMember[] } {
  const members: TemporalManifestMember[] = []
  const prior: string[] = []
  const pushMember = (member: TemporalManifestMember): void => {
    if (members.some(existing => existing.member_id === member.member_id)) {
      throw new Error(`duplicate member_id ${member.member_id} in template ${template.name}`)
    }
    members.push(member)
  }
  for (const step of template.steps) {
    if ('parallel' in step) {
      const groupKeys: string[] = []
      for (const ref of step.parallel) {
        const meta = {
          ...(roleMeta[ref.role] ?? {}),
          ...(step.meta ?? {}),
          ...(ref.meta ?? {}),
        }
        const stepKey = metaString(meta, 'step_key', 'stepKey') || step.id
        const memberId = metaString(meta, 'member_id', 'memberId') || `${step.id}:${ref.role}`
        const explicitDeps = Array.isArray(meta['depends_on'])
          ? meta['depends_on'].map(value => String(value)).filter(Boolean)
          : Array.isArray(meta['dependsOn'])
            ? meta['dependsOn'].map(value => String(value)).filter(Boolean)
            : []
        pushMember({
          member_id: memberId,
          step_key: stepKey,
          role: ref.role,
          parallel_group: step.id,
          depends_on: [...new Set(explicitDeps.length > 0 ? explicitDeps : prior)],
          ...(ref.prompt ?? step.prompt ? { prompt: ref.prompt ?? step.prompt } : {}),
          ...(meta['optional'] === true || meta['selection'] === 'optional' ? { optional: true } : {}),
          meta,
        })
        groupKeys.push(memberId)
      }
      for (const key of groupKeys) if (!prior.includes(key)) prior.push(key)
      continue
    }
    if (step.merge.mode === 'return_to_model') continue
    const meta = {
      ...(roleMeta[step.merge.role] ?? {}),
      ...(step.meta ?? {}),
    }
    const stepKey = metaString(meta, 'step_key', 'stepKey') || step.id
    const memberId = metaString(meta, 'member_id', 'memberId') || step.id
    const explicitDeps = Array.isArray(meta['depends_on'])
      ? meta['depends_on'].map(value => String(value)).filter(Boolean)
      : Array.isArray(meta['dependsOn'])
        ? meta['dependsOn'].map(value => String(value)).filter(Boolean)
        : []
    pushMember({
      member_id: memberId,
      step_key: stepKey,
      role: step.merge.role,
      depends_on: [...new Set(explicitDeps.length > 0 ? explicitDeps : prior)],
      ...(step.merge.prompt ? { prompt: step.merge.prompt } : {}),
      ...(meta['optional'] === true || meta['selection'] === 'optional' ? { optional: true } : {}),
      meta,
    })
    if (!prior.includes(memberId)) prior.push(memberId)
  }
  return { members }
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('temporal workflow wait aborted'))
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', abort)
      resolve()
    }, ms)
    const abort = (): void => {
      clearTimeout(timer)
      reject(new Error('temporal workflow wait aborted'))
    }
    signal?.addEventListener('abort', abort, { once: true })
  })
}

function toWorkflowResult(templateName: string, status: TemporalWorkflowStatus): WorkflowResult {
  const outcomes = Object.entries(status.outcomes ?? {})
  const steps = outcomes.map(([memberId, outcome]) => {
    const text = typeof outcome.summary === 'string' && outcome.summary
      ? outcome.summary
      : isRecord(outcome.output) && typeof outcome.output['text'] === 'string'
        ? outcome.output['text']
        : outcome.reason ?? outcome.status ?? ''
    return { id: memberId, result: text }
  })
  const mapped: WorkflowResult['status'] = status.status === 'cancelled'
    ? 'aborted'
    : status.status === 'paused' || status.status === 'running'
      ? 'suspended'
      : status.status
  return {
    template: templateName,
    status: mapped,
    runId: status.runId,
    steps,
    ...(status.lastError ? { error: status.lastError } : {}),
    ...(status.status === 'blocked' && status.blocked
      ? {
          blocked: {
            stepId: status.blocked.stepKey,
            role: status.blocked.role,
            reason: status.blocked.reason,
          },
        }
      : {}),
  }
}

interface ExecutionContextSnapshot {
  input?: Record<string, unknown>
  artifacts?: unknown[]
  limits?: { maxRework?: number; maxTotalCalls?: number }
  traceId?: string
  engine?: string
  reportVersion?: number
}

export function executionBackendOrigin(env: NodeJS.ProcessEnv): string | undefined {
  for (const key of ['DSH_EXECUTION_BASE_URL', 'DSH_EXECUTION_BACKEND_URL', 'EXECUTION_BACKEND_URL', 'AD_DISPATCH_BASE_URL']) {
    const direct = str(env[key])
    if (!direct) continue
    try { return new URL(direct).origin } catch { /* ignore */ }
  }
  for (const key of ['DSH_EXECUTION_EVENTS_URL', 'AD_DISPATCH_URL', 'AD_DISPATCH_BIND_URL']) {
    const value = str(env[key])
    if (!value) continue
    try { return new URL(value).origin } catch { /* ignore */ }
  }
  return undefined
}

export function executionContextUrl(env: NodeJS.ProcessEnv, meta: TemporalRunMeta): string | undefined {
  const template = str(env['DSH_EXECUTION_CONTEXT_URL_TEMPLATE'])
    || str(env['DSH_EXECUTION_CONTEXT_URL'])
    || str(env['DSH_EXECUTION_CONTEXT_PATH_TEMPLATE'])
    || '/api/v1/ad-dispatch/execution/runs/{run_id}/context'
  const encodedRun = encodeURIComponent(meta.runId)
  const encodedTenant = encodeURIComponent(meta.tenant)
  const rendered = template.replaceAll('{run_id}', encodedRun).replaceAll('{tenant}', encodedTenant)
  if (/^https?:\/\//i.test(rendered)) return rendered
  const origin = executionBackendOrigin(env)
  if (!origin) return undefined
  return `${origin}${rendered.startsWith('/') ? '' : '/'}${rendered}`
}

export function executionBackendHeaders(env: NodeJS.ProcessEnv, tenant: string): Record<string, string> {
  const headers: Record<string, string> = { accept: 'application/json' }
  const token = str(env['DSH_EXECUTION_TOKEN'])
    || str(env['DSH_EXECUTION_BEARER_TOKEN'])
    || str(env['AD_DISPATCH_TOKEN'])
    || str(env['AD_DISPATCH_SERVICE_TOKEN'])
  if (token) {
    const tokenHeader = str(env['DSH_EXECUTION_TOKEN_HEADER']) || 'Authorization'
    headers[tokenHeader] = tokenHeader.toLowerCase() === 'authorization' ? `Bearer ${token}` : token
  }
  const tenantHeader = str(env['DSH_EXECUTION_TENANT_HEADER']) || 'x-ad-dispatch-tenant'
  if (tenant && tenantHeader.toLowerCase() !== 'none') headers[tenantHeader] = tenant
  const subject = str(env['DSH_EXECUTION_SUBJECT'])
  if (subject) {
    const subjectHeader = str(env['DSH_EXECUTION_SUBJECT_HEADER']) || 'X-AD-Dispatch-Subject'
    headers[subjectHeader] = subject
  }
  return headers
}

async function fetchAdExecutionContext(
  meta: TemporalRunMeta,
  env: NodeJS.ProcessEnv,
  fetchImpl: typeof fetch,
): Promise<ExecutionContextSnapshot | undefined> {
  const url = executionContextUrl(env, meta)
  if (!url) return undefined
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 8000)
  try {
    const response = await fetchImpl(url, {
      method: 'GET',
      headers: executionBackendHeaders(env, meta.tenant),
      signal: controller.signal,
    })
    if (!response.ok) return undefined
    const body = await response.json() as any
    const data = isRecord(body) && body.code === 0
      ? body.data
      : isRecord(body) && (body.input !== undefined || body.run_id !== undefined || body.engine !== undefined || body.report_version !== undefined)
        ? body
        : isRecord(body) && isRecord(body.data) ? body.data : undefined
    if (!isRecord(data)) return undefined
    if (data.orchestration) throw new Error('execution backend returned run_id reserved for acp_plan')
    const limitsRaw = isRecord(data.limits) ? data.limits : undefined
    if (str(data.run_id) && str(data.run_id) !== meta.runId) {
      throw new Error(`execution backend returned run_id ${str(data.run_id)} for requested run ${meta.runId}`)
    }
    return {
      ...(isRecord(data.input) ? { input: data.input } : {}),
      ...(Array.isArray(data.artifacts) ? { artifacts: data.artifacts } : {}),
      ...(limitsRaw
        ? {
            limits: {
              ...(typeof limitsRaw['max_rework'] === 'number' ? { maxRework: limitsRaw['max_rework'] } : {}),
              ...(typeof limitsRaw['maxRework'] === 'number' ? { maxRework: limitsRaw['maxRework'] } : {}),
              ...(typeof limitsRaw['max_total_calls'] === 'number' ? { maxTotalCalls: limitsRaw['max_total_calls'] } : {}),
              ...(typeof limitsRaw['maxTotalCalls'] === 'number' ? { maxTotalCalls: limitsRaw['maxTotalCalls'] } : {}),
            },
          }
        : {}),
      ...(str(data.trace_id) || str(data.traceId) ? { traceId: str(data.trace_id) || str(data.traceId) } : {}),
      ...(str(data.engine) ? { engine: str(data.engine) } : {}),
      ...(typeof data.report_version === 'number' ? { reportVersion: data.report_version } : typeof data.reportVersion === 'number' ? { reportVersion: data.reportVersion } : {}),
    }
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('execution backend returned run_id')) throw error
    return undefined
  } finally {
    clearTimeout(timer)
  }
}

/** Default Temporal SDK client, loaded lazily so the plugin has no eager native dependency. */

export function executionRolesUrl(env: NodeJS.ProcessEnv): string | undefined {
  const configured = str(env['DSH_EXECUTION_ROLES_URL']) || str(env['DSH_ROLES_URL'])
  if (configured) return configured
  const path = str(env['DSH_EXECUTION_ROLES_PATH']) || '/api/v1/ad-dispatch/execution/roles'
  if (/^https?:\/\//i.test(path)) return path
  const origin = executionBackendOrigin(env)
  if (!origin) return undefined
  return `${origin}${path.startsWith('/') ? '' : '/'}${path}`
}

export function executionChatRegisterUrl(env: NodeJS.ProcessEnv): string | undefined {
  const configured = str(env['DSH_CHAT_REGISTER_URL'])
  if (configured) return configured
  const origin = executionBackendOrigin(env)
  return origin ? `${origin}/api/v1/ad-dispatch/execution/chat-plans` : undefined
}

function executionAdUrl(env: NodeJS.ProcessEnv, keys: string[], path: string): string | undefined {
  for (const key of keys) {
    const configured = str(env[key])
    if (configured) return configured
  }
  const origin = executionBackendOrigin(env)
  return origin ? `${origin}${path}` : undefined
}

export function executionChatContextUrl(env: NodeJS.ProcessEnv): string | undefined {
  return executionAdUrl(env, ['DSH_EXECUTION_CHAT_CONTEXT_URL'], '/api/v1/ad-dispatch/execution/chat-context')
}

export function executionAgentConnectionUrl(env: NodeJS.ProcessEnv): string | undefined {
  return executionAdUrl(env, ['DSH_EXECUTION_AGENT_CONNECTION_URL'], '/api/v1/ad-dispatch/execution/agent-connection')
}

export function executionWorkflowsUrl(env: NodeJS.ProcessEnv): string | undefined {
  return executionAdUrl(env, ['DSH_EXECUTION_WORKFLOWS_URL'], '/api/v1/ad-dispatch/execution/workflows')
}

export function executionChatWorkflowsUrl(env: NodeJS.ProcessEnv): string | undefined {
  return executionAdUrl(env, ['DSH_EXECUTION_CHAT_WORKFLOWS_URL', 'DSH_CHAT_WORKFLOW_REGISTER_URL'], '/api/v1/ad-dispatch/execution/chat-workflows')
}

export class SdkTemporalClient implements TemporalClientLike {
  private async withClient<T>(fn: (client: any, cfg: { tenant: string; taskQueue: string }) => Promise<T>, env: NodeJS.ProcessEnv): Promise<T> {
    const address = str(env['TEMPORAL_ADDRESS']) || '127.0.0.1:7233'
    const namespace = str(env['TEMPORAL_NAMESPACE']) || 'default'
    const taskQueue = str(env['TEMPORAL_TASK_QUEUE']) || 'orchestration-execution'
    const moduleName = '@temporalio/client'
    let sdk: any
    try {
      sdk = await import(moduleName)
    } catch (error) {
      throw new Error(`@temporalio/client is required for Temporal engine: ${error instanceof Error ? error.message : String(error)}`)
    }
    const connection = await sdk.Connection.connect({
      address,
      ...(str(env['TEMPORAL_TLS']) === '1' ? { tls: true } : {}),
    })
    try {
      const client = new sdk.Client({ connection, namespace })
      return await fn(client, { tenant: namespace, taskQueue })
    } finally {
      await connection.close()
    }
  }

  constructor(private readonly env: NodeJS.ProcessEnv = process.env) {}

  async start(input: TemporalWorkflowInput): Promise<TemporalStartResult> {
    const workflowId = stableTemporalWorkflowId(input.tenant, input.runId)
    return this.withClient(async (client, cfg) => {
      const handle = client.workflow.getHandle(workflowId)
      try {
        const description = await handle.describe()
        if ((description.memo?.planHash || input.planHash) && description.memo?.planHash !== input.planHash) throw new Error('workflow snapshot mismatch')
        const closed = /CANCEL|COMPLETE|FAIL|TERMINAT|TIMEOUT|CONTINUE/i.test(String(description.status ?? ''))
        if (closed) throw new Error('workflow already terminal')
        return { workflowId, temporalRunId: description.runId, existed: true }
      } catch (error) {
        if (error instanceof Error && error.message === 'workflow already terminal') throw error
        const name = error instanceof Error ? error.name : ''
        if (!name.includes('NotFound')) throw error
      }
      try {
        const started = await client.workflow.start('executionWorkflow', {
          workflowId,
          taskQueue: cfg.taskQueue,
          ...(input.planHash ? { workflowIdReusePolicy: 'REJECT_DUPLICATE', memo: { planHash: input.planHash } } : {}),
          args: [input],
        })
        return { workflowId, temporalRunId: started.firstExecutionRunId, existed: false }
      } catch (error) {
        const name = error instanceof Error ? error.name : ''
        if (!name.includes('AlreadyStarted') && !String(error).includes('already started')) throw error
        const description = await handle.describe()
        if ((description.memo?.planHash || input.planHash) && description.memo?.planHash !== input.planHash) throw new Error('workflow snapshot mismatch')
        const closed = /CANCEL|COMPLETE|FAIL|TERMINAT|TIMEOUT|CONTINUE/i.test(String(description.status ?? ''))
        if (closed) throw new Error('workflow already terminal')
        return { workflowId, temporalRunId: description.runId, existed: true }
      }
    }, this.env)
  }

  async query(tenantArg: string, runId: string): Promise<TemporalWorkflowStatus> {
    return this.withClient(async client => {
      const tenant = tenantArg || configuredTenant(this.env)
      const handle = client.workflow.getHandle(stableTemporalWorkflowId(tenant, runId))
      return await handle.query('status') as TemporalWorkflowStatus
    }, this.env)
  }

  async retryReport(tenant: string, runId: string, eventId: string): Promise<void> {
    await this.withClient(async client => {
      const handle = client.workflow.getHandle(stableTemporalWorkflowId(tenant, runId))
      await handle.signal('retry_report:' + eventId, true)
    }, this.env)
  }

  async signal(tenantArg: string, runId: string, control: TemporalControlSignal): Promise<void> {
    await this.withClient(async client => {
      const tenant = tenantArg || configuredTenant(this.env)
      const handle = client.workflow.getHandle(stableTemporalWorkflowId(tenant, runId))
      await handle.signal('control', control)
    }, this.env)
  }
}

/**
 * Bridge implementation used by the workflow tools. Tests inject a fake
 * TemporalClientLike; production lazily uses @temporalio/client.
 */
export function createTemporalBridge(options: TemporalBridgeOptions = {}): TemporalWorkflowBridge {
  const env = options.env ?? process.env
  const client = options.client ?? new SdkTemporalClient(env)
  const pollIntervalMs = Math.max(10, options.pollIntervalMs ?? (Number(env['DSH_TEMPORAL_POLL_MS'] ?? 200) || 200))
  const waitTimeoutMs = Math.max(1000, options.waitTimeoutMs ?? (Number(env['DSH_TEMPORAL_WAIT_MS'] ?? 30 * 60_000) || 30 * 60_000))
  const tenantDefault = options.tenant ?? configuredTenant(env)
  const stateDir = options.stateDir ?? str(env['DSH_TEMPORAL_STATE_DIR'])
  const markerPath = stateDir ? join(stateDir, 'temporal-runs.json') : undefined
  const lastTemplate = new Map<string, string>()
  if (markerPath) {
    try {
      const parsed = JSON.parse(readFileSync(markerPath, 'utf8')) as { runs?: Record<string, { template?: string }> }
      for (const [runId, entry] of Object.entries(parsed.runs ?? {})) {
        if (typeof entry?.template === 'string') lastTemplate.set(runId, entry.template)
      }
    } catch { /* no marker yet */ }
  }
  const rememberRun = (runId: string, templateName: string): void => {
    lastTemplate.set(runId, templateName)
    if (!markerPath) return
    try {
      mkdirSync(stateDir!, { recursive: true })
      const runs: Record<string, { template?: string }> = {}
      for (const [id, template] of [...lastTemplate.entries()].slice(-500)) runs[id] = { template }
      const tmp = `${markerPath}.${process.pid}.tmp`
      writeFileSync(tmp, JSON.stringify({ version: 1, runs }, null, 2), { mode: 0o600 })
      renameSync(tmp, markerPath)
    } catch { /* marker persistence is diagnostic; memory map still works */ }
  }

  const waitBoundary = async (meta: { tenant: string; runId: string }, templateName: string, signal?: AbortSignal): Promise<WorkflowResult> => {
    const deadline = Date.now() + waitTimeoutMs
    for (;;) {
      if (signal?.aborted) throw new Error('temporal workflow wait aborted')
      const status = await client.query(meta.tenant, meta.runId)
      if (status.status !== 'running' && status.status !== 'paused') {
        return toWorkflowResult(templateName, status)
      }
      if (Date.now() >= deadline) {
        throw new Error(`temporal workflow ${meta.runId} did not reach a boundary before timeout`)
      }
      await delay(pollIntervalMs, signal)
    }
  }

  const fetchImpl = options.fetch ?? fetch
  const candidateRunId = (meta: Readonly<Record<string, unknown>> | undefined, runId?: string): string | undefined =>
    metaString(meta, 'control_run_id', 'controlRunId', 'run_id', 'runId', 'workflow_id', 'workflowId')
    || runId
    || resolveTemporalContext(env, meta).runId

  const resolveMetaWithAdFallback = async (metaInput: Readonly<Record<string, unknown>> | undefined): Promise<TemporalRunMeta | undefined> => {
    let meta: TemporalRunMeta | undefined
    try {
      meta = resolveTemporalRunMeta(metaInput, env, tenantDefault)
    } catch {
      meta = undefined
    }
    if (meta) return meta
    if (metaString(metaInput, 'engine') === 'legacy') return undefined
    const runId = candidateRunId(metaInput)
    if (!runId) return undefined
    const tenant = metaString(metaInput, 'tenant') || tenantDefault
    const fetched = await fetchAdExecutionContext({ tenant, runId, input: {} }, env, fetchImpl)
    if (fetched?.engine !== 'temporal') return undefined
    return {
      tenant, runId,
      ...(metaString(metaInput, 'trace_id', 'traceId') || fetched.traceId ? { traceId: metaString(metaInput, 'trace_id', 'traceId') || fetched.traceId } : {}),
      input: fetched.input ?? {},
      ...(fetched.artifacts ? { artifacts: fetched.artifacts } : {}),
      ...(fetched.limits ? { limits: fetched.limits } : {}),
    }
  }

  return {
    async appliesTo(meta, runId) {
      if (runId && lastTemplate.has(runId)) return true
      try {
        if (resolveTemporalRunMeta(meta, env, tenantDefault) !== undefined) return true
      } catch {
        // An explicit temporal engine with missing run_id must be rejected by
        // start(), not silently downgraded to the legacy engine here.
        const context = resolveTemporalContext(env, meta)
        const engine = metaString(meta, 'engine') || context.engine || ''
        if (engine === 'temporal' || executionEngineForced(env)) return true
      }
      if (metaString(meta, 'engine') === 'legacy') return false
      if (executionEngineForced(env)) return true
      const candidate = candidateRunId(meta, runId)
      if (!candidate) return false
      const fetched = await fetchAdExecutionContext({ tenant: metaString(meta, 'tenant') || tenantDefault, runId: candidate, input: {} }, env, fetchImpl)
      return fetched?.engine === 'temporal'
    },
    async start(request, signal) {
      const meta = await resolveMetaWithAdFallback(request.meta)
      if (!meta) throw new Error('temporal bridge requested but engine is not temporal')
      const manifest = compileTemporalManifest(request.template, request.roleMeta)
      const acpInputs = Array.isArray(request.inputs) ? request.inputs : undefined
      // The DSH plugin may run in a host process whose per-session context file
      // is not visible as an env var. Fall back to the frozen AD I06 context so
      // the Temporal Workflow receives the exact run snapshot, never rebuilt
      // from a mutable draft.
      const fetched = await fetchAdExecutionContext(meta, env, fetchImpl)
      if (fetched?.engine && fetched.engine !== 'temporal') {
        throw new Error(`AD run ${meta.runId} is frozen with engine=${fetched.engine}, refusing temporal execution`)
      }
      if (fetched?.reportVersion !== undefined && fetched.reportVersion !== 2) {
        throw new Error(`AD run ${meta.runId} has unsupported report_version=${fetched.reportVersion}`)
      }
      const mergedInput = {
        ...(fetched?.input ?? {}),
        ...meta.input,
        ...(acpInputs ? { acp_inputs: acpInputs } : {}),
      }
      const artifacts = meta.artifacts ?? fetched?.artifacts
      const limits = { ...(fetched?.limits ?? {}), ...(meta.limits ?? {}) }
      const input: TemporalWorkflowInput = {
        tenant: meta.tenant,
        runId: meta.runId,
        ...(meta.traceId ?? fetched?.traceId ? { traceId: meta.traceId ?? fetched?.traceId } : {}),
        manifest,
        reportToAd: options.reportToAd ?? env['DSH_TEMPORAL_REPORT_TO_AD'] !== '0',
        input: mergedInput,
        ...(artifacts || meta.decisions ? { context: { ...(artifacts ? { artifacts } : {}), ...(meta.decisions ? { decisions: meta.decisions } : {}) } } : {}),
        ...(Object.keys(limits).length > 0 ? { limits } : {}),
      }
      rememberRun(meta.runId, request.template.name)
      await client.start(input)
      return waitBoundary(meta, request.template.name, signal)
    },
    async resume(args, signal) {
      const context = resolveTemporalContext(env)
      if (!context.engine && !lastTemplate.has(args.runId) && !executionEngineForced(env)) {
        const fetched = await fetchAdExecutionContext({ tenant: tenantDefault, runId: args.runId, input: {} }, env, fetchImpl)
        if (fetched?.engine !== 'temporal') throw new Error(`temporal resume requested for non-temporal run ${args.runId}`)
      }
      const forced = executionEngineForced(env)
      if (!forced && context.engine !== 'temporal' && !lastTemplate.has(args.runId)) {
        throw new Error(`temporal resume requested for non-temporal run ${args.runId}`)
      }
      const tenant = tenantDefault
      const current = await client.query(tenant, args.runId)
      if (current.status === 'completed' || current.status === 'failed' || current.status === 'cancelled') {
        return toWorkflowResult(lastTemplate.get(args.runId) ?? 'temporal', current)
      }
      const action = (args.action ?? 'approve').toLowerCase()
      const text = args.text?.trim() || args.choice?.trim() || undefined
      let controlAction: TemporalControlSignal['action']
      let targetMemberId: string | undefined
      let answer: string | undefined
      if (action === 'approve' || action === 'resume' || action === 'select') {
        controlAction = 'resume'
        targetMemberId = args.targetStep?.trim() || current.blocked?.memberId
        answer = text
      } else if (action === 'reject' || action === 'cancel' || action === 'abort') {
        controlAction = 'cancel'
      } else if (action === 'rework' || action === 'request_rework') {
        controlAction = 'request_rework'
        targetMemberId = args.targetStep?.trim()
        if (!targetMemberId) throw new Error('temporal rework requires targetStep/targetMemberId')
      } else if (action === 'rerun' || action === 'retry' || action === 'retry_now') {
        targetMemberId = args.targetStep?.trim() || undefined
        controlAction = targetMemberId ? 'rerun' : 'retry_now'
      } else if (action === 'pause') {
        controlAction = 'pause'
      } else {
        throw new Error(`unsupported temporal control action ${action}`)
      }
      const generation = typeof args.expectedGeneration === 'number' && Number.isInteger(args.expectedGeneration)
        ? args.expectedGeneration
        : current.generation
      const control: TemporalControlSignal = {
        decisionId: args.requestId?.trim() || `dsh:${args.runId}:${randomUUID()}`,
        action: controlAction,
        expectedGeneration: generation,
        ...(targetMemberId ? { targetMemberId } : {}),
        ...(text ? { reason: text, answer: text } : {}),
        ...(answer ? { answer } : {}),
      }
      await client.signal(tenant, args.runId, control)
      return waitBoundary({ tenant, runId: args.runId }, lastTemplate.get(args.runId) ?? 'temporal', signal)
    },
  }
}
