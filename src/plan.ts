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
// Mirrors ad-dispatch execution.grantSupportsJob: when a frozen grant carries
// job metadata, a stage job_id must be listed there.
export function grantSupportsJob(grant: any, jobId: string): boolean {
  const meta = grant?.meta && typeof grant.meta === 'object' && !Array.isArray(grant.meta)
    ? grant.meta as Record<string, any> : undefined
  if (!meta) return true
  const declared = typeof meta.job_id === 'string' ? meta.job_id.trim() : ''
  if (declared === jobId) return true
  const names = meta.job_names
  if (names && typeof names === 'object' && !Array.isArray(names) && Object.keys(names).length > 0) return Object.hasOwn(names, jobId)
  const list = Array.isArray(meta.job_list) ? meta.job_list : []
  if (list.length > 0) return list.some((job: any) => String(job?.job_id ?? '').trim() === jobId)
  // Legacy grant meta may carry only a default job_id label without the
  // job_names/job_list catalog; catalog selection enforces per-job authorization.
  return true
}
const STEP_SCHEMA_KEYWORDS = new Set([
  'type', 'properties', 'required', 'additionalProperties', 'enum', 'items',
  'minLength', 'maxLength', 'pattern', 'minimum', 'maximum', 'minItems', 'maxItems',
  'uniqueItems', 'description', 'title', 'default', 'examples',
])
const STEP_SCHEMA_TYPES = new Set(['object', 'array', 'string', 'boolean', 'integer', 'number', 'null'])
function isPlainObject(value: unknown): value is Record<string, any> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}
function schemaTypeMatches(type: string, value: unknown): boolean {
  switch (type) {
    case 'object': return isPlainObject(value)
    case 'array': return Array.isArray(value)
    case 'string': return typeof value === 'string'
    case 'boolean': return typeof value === 'boolean'
    case 'integer': return typeof value === 'number' && Number.isInteger(value)
    case 'number': return typeof value === 'number' && Number.isFinite(value)
    case 'null': return value === null
    default: return false
  }
}
// Same finite Draft-7 subset accepted by Go protocol.ValidateSchema for
// step-level input_schema/output_schema overrides.
function validateStepSchema(schema: unknown, path: string, depth: number): void {
  if (!isPlainObject(schema) || depth > 32) throw new Error(`invalid plan schema: ${path} must be an object schema`)
  for (const key of Object.keys(schema)) {
    if (!STEP_SCHEMA_KEYWORDS.has(key)) throw new Error(`invalid plan schema: ${path} keyword "${key}" is not supported`)
  }
  const type = schema.type
  if (typeof type !== 'string' || !STEP_SCHEMA_TYPES.has(type)) throw new Error(`invalid plan schema: ${path} requires a supported type`)
  if (type === 'object') {
    if (schema.properties !== undefined) {
      if (!isPlainObject(schema.properties)) throw new Error(`invalid plan schema: ${path}.properties must be an object`)
      for (const [name, child] of Object.entries(schema.properties)) {
        if (!name.trim()) throw new Error(`invalid plan schema: ${path}.properties contains empty key`)
        validateStepSchema(child, `${path}.properties.${name}`, depth + 1)
      }
    }
    if (schema.required !== undefined) {
      if (!Array.isArray(schema.required)) throw new Error(`invalid plan schema: ${path}.required must be an array`)
      const props = isPlainObject(schema.properties) ? schema.properties : undefined
      const seen = new Set<string>()
      for (const name of schema.required) {
        if (typeof name !== 'string' || !name.trim()) throw new Error(`invalid plan schema: ${path}.required entries must be non-empty strings`)
        if (seen.has(name)) throw new Error(`invalid plan schema: ${path}.required contains duplicate "${name}"`)
        seen.add(name)
        if (props && !Object.hasOwn(props, name)) throw new Error(`invalid plan schema: ${path}.required references unknown property "${name}"`)
      }
    }
    if (schema.additionalProperties !== undefined && typeof schema.additionalProperties !== 'boolean') {
      throw new Error(`invalid plan schema: ${path}.additionalProperties must be boolean`)
    }
  }
  if (type === 'array') {
    if (!isPlainObject(schema.items)) throw new Error(`invalid plan schema: ${path}.items must be a single schema object`)
    validateStepSchema(schema.items, `${path}.items`, depth + 1)
  }
  if (schema.enum !== undefined) {
    if (!Array.isArray(schema.enum) || schema.enum.length === 0) throw new Error(`invalid plan schema: ${path}.enum must be a non-empty array`)
    const seen = new Set<string>()
    for (const item of schema.enum) {
      const key = JSON.stringify(item)
      if (seen.has(key)) throw new Error(`invalid plan schema: ${path}.enum contains duplicate value`)
      seen.add(key)
      if (!schemaTypeMatches(type, item)) throw new Error(`invalid plan schema: ${path}.enum value does not match type ${type}`)
    }
  }
  if (schema.pattern !== undefined) {
    if (typeof schema.pattern !== 'string') throw new Error(`invalid plan schema: ${path}.pattern must be a string`)
    try { new RegExp(schema.pattern) } catch { throw new Error(`invalid plan schema: ${path}.pattern is invalid`) }
  }
  for (const key of ['minLength', 'maxLength', 'minItems', 'maxItems', 'minimum', 'maximum']) {
    if (schema[key] !== undefined && (typeof schema[key] !== 'number' || !Number.isFinite(schema[key]))) {
      throw new Error(`invalid plan schema: ${path}.${key} must be a number`)
    }
  }
  for (const key of ['minLength', 'maxLength', 'minItems', 'maxItems']) {
    if (schema[key] !== undefined && (schema[key] < 0 || !Number.isInteger(schema[key]))) {
      throw new Error(`invalid plan schema: ${path}.${key} must be a non-negative integer`)
    }
  }
  if (schema.uniqueItems !== undefined && typeof schema.uniqueItems !== 'boolean') {
    throw new Error(`invalid plan schema: ${path}.uniqueItems must be boolean`)
  }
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
    for (const ref of [...Object.values<string>(s.inputs ?? {}),...Object.values<string>(s.verifier_inputs ?? {})]) {
      if (ref === '$candidate') continue
      const [key,field] = ref.split('.')
      if (key === '$input' ? !Object.hasOwn(plan.inputs, field) : !deps.includes(key)) throw new Error('undeclared input: '+ref)
    }
    const stageInputs: Record<string,string> = s.inputs && typeof s.inputs === 'object' && !Array.isArray(s.inputs) ? s.inputs : {}
    const memberBindings: Record<string,string> = { ...stageInputs }
    if (typeof s.task === 'string' && s.task.trim()) memberBindings.task = '$literal.' + s.task
    const contractMeta: Record<string, unknown> = {}
    if (s.input_schema && typeof s.input_schema === 'object' && !Array.isArray(s.input_schema)) contractMeta.input_schema = s.input_schema
    if (s.output_schema && typeof s.output_schema === 'object' && !Array.isArray(s.output_schema)) contractMeta.output_schema = s.output_schema
    for (const key of ['input_schema', 'output_schema'] as const) {
      if (s[key] !== undefined) validateStepSchema(s[key], `$.stage.${id}.${key}`, 0)
    }
    function add(key:string, op:string, role:string, needs:string[], bindings:Record<string,string>, options:Record<string,unknown>={}, approvalBindings:Record<string,string> = bindings) {
      const g = role ? grant(role) : undefined
      if (g) {
        calls++
        const stageJobId = typeof s.job_id === 'string' ? s.job_id.trim() : ''
        if (stageJobId && !grantSupportsJob(g, stageJobId)) throw new Error('job not authorized for role ' + role + ': ' + stageJobId)
        if ((options.fresh === true || options.isolated === true) && g.isolated !== true) throw new Error('fresh or isolated runtime required: ' + role)
        if (g.read_only !== true) {
          const approval = approvalBindings.approval?.split('.')[0]
          const actual = Object.fromEntries(Object.entries(approvalBindings).filter(([k])=>k!=='approval'))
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
        parallel_group:id, meta:{...stageMeta, plan_op:op, bindings, output_type:s.output, ...(role ? contractMeta : {}), ...options}})
    }
    const kind=s.kind ?? s.pattern
    const agents:string[]=s.agents ?? []
    switch(kind) {
      case 'member':
        if (!Object.keys(stageInputs).length && !(typeof s.task === 'string' && s.task.trim()))
          throw new Error('member requires inputs or task: ' + id)
        add(id,'invoke',s.agent,deps,memberBindings,{},stageInputs); break
      case 'gate':
        gates.set(id,stageInputs)
        add(id,'human','',deps,stageInputs); break
      case 'planning_slot':
        slots++
        if (s.max_calls<s.allowed_agents.length) throw new Error('slot budget')
        calls+=s.max_calls
        for (const role of s.allowed_agents) if (!grant(role).read_only) throw new Error('slot requires read-only roles')
        add(id+'.plan','planning','',deps,stageInputs,{allowed:s.allowed_agents})
        for (const role of s.allowed_agents) {
          add(id+'.'+role,'optional_invoke',role,[...deps,id+'.plan'],stageInputs,{selector:id+'.plan'})
          calls--
        }
        add(id,'collect','',s.allowed_agents.map((v:string)=>id+'.'+v),{})
        break
      case 'verbatim_relay':
        if (plan.inputs[stageInputs.source.split('.')[1]]!=='message_ref.v1') throw new Error('invalid message reference')
        add(id,'relay','',deps,stageInputs); break
      case 'builder_verifier':
        if (s.builder===s.verifier || !grant(s.builder).read_only) throw new Error('independent builder required')
        if (grant(s.verifier).read_only !== true || grant(s.verifier).isolated !== true) throw new Error('independent verifier requires read-only isolated runtime')
        add(id+'.build','invoke',s.builder,deps,stageInputs)
        add(id,'verify',s.verifier,[...deps,id+'.build'],{...s.verifier_inputs,candidate:id+'.build.output'},{fresh:true})
        break
      case 'best_of_n': {
        if (!grant(s.agent).isolated) throw new Error('isolated runtime required')
        const keys=Array.from({length:s.count},(_,n)=>id+'.candidate'+n)
        for (const key of keys) add(key,'candidate',s.agent,deps,stageInputs,{isolated:true})
        add(id,'select','',keys,{}, {test_suite:s.test_suite})
        break
      }
      case 'council_of_models': {
        if (new Set(agents.map(r=>grant(r).family)).size!==agents.length) throw new Error('distinct model families required')
        if (agents.some(r=>grant(r).isolated !== true || grant(r).read_only !== true)) throw new Error('council requires isolated read-only roles')
        const keys=agents.map((_,n)=>id+'.p'+n)
        agents.forEach((role,n)=>add(keys[n],'proposal',role,deps,stageInputs))
        const reviews=agents.map((_,n)=>id+'.r'+n)
        agents.forEach((role,n)=>add(reviews[n],'peer',role,keys.filter((_,i)=>i!==n),{},{fresh:true}))
        add(id,'council','',[...keys,...reviews],{})
        break
      }
      case 'parallel_channels':
      case 'team_of_reviewers': {
        const keys=agents.map(role=>id+'.'+role)
        agents.forEach((role,n)=>add(keys[n],'channel',role,deps,stageInputs))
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

