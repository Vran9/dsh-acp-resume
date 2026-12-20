/**
 * Unified model-facing agent tools backed by the AD catalog:
 * - agent_discover: safe capability catalog
 * - agent_chat: ACP direct chat with builtin or managed experts (persistent chat_id)
 * - agent_delegate: single-expert formal task through Temporal
 * - agent_plan: dynamic multi-expert dsh.plan/v1
 * - agent_workflow: published fixed workflows
 * - agent_status: run status/decision
 */
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { AcpSessionPool } from './pool.js'
import type { ChatJobsFace, ToolsRegistryFace } from './tools.js'
import { jobLabel, runTurnAsJob } from './tools.js'
import type { PermissionRequestResolver } from './permission-request.js'
import {
  fetchAgentCatalog,
  fetchAgentConnection,
  fetchAgentWorkflows,
  registerChatWorkflow,
  requireChatContext,
  type AgentCatalog,
  type AgentCatalogItem,
  type AgentCatalogJob,
  type AgentConnection,
} from './agent-catalog.js'
import { planRequest } from './async-plan.js'
import { SdkTemporalClient, type TemporalClientLike } from './temporal-bridge.js'

type ToolDefinitionOf = ReturnType<typeof defineTool>

export interface AgentToolsOptions {
  readonly pool: AcpSessionPool
  readonly env?: NodeJS.ProcessEnv
  readonly send?: typeof fetch
  readonly client?: TemporalClientLike
  readonly getJobs?: () => ChatJobsFace | undefined
  readonly workspaceDirFor?: (agent: Agent | undefined) => string | undefined
  readonly registerConnectionBackend: (connection: AgentConnection) => string
  readonly permissionResolverFor?: (agent: Agent | undefined) => PermissionRequestResolver | undefined
}

const JSON_OUTPUT = {
  schema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      text: { type: 'string', required: true },
      chat_id: { type: 'string' },
      agent_id: { type: 'string' },
      jobId: { type: 'string' },
    },
  },
  render: (_args: unknown, value: { text: string }) => [{ type: 'text' as const, text: value.text }],
} as const

function sessionOf(exec: { agent?: Agent }): string {
  const id = exec.agent?.id?.trim() ?? ''
  if (!id) throw new Error('agent tools require a calling DSH session')
  return id
}

function safeAgentView(item: AgentCatalogItem): Record<string, unknown> {
  return {
    role: item.role,
    agent_id: item.agent_id,
    name: item.name,
    description: item.description,
    agent_role: item.agent_role,
    category: item.category,
    runtime_kind: item.runtime_kind,
    agent_version: item.agent_version,
    definition_hash: item.definition_hash,
    use_when: item.use_when,
    avoid_when: item.avoid_when,
    builtin_skills: item.builtin_skills,
    supported_modes: item.supported_modes,
    available: item.available,
    unavailable_reasons: item.unavailable_reasons,
    jobs: item.jobs.map(job => ({
      job_id: job.job_id,
      job_revision: job.job_revision,
      contract_mode: job.contract_mode,
      name: job.name,
      description: job.description,
      required_inputs: job.required_inputs,
      optional_inputs: job.optional_inputs,
      outputs: job.outputs,
      skills: job.skills,
      tools: job.tools,
      read_only: job.read_only,
      input_schema: job.input_schema,
      output_schema: job.output_schema,
      capability_id: job.capability_id,
      schema_version: job.schema_version,
    })),
  }
}

function findItem(catalog: AgentCatalog, agentOrRole: string): AgentCatalogItem | undefined {
  const key = agentOrRole.trim()
  if (!key) return undefined
  const normalized = key.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '')
  return catalog.items.find(item =>
    item.agent_id === key || item.role === key || item.name === key
    || item.role === normalized || item.agent_id.toLowerCase() === key.toLowerCase())
}

function itemSupports(item: AgentCatalogItem, mode: string): boolean {
  if (item.supported_modes.length === 0) return mode === 'delegate' || (mode === 'chat' && item.runtime_kind === 'builtin_acp')
  return item.supported_modes.includes(mode)
}

function snake(value: string, fallback = 'value'): string {
  let out = value.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '')
  if (!out) out = fallback
  if (!/^[a-z]/.test(out)) out = `n_${out}`
  out = out.slice(0, 60).replace(/_+$/g, '') || fallback
  return out
}

function rootInputFor(prop: string): { root: string; type: string } {
  switch (prop) {
    case 'scope':
      return { root: 'scope', type: 'scope.v1' }
    case 'evidence':
      return { root: 'evidence', type: 'evidence.v1' }
    case 'context':
      return { root: 'context', type: 'vuln_context.v1' }
    case 'request':
    case 'message':
    case 'query':
    case 'text':
    case 'input':
    case 'goal':
    case 'instruction':
    case 'task':
      return { root: 'request', type: 'message_ref.v1' }
    default: {
      const root = snake(prop)
      return { root, type: `${root}.v1` }
    }
  }
}

export function buildDelegatePlan(item: AgentCatalogItem, job: AgentCatalogJob, options: { hasEntity?: boolean } = {}): Record<string, unknown> {
  const stageInputs: Record<string, string> = {}
  const rootInputs: Record<string, string> = {}
  for (const prop of job.required_inputs) {
    if (!/^[a-z][a-z0-9_]*$/.test(prop)) throw new Error(`work ${job.job_id} declares unsupported required input name: ${prop}`)
    const { root, type } = prop === 'task' && (job.contract_mode === 'simple' || job.contract_mode === 'general_v1')
      ? { root: 'message', type: 'text.v1' } : rootInputFor(prop)
    stageInputs[prop] = `$input.${root}`
    rootInputs[root] = type
  }
  if (Object.keys(stageInputs).length === 0) {
    stageInputs.request = '$input.request'
    rootInputs.request = 'message_ref.v1'
    // Legacy builtin jobs have no JSON schema; pass the verified chat context
    // available for this message so experts can work on the selected object.
    if (!job.input_schema || job.contract_mode === 'general_v1') {
      stageInputs.evidence = '$input.evidence'
      rootInputs.evidence = 'evidence.v1'
      if (options.hasEntity) {
        stageInputs.scope = '$input.scope'
        rootInputs.scope = 'scope.v1'
        stageInputs.context = '$input.context'
        rootInputs.context = 'vuln_context.v1'
      }
    }
  }
  const outputType = `${snake(job.capability_id || job.job_id || 'result', 'result')}.v1`
  const planID = `delegate_${item.role}`.slice(0, 64).replace(/_+$/g, '')
  return {
    api_version: 'dsh.plan/v1',
    id: /^[a-z][a-z0-9_]*$/.test(planID) ? planID : `delegate_${snake(item.role)}`,
    version: 1,
    mode: 'dynamic',
    inputs: rootInputs,
    limits: { max_calls: 1, max_rework: 0, max_depth: 1 },
    pipeline: {
      pattern: 'combined_pipeline',
      stages: [{
        id: 'work',
        kind: 'member',
        agent: item.role,
        job_id: job.job_id,
        inputs: stageInputs,
        output: outputType,
      }],
    },
    result: 'work.output',
  }
}

export function agentTools(options: AgentToolsOptions): ToolDefinitionOf[] {
  const env = options.env ?? process.env
  const sendImpl = options.send ?? fetch
  const client = options.client ?? new SdkTemporalClient(env)

  const discoverTool = defineTool({
    name: 'agent_discover',
    description: '查询 AD 统一智能体能力目录（唯一权威数据源）。返回可用专家、说明、适用/避免场景、支持模式（chat/delegate/workflow）、工作项及必需输入。做任何专家委派或咨询前先调用本工具，不要读取或依赖本地 YAML。',
    parameters: {
      query: { type: 'string', description: '可选关键词，按名称/角色/说明/工作项过滤。' },
      mode: { type: 'string', enum: ['chat', 'delegate', 'workflow'] as const, description: '只返回支持该执行模式的专家。' },
      include_unavailable: { type: 'boolean', description: '是否包含当前不可用的专家及原因，默认 false。' },
    },
    output: JSON_OUTPUT,
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      const session = sessionOf(exec)
      const catalog = await fetchAgentCatalog(session, env, sendImpl)
      const query = typeof args.query === 'string' ? args.query.trim().toLowerCase() : ''
      const mode = typeof args.mode === 'string' ? args.mode.trim() : ''
      const includeUnavailable = args.include_unavailable === true
      const agents = catalog.items
        .filter(item => includeUnavailable || item.available)
        .filter(item => !mode || item.supported_modes.includes(mode) || (item.supported_modes.length === 0 && mode === 'delegate'))
        .filter(item => {
          if (!query) return true
          const haystack = [item.role, item.agent_id, item.name, item.description, item.agent_role, item.category,
            ...item.use_when, ...item.avoid_when, ...item.jobs.map(j => `${j.job_id} ${j.name} ${j.description ?? ''}`)]
            .filter(Boolean).join(' ').toLowerCase()
          return haystack.includes(query)
        })
        .map(safeAgentView)
      return { text: JSON.stringify({ catalog_revision: catalog.revision, count: agents.length, agents }) }
    },
  })

  const chatTool = defineTool({
    name: 'agent_chat',
    description: '与目录中支持 chat 的内置或托管专家进行 ACP 直连对话：适合即时咨询、轻量分析、方案讨论、连续追问、专家调试。返回 chat_id 以便后续续聊；不产生 Temporal 正式运行与审批账本。需要正式任务/长任务/审批/产物回投时改用 agent_delegate 或 agent_plan。',
    parameters: {
      agent_id: { type: 'string', required: true, description: '专家标识（来自 agent_discover 的 agent_id 或 role）。' },
      message: { type: 'string', required: true, description: '发给专家的自然语言消息。' },
      chat_id: { type: 'string', description: '可选：已有对话 ID，传入后在同一专家会话中继续追问。' },
      cwd: { type: 'string', description: '可选：新会话工作目录（绝对路径）；续聊时沿用已绑定目录。' },
    },
    output: JSON_OUTPUT,
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      const session = sessionOf(exec)
      const connection = await fetchAgentConnection(session, args.agent_id, 'chat', env, sendImpl)
      const managed = connection.connection.kind === 'managed_acp'
      const binding = connection.connection.managed_binding
      if (managed && (!binding || binding.purpose !== 'chat' || binding.agent_id !== connection.agent_id
          || binding.run_id !== 'chat:' + session || !binding.grant || !binding.agent_version || !binding.definition_hash)) {
        throw new Error('托管专家聊天授权不完整或会话不匹配，请重新发现专家')
      }
      const turnMeta = managed ? { managed_agent_v1: binding } : undefined
      const turn = turnMeta ? { turnMeta } : {}
      if ((!managed && connection.connection.kind !== 'builtin_acp') || !connection.connection.endpoint_url) {
        throw new Error('该专家当前不支持 ACP 直连对话；请使用 agent_delegate 委派正式任务')
      }
      const backendName = options.registerConnectionBackend(connection)
      const permissionResolver = options.permissionResolverFor?.(exec.agent)
      const jobs = options.getJobs?.()
      const controller = jobs ? new AbortController() : undefined
      const startSignal = controller?.signal ?? exec.signal
      let chatId = typeof args.chat_id === 'string' ? args.chat_id.trim() : ''
      if (chatId) {
        const info = options.pool.chatInfo(chatId)
        if (!info) throw new Error(`unknown chat_id ${chatId} for agent ${connection.agent_id}`)
        if (info.backend !== backendName) {
          throw new Error(`chat_id ${chatId} does not belong to agent ${connection.agent_id}; start a new chat by omitting chat_id`)
        }
        const owner = info.ownerSessionId
        if ((managed || owner) && owner !== session) throw new Error(`chat_id ${chatId} belongs to another DSH session`)
      } else {
        const cwd = (typeof args.cwd === 'string' && args.cwd.trim())
          || options.workspaceDirFor?.(exec.agent)
          || process.cwd()
        const info = await options.pool.start(cwd, startSignal, {
          backend: backendName,
          ownerSessionId: session,
          ...(turnMeta ? { requestMeta: { sessionNew: turnMeta, sessionLoad: turnMeta }, transientMeta: true } : {}),
          label: `agent_chat:${connection.agent_id}`,
        })
        chatId = info.chatId
      }
      if (!jobs || !controller) {
        const result = await options.pool.send(chatId, args.message, exec.signal, { ...turn, ...(permissionResolver ? { permissionResolver } : {}) })
        if (result.stopReason !== 'completed') {
          throw new Error(`agent ${connection.agent_id} did not finish its turn (${result.stopReason})${result.diagnostic ? ': ' + result.diagnostic : ''}`)
        }
        return {
          text: JSON.stringify({
            agent_id: connection.agent_id, chat_id: chatId,
            reply: result.output.trim() || '(agent returned no text)',
          }),
          agent_id: connection.agent_id,
          chat_id: chatId,
        }
      }
      const jobId = jobs.start({
        kind: 'acp-chat',
        label: jobLabel(`agent_chat ${connection.agent_id}`, args.message),
        toolCall: { callId: exec.callId, rootCallId: exec.rootCallId },
        ...(exec.agent === undefined ? {} : { owner: exec.agent.id }),
        run: job => ({
          done: runTurnAsJob(hooks => options.pool.send(chatId!, args.message, controller.signal, { ...hooks, ...turn }), controller.signal, job, permissionResolver),
          cancel: (reason) => { controller.abort(new Error(reason ?? 'acp-resume: agent_chat job killed')) },
        }),
      })
      return {
        text: `message sent to agent ${connection.agent_id}; the reply runs as background job ${jobId} in chat ${chatId}. You are woken in-session when it finishes; read the answer with job_output without wait.`,
        agent_id: connection.agent_id,
        chat_id: chatId,
        jobId,
      }
    },
  })

  const delegateTool = defineTool({
    name: 'agent_delegate',
    description: '把单专家正式任务委派给 AD 统一登记并自动进入 Temporal 可靠执行：自动生成单步骤 dsh.plan/v1、绑定当前聊天消息并启动运行，返回 run_id。适合长任务、需要产物/审批/重试恢复的任务。任务输入自动从当前聊天消息与已核验业务上下文解析，不需要也不允许手工填写 messageId/taskIndex。缺少必要业务输入时先向用户追问。',
    parameters: {
      agent_id: { type: 'string', required: true, description: '专家标识（来自 agent_discover）。' },
      job_id: { type: 'string', description: '可选：工作项 ID；专家只有一个工作项时可省略，多个时必须指定。' },
    },
    output: JSON_OUTPUT,
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      const session = sessionOf(exec)
      const catalog = await fetchAgentCatalog(session, env, sendImpl)
      const item = findItem(catalog, args.agent_id)
      if (!item) throw new Error(`agent not found or not authorized in catalog: ${args.agent_id}; call agent_discover first`)
      if (!item.available) throw new Error(`agent ${item.agent_id} is unavailable: ${item.unavailable_reasons.join('; ') || 'unknown reason'}`)
      if (!itemSupports(item, 'delegate')) throw new Error(`agent ${item.agent_id} does not support delegate execution`)
      if (item.jobs.length === 0) throw new Error(`agent ${item.agent_id} has no published work`)
      const jobId = typeof args.job_id === 'string' ? args.job_id.trim() : ''
      const job = jobId
        ? item.jobs.find(j => j.job_id === jobId)
        : item.jobs.length === 1 ? item.jobs[0] : undefined
      if (!job) {
        if (jobId) throw new Error(`job ${jobId} not authorized for agent ${item.agent_id}; available: ${item.jobs.map(j => j.job_id).join(', ')}`)
        throw new Error(`agent ${item.agent_id} has multiple jobs; specify job_id: ${item.jobs.map(j => j.job_id).join(', ')}`)
      }
      const context = await requireChatContext(session, env, sendImpl)
      const plan = buildDelegatePlan(item, job, { hasEntity: Boolean(context.entity_id) })
      const registered = await planRequest({
        action: 'register', plan: JSON.stringify(plan),
        messageId: context.message_id, taskIndex: context.next_task_index,
      }, session, env, client, sendImpl) as any
      const runId = String(registered.run_id ?? '')
      if (!runId) throw new Error('chat plan registration returned no run_id')
      try {
        const started = await planRequest({ action: 'start', runId }, session, env, client, sendImpl) as any
        return {
          text: JSON.stringify({
            status: started.status ?? 'accepted',
            run_id: runId,
            workflow_id: started.workflow_id,
            attached: started.attached === true,
            duplicate: registered.duplicate === true,
            agent_id: item.agent_id,
            role: item.role,
            job_id: job.job_id,
            message_id: registered.message_id,
            task_index: registered.task_index,
          }),
        }
      } catch (error) {
        return {
          text: JSON.stringify({
            status: 'registered',
            run_id: runId,
            duplicate: registered.duplicate === true,
            agent_id: item.agent_id,
            role: item.role,
            job_id: job.job_id,
            message_id: registered.message_id,
            task_index: registered.task_index,
            start_error: error instanceof Error ? error.message : String(error),
            guidance: '计划已登记，但自动启动失败；请调用 agent_status(run_id) 查看状态，或等待系统唤醒后调用 agent_plan(action="start", runId)。',
          }),
        }
      }
    },
  })

  const planTool = defineTool({
    name: 'agent_plan',
    description: '多专家动态计划入口（dsh.plan/v1）：discover 查看目录；preview 校验计划；register 登记当前聊天消息的动态计划（自动绑定 message_id/task_index，无需手工传）；start 启动已登记/已发布运行；status/resume/request_rework/cancel/pause/retry_report 管理运行。accepted/submitted 仅是异步回执；只有人工卡答复可批准。',
    parameters: {
      action: { type: 'string', required: true, enum: ['discover', 'preview', 'register', 'start', 'status', 'retry_report', 'resume', 'request_rework', 'cancel', 'pause'] as const },
      runId: { type: 'string' },
      plan: { type: 'json', description: 'dsh.plan/v1 计划对象或 JSON/YAML 字符串；preview/register 时必填。' },
      gateId: { type: 'string' },
      decisionId: { type: 'string' },
      expectedGeneration: { type: 'number' },
      targetMemberId: { type: 'string' },
      reason: { type: 'string' },
      answer: { type: 'string' },
    },
    output: JSON_OUTPUT,
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      const session = sessionOf(exec)
      const planArg = typeof args.plan === 'string' ? args.plan : args.plan === undefined ? undefined : JSON.stringify(args.plan)
      const result = await planRequest({
        action: args.action,
        runId: args.runId,
        plan: planArg,
        gateId: args.gateId,
        decisionId: args.decisionId,
        expectedGeneration: args.expectedGeneration,
        targetMemberId: args.targetMemberId,
        reason: args.reason,
        answer: args.answer,
      }, session, env, client, sendImpl)
      return { text: JSON.stringify(result) }
    },
  })

  const workflowTool = defineTool({
    name: 'agent_workflow',
    description: '发现并启动 AD 已发布的固定 dsh.plan/v1 流程。action=discover 列出可用固定流程及输入要求；action=start 绑定当前聊天消息并进入 Temporal 执行，返回 run_id。固定流程输入由 AD 按当前消息与已核验业务上下文准备，缺项会明确提示先向用户追问。',
    parameters: {
      action: { type: 'string', required: true, enum: ['discover', 'start'] as const },
      name: { type: 'string', description: '固定流程 ID（discover 返回），start 时必填。' },
      version: { type: 'number', description: '可选：指定发布版本，默认最新版本。' },
      digest: { type: 'string', description: '可选：指定版本摘要，用于确认版本未被替换。' },
      query: { type: 'string', description: 'discover 时可选关键词过滤。' },
    },
    output: JSON_OUTPUT,
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      const session = sessionOf(exec)
      if (args.action === 'discover') {
        const result = await fetchAgentWorkflows(session, typeof args.query === 'string' ? args.query.trim() : '', env, sendImpl)
        return { text: JSON.stringify(result) }
      }
      const name = typeof args.name === 'string' ? args.name.trim() : ''
      if (!name) throw new Error('agent_workflow start requires name')
      const context = await requireChatContext(session, env, sendImpl)
      const registered = await registerChatWorkflow(session, {
        name,
        ...(typeof args.version === 'number' && Number.isFinite(args.version) ? { version: args.version } : {}),
        ...(typeof args.digest === 'string' && args.digest.trim() ? { digest: args.digest.trim() } : {}),
        message_id: context.message_id,
        task_index: context.next_task_index,
      }, env, sendImpl)
      try {
        const started = await planRequest({ action: 'start', runId: registered.run_id }, session, env, client, sendImpl) as any
        return {
          text: JSON.stringify({
            status: started.status ?? 'accepted',
            run_id: registered.run_id,
            workflow_id: started.workflow_id,
            attached: started.attached === true,
            duplicate: registered.duplicate === true,
            workflow: name,
            message_id: context.message_id,
            task_index: context.next_task_index,
          }),
        }
      } catch (error) {
        return {
          text: JSON.stringify({
            status: 'registered',
            run_id: registered.run_id,
            duplicate: registered.duplicate === true,
            workflow: name,
            message_id: context.message_id,
            task_index: context.next_task_index,
            start_error: error instanceof Error ? error.message : String(error),
            guidance: '流程已登记，但自动启动失败；请调用 agent_status(run_id) 查看状态，或稍后调用 agent_plan(action="start", runId)。',
          }),
        }
      }
    },
  })

  const statusTool = defineTool({
    name: 'agent_status',
    description: '查询一次 Temporal 运行的状态、等待点 decision（已脱敏，不含证明/授权）和控制信息。仅返回账本事实；需要控制运行时请用 agent_plan 提交 control action。',
    parameters: {
      run_id: { type: 'string', required: true, description: 'agent_delegate / agent_workflow / agent_plan register 返回的 run_id。' },
    },
    output: JSON_OUTPUT,
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      const session = sessionOf(exec)
      const result = await planRequest({ action: 'status', runId: args.run_id }, session, env, client, sendImpl)
      return { text: JSON.stringify(result) }
    },
  })

  return [discoverTool, chatTool, delegateTool, planTool, workflowTool, statusTool]
}
