import { compilePlan, compileSubplan, digest, patterns, writeTier } from './plan.js'
import { requireChatContext } from './agent-catalog.js'
import { SdkTemporalClient, executionBackendHeaders, executionChatRegisterUrl, executionContextUrl, executionRolesUrl, type TemporalClientLike, type TemporalControlSignal } from './temporal-bridge.js'

interface Request {
  action:string
  runId?:string
  plan?:string
  decisionId?:string
  gateId?:string
  expectedGeneration?:number
  answer?:string
  subplan?:unknown
  targetMemberId?:string
  reason?:string
  taskIndex?:number
  messageId?:string
  title?:string
}
type RoleGrants = Record<string, { family: string; read_only?: boolean; isolated?: boolean; write_tier?: string; meta?: Record<string, unknown> }>

function roleGrantFromItem(item: any): RoleGrants[string] {
  const tierRaw = typeof item.write_tier === 'string' ? item.write_tier : undefined
  const readOnly = tierRaw === 'read_only' ? true : tierRaw ? false : item.read_only === true
  const meta = item.meta && typeof item.meta === 'object' && !Array.isArray(item.meta)
    ? item.meta as Record<string, unknown> : undefined
  return {
    family: String(item.family ?? ''),
    read_only: readOnly,
    isolated: item.isolated === true,
    ...(tierRaw ? { write_tier: tierRaw } : {}),
    ...(meta ? { meta } : {}),
  }
}

function normalizeRoleGrants(data: any): RoleGrants | undefined {
  const raw = data?.roles
  if (!raw || typeof raw !== 'object') return undefined
  const out: RoleGrants = {}
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item === 'string' && item.trim()) out[item.trim()] = { family: '', read_only: false, isolated: false }
      else if (item && typeof item === 'object') {
        const role = String(item.role ?? item.name ?? item.id ?? item.agent_id ?? '').trim()
        if (!role) continue
        out[role] = roleGrantFromItem(item)
      }
    }
  } else {
    for (const [role, grant] of Object.entries(raw)) {
      if (!role.trim() || !grant || typeof grant !== 'object') continue
      const g = grant as any
      out[role.trim()] = roleGrantFromItem(g)
    }
  }
  return out
}

export interface CatalogJob {
  job_id: string
  job_revision: number
  name: string
  description?: string
  required_inputs: string[]
  optional_inputs?: string[]
  outputs: string[]
  skills: string[]
  tools: string[]
  read_only: boolean
  input_schema?: Record<string, unknown>
  output_schema?: Record<string, unknown>
  capability_id?: string
  schema_version?: number
}
export interface CatalogItem {
  role: string
  agent_id: string
  name: string
  description?: string
  runtime_kind?: string
  supported_modes?: string[]
  use_when: string[]
  avoid_when: string[]
  jobs: CatalogJob[]
  available: boolean
  unavailable_reasons?: string[]
}
export interface RoleDiscovery {
  roles: RoleGrants
  catalog: CatalogItem[]
  catalogRevision: string
}

function normalizeCatalog(data: any): { catalog: CatalogItem[]; revision: string } {
  const raw = Array.isArray(data?.catalog) ? data.catalog : []
  const catalog: CatalogItem[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const role = String(item.role ?? '').trim()
    const agentId = String(item.agent_id ?? '').trim()
    if (!role || !agentId) continue
    const jobs: CatalogJob[] = []
    for (const job of Array.isArray(item.jobs) ? item.jobs : []) {
      if (!job || typeof job !== 'object') continue
      const jobId = String(job.job_id ?? '').trim()
      if (!jobId) continue
      jobs.push({
        job_id: jobId,
        job_revision: Number.isSafeInteger(Number(job.job_revision)) ? Number(job.job_revision) : 1,
        name: String(job.name ?? jobId),
        description: typeof job.description === 'string' ? job.description : undefined,
        required_inputs: Array.isArray(job.required_inputs) ? job.required_inputs.map(String) : [],
        optional_inputs: Array.isArray(job.optional_inputs) ? job.optional_inputs.map(String) : [],
        outputs: Array.isArray(job.outputs) ? job.outputs.map(String) : [],
        skills: Array.isArray(job.skills) ? job.skills.map(String) : [],
        tools: Array.isArray(job.tools) ? job.tools.map(String) : [],
        read_only: job.read_only !== false,
        input_schema: job.input_schema && typeof job.input_schema === 'object' && !Array.isArray(job.input_schema) ? job.input_schema : undefined,
        output_schema: job.output_schema && typeof job.output_schema === 'object' && !Array.isArray(job.output_schema) ? job.output_schema : undefined,
        capability_id: typeof job.capability_id === 'string' ? job.capability_id : undefined,
        schema_version: Number.isFinite(Number(job.schema_version)) ? Number(job.schema_version) : undefined,
      })
    }
    catalog.push({
      role, agent_id: agentId, name: String(item.name ?? agentId),
      description: typeof item.description === 'string' ? item.description : undefined,
      runtime_kind: typeof item.runtime_kind === 'string' ? item.runtime_kind : undefined,
      supported_modes: Array.isArray(item.supported_modes) ? item.supported_modes.map(String) : undefined,
      use_when: Array.isArray(item.use_when) ? item.use_when.map(String) : [],
      avoid_when: Array.isArray(item.avoid_when) ? item.avoid_when.map(String) : [],
      jobs, available: item.available !== false,
      unavailable_reasons: Array.isArray(item.unavailable_reasons) ? item.unavailable_reasons.map(String) : undefined,
    })
  }
  return { catalog, revision: String(data?.catalog_revision ?? '') }
}

async function resolveRoleDiscovery(
  env: NodeJS.ProcessEnv,
  headers: Record<string, string>,
  send: typeof fetch,
): Promise<RoleDiscovery> {
  const url = executionRolesUrl(env)
  if (!url || !env.DSH_PLUGIN_TOKEN) throw new Error('execution roles endpoint unavailable')
  const response = await send(url, { method: 'GET', headers, signal: AbortSignal.timeout(10000), redirect: 'error' })
  if (!response.ok) throw new Error('execution roles HTTP ' + response.status)
  const reply = await response.json() as any
  if (reply?.code !== 0 || !reply.data) throw new Error('execution roles rejected request')
  const remote = normalizeRoleGrants(reply.data)
  if (!remote) throw new Error('execution roles response missing roles')
  const { catalog, revision } = normalizeCatalog(reply.data)
  return { roles: remote, catalog, catalogRevision: revision }
}

async function resolveRoleGrants(
  env: NodeJS.ProcessEnv,
  headers: Record<string, string>,
  send: typeof fetch,
): Promise<RoleGrants> {
  return (await resolveRoleDiscovery(env, headers, send)).roles
}

export function stageRoles(stage: Record<string, any>): string[] {
  const kind = String(stage.kind ?? stage.pattern ?? '')
  if (kind === 'member' || kind === 'best_of_n') return typeof stage.agent === 'string' ? [stage.agent] : []
  if (kind === 'builder_verifier') return [stage.builder, stage.verifier].filter((v: unknown) => typeof v === 'string')
  if (kind === 'council_of_models') return Array.isArray(stage.agents) ? stage.agents.map(String) : []
  if (kind === 'planning_slot') return Array.isArray(stage.allowed_agents) ? stage.allowed_agents.map(String) : []
  if (kind === 'parallel_channels' || kind === 'team_of_reviewers') return Array.isArray(stage.agents) ? stage.agents.map(String) : []
  return []
}

function validateCatalogSelection(plan: Record<string, any>, catalog: CatalogItem[]): void {
  if (!catalog.length) return
  const byRole = new Map(catalog.map(item => [item.role, item]))
  for (const stage of Array.isArray(plan?.pipeline?.stages) ? plan.pipeline.stages : []) {
    if (!stage || typeof stage !== 'object') continue
    const kind = String(stage.kind ?? stage.pattern ?? '')
    for (const role of stageRoles(stage)) {
      const item = byRole.get(role)
      if (!item) throw new Error('role missing from catalog: ' + role)
      if (!item.available) throw new Error('role unavailable: ' + role + (item.unavailable_reasons?.length ? ' (' + item.unavailable_reasons.join('; ') + ')' : ''))
      if (!item.jobs.length) throw new Error('role has no published work: ' + role)
      if (kind === 'planning_slot') continue
      const stageJob = typeof stage.job_id === 'string' ? stage.job_id.trim() : ''
      let job: CatalogJob | undefined
      if (stageJob) {
        job = item.jobs.find(j => j.job_id === stageJob)
        if (!job) throw new Error('job not authorized for role ' + role + ': ' + stageJob)
      } else if (item.jobs.length === 1) {
        job = item.jobs[0]
      } else if (kind === 'member') {
        throw new Error('role has multiple jobs, specify job_id: ' + role)
      }
      if (job && kind === 'member') {
        const inputs: Record<string, unknown> = stage.inputs && typeof stage.inputs === 'object' ? { ...(stage.inputs as Record<string, unknown>) } : {}
        if (typeof stage.task === 'string' && stage.task.trim() && !Object.hasOwn(inputs, 'task')) inputs.task = stage.task
        const overrideRequired = stage.input_schema && typeof stage.input_schema === 'object' && Array.isArray((stage.input_schema as any).required)
          ? ((stage.input_schema as any).required as unknown[]).map(String)
          : (job.required_inputs ?? [])
        for (const required of overrideRequired) {
          if (!Object.hasOwn(inputs, required)) throw new Error('plan missing required input for ' + role + '/' + job.job_id + ': ' + required)
        }
      }
    }
  }
}

function safeProjection(grant: any): { family: string; read_only: boolean; isolated: boolean; write_tier: string } {
  const tier = writeTier(grant)
  return {
    family: String(grant?.family ?? ''),
    read_only: tier === 'read_only',
    isolated: grant?.isolated === true,
    write_tier: tier,
  }
}

function validateManagedGrantMeta(role: string, meta: Record<string, unknown> | undefined): void {
  if (!meta) return
  const managed = meta.runtime_kind === 'managed_acp' || meta.source === 'managed_agent'
    || (meta.agent_id !== undefined && meta.definition_hash !== undefined && meta.agent_version !== undefined)
  if (!managed) return
  const agentId = typeof meta.agent_id === 'string' ? meta.agent_id.trim() : ''
  const version = typeof meta.agent_version === 'number' ? meta.agent_version : Number(meta.agent_version)
  const hash = typeof meta.definition_hash === 'string' ? meta.definition_hash.trim() : ''
  if (!agentId || !Number.isSafeInteger(version) || version < 1 || !hash) {
    throw new Error('managed role grant incomplete: ' + role)
  }
}

// planningSubplanCandidate returns the structured subplan when an answer (or
// explicit subplan field) carries { stages, result }; legacy role arrays are
// left untouched for the Worker's original planning selection path.
function planningSubplanCandidate(req: Request): unknown {
  const raw = req.subplan !== undefined ? req.subplan : req.answer
  if (raw === undefined || raw === null || raw === '') return undefined
  let parsed: unknown = raw
  if (typeof raw === 'string') {
    const text = raw.trim()
    if (!text || text[0] !== '{') return undefined
    try {
      parsed = JSON.parse(text)
    } catch {
      return undefined
    }
  }
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const obj = parsed as Record<string, unknown>
    if (Object.hasOwn(obj, 'stages') || Object.hasOwn(obj, 'result')) return obj
  }
  return undefined
}

function findPlanningSlotStage(plan: any, gate: any): Record<string, any> {
  const memberId = String(gate?.member_id ?? gate?.memberId ?? '').trim()
  const stages = Array.isArray(plan?.pipeline?.stages) ? plan.pipeline.stages : []
  const stage = stages.find((item: any) => item && typeof item === 'object' && (item.id === memberId || `${item.id}.plan` === memberId))
  if (!stage || String(stage.kind ?? stage.pattern ?? '') !== 'planning_slot') {
    throw new Error('planning slot stage not found')
  }
  return stage as Record<string, any>
}

export async function planRequest(req: Request, session:string, env=process.env, client:TemporalClientLike=new SdkTemporalClient(env), send=fetch) {
  if (!session) throw new Error('session required')
  const tenant=env.DSH_EXECUTION_TENANT || 'default'
  const headers:Record<string,string>={...executionBackendHeaders(env,tenant),'X-DSH-Session':session,'Content-Type':'application/json'}
  if(env.DSH_PLUGIN_TOKEN)headers.Authorization='Bearer '+env.DSH_PLUGIN_TOKEN
  async function request(url:string, body?:unknown) {
    const attempts = body === undefined ? 3 : 1
    let lastError: unknown
    for (let attempt = 0; attempt < attempts; attempt++) {
      let retryable = true
      try {
        const response=await send(url,{method:body?'POST':'GET',headers,body:body?JSON.stringify(body):undefined,signal:AbortSignal.timeout(10000),redirect:'error'})
        if(!response.ok) {
          if(response.status < 500) retryable = false
          throw new Error('execution service HTTP '+response.status)
        }
        const reply=await response.json() as any
        if(reply.code!==0 || !reply.data) {
          retryable = false
          throw new Error(String(reply.msg || reply.message || ('execution service rejected request (code ' + reply.code + ')')))
        }
        return reply.data
      } catch (error) {
        lastError = error
        if (!retryable || attempt + 1 >= attempts) throw error
        await new Promise(resolve => setTimeout(resolve, 500 * (attempt + 1)))
      }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError ?? 'execution service request failed'))
  }
  if (req.action==='discover') {
    const discovery = await resolveRoleDiscovery(env, headers, send)
    const catalog = discovery.catalog.map(item => ({
      role: item.role, agent_id: item.agent_id, name: item.name, description: item.description,
      runtime_kind: item.runtime_kind, supported_modes: item.supported_modes,
      use_when: item.use_when, avoid_when: item.avoid_when,
      available: item.available, unavailable_reasons: item.unavailable_reasons,
      jobs: item.jobs.map(job => ({
        job_id: job.job_id, job_revision: job.job_revision, name: job.name, description: job.description,
        required_inputs: job.required_inputs, optional_inputs: job.optional_inputs, outputs: job.outputs,
        skills: job.skills, tools: job.tools, read_only: job.read_only,
        input_schema: job.input_schema, output_schema: job.output_schema,
        capability_id: job.capability_id, schema_version: job.schema_version,
      })),
    }))
    return {patterns,api_version:'dsh.plan/v1',roles:Object.keys(discovery.roles).sort(),catalog,catalog_revision:discovery.catalogRevision}
  }
  if(req.action==='register' || req.action==='preview'){
    const discovery = await resolveRoleDiscovery(env, headers, send)
    const compiled=compilePlan(req.plan,discovery.roles)
    validateCatalogSelection(compiled.plan, discovery.catalog)
    if(req.action==='preview') return {hash:compiled.planHash,calls:compiled.calls,members:compiled.manifest.members.map(({member_id,depends_on,role})=>({member_id,depends_on,role})),catalog_revision:discovery.catalogRevision}
    const registerUrl=executionChatRegisterUrl(env)
    if (!registerUrl) throw new Error('invalid chat registration')
    let messageId = req.messageId
    let taskIndex = req.taskIndex
    if (!messageId || taskIndex === undefined || !Number.isSafeInteger(taskIndex) || (taskIndex ?? -1) < 0) {
      const context = await requireChatContext(session, env, send)
      messageId = context.message_id
      if (taskIndex === undefined || !Number.isSafeInteger(taskIndex) || taskIndex < 0) taskIndex = context.next_task_index
    }
    if(compiled.plan.mode!=='dynamic' || !messageId || !Number.isSafeInteger(taskIndex) || taskIndex<0) throw new Error('invalid chat registration')
    const title=typeof req.title==='string'?req.title.trim():''
    const registered=await request(registerUrl,{plan:compiled.plan,message_id:messageId,task_index:taskIndex,...(title?{title}:{})})
    return {status:'registered',run_id:registered.run_id,duplicate:registered.duplicate===true,message_id:messageId,task_index:taskIndex,catalog_revision:discovery.catalogRevision}
  }
  const runId=req.runId
  if(!runId) throw new Error('runId required')
  const url=executionContextUrl(env,{runId,tenant,input:{}})
  if(!url) throw new Error('execution context unavailable')
  const data=await request(url)
  const snapshot=data.orchestration
  const coordinatorSession=typeof data.coordinator_session_id==='string'&&data.coordinator_session_id===''?undefined:data.coordinator_session_id
  if (data.tenant!==tenant || !data.subject || data.run_id!==runId || !(data.session_id===session || (coordinatorSession && coordinatorSession===session)) || data.engine!=='temporal' || data.report_version!==2 || snapshot?.capability!=='async_decision_v1') throw new Error('untrusted run or session')
  const gate=data.decision
  if(req.action==='retry_report'){
    const status=await client.query(tenant,runId)
    const id=status.syncError?.match(/^(\S+) pending receipt$/)?.[1]
    if(!id || !client.retryReport)throw new Error('no pending report')
    await client.retryReport(tenant,runId,id)
    return {status:'repair_submitted',run_id:runId,event_id:id}
  }
  if(req.action==='status') {
    const status=await client.query(tenant,runId)
    const safeGate=gate?Object.fromEntries(Object.entries(gate).filter(([k])=>k!=='proof'&&k!=='artifacts')):undefined
    return {run_id:runId,status:status.status,run_status:data.status,generation:data.generation,decision:safeGate,blocked:status.blocked,controls:(status as any).controls,sync_error:status.syncError}
  }
  if(req.action==='start'){
    if(coordinatorSession && session===coordinatorSession)throw new Error('coordinator session cannot start a plan')
    if(req.plan!==undefined || !['queued','running'].includes(data.status))throw new Error('cannot replace or restart a frozen plan')
    if (!snapshot.grants || typeof snapshot.grants !== 'object' || !snapshot.plan) throw new Error('frozen plan grants missing')
    const liveRoles = await resolveRoleGrants(env, headers, send)
    for (const [role, frozen] of Object.entries(snapshot.grants as Record<string, any>)) {
      const current = liveRoles[role]
      if (!current) throw new Error('role disabled or revoked: ' + role)
      const a = safeProjection(frozen)
      const b = safeProjection(current)
      if (a.family !== b.family || a.read_only !== b.read_only || a.isolated !== b.isolated || a.write_tier !== b.write_tier) throw new Error('role authorization changed: ' + role)
    }
    // Frozen snapshots are trusted history; they may still contain retired
    // stage patterns and must replay with their original semantics.
    const {plan,manifest,planHash}=compilePlan(snapshot.plan,snapshot.grants,{legacy:true})
    for (const member of manifest.members) {
      const meta = member.meta as Record<string, unknown> | undefined
      validateManagedGrantMeta(member.role, meta)
    }
    for (const name of Object.keys(plan.inputs)) if(data.input?.[name]==null) throw new Error('missing input: '+name)
    // Stage-2 resume-from-step: pass preseeded ancestor outputs and one-shot
    // when overrides from the frozen AD snapshot to Temporal. Legacy runs
    // without these keys keep the exact previous start payload.
    const preseeded = snapshot.preseeded_outputs && typeof snapshot.preseeded_outputs === 'object' && !Array.isArray(snapshot.preseeded_outputs)
      ? snapshot.preseeded_outputs as Record<string, unknown> : undefined
    const overrideStages = Array.isArray(snapshot.override_when_stages)
      ? snapshot.override_when_stages.filter((value: unknown): value is string => typeof value === 'string' && value.trim() !== '')
      : undefined
    const startInput: Parameters<typeof client.start>[0] = {
      tenant,runId,subject:data.subject,capability:snapshot.capability,traceId:data.trace_id,manifest,
      planHash:digest([planHash,data.sha256,data.subject,data.input]),input:data.input,reportToAd:true,
      limits:{maxRework:plan.limits.max_rework,maxTotalCalls:plan.limits.max_calls},
      ...(preseeded && Object.keys(preseeded).length > 0 ? { preseeded_outputs: preseeded } : {}),
      ...(overrideStages && overrideStages.length > 0 ? { override_when_stages: overrideStages } : {}),
    }
    const receipt=await client.start(startInput)
    return {status:'accepted',run_id:runId,workflow_id:receipt.workflowId,attached:receipt.existed}
  }
  if(!['request_rework','resume','cancel','pause'].includes(req.action))throw new Error('invalid decision or stale gate')
  // When supplied, gate/generation must match the fresh ledger row. When the
  // coordinator omits them, bind to the fresh gate read for this session
  // instead of failing and leaving the run stuck; stale explicit values still
  // fail closed.
  if(req.expectedGeneration!==undefined && req.expectedGeneration!==data.generation)throw new Error('invalid decision or stale gate')
  if(req.gateId!==undefined && (gate?.gate_id??'')!==req.gateId)throw new Error('invalid decision or stale gate')
  const expectedGateId=req.gateId??gate?.gate_id??''
  const decisionId=req.decisionId||`${req.action}:${runId}:${expectedGateId}:${data.generation}:${gate?.card_id??gate?.member_id??''}`
  if(req.action==='request_rework' && !req.targetMemberId)throw new Error('targetMemberId required')
  let subplanSignal: TemporalControlSignal['subplan']
  if (req.action === 'resume' && gate?.kind === 'planning') {
    const candidate = planningSubplanCandidate(req)
    if (candidate !== undefined) {
      if (!snapshot?.plan || !snapshot?.grants || typeof snapshot.grants !== 'object') throw new Error('frozen plan grants missing')
      const slotStage = findPlanningSlotStage(snapshot.plan, gate)
      const maxStages = Number.isInteger(slotStage.max_stages) ? slotStage.max_stages : 4
      const compiled = compileSubplan(candidate, snapshot.grants as Record<string, any>, {
        allowedAgents: Array.isArray(slotStage.allowed_agents) ? slotStage.allowed_agents.map(String) : [],
        allowedPatterns: Array.isArray(slotStage.allowed_patterns) ? slotStage.allowed_patterns.map(String) : ['parallel_channels'],
        maxStages,
        maxCalls: Number(slotStage.max_calls),
        parentMaxCalls: Number(snapshot.plan?.limits?.max_calls),
        parentInputs: snapshot.plan?.inputs && typeof snapshot.plan.inputs === 'object' ? snapshot.plan.inputs as Record<string, string> : {},
      })
      subplanSignal = {
        stages: compiled.stages,
        result: compiled.result,
        subplan_hash: compiled.hash,
        manifest: compiled.manifest,
      }
    }
  }
  const control:TemporalControlSignal={decisionId,action:req.action as TemporalControlSignal['action'],expectedGeneration:data.generation,
    targetMemberId:req.action==='resume'?gate?.member_id:req.targetMemberId,reason:req.reason,answer:req.answer,gateId:expectedGateId,
    ...(subplanSignal ? { subplan: subplanSignal } : {})}
  if(gate?.card_id && req.action==='resume'){
    if(!gate.answered)throw new Error('card has not been answered')
    control.cardId=gate.card_id
    control.answer=gate.answer
    control.proof=gate.proof
  }
  if(gate?.kind==='human' && req.action==='resume' && (!control.proof || control.answer!=='approve'))throw new Error('verified human approval required')
  if(req.action==='resume' && gate?.artifacts!==undefined){
    if(!Array.isArray(gate.artifacts) || gate.artifacts.some((item: unknown)=>!item || typeof item!=='object' || Array.isArray(item))) throw new Error('invalid gate artifacts')
    if(gate.artifacts.length>0) control.artifacts=gate.artifacts
  }
  await client.signal(tenant,runId,control)
  return {status:'submitted',run_id:runId,decision_id:decisionId}
}
