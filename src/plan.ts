import { createHash } from 'node:crypto'
import { Ajv2020 } from 'ajv/dist/2020.js'
import { parse } from 'yaml'
import { planSchema } from './plan-schema.js'
import type { TemporalManifestMember } from './temporal-bridge.js'

const check = new Ajv2020({ strict: true }).compile(planSchema)
export const patterns = ['combined_pipeline','parallel_channels','verbatim_relay']
export const PLANNING_SLOT_PATTERNS = ['member', 'parallel_channels'] as const
// Frozen pre-retirement plans may still declare these in their frozen slot
// whitelist; new plans are rejected by the admission check above.
const LEGACY_PLANNING_SLOT_PATTERNS = ['member', 'parallel_channels', 'team_of_reviewers', 'builder_verifier'] as const
const RETIRED_PATTERNS = new Set(['team_of_reviewers', 'council_of_models', 'best_of_n', 'builder_verifier'])
export interface CompilePlanOptions {
  /** Trusted frozen snapshot replay only; new plans must not set this. */
  legacy?: boolean
}
export type WriteTier = 'read_only' | 'safe_write' | 'high_risk_write'
export interface AgentGrant {
  family: string
  meta?: Record<string, unknown>
  read_only?: boolean
  isolated?: boolean
  write_tier?: string
}
export type Grants = Record<string, AgentGrant>
// writeTier resolves the effective write tier. Explicit write_tier wins and
// must be valid; otherwise the legacy read_only flag is the strict fallback.
export function writeTier(grant: AgentGrant | undefined): WriteTier {
  if (!grant) return 'read_only'
  if (grant.write_tier !== undefined) {
    const tier = grant.write_tier
    if (tier !== 'read_only' && tier !== 'safe_write' && tier !== 'high_risk_write') {
      throw new Error('invalid write_tier: ' + String(tier))
    }
    if (grant.read_only === true && tier !== 'read_only') throw new Error(`read_only 与 write_tier=${tier} 冲突`)
    if (grant.read_only === false && tier === 'read_only') throw new Error(`read_only 与 write_tier=${tier} 冲突`)
    return tier
  }
  return grant.read_only === true ? 'read_only' : 'high_risk_write'
}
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
  'uniqueItems', 'description', 'title', 'default', 'examples', 'nullable', 'oneOf',
])
const STEP_SCHEMA_TYPES = new Set(['object', 'array', 'string', 'boolean', 'integer', 'number', 'null'])
const ONEOF_COMPANION_KEYWORDS = new Set(['oneOf', 'nullable', 'description', 'title', 'default', 'examples'])
function isPlainObject(value: unknown): value is Record<string, any> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}
// Validate the trusted grant metadata entry for the selected job. Only the
// authorization snapshot may supply this; stage/model input cannot.
function validateExpertReviewEntry(raw: unknown, role: string, jobId: string): Record<string, unknown> {
  const where = `expert_review_by_job.${jobId} (${role})`
  if (!isPlainObject(raw)) throw new Error(`invalid ${where}: must be an object`)
  if (raw.version !== 1) throw new Error(`invalid ${where}.version`)
  if (raw.mode !== 'off' && raw.mode !== 'auto' && raw.mode !== 'required') throw new Error(`invalid ${where}.mode`)
  if (!Array.isArray(raw.perspectives) || raw.perspectives.some(p => typeof p !== 'string' || !p.trim())) {
    throw new Error(`invalid ${where}.perspectives`)
  }
  if (new Set(raw.perspectives).size !== raw.perspectives.length) throw new Error(`invalid ${where}.perspectives: duplicate`)
  for (const key of ['max_tasks', 'max_parallel', 'max_requests', 'timeout_ms']) {
    const value = raw[key]
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) throw new Error(`invalid ${where}.${key}`)
  }
  if ((raw.max_parallel as number) > (raw.max_tasks as number)) throw new Error(`invalid ${where}.max_parallel exceeds max_tasks`)
  return { ...raw }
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
// step-level input_schema/output_schema overrides, including nullable and the
// restricted top-level oneOf (2..8 object branches, never nested).
function validateStepSchema(schema: unknown, path: string, depth: number, allowOneOf = true): void {
  if (!isPlainObject(schema) || depth > 32) throw new Error(`invalid plan schema: ${path} must be an object schema`)
  for (const key of Object.keys(schema)) {
    if (!STEP_SCHEMA_KEYWORDS.has(key)) throw new Error(`invalid plan schema: ${path} keyword "${key}" is not supported`)
  }
  if (schema.nullable !== undefined && typeof schema.nullable !== 'boolean') {
    throw new Error(`invalid plan schema: ${path}.nullable must be boolean`)
  }
  if (schema.oneOf !== undefined) {
    if (!allowOneOf) throw new Error(`invalid plan schema: ${path}.oneOf must not be nested inside another oneOf branch`)
    for (const key of Object.keys(schema)) {
      if (!ONEOF_COMPANION_KEYWORDS.has(key)) {
        throw new Error(`invalid plan schema: ${path} keyword "${key}" cannot be combined with oneOf`)
      }
    }
    if (!Array.isArray(schema.oneOf) || schema.oneOf.length < 2 || schema.oneOf.length > 8) {
      throw new Error(`invalid plan schema: ${path}.oneOf must be an array of 2..8 object schema branches`)
    }
    schema.oneOf.forEach((branch: unknown, index: number) => {
      const branchPath = `${path}.oneOf[${index}]`
      if (!isPlainObject(branch)) throw new Error(`invalid plan schema: ${branchPath} must be a schema object`)
      validateStepSchema(branch, branchPath, depth + 1, false)
      if (branch.type !== 'object') throw new Error(`invalid plan schema: ${branchPath} must declare type object`)
    })
    return
  }
  const type = schema.type
  if (typeof type !== 'string' || !STEP_SCHEMA_TYPES.has(type)) throw new Error(`invalid plan schema: ${path} requires a supported type`)
  if (type === 'object') {
    if (schema.properties !== undefined) {
      if (!isPlainObject(schema.properties)) throw new Error(`invalid plan schema: ${path}.properties must be an object`)
      for (const [name, child] of Object.entries(schema.properties)) {
        if (!name.trim()) throw new Error(`invalid plan schema: ${path}.properties contains empty key`)
        validateStepSchema(child, `${path}.properties.${name}`, depth + 1, allowOneOf)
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
    validateStepSchema(schema.items, `${path}.items`, depth + 1, allowOneOf)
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

const MAX_PATH_DEPTH = 5
const MAX_LITERAL_BYTES = 4096
const ID_RE = /^[a-z][a-z0-9_]*$/
const PATH_SEGMENT_RE = /^[a-zA-Z0-9_]+$/
const RESERVED_PATH_SEGMENTS = new Set(['__proto__', 'prototype', 'constructor'])
const WHEN_OPS = new Set(['eq', 'neq', 'in', 'not_in', 'exists', 'not_exists', 'gt', 'gte', 'lt', 'lte'])

type ParsedRef = { kind: 'input' | 'literal' | 'stage'; root: string; path: string[]; literal: string }

function isBasicWhenValue(value: unknown): boolean {
  return typeof value === 'string' || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))
}

function validatePathSegments(root: string, path: string[]): void {
  if (RESERVED_PATH_SEGMENTS.has(root)) throw new Error(`路径段 "${root}" 为保留字段名`)
  if (path.length > MAX_PATH_DEPTH) throw new Error(`字段路径最多支持 ${MAX_PATH_DEPTH} 级属性段`)
  for (const segment of path) {
    if (!segment || !PATH_SEGMENT_RE.test(segment)) throw new Error(`字段路径段 "${segment}" 格式无效`)
    if (RESERVED_PATH_SEGMENTS.has(segment)) throw new Error(`路径段 "${segment}" 为保留字段名`)
  }
}

function parsePlanRef(ref: string): ParsedRef {
  if (ref.startsWith('$literal.')) {
    const literal = ref.slice('$literal.'.length)
    if (!literal) throw new Error('$literal 常量不能为空')
    if (Buffer.byteLength(literal, 'utf8') > MAX_LITERAL_BYTES) throw new Error(`$literal 常量长度不能超过 ${MAX_LITERAL_BYTES} 字节`)
    return { kind: 'literal', root: '', path: [], literal }
  }
  if (ref.startsWith('$input.')) {
    const parts = ref.split('.')
    const root = parts[1] ?? ''
    if (!ID_RE.test(root)) throw new Error('输入引用格式无效: ' + ref)
    const path = parts.slice(2)
    validatePathSegments(root, path)
    return { kind: 'input', root, path, literal: '' }
  }
  const parts = ref.split('.')
  if (parts.length < 2 || parts[1] !== 'output') throw new Error('引用格式无效: ' + ref)
  const root = parts[0]
  if (!ID_RE.test(root)) throw new Error('阶段引用格式无效: ' + ref)
  const path = parts.slice(2)
  validatePathSegments(root, path)
  return { kind: 'stage', root, path, literal: '' }
}

function closedOutputProperties(schema: any): Record<string, any> | null {
  if (!isPlainObject(schema) || schema.type !== 'object' || schema.additionalProperties !== false) return null
  if (!isPlainObject(schema.properties)) return null
  return schema.properties
}

function checkOutputFieldPath(outputSchemas: Map<string, any>, stageId: string, path: string[]): void {
  if (!path.length) return
  let current = outputSchemas.get(stageId)
  if (!current) return
  const walked: string[] = []
  for (const segment of path) {
    const props = closedOutputProperties(current)
    if (!props) return
    walked.push(segment)
    if (!Object.hasOwn(props, segment)) throw new Error(`引用的上游阶段 ${stageId} 不存在输出字段 ${walked.join('.')}`)
    current = props[segment]
  }
}

function validateWhenLeaf(leaf: any, plan: Record<string, any>, deps: string[], outputSchemas: Map<string, any>): void {
  if (!isPlainObject(leaf)) throw new Error('when 条件必须是对象')
  for (const key of Object.keys(leaf)) {
    if (key !== 'ref' && key !== 'op' && key !== 'value') throw new Error(`when 条件不支持字段 ${key}`)
  }
  if (typeof leaf.ref !== 'string' || !leaf.ref.trim()) throw new Error('when 条件缺少 ref')
  const parsed = parsePlanRef(leaf.ref)
  if (parsed.kind === 'literal') throw new Error('when.ref 不能使用 $literal 常量')
  if (parsed.kind === 'input') {
    if (!isPlainObject(plan.inputs) || !Object.hasOwn(plan.inputs, parsed.root)) {
      throw new Error(`when.ref 引用了未声明的顶层输入 ${parsed.root}`)
    }
  } else {
    if (!deps.includes(parsed.root)) throw new Error(`when.ref 引用的阶段 ${parsed.root} 必须写入直接 depends_on`)
    checkOutputFieldPath(outputSchemas, parsed.root, parsed.path)
  }
  if (typeof leaf.op !== 'string' || !WHEN_OPS.has(leaf.op)) throw new Error(`when.op 不支持: ${String(leaf.op)}`)
  const hasValue = Object.hasOwn(leaf, 'value')
  switch (leaf.op) {
    case 'exists':
    case 'not_exists':
      if (hasValue) throw new Error(`when.op=${leaf.op} 不允许携带 value`)
      break
    case 'in':
    case 'not_in':
      if (!hasValue) throw new Error(`when.op=${leaf.op} 需要 value 数组`)
      if (!Array.isArray(leaf.value) || leaf.value.length < 1 || leaf.value.length > 32) {
        throw new Error(`when.op=${leaf.op} 的 value 必须是 1..32 项的数组`)
      }
      for (const item of leaf.value) {
        if (!isBasicWhenValue(item)) throw new Error(`when.op=${leaf.op} 的 value 只能包含字符串、数字或布尔值`)
      }
      break
    case 'gt':
    case 'gte':
    case 'lt':
    case 'lte':
      if (!hasValue || typeof leaf.value !== 'number' || !Number.isFinite(leaf.value)) throw new Error(`when.op=${leaf.op} 的 value 必须是数字`)
      break
    default: // eq / neq
      if (!hasValue || (leaf.value !== null && !isBasicWhenValue(leaf.value))) {
        throw new Error(`when.op=${leaf.op} 的 value 必须是字符串、数字、布尔值或 null`)
      }
  }
}

function validateWhenNode(node: any, plan: Record<string, any>, deps: string[], outputSchemas: Map<string, any>): void {
  if (!isPlainObject(node)) throw new Error('when 必须是对象')
  for (const groupKey of ['all', 'any']) {
    if (!Object.hasOwn(node, groupKey)) continue
    if (Object.keys(node).length !== 1) throw new Error(`when 的 ${groupKey} 组合不能同时声明其它字段`)
    const items = node[groupKey]
    if (!Array.isArray(items) || items.length < 1 || items.length > 8) throw new Error(`when.${groupKey} 必须是 1..8 个叶子条件数组`)
    items.forEach((item: any, index: number) => {
      if (!isPlainObject(item)) throw new Error(`when.${groupKey}[${index}] 必须是条件对象`)
      for (const nested of ['all', 'any']) {
        if (Object.hasOwn(item, nested)) throw new Error(`when.${groupKey}[${index}] 禁止嵌套 ${nested}`)
      }
      validateWhenLeaf(item, plan, deps, outputSchemas)
    })
    return
  }
  validateWhenLeaf(node, plan, deps, outputSchemas)
}

// optional_agents must be a non-empty proper subset of agents so at least one
// required core channel always remains in every parallel group.
function validateOptionalAgents(s: any, agents: string[]): Set<string> {
  const out = new Set<string>()
  if (s.optional_agents === undefined) return out
  if (!Array.isArray(s.optional_agents) || s.optional_agents.length < 1) throw new Error('optional_agents 必须是非空数组')
  const declared = new Set(agents)
  for (const item of s.optional_agents) {
    if (typeof item !== 'string' || !ID_RE.test(item)) throw new Error('optional_agents 元素格式无效')
    if (out.has(item)) throw new Error(`optional_agents 不允许重复 ${item}`)
    out.add(item)
    if (!declared.has(item)) throw new Error(`optional_agents 角色 ${item} 不在 agents 中`)
  }
  if (out.size >= declared.size) throw new Error('optional_agents 至少保留 1 个必选核心角色，禁止全部设为可选')
  return out
}

function validateAllowSkippedDeps(s: any, deps: string[]): Set<string> {
  const out = new Set<string>()
  if (s.allow_skipped_deps === undefined) return out
  if (!Array.isArray(s.allow_skipped_deps) || s.allow_skipped_deps.length < 1) throw new Error('allow_skipped_deps 必须是非空数组')
  for (const item of s.allow_skipped_deps) {
    if (typeof item !== 'string' || !ID_RE.test(item)) throw new Error('allow_skipped_deps 元素格式无效')
    if (out.has(item)) throw new Error(`allow_skipped_deps 不允许重复 ${item}`)
    if (!deps.includes(item)) throw new Error(`allow_skipped_deps 只能引用直接依赖阶段 ${item}`)
    out.add(item)
  }
  return out
}

export function compilePlan(source: unknown, grants: Grants, options: CompilePlanOptions = {}) {
  const parsed = typeof source === 'string' ? parse(source, { maxAliasCount: 0 }) : source
  const legacy = options.legacy === true
  if (!legacy && isPlainObject(parsed) && isPlainObject(parsed.pipeline) && Array.isArray(parsed.pipeline.stages)) {
    for (const stage of parsed.pipeline.stages) {
      const kind = isPlainObject(stage) ? stage.kind ?? stage.pattern : undefined
      if (typeof kind === 'string' && RETIRED_PATTERNS.has(kind)) {
        throw new Error(`retired plan pattern ${kind}; use member, parallel_channels, gate, verbatim_relay or a restricted planning_slot`)
      }
    }
  }
  if (!check(parsed)) throw new Error('invalid plan: ' + JSON.stringify(check.errors?.slice(0, 2)))
  const plan = parsed as Record<string, any>
  for (const key of Object.keys(isPlainObject(plan.inputs) ? plan.inputs : {})) {
    if (RESERVED_PATH_SEGMENTS.has(key)) throw new Error(`顶层输入名 "${key}" 是保留字段名`)
  }
  const members: TemporalManifestMember[] = []
  const seen = new Map<string, Set<string>>()
  const gates = new Map<string, { inputs: Record<string,string>; scope: string[] }>()
  const usedRoles = new Set<string>()
  const outputSchemas = new Map<string, any>()
  const maySkip = new Map<string, boolean>()
  const stageHasWhen = new Map<string, boolean>()
  const stageAllow = new Map<string, Set<string>>()
  const stageDeps = new Map<string, string[]>()
  let calls = 0, slots = 0
  function grant(role: string) {
    if (!Object.hasOwn(grants, role) || !grants[role]?.family) throw new Error('unavailable role: ' + role)
    usedRoles.add(role)
    return grants[role]
  }
  for (const s of plan.pipeline.stages) {
    const id: string = s.id
    if (RESERVED_PATH_SEGMENTS.has(id)) throw new Error(`阶段标识 "${id}" 是保留字段名`)
    if (Array.isArray(s.readable_artifacts)) {
      for (const key of s.readable_artifacts) {
        if (typeof key === 'string' && RESERVED_PATH_SEGMENTS.has(key)) {
          throw new Error(`阶段 ${id} 的 readable_artifacts 不能包含保留名称 ${key}`)
        }
      }
    }
    const deps: string[] = s.depends_on ?? []
    if (seen.has(id) || deps.some(k => !seen.has(k))) throw new Error('duplicate or forward dependency: ' + id)
    seen.set(id, new Set(deps.flatMap(k => [k, ...seen.get(k)!])))
    for (const key of ['input_schema', 'output_schema'] as const) {
      if (s[key] !== undefined) validateStepSchema(s[key], `$.stage.${id}.${key}`, 0)
    }
    if (s.output_schema && typeof s.output_schema === 'object' && !Array.isArray(s.output_schema)) {
      outputSchemas.set(id, s.output_schema)
    }
    if (typeof s.task === 'string' && Buffer.byteLength(s.task.trim(), 'utf8') > MAX_LITERAL_BYTES) {
      throw new Error(`任务说明 task 不能超过 ${MAX_LITERAL_BYTES} 字节: ${id}`)
    }
    const allowSkipped = validateAllowSkippedDeps(s, deps)
    let hasWhen = false
    if (s.when !== undefined) {
      if (plan.mode !== 'fixed' && plan.mode !== 'hybrid') throw new Error(`when 仅支持 fixed/hybrid 模式: ${id}`)
      validateWhenNode(s.when, plan, deps, outputSchemas)
      hasWhen = true
    }
    for (const ref of [...Object.values<string>(s.inputs ?? {}), ...Object.values<string>(s.verifier_inputs ?? {})]) {
      if (ref === '$candidate') continue
      const parsedRef = parsePlanRef(ref)
      if (parsedRef.kind === 'literal') {
        if ((s.kind ?? s.pattern) === 'verbatim_relay') throw new Error('verbatim_relay 只能引用 $input.<message_ref.v1>')
        continue
      }
      if (parsedRef.kind === 'input') {
        if (!Object.hasOwn(plan.inputs, parsedRef.root)) throw new Error('undeclared input: ' + ref)
        continue
      }
      if (!deps.includes(parsedRef.root)) throw new Error('undeclared input: ' + ref)
      checkOutputFieldPath(outputSchemas, parsedRef.root, parsedRef.path)
    }
    const stageInputs: Record<string,string> = s.inputs && typeof s.inputs === 'object' && !Array.isArray(s.inputs) ? s.inputs : {}
    const memberBindings: Record<string,string> = { ...stageInputs }
    if (typeof s.task === 'string' && s.task.trim()) memberBindings.task = '$literal.' + s.task
    const contractMeta: Record<string, unknown> = {}
    if (s.input_schema && typeof s.input_schema === 'object' && !Array.isArray(s.input_schema)) contractMeta.input_schema = s.input_schema
    if (s.output_schema && typeof s.output_schema === 'object' && !Array.isArray(s.output_schema)) contractMeta.output_schema = s.output_schema
    const stageWhenMeta: Record<string, unknown> = {}
    if (s.when !== undefined) stageWhenMeta.when = s.when
    const stageAllowMeta: Record<string, unknown> = {}
    if (Array.isArray(s.allow_skipped_deps) && s.allow_skipped_deps.length) stageAllowMeta.allow_skipped_deps = s.allow_skipped_deps
    const stageArtifactMeta: Record<string, unknown> = {}
    if (s.store_as_artifact === true) stageArtifactMeta.store_as_artifact = true
    if (Array.isArray(s.readable_artifacts) && s.readable_artifacts.length) stageArtifactMeta.readable_artifacts = s.readable_artifacts
    function add(key:string, op:string, role:string, needs:string[], bindings:Record<string,string>, options:Record<string,unknown>={}, approvalBindings:Record<string,string> = bindings) {
      const g = role ? grant(role) : undefined
      const tier: WriteTier = g ? writeTier(g) : 'read_only'
      let approvalScope: string[] = []
      if (g) {
        calls++
        const stageJobId = typeof s.job_id === 'string' ? s.job_id.trim() : ''
        if (stageJobId && !grantSupportsJob(g, stageJobId)) throw new Error('job not authorized for role ' + role + ': ' + stageJobId)
        if ((options.fresh === true || options.isolated === true) && g.isolated !== true) throw new Error('fresh or isolated runtime required: ' + role)
        if (tier !== 'read_only') {
          const approval = approvalBindings.approval?.split('.')[0]
          const actual = Object.fromEntries(Object.entries(approvalBindings).filter(([k])=>k!=='approval'))
          if (approval && allowSkipped.has(approval)) {
            throw new Error(`写权限成员不得把绑定的审批门 ${approval} 列入 allow_skipped_deps: ${key}`)
          }
          if (tier === 'safe_write') {
            if (kind !== 'member' || op !== 'invoke') throw new Error('safe_write role only allowed for member: ' + key)
          } else if (plan.mode==='dynamic' || kind !== 'member' || op!=='invoke' || !approval || !gates.has(approval)) {
            throw new Error('unbound approval: '+key)
          } else {
            const gate = gates.get(approval)!
            if (gate.scope.length) {
              for (const scopeKey of gate.scope) {
                if (!Object.hasOwn(approvalBindings, scopeKey) || !Object.hasOwn(gate.inputs, scopeKey) || digest(approvalBindings[scopeKey]) !== digest(gate.inputs[scopeKey])) {
                  throw new Error('unbound approval: '+key)
                }
              }
              approvalScope = [...gate.scope]
            } else if (digest(gate.inputs)!==digest(actual)) {
              throw new Error('unbound approval: '+key)
            }
          }
        }
      }
      const grantMeta = g?.meta && typeof g.meta === 'object' && !Array.isArray(g.meta)
        ? g.meta as Record<string, unknown> : {}
      const { expert_review_by_job: reviewByJob, ...grantPassthrough } = grantMeta
      const stageJobId = typeof s.job_id === 'string' ? s.job_id.trim() : ''
      const stageMeta: Record<string, unknown> = { ...grantPassthrough, ...(stageJobId ? { job_id: stageJobId } : {}) }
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
      if (reviewByJob !== undefined) {
        if (!isPlainObject(reviewByJob)) throw new Error('invalid expert_review_by_job metadata for role ' + role)
        const selectedJob = stageJobId || (typeof grantMeta.job_id === 'string' ? grantMeta.job_id.trim() : '')
        if (selectedJob && Object.hasOwn(reviewByJob, selectedJob)) {
          stageMeta.expert_review = validateExpertReviewEntry(reviewByJob[selectedJob], role, selectedJob)
        }
      }
      members.push({member_id:key, step_key:key, role:role || 'plan_internal', depends_on:needs,
        parallel_group:id, meta:{...stageMeta, plan_op:op, bindings, output_type:s.output, ...(g ? { write_tier: tier } : {}), ...(tier === 'high_risk_write' ? { write_permission: true } : {}), ...(approvalScope.length ? { approval_scope: approvalScope } : {}), ...(role ? contractMeta : {}), ...stageAllowMeta, ...stageArtifactMeta, ...options}})
    }
    const kind=s.kind ?? s.pattern
    const agents:string[]=s.agents ?? []
    switch(kind) {
      case 'member':
        if (!Object.keys(stageInputs).length && !(typeof s.task === 'string' && s.task.trim()))
          throw new Error('member requires inputs or task: ' + id)
        add(id,'invoke',s.agent,deps,memberBindings,{...stageWhenMeta},stageInputs); break
      case 'gate': {
        const scope: string[] = []
        if (s.approval_scope !== undefined) {
          if (!Array.isArray(s.approval_scope) || s.approval_scope.length < 1) throw new Error(`gate ${id} 的 approval_scope 必须是非空数组`)
          const seenScope = new Set<string>()
          for (const key of s.approval_scope) {
            if (typeof key !== 'string' || !ID_RE.test(key)) throw new Error(`gate ${id} 的 approval_scope 元素格式无效`)
            if (seenScope.has(key)) throw new Error(`gate ${id} 的 approval_scope 不允许重复 ${key}`)
            seenScope.add(key)
            if (!Object.hasOwn(stageInputs, key)) throw new Error(`gate ${id} 的 approval_scope 引用了未声明的输入 ${key}`)
            scope.push(key)
          }
        }
        gates.set(id,{ inputs: stageInputs, scope })
        add(id,'human','',deps,stageInputs,{...stageWhenMeta}); break
      }
      case 'planning_slot': {
        slots++
        const slotPatterns: readonly string[] = legacy ? LEGACY_PLANNING_SLOT_PATTERNS : PLANNING_SLOT_PATTERNS
        if (!Array.isArray(s.allowed_patterns) || s.allowed_patterns.length < 1 ||
          s.allowed_patterns.some((p: unknown) => typeof p !== 'string' || !slotPatterns.includes(p))) {
          throw new Error('planning_slot allowed_patterns 无效')
        }
        if (s.max_stages !== undefined && (!Number.isInteger(s.max_stages) || s.max_stages < 1 || s.max_stages > 6)) {
          throw new Error('planning_slot max_stages 必须是 1..6 的整数')
        }
        if (s.max_calls<s.allowed_agents.length) throw new Error('slot budget')
        calls+=s.max_calls
        for (const role of s.allowed_agents) if (writeTier(grant(role)) !== 'read_only') throw new Error('slot requires read-only roles')
        add(id+'.plan','planning','',deps,stageInputs,{
          allowed:s.allowed_agents,
          allowed_patterns:s.allowed_patterns,
          max_stages: typeof s.max_stages === 'number' ? s.max_stages : 4,
          max_calls:s.max_calls,
          ...stageWhenMeta
        })
        for (const role of s.allowed_agents) {
          add(id+'.'+role,'optional_invoke',role,[...deps,id+'.plan'],stageInputs,{selector:id+'.plan'})
          calls--
        }
        add(id,'collect','',s.allowed_agents.map((v:string)=>id+'.'+v),{})
        break
      }
      case 'verbatim_relay':
        if (plan.inputs[stageInputs.source.split('.')[1]]!=='message_ref.v1') throw new Error('invalid message reference')
        add(id,'relay','',deps,stageInputs,{...stageWhenMeta}); break
      case 'builder_verifier': {
        if (s.builder===s.verifier || writeTier(grant(s.builder)) !== 'read_only') throw new Error('independent builder required')
        if (writeTier(grant(s.verifier)) !== 'read_only' || grant(s.verifier).isolated !== true) throw new Error('independent verifier requires read-only isolated runtime')
        const maxLocalRetries = typeof s.max_local_retries === 'number' ? s.max_local_retries : 0
        calls += 2 * maxLocalRetries
        const retryMeta = { max_local_retries: maxLocalRetries }
        add(id+'.build','invoke',s.builder,deps,stageInputs,{...stageWhenMeta, ...retryMeta})
        add(id,'verify',s.verifier,[...deps,id+'.build'],{...s.verifier_inputs,candidate:id+'.build.output'},{fresh:true, ...retryMeta})
        break
      }
      case 'best_of_n': {
        if (!grant(s.agent).isolated) throw new Error('isolated runtime required')
        if (writeTier(grant(s.agent)) !== 'read_only') throw new Error('best_of_n requires read-only roles')
        const keys=Array.from({length:s.count},(_,n)=>id+'.candidate'+n)
        for (const key of keys) add(key,'candidate',s.agent,deps,stageInputs,{isolated:true, ...stageWhenMeta})
        add(id,'select','',keys,{}, {test_suite:s.test_suite})
        break
      }
      case 'council_of_models': {
        if (new Set(agents.map(r=>grant(r).family)).size!==agents.length) throw new Error('distinct model families required')
        if (agents.some(r=>grant(r).isolated !== true || writeTier(grant(r)) !== 'read_only')) throw new Error('council requires isolated read-only roles')
        const keys=agents.map((_,n)=>id+'.p'+n)
        agents.forEach((role,n)=>add(keys[n],'proposal',role,deps,stageInputs,{...stageWhenMeta}))
        const reviews=agents.map((_,n)=>id+'.r'+n)
        agents.forEach((role,n)=>add(reviews[n],'peer',role,keys.filter((_,i)=>i!==n),{},{fresh:true}))
        add(id,'council','',[...keys,...reviews],{})
        break
      }
      case 'parallel_channels':
      case 'team_of_reviewers': {
        const optional = validateOptionalAgents(s, agents)
        for (const role of agents) if (writeTier(grant(role)) !== 'read_only') throw new Error(`${kind} requires read-only roles`)
        const keys=agents.map(role=>id+'.'+role)
        agents.forEach((role,n)=>add(keys[n],'channel',role,deps,stageInputs,{...stageWhenMeta, ...(optional.has(role) ? { optional_channel: true } : {})}))
        const optionalMembers = agents.filter(role => optional.has(role))
        add(id,kind==='parallel_channels'?'collect':'reviews','',keys,{}, optionalMembers.length ? { optional_members: optionalMembers } : {})
        break
      }
      default: throw new Error('unsupported stage: '+id)
    }
    let skip = hasWhen
    for (const dep of deps) if (maySkip.get(dep) && !allowSkipped.has(dep)) skip = true
    maySkip.set(id, skip)
    stageHasWhen.set(id, hasWhen)
    stageAllow.set(id, allowSkipped)
    stageDeps.set(id, deps)
  }
  const end=plan.result.split('.')[0]
  if (seen.get(end)?.size!==seen.size-1) throw new Error('orphan stage or invalid result')
  if (stageHasWhen.get(end)) throw new Error(`结果阶段 ${end} 不得声明 when`)
  for (const dep of stageDeps.get(end) ?? []) {
    if (maySkip.get(dep) && !stageAllow.get(end)?.has(dep)) {
      throw new Error(`结果阶段 ${end} 必须把可能跳过的直接依赖 ${dep} 列入 allow_skipped_deps`)
    }
  }
  if ((slots>0)!==(plan.mode==='hybrid') || (slots && plan.limits.max_depth!==2)) throw new Error('invalid planning slot')
  if (calls>plan.limits.max_calls) throw new Error('call budget exceeded')
  // Hash only the authorization fields of roles the plan actually uses, so
  // preview (safe projection) and start (full frozen meta) agree. Include
  // write_tier only for safe_write so legacy read_only/high_risk_write plans
  // keep byte-identical planHash values across rolling upgrades of in-flight runs.
  const authorization = Object.fromEntries([...usedRoles].sort().map(role => {
    const tier = writeTier(grants[role])
    return [role, {
      family: String(grants[role]?.family ?? ''),
      read_only: tier === 'read_only',
      isolated: grants[role]?.isolated === true,
      ...(tier === 'safe_write' ? { write_tier: tier } : {}),
    }]
  }))
  return {plan,manifest:{members},calls,planHash:digest({compiler:'1',plan,grants:authorization})}
}

export interface PlanningSlotLimits {
  allowedAgents: string[]
  allowedPatterns: string[]
  maxStages: number
  maxCalls: number
  parentMaxCalls: number
  parentInputs: Record<string, string>
}

export function stageRoleList(stage: any): string[] {
  const kind = String(stage?.kind ?? stage?.pattern ?? '')
  switch (kind) {
    case 'member':
      return typeof stage.agent === 'string' && stage.agent ? [stage.agent] : []
    case 'parallel_channels':
    case 'team_of_reviewers':
      return Array.isArray(stage.agents) ? stage.agents.filter((role: unknown): role is string => typeof role === 'string' && role !== '') : []
    case 'builder_verifier':
      return [stage.builder, stage.verifier].filter((role: unknown): role is string => typeof role === 'string' && role !== '')
    default:
      return []
  }
}

// compileSubplan deterministically validates and compiles a planning_slot
// dynamic subgraph. It enforces the three hard red lines before a signal is
// ever sent to the Worker: whitelisted read-only roles, bounded call budget,
// and a small acyclic single-exit graph without gates or nested slots.
export function compileSubplan(raw: unknown, grants: Grants, limits: PlanningSlotLimits): { stages: unknown[]; result: string; manifest: { members: TemporalManifestMember[] }; calls: number; hash: string; manifestDigest: string } {
  if (!isPlainObject(raw)) throw new Error('invalid subplan: must be an object')
  for (const key of Object.keys(raw)) {
    if (key !== 'stages' && key !== 'result') throw new Error('invalid subplan: unsupported field ' + key)
  }
  const stages = raw.stages
  if (!Array.isArray(stages) || stages.length < 1) throw new Error('invalid subplan: stages must be a non-empty array')
  const maxStages = Number.isInteger(limits.maxStages) ? limits.maxStages : 4
  if (stages.length > maxStages) throw new Error(`invalid subplan: stages exceed max_stages ${maxStages}`)
  if (typeof raw.result !== 'string' || !/^[a-z][a-z0-9_]*\.output$/.test(raw.result)) throw new Error('invalid subplan: result must be <stage_id>.output')
  if (!Array.isArray(limits.allowedPatterns) || limits.allowedPatterns.length < 1) throw new Error('planning slot allowed_patterns missing')
  const patternSet = new Set(limits.allowedPatterns)
  const allowedAgents = new Set(limits.allowedAgents)
  const ids = new Set<string>()
  for (const stage of stages) {
    if (!isPlainObject(stage)) throw new Error('invalid subplan: stage must be an object')
    const kind = String(stage.kind ?? stage.pattern ?? '')
    if (!kind) throw new Error('invalid subplan: stage kind or pattern required')
    if (kind === 'gate' || kind === 'planning_slot') throw new Error(`invalid subplan: ${kind} is forbidden in a planning subplan`)
    if (!(LEGACY_PLANNING_SLOT_PATTERNS as readonly string[]).includes(kind) || !patternSet.has(kind)) {
      throw new Error(`invalid subplan: pattern ${kind} is not allowed by the planning slot`)
    }
    if (typeof stage.id !== 'string' || !ID_RE.test(stage.id) || ids.has(stage.id)) throw new Error('invalid subplan: invalid or duplicate stage id')
    const deps = Array.isArray(stage.depends_on) ? stage.depends_on : []
    for (const dep of deps) {
      if (typeof dep !== 'string' || !ids.has(dep)) throw new Error(`invalid subplan: dependency ${String(dep)} must reference a prior stage`)
    }
    const roles = stageRoleList(stage)
    if (!roles.length) throw new Error(`invalid subplan: stage ${stage.id} requires roles`)
    for (const role of roles) {
      if (!allowedAgents.has(role)) throw new Error(`invalid subplan: role ${role} is not in allowed_agents`)
      if (!Object.hasOwn(grants, role)) throw new Error('unavailable role: ' + role)
      if (writeTier(grants[role]) !== 'read_only') throw new Error(`invalid subplan: role ${role} must be read_only`)
    }
    ids.add(stage.id)
  }
  const synthetic = {
    api_version: 'dsh.plan/v1', id: 'planning_subplan', version: 1, mode: 'fixed',
    inputs: { ...limits.parentInputs },
    limits: { max_calls: 256, max_rework: 0, max_depth: 1 },
    pipeline: { pattern: 'combined_pipeline', stages },
    result: raw.result,
  }
  const compiled = compilePlan(synthetic, grants, { legacy: true })
  if (compiled.calls > limits.maxCalls) throw new Error(`invalid subplan: calls ${compiled.calls} exceed slot max_calls ${limits.maxCalls}`)
  if (compiled.calls > limits.parentMaxCalls) throw new Error(`invalid subplan: calls ${compiled.calls} exceed parent remaining budget ${limits.parentMaxCalls}`)
  const manifest = compiled.manifest
  const hash = digest({ stages, result: raw.result, manifest })
  return { stages, result: raw.result, manifest, calls: compiled.calls, hash, manifestDigest: digest(manifest) }
}
