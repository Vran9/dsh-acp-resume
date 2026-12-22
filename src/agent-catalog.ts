/**
 * AD-backed agent catalog and trusted connection discovery for the unified
 * agent tools. The model only ever sees the safe catalog projection; endpoint
 * URLs and runtime metadata stay inside the plugin and are never echoed by
 * tools.
 */
import {
  executionAgentConnectionUrl,
  executionBackendHeaders,
  executionChatContextUrl,
  executionChatWorkflowsUrl,
  executionRolesUrl,
  executionWorkflowsUrl,
} from './temporal-bridge.js'

export interface AgentCatalogJob {
  job_id: string
  job_revision: number
  contract_mode?: string
  name: string
  description?: string
  required_inputs: string[]
  optional_inputs: string[]
  outputs: string[]
  skills: string[]
  tools: string[]
  read_only: boolean
  input_schema?: Record<string, unknown>
  output_schema?: Record<string, unknown>
  capability_id?: string
  schema_version?: number
}

export interface AgentCatalogItem {
  role: string
  agent_id: string
  name: string
  description?: string
  agent_role?: string
  category?: string
  runtime_kind: string
  agent_version?: number
  definition_hash?: string
  use_when: string[]
  avoid_when: string[]
  builtin_skills: string[]
  supported_modes: string[]
  jobs: AgentCatalogJob[]
  available: boolean
  unavailable_reasons: string[]
}

export interface AgentCatalog {
  items: AgentCatalogItem[]
  revision: string
  subject_scoped: boolean
}

export interface ChatContext {
  dsh_session_id: string
  session_id: string
  subject: string
  message_found: boolean
  message_id?: string
  next_task_index: number
  entity_id?: string
  entity_label?: string
  constraint?: Record<string, unknown>
}

export interface AgentConnection {
  agent_id: string
  role: string
  name: string
  runtime_kind: string
  supported_modes: string[]
  connection: {
    kind: string
    backend?: string
    managed_binding?: Record<string, unknown>
    tool_binding?: Record<string, unknown>
    endpoint_url?: string
    protocol?: string
    permission?: string
  }
}

export interface AgentWorkflowVersion {
  version: number
  digest: string
  created_at?: string
}

export interface AgentWorkflowItem {
  id: string
  latest_version: number
  latest_digest: string
  inputs?: Record<string, unknown>
  display?: Record<string, unknown>
  versions: AgentWorkflowVersion[]
}

function str(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.map(v => str(v)).filter(Boolean) : []
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

export function pluginHeaders(env: NodeJS.ProcessEnv, session: string): Record<string, string> {
  const tenant = env.DSH_EXECUTION_TENANT || env.DSH_TEMPORAL_TENANT || env.TEMPORAL_NAMESPACE || 'default'
  const headers: Record<string, string> = {
    ...executionBackendHeaders(env, tenant),
    'X-DSH-Session': session,
    'Content-Type': 'application/json',
  }
  if (env.DSH_PLUGIN_TOKEN) headers.Authorization = 'Bearer ' + env.DSH_PLUGIN_TOKEN
  return headers
}

async function requestData(url: string, init: RequestInit, send: typeof fetch, label: string): Promise<any> {
  const response = await send(url, { ...init, signal: AbortSignal.timeout(10000), redirect: 'error' })
  if (!response.ok) throw new Error(`${label} HTTP ${response.status}`)
  const reply = await response.json() as any
  if (reply?.code !== 0 || !reply.data) throw new Error(`${label} rejected request: ${reply?.msg || reply?.message || ('code ' + reply?.code)}`)
  return reply.data
}

function normalizeCatalog(reply: any): AgentCatalog {
  const items: AgentCatalogItem[] = []
  for (const raw of Array.isArray(reply?.catalog) ? reply.catalog : []) {
    const item = object(raw)
    if (!item) continue
    const role = str(item.role)
    const agentId = str(item.agent_id)
    if (!role || !agentId) continue
    const jobs: AgentCatalogJob[] = []
    for (const rawJob of Array.isArray(item.jobs) ? item.jobs : []) {
      const job = object(rawJob)
      if (!job) continue
      const jobId = str(job.job_id)
      if (!jobId) continue
      jobs.push({
        job_id: jobId,
        job_revision: Number.isSafeInteger(Number(job.job_revision)) ? Number(job.job_revision) : 1,
        name: str(job.name) || jobId,
        description: str(job.description) || undefined,
        required_inputs: stringList(job.required_inputs),
        optional_inputs: stringList(job.optional_inputs),
        outputs: stringList(job.outputs),
        skills: stringList(job.skills),
        tools: stringList(job.tools),
        read_only: job.read_only !== false,
        contract_mode: str(job.contract_mode) || undefined,
        input_schema: object(job.input_schema),
        output_schema: object(job.output_schema),
        capability_id: str(job.capability_id) || undefined,
        schema_version: Number.isFinite(Number(job.schema_version)) ? Number(job.schema_version) : undefined,
      })
    }
    items.push({
      role,
      agent_id: agentId,
      name: str(item.name) || agentId,
      description: str(item.description) || undefined,
      agent_role: str(item.agent_role) || undefined,
      category: str(item.category) || undefined,
      runtime_kind: str(item.runtime_kind) || 'builtin_acp',
      agent_version: Number.isFinite(Number(item.agent_version)) ? Number(item.agent_version) : undefined,
      definition_hash: str(item.definition_hash) || undefined,
      use_when: stringList(item.use_when),
      avoid_when: stringList(item.avoid_when),
      builtin_skills: stringList(item.builtin_skills),
      supported_modes: stringList(item.supported_modes),
      jobs,
      available: item.available !== false,
      unavailable_reasons: stringList(item.unavailable_reasons),
    })
  }
  return { items, revision: str(reply?.catalog_revision), subject_scoped: reply?.subject_scoped === true }
}

export async function fetchAgentCatalog(
  session: string,
  env: NodeJS.ProcessEnv = process.env,
  send: typeof fetch = fetch,
): Promise<AgentCatalog> {
  if (!session) throw new Error('agent catalog requires a DSH session')
  const url = executionRolesUrl(env)
  if (!url) throw new Error('agent catalog endpoint unavailable: set DSH_EXECUTION_BASE_URL')
  const reply = await requestData(url, { method: 'GET', headers: pluginHeaders(env, session) }, send, 'agent catalog')
  return normalizeCatalog(reply)
}

export async function fetchChatContext(
  session: string,
  env: NodeJS.ProcessEnv = process.env,
  send: typeof fetch = fetch,
): Promise<ChatContext> {
  if (!session) throw new Error('chat context requires a DSH session')
  const url = executionChatContextUrl(env)
  if (!url) throw new Error('chat context endpoint unavailable: set DSH_EXECUTION_BASE_URL')
  const data = await requestData(url, { method: 'GET', headers: pluginHeaders(env, session) }, send, 'chat context')
  return {
    dsh_session_id: str(data.dsh_session_id),
    session_id: str(data.session_id),
    subject: str(data.subject),
    message_found: data.message_found === true,
    message_id: str(data.message_id) || undefined,
    next_task_index: Number.isSafeInteger(Number(data.next_task_index)) ? Number(data.next_task_index) : 0,
    entity_id: str(data.entity_id) || undefined,
    entity_label: str(data.entity_label) || undefined,
    constraint: object(data.constraint),
  }
}

export async function requireChatContext(
  session: string,
  env: NodeJS.ProcessEnv = process.env,
  send: typeof fetch = fetch,
): Promise<ChatContext & { message_id: string }> {
  const context = await fetchChatContext(session, env, send)
  if (!context.message_found || !context.message_id) {
    throw new Error('当前会话没有可关联的用户消息，无法登记正式任务；请先发送一条用户消息后再委派')
  }
  return context as ChatContext & { message_id: string }
}

export async function fetchAgentConnection(
  session: string,
  agentId: string,
  mode: string,
  env: NodeJS.ProcessEnv = process.env,
  send: typeof fetch = fetch,
): Promise<AgentConnection> {
  if (!session) throw new Error('agent connection requires a DSH session')
  const base = executionAgentConnectionUrl(env)
  if (!base) throw new Error('agent connection endpoint unavailable: set DSH_EXECUTION_BASE_URL')
  const url = new URL(base)
  url.searchParams.set('agent_id', agentId)
  url.searchParams.set('mode', mode)
  const data = await requestData(url.toString(), { method: 'GET', headers: pluginHeaders(env, session) }, send, 'agent connection')
  const connection = object(data.connection) ?? {}
  return {
    agent_id: str(data.agent_id),
    role: str(data.role),
    name: str(data.name),
    runtime_kind: str(data.runtime_kind),
    supported_modes: stringList(data.supported_modes),
    connection: {
      kind: str(connection.kind),
      backend: str(connection.backend) || undefined,
      ...(object(connection.managed_binding) ? { managed_binding: object(connection.managed_binding) } : {}),
      ...(object(connection.tool_binding) ? { tool_binding: object(connection.tool_binding) } : {}),
      endpoint_url: str(connection.endpoint_url) || undefined,
      protocol: str(connection.protocol) || undefined,
      permission: str(connection.permission) || undefined,
    },
  }
}

/**
 * Validate a managed-agent chat binding with the same strictness `agent_chat`
 * uses. Chat bindings are short-lived grants scoped to one DSH session; a
 * missing field or mismatched session means the expert must be rediscovered.
 */
export function requireManagedChatBinding(connection: AgentConnection, ownerSessionId: string): Record<string, unknown> {
  const binding = connection.connection.managed_binding
  if (!binding || binding.purpose !== 'chat' || binding.agent_id !== connection.agent_id
      || binding.run_id !== 'chat:' + ownerSessionId || !binding.grant || !binding.agent_version || !binding.definition_hash) {
    throw new Error('托管专家聊天授权不完整或会话不匹配，请重新发现专家')
  }
  return binding
}

/**
 * Validate a builtin expert's per-invocation tool binding with the same
 * strictness `agent_chat` uses. Chat bindings are short-lived grants scoped to
 * one DSH session; a missing field or mismatched session requires rediscovery.
 */
export function requireBuiltinToolBinding(connection: AgentConnection, ownerSessionId: string): Record<string, unknown> {
  const binding = connection.connection.tool_binding
  const rawRuntime = binding?.runtime_kind
  const runtimeKind = typeof rawRuntime === 'string' ? rawRuntime.trim() : ''
  const badRuntime = rawRuntime !== undefined && runtimeKind !== 'builtin_acp' && runtimeKind !== 'omp'
  if (!binding || binding.purpose !== 'chat' || binding.agent_id !== connection.agent_id
      || binding.run_id !== 'chat:' + ownerSessionId
      || typeof binding.grant !== 'string' || !binding.grant.trim() || badRuntime) {
    throw new Error('内置专家聊天工具授权不完整或会话不匹配，请重新发现专家')
  }
  return binding
}

/** Transient metadata prepared for one direct sidebar send; never persisted to the registry. */
export interface DirectSendMeta {
  readonly turnMeta?: Record<string, unknown>
  readonly requestMeta?: {
    readonly sessionNew?: Record<string, unknown>
    readonly sessionLoad?: Record<string, unknown>
  }
}

export interface PrepareAgentChatDirectSendOptions {
  readonly catalogEnabled: boolean
  readonly env?: NodeJS.ProcessEnv
  readonly send?: typeof fetch
  readonly registerConnectionBackend: (connection: AgentConnection) => string
}

/**
 * Refresh the short-lived per-turn binding for an `agent_chat:<agent_id>` chat
 * before a direct sidebar follow-up. Managed experts carry managed_agent_v1;
 * builtin experts carry tool_binding. Non-agent-chat chats need no transient
 * metadata.
 */
export async function prepareAgentChatDirectSend(
  ownerSessionId: string,
  chatInfo: { readonly label?: string },
  options: PrepareAgentChatDirectSendOptions,
): Promise<DirectSendMeta | undefined> {
  if (!options.catalogEnabled) return undefined
  const label = chatInfo.label?.trim() ?? ''
  if (!label.startsWith('agent_chat:')) return undefined
  const agentId = label.slice('agent_chat:'.length).trim()
  if (!agentId) throw new Error('agent_chat label is missing agent_id')
  const connection = await fetchAgentConnection(ownerSessionId, agentId, 'chat', options.env ?? process.env, options.send ?? fetch)
  if (connection.connection.kind === 'managed_acp') {
    const binding = requireManagedChatBinding(connection, ownerSessionId)
    options.registerConnectionBackend(connection)
    return {
      turnMeta: { managed_agent_v1: binding },
      requestMeta: {
        sessionNew: { managed_agent_v1: binding },
        sessionLoad: { managed_agent_v1: binding },
      },
    }
  }
  if (connection.connection.kind === 'builtin_acp') {
    const binding = requireBuiltinToolBinding(connection, ownerSessionId)
    options.registerConnectionBackend(connection)
    return {
      turnMeta: { tool_binding: binding },
      requestMeta: {
        sessionNew: { tool_binding: binding },
        sessionLoad: { tool_binding: binding },
      },
    }
  }
  throw new Error('该专家当前不支持 ACP 直连对话；请使用 agent_delegate 委派正式任务')
}

export async function fetchAgentWorkflows(
  session: string,
  query: string,
  env: NodeJS.ProcessEnv = process.env,
  send: typeof fetch = fetch,
): Promise<{ workflows: AgentWorkflowItem[]; total: number }> {
  if (!session) throw new Error('workflow discovery requires a DSH session')
  const base = executionWorkflowsUrl(env)
  if (!base) throw new Error('workflows endpoint unavailable: set DSH_EXECUTION_BASE_URL')
  const url = new URL(base)
  if (query) url.searchParams.set('query', query)
  const data = await requestData(url.toString(), { method: 'GET', headers: pluginHeaders(env, session) }, send, 'workflows')
  const workflows: AgentWorkflowItem[] = []
  for (const raw of Array.isArray(data.workflows) ? data.workflows : []) {
    const item = object(raw)
    if (!item) continue
    const id = str(item.id)
    if (!id) continue
    const versions: AgentWorkflowVersion[] = []
    for (const rawVersion of Array.isArray(item.versions) ? item.versions : []) {
      const version = object(rawVersion)
      if (!version) continue
      versions.push({
        version: Number(version.version),
        digest: str(version.digest),
        created_at: str(version.created_at) || undefined,
      })
    }
    workflows.push({
      id,
      latest_version: Number(item.latest_version),
      latest_digest: str(item.latest_digest),
      inputs: object(item.inputs),
      display: object(item.display),
      versions,
    })
  }
  return { workflows, total: Number.isFinite(Number(data.total)) ? Number(data.total) : workflows.length }
}

export async function registerChatWorkflow(
  session: string,
  body: { name: string; version?: number; digest?: string; message_id: string; task_index: number },
  env: NodeJS.ProcessEnv = process.env,
  send: typeof fetch = fetch,
): Promise<{ run_id: string; duplicate: boolean }> {
  const url = executionChatWorkflowsUrl(env)
  if (!url) throw new Error('chat workflows endpoint unavailable: set DSH_EXECUTION_BASE_URL')
  const data = await requestData(url, {
    method: 'POST',
    headers: pluginHeaders(env, session),
    body: JSON.stringify(body),
  }, send, 'chat workflows')
  return { run_id: str(data.run_id), duplicate: data.duplicate === true }
}
