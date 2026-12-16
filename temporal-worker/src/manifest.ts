import { sha256Hex } from './sha256.js'

export type TemporalResultStatus = 'completed' | 'blocked' | 'needs_input' | 'failed' | 'cancelled'

export interface TemporalManifestMember {
  member_id?: string
  memberId?: string
  node_id?: string
  nodeId?: string
  step_key?: string
  stepKey?: string
  step_id?: string
  stepId?: string
  role?: string
  agent_id?: string
  parallel_group?: string
  parallelGroup?: string
  depends_on?: string[]
  dependsOn?: string[]
  optional?: boolean
  prompt?: string
  meta?: Record<string, unknown>
  input?: Record<string, unknown>
}

export interface TemporalManifestStep {
  id?: string
  step_key?: string
  role?: string
  prompt?: string
  meta?: Record<string, unknown>
  parallel?: Array<{
    role?: string
    prompt?: string
    meta?: Record<string, unknown>
  }>
}

export interface TemporalManifest {
  members?: TemporalManifestMember[]
  steps?: TemporalManifestStep[]
  [key: string]: unknown
}

export interface NormalizedTemporalMember {
  memberId: string
  stepKey: string
  role: string
  nodeId: string
  group: string
  groupIndex: number
  dependsOn: string[]
  optional: boolean
  prompt?: string
  meta: Record<string, unknown>
  input?: Record<string, unknown>
}

export interface NormalizedTemporalManifest {
  members: NormalizedTemporalMember[]
  groups: NormalizedTemporalMember[][]
  digest: string
}

function str(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue)
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[key]
      if (v !== undefined) out[key] = stableValue(v)
    }
    return out
  }
  return value
}

export function canonicalDigest(value: unknown): string {
  return sha256Hex(JSON.stringify(stableValue(value)))
}

/** Stable Temporal Workflow ID derived from tenant + platform run_id. */
export function stableWorkflowId(tenant: string, runId: string): string {
  const raw = `${tenant.length}:${tenant}|${runId.length}:${runId}`
  const digest = sha256Hex(raw)
  return `wf_${digest.slice(0, 40)}`
}

/** Normalize flat members or template steps into deterministic dependency groups. */
export function normalizeTemporalManifest(manifest: TemporalManifest): NormalizedTemporalManifest {
  const units: NormalizedTemporalMember[] = []
  if (Array.isArray(manifest.members) && manifest.members.length > 0) {
    const prior: string[] = []
    manifest.members.forEach((raw, index) => {
      const memberId = str(raw.member_id) || str(raw.memberId) || str(raw.node_id) || str(raw.nodeId) || `member-${index + 1}`
      const stepKey = str(raw.step_key) || str(raw.stepKey) || str(raw.step_id) || str(raw.stepId) || memberId
      const group = str(raw.parallel_group) || str(raw.parallelGroup) || str(raw.step_id) || str(raw.stepId) || `g:${index}`
      const explicit = [...asArray(raw.depends_on), ...asArray(raw.dependsOn)].map(v => String(v).trim()).filter(Boolean)
      const isParallel = Boolean(str(raw.parallel_group) || str(raw.parallelGroup))
      const dependsOn = explicit.length > 0 ? explicit : (isParallel ? [] : [...prior])
      units.push({
        memberId, stepKey, role: str(raw.role) || str(raw.agent_id) || stepKey,
        nodeId: str(raw.node_id) || str(raw.nodeId) || stepKey, group, groupIndex: index,
        dependsOn: [...new Set(dependsOn)], optional: raw.optional === true,
        ...(raw.prompt ? { prompt: raw.prompt } : {}),
        meta: { ...(raw.meta ?? {}) },
        ...(raw.input ? { input: raw.input } : {}),
      })
      if (!prior.includes(stepKey)) prior.push(stepKey)
    })
  } else if (Array.isArray(manifest.steps) && manifest.steps.length > 0) {
    const prior: string[] = []
    let index = 0
    for (const step of manifest.steps) {
      const group = str(step.id) || `step-${index}`
      if (Array.isArray(step.parallel) && step.parallel.length > 0) {
        const groupKeys: string[] = []
        for (const ref of step.parallel) {
          const meta = { ...(step.meta ?? {}), ...(ref.meta ?? {}) }
          const stepKey = str(meta['step_key']) || str(meta['stepKey']) || str(step.step_key) || str(step.id) || str(ref.role) || `step-${index}`
          const memberId = str(meta['member_id']) || str(meta['memberId']) || stepKey
          const explicit = [...asArray(meta['depends_on']), ...asArray(meta['dependsOn'])].map(String).filter(Boolean)
          units.push({
            memberId, stepKey, role: str(ref.role) || stepKey, nodeId: stepKey, group, groupIndex: index,
            dependsOn: [...new Set(explicit.length > 0 ? explicit : prior)],
            optional: meta['optional'] === true || meta['selection'] === 'optional',
            ...(ref.prompt || step.prompt ? { prompt: ref.prompt ?? step.prompt } : {}),
            meta,
            ...(meta['input'] && typeof meta['input'] === 'object' ? { input: meta['input'] as Record<string, unknown> } : {}),
          })
          groupKeys.push(stepKey)
          index++
        }
        for (const key of groupKeys) if (!prior.includes(key)) prior.push(key)
        continue
      }
      const meta = { ...(step.meta ?? {}) }
      const stepKey = str(meta['step_key']) || str(meta['stepKey']) || str(step.step_key) || str(step.id) || `step-${index}`
      const memberId = str(meta['member_id']) || str(meta['memberId']) || stepKey
      units.push({
        memberId, stepKey, role: str(step.role) || stepKey, nodeId: stepKey, group, groupIndex: index,
        dependsOn: [...prior], optional: meta['optional'] === true || meta['selection'] === 'optional',
        ...(step.prompt ? { prompt: step.prompt } : {}), meta,
        ...(meta['input'] && typeof meta['input'] === 'object' ? { input: meta['input'] as Record<string, unknown> } : {}),
      })
      prior.push(stepKey)
      index++
    }
  }
  const groupOrder: string[] = []
  const groupMap = new Map<string, NormalizedTemporalMember[]>()
  const seenMemberIds = new Set<string>()
  for (const member of units) {
    if (seenMemberIds.has(member.memberId)) throw new Error(`duplicate member_id ${member.memberId}`)
    seenMemberIds.add(member.memberId)
    if (!groupMap.has(String(member.group))) {
      groupMap.set(String(member.group), [])
      groupOrder.push(String(member.group))
    }
    groupMap.get(String(member.group))!.push(member)
  }
  const allRefs = new Set<string>()
  for (const member of units) {
    allRefs.add(member.memberId)
    allRefs.add(member.stepKey)
  }
  for (const member of units) {
    for (const dep of member.dependsOn) {
      if (!allRefs.has(dep)) throw new Error(`member ${member.memberId} depends on unknown member ${dep}`)
    }
  }
  return {
    members: units,
    groups: groupOrder.map(g => groupMap.get(g)!),
    digest: canonicalDigest(manifest),
  }
}

/** Dependency closure: target plus every downstream member, keeping parallel siblings. */
export function reworkClosure(manifest: NormalizedTemporalManifest, target: string): string[] {
  const targetMember = manifest.members.find(m => m.memberId === target || m.stepKey === target)
  if (!targetMember) throw new Error(`unknown rework target ${target}`)
  const keys = manifest.members.map(m => m.memberId)
  const affected = new Set<string>([targetMember.memberId])
  let changed = true
  while (changed) {
    changed = false
    for (const member of manifest.members) {
      if (affected.has(member.memberId)) continue
      const upstream = (dep: string): string | undefined => {
        const found = manifest.members.find(m => m.memberId === dep || m.stepKey === dep)
        return found?.memberId ?? (keys.includes(dep) ? dep : undefined)
      }
      if (member.dependsOn.some(dep => {
        const id = upstream(dep)
        return id !== undefined && affected.has(id)
      })) {
        affected.add(member.memberId)
        changed = true
      }
    }
  }
  return manifest.members.filter(m => affected.has(m.memberId)).map(m => m.memberId)
}
