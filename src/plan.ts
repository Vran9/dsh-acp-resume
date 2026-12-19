import { createHash } from 'node:crypto'
import { Ajv2020 } from 'ajv/dist/2020.js'
import { parse } from 'yaml'
import { planSchema } from './plan-schema.js'
import type { TemporalManifestMember } from './temporal-bridge.js'

const check = new Ajv2020({ strict: true }).compile(planSchema)
export const patterns = ['combined_pipeline','parallel_channels','team_of_reviewers','verbatim_relay','builder_verifier','best_of_n','council_of_models']
export interface AgentGrant {
  family: string
  meta?: Record<string, unknown>
  read_only?: boolean
  isolated?: boolean
}
export type Grants = Record<string, AgentGrant>
export function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value, (_, v) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v)).digest('hex')
}
export function compilePlan(source: unknown, grants: Grants) {
  const parsed = typeof source === 'string' ? parse(source, { maxAliasCount: 0 }) : source
  if (!check(parsed)) throw new Error('invalid plan: ' + JSON.stringify(check.errors?.slice(0, 2)))
  const plan = parsed as Record<string, any>
  const members: TemporalManifestMember[] = []
  const seen = new Map<string, Set<string>>()
  const gates = new Map<string, Record<string,string>>()
  const usedRoles = new Set<string>()
  let calls = 0, slots = 0
  function grant(role: string) {
    if (!Object.hasOwn(grants, role) || !grants[role]?.family) throw new Error('unavailable role: ' + role)
    usedRoles.add(role)
    return grants[role]
  }
  for (const s of plan.pipeline.stages) {
    const id: string = s.id
    const deps: string[] = s.depends_on ?? []
    if (seen.has(id) || deps.some(k => !seen.has(k))) throw new Error('duplicate or forward dependency: ' + id)
    seen.set(id, new Set(deps.flatMap(k => [k, ...seen.get(k)!])))
    for (const ref of [...Object.values<string>(s.inputs),...Object.values<string>(s.verifier_inputs ?? {})]) {
      if (ref === '$candidate') continue
      const [key,field] = ref.split('.')
      if (key === '$input' ? !Object.hasOwn(plan.inputs, field) : !deps.includes(key)) throw new Error('undeclared input: '+ref)
    }
    function add(key:string, op:string, role:string, needs:string[], bindings:Record<string,string>, options:Record<string,unknown>={}) {
      const g = role ? grant(role) : undefined
      if (g) {
        calls++
        if ((options.fresh === true || options.isolated === true) && g.isolated !== true) throw new Error('fresh or isolated runtime required: ' + role)
        if (g.read_only !== true) {
          const approval = bindings.approval?.split('.')[0]
          const actual = Object.fromEntries(Object.entries(bindings).filter(([k])=>k!=='approval'))
          if (plan.mode==='dynamic' || op!=='invoke' || !approval || !gates.has(approval) || digest(gates.get(approval))!==digest(actual))
            throw new Error('unbound approval: '+key)
        }
      }
      const grantMeta = g?.meta && typeof g.meta === 'object' && !Array.isArray(g.meta)
        ? g.meta as Record<string, unknown> : {}
      const stageJobId = typeof s.job_id === 'string' ? s.job_id.trim() : ''
      const stageMeta: Record<string, unknown> = { ...grantMeta, ...(stageJobId ? { job_id: stageJobId } : {}) }
      // A role grant carries the default (first) job's capability_id. When a
      // stage selects another managed job, follow the per-job declaration from
      // the frozen job list so runtime contract checks see the matching
      // revision/capability instead of the stale default job values.
      if (stageJobId) {
        const jobList = Array.isArray((grantMeta as any).job_list) ? ((grantMeta as any).job_list as Array<Record<string, unknown>>) : []
        const selectedJob = jobList.find(job => String(job?.job_id ?? '') === stageJobId)
        if (selectedJob) {
          if (selectedJob.job_revision !== undefined) stageMeta.job_revision = selectedJob.job_revision
          if (selectedJob.capability_id !== undefined) stageMeta.capability_id = selectedJob.capability_id
          if (selectedJob.schema_version !== undefined) stageMeta.schema_version = selectedJob.schema_version
        }
        if (stageMeta.capability_id === grantMeta.job_id) stageMeta.capability_id = stageJobId
      }
      members.push({member_id:key, step_key:key, role:role || 'plan_internal', depends_on:needs,
        parallel_group:id, meta:{...stageMeta, plan_op:op, bindings, output_schema:s.output, ...options}})
    }
    const kind=s.kind ?? s.pattern
    const agents:string[]=s.agents ?? []
    switch(kind) {
      case 'member': add(id,'invoke',s.agent,deps,s.inputs); break
      case 'gate':
        gates.set(id,s.inputs)
        add(id,'human','',deps,s.inputs); break
      case 'planning_slot':
        slots++
        if (s.max_calls<s.allowed_agents.length) throw new Error('slot budget')
        calls+=s.max_calls
        for (const role of s.allowed_agents) if (!grant(role).read_only) throw new Error('slot requires read-only roles')
        add(id+'.plan','planning','',deps,s.inputs,{allowed:s.allowed_agents})
        for (const role of s.allowed_agents) {
          add(id+'.'+role,'optional_invoke',role,[...deps,id+'.plan'],s.inputs,{selector:id+'.plan'})
          calls--
        }
        add(id,'collect','',s.allowed_agents.map((v:string)=>id+'.'+v),{})
        break
      case 'verbatim_relay':
        if (plan.inputs[s.inputs.source.split('.')[1]]!=='message_ref.v1') throw new Error('invalid message reference')
        add(id,'relay','',deps,s.inputs); break
      case 'builder_verifier':
        if (s.builder===s.verifier || !grant(s.builder).read_only) throw new Error('independent builder required')
        if (grant(s.verifier).read_only !== true || grant(s.verifier).isolated !== true) throw new Error('independent verifier requires read-only isolated runtime')
        add(id+'.build','invoke',s.builder,deps,s.inputs)
        add(id,'verify',s.verifier,[...deps,id+'.build'],{...s.verifier_inputs,candidate:id+'.build.output'},{fresh:true})
        break
      case 'best_of_n': {
        if (!grant(s.agent).isolated) throw new Error('isolated runtime required')
        const keys=Array.from({length:s.count},(_,n)=>id+'.candidate'+n)
        for (const key of keys) add(key,'candidate',s.agent,deps,s.inputs,{isolated:true})
        add(id,'select','',keys,{}, {test_suite:s.test_suite})
        break
      }
      case 'council_of_models': {
        if (new Set(agents.map(r=>grant(r).family)).size!==agents.length) throw new Error('distinct model families required')
        if (agents.some(r=>grant(r).isolated !== true || grant(r).read_only !== true)) throw new Error('council requires isolated read-only roles')
        const keys=agents.map((_,n)=>id+'.p'+n)
        agents.forEach((role,n)=>add(keys[n],'proposal',role,deps,s.inputs))
        const reviews=agents.map((_,n)=>id+'.r'+n)
        agents.forEach((role,n)=>add(reviews[n],'peer',role,keys.filter((_,i)=>i!==n),{},{fresh:true}))
        add(id,'council','',[...keys,...reviews],{})
        break
      }
      case 'parallel_channels':
      case 'team_of_reviewers': {
        const keys=agents.map(role=>id+'.'+role)
        agents.forEach((role,n)=>add(keys[n],'channel',role,deps,s.inputs))
        add(id,kind==='parallel_channels'?'collect':'reviews','',keys,{})
        break
      }
      default: throw new Error('unsupported stage: '+id)
    }
  }
  const end=plan.result.split('.')[0]
  if (seen.get(end)?.size!==seen.size-1) throw new Error('orphan stage or invalid result')
  if ((slots>0)!==(plan.mode==='hybrid') || (slots && plan.limits.max_depth!==2)) throw new Error('invalid planning slot')
  if (calls>plan.limits.max_calls) throw new Error('call budget exceeded')
  // Hash only the authorization fields of roles the plan actually uses, so
  // preview (safe projection) and start (full frozen meta) agree.
  const authorization = Object.fromEntries([...usedRoles].sort().map(role => [role, {
    family: String(grants[role]?.family ?? ''),
    read_only: grants[role]?.read_only === true,
    isolated: grants[role]?.isolated === true,
  }]))
  return {plan,manifest:{members},calls,planHash:digest({compiler:'1',plan,grants:authorization})}
}

