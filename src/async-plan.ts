import { compilePlan, digest, patterns } from './plan.js'
import { SdkTemporalClient, executionBackendHeaders, executionChatRegisterUrl, executionContextUrl, executionRolesUrl, type TemporalClientLike, type TemporalControlSignal } from './temporal-bridge.js'

interface Request {
  action:string
  runId?:string
  plan?:string
  decisionId?:string
  gateId?:string
  expectedGeneration?:number
  answer?:string
  targetMemberId?:string
  reason?:string
  taskIndex?:number
  messageId?:string
}
type RoleGrants = Record<string, { family: string; read_only?: boolean; isolated?: boolean; meta?: Record<string, unknown> }>

function envGrants(env: NodeJS.ProcessEnv): RoleGrants {
  const raw = env.DSH_PLAN_GRANTS || '{}'
  const parsed = JSON.parse(raw)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('invalid DSH_PLAN_GRANTS')
  return parsed as RoleGrants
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
        out[role] = {
          family: String(item.family ?? ''),
          read_only: item.read_only === true,
          isolated: item.isolated === true,
        }
      }
    }
  } else {
    for (const [role, grant] of Object.entries(raw)) {
      if (!role.trim() || !grant || typeof grant !== 'object') continue
      const g = grant as any
      out[role.trim()] = {
        family: String(g.family ?? ''),
        read_only: g.read_only === true,
        isolated: g.isolated === true,
      }
    }
  }
  return out
}

async function resolveRoleGrants(
  env: NodeJS.ProcessEnv,
  headers: Record<string, string>,
  send: typeof fetch,
): Promise<{ grants: RoleGrants; authoritative: boolean }> {
  const local = envGrants(env)
  const url = executionRolesUrl(env)
  const explicit = Boolean(env.DSH_EXECUTION_ROLES_URL || env.DSH_ROLES_URL)
  if (!url || !env.DSH_PLUGIN_TOKEN) return { grants: local, authoritative: false }
  try {
    const response = await send(url, { method: 'GET', headers, signal: AbortSignal.timeout(10000), redirect: 'error' })
    if (!response.ok) throw new Error('execution roles HTTP ' + response.status)
    const reply = await response.json() as any
    if (reply?.code !== 0 || !reply.data) throw new Error('execution roles rejected request')
    const remote = normalizeRoleGrants(reply.data)
    if (!remote) throw new Error('execution roles response missing roles')
    return { grants: { ...local, ...remote }, authoritative: true }
  } catch (error) {
    if (explicit) throw error
    return { grants: local, authoritative: false }
  }
}

function safeProjection(grant: any): { family: string; read_only: boolean; isolated: boolean } {
  return {
    family: String(grant?.family ?? ''),
    read_only: grant?.read_only === true,
    isolated: grant?.isolated === true,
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

export async function planRequest(req: Request, session:string, env=process.env, client:TemporalClientLike=new SdkTemporalClient(env), send=fetch) {
  if (!session) throw new Error('session required')
  const tenant=env.DSH_EXECUTION_TENANT || 'default'
  const headers:Record<string,string>={...executionBackendHeaders(env,tenant),'X-DSH-Session':session,'Content-Type':'application/json'}
  if(env.DSH_PLUGIN_TOKEN)headers.Authorization='Bearer '+env.DSH_PLUGIN_TOKEN
  async function request(url:string, body?:unknown) {
    const response=await send(url,{method:body?'POST':'GET',headers,body:body?JSON.stringify(body):undefined,signal:AbortSignal.timeout(10000),redirect:'error'})
    if(!response.ok) throw new Error('execution service HTTP '+response.status)
    const reply=await response.json() as any
    if(reply.code!==0 || !reply.data) throw new Error('execution service rejected request')
    return reply.data
  }
  if (req.action==='discover') {
    const roles = await resolveRoleGrants(env, headers, send)
    return {patterns,api_version:'dsh.plan/v1',roles:Object.keys(roles.grants).sort()}
  }
  if(req.action==='register' || req.action==='preview'){
    const roles = await resolveRoleGrants(env, headers, send)
    const compiled=compilePlan(req.plan,roles.grants)
    if(req.action==='preview') return {hash:compiled.planHash,calls:compiled.calls,members:compiled.manifest.members.map(({member_id,depends_on,role})=>({member_id,depends_on,role}))}
    const registerUrl=executionChatRegisterUrl(env)
    if(env.DSH_PLAN_ENABLED==='drain' || compiled.plan.mode!=='dynamic' || !req.messageId || !registerUrl || !Number.isSafeInteger(req.taskIndex) || (req.taskIndex ?? -1)<0) throw new Error('invalid chat registration')
    const registered=await request(registerUrl,{plan:compiled.plan,message_id:req.messageId,task_index:req.taskIndex})
    return {status:'registered',run_id:registered.run_id}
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
    const safeGate=gate?Object.fromEntries(Object.entries(gate).filter(([k])=>k!=='proof')):undefined
    return {run_id:runId,status:status.status,run_status:data.status,generation:data.generation,decision:safeGate,blocked:status.blocked,controls:(status as any).controls,sync_error:status.syncError}
  }
  if(req.action==='start'){
    if(coordinatorSession && session===coordinatorSession)throw new Error('coordinator session cannot start a plan')
    if(req.plan!==undefined || !['queued','running'].includes(data.status))throw new Error('cannot replace or restart a frozen plan')
    if (!snapshot.grants || typeof snapshot.grants !== 'object' || !snapshot.plan) throw new Error('frozen plan grants missing')
    const liveRoles = await resolveRoleGrants(env, headers, send)
    if (liveRoles.authoritative) {
      for (const [role, frozen] of Object.entries(snapshot.grants as Record<string, any>)) {
        const current = liveRoles.grants[role]
        if (!current) throw new Error('role disabled or revoked: ' + role)
        const a = safeProjection(frozen)
        const b = safeProjection(current)
        if (a.family !== b.family || a.read_only !== b.read_only || a.isolated !== b.isolated) throw new Error('role authorization changed: ' + role)
      }
    }
    const {plan,manifest,planHash}=compilePlan(snapshot.plan,snapshot.grants)
    for (const member of manifest.members) {
      const meta = member.meta as Record<string, unknown> | undefined
      validateManagedGrantMeta(member.role, meta)
    }
    for (const name of Object.keys(plan.inputs)) if(data.input?.[name]==null) throw new Error('missing input: '+name)
    const receipt=await client.start({tenant,runId,subject:data.subject,capability:snapshot.capability,traceId:data.trace_id,manifest,
      planHash:digest([planHash,data.sha256,data.subject,data.input]),input:data.input,reportToAd:true,
      limits:{maxRework:plan.limits.max_rework,maxTotalCalls:plan.limits.max_calls}})
    return {status:'accepted',run_id:runId,workflow_id:receipt.workflowId,attached:receipt.existed}
  }
  if(!['request_rework','resume','cancel','pause'].includes(req.action) || !req.decisionId || req.expectedGeneration!==data.generation || (gate?.gate_id??'')!==(req.gateId??''))throw new Error('invalid decision or stale gate')
  if(req.action==='request_rework' && !req.targetMemberId)throw new Error('targetMemberId required')
  const control:TemporalControlSignal={decisionId:req.decisionId,action:req.action as TemporalControlSignal['action'],expectedGeneration:data.generation,
    targetMemberId:req.action==='resume'?gate?.member_id:req.targetMemberId,reason:req.reason,answer:req.answer,gateId:req.gateId}
  if(gate?.card_id && req.action==='resume'){
    if(!gate.answered)throw new Error('card has not been answered')
    control.cardId=gate.card_id
    control.answer=gate.answer
    control.proof=gate.proof
  }
  if(gate?.kind==='human' && req.action==='resume' && (!control.proof || control.answer!=='approve'))throw new Error('verified human approval required')
  await client.signal(tenant,runId,control)
  return {status:'submitted',run_id:runId,decision_id:req.decisionId}
}
