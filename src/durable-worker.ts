/**
 * Generic durable execution worker prototype (V3 / V11/V12/V15/V17/V20).
 *
 * This file contains the deterministic orchestration semantics that replace
 * the process-local workflow-engine for managed/temporal runs: stable workflow
 * id, durable call intents, attach-before-invoke, single-owner lease fencing,
 * commit-before-notify, transaction-like outbox, rework dependency closure,
 * bounded retries, five clocks/budgets, and single-consumption gates.
 *
 * The store is file-backed and atomic (temp file + rename) so multiple worker
 * processes on the same shared directory can resume a run. A Temporal adapter
 * maps the same transitions to Workflow/Activity when Temporal is deployed.
 */
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  canonicalDigest,
  canonicalStringify,
  DEFAULT_RETRY_POLICY,
  PROTOCOL_VERSION,
  validateManagedReceipt,
  validateMemberResult,
  type MemberResultLike,
  type RetryPolicy,
  type V3ExecutionEvent,
} from './v3-protocol.js'

export type RunStatus =
  | 'queued' | 'running' | 'blocked' | 'waiting_human' | 'paused'
  | 'retry_wait' | 'succeeded' | 'failed' | 'cancelled'

export type CallStatus =
  | 'absent' | 'accepted' | 'running' | 'terminal' | 'unknown'

export type StoredCallStatus =
  | 'reserved' | 'accepted' | 'running' | 'completed' | 'blocked' | 'needs_input'
  | 'failed' | 'cancelled' | 'unknown' | 'lost'

export interface ArtifactRefV3 {
  readonly artifact_id: string
  readonly type?: string
  readonly version?: number
  readonly sha256: string
  readonly size?: number
  readonly producer_call_id?: string
  readonly step_id?: string
}

export interface ManifestMember {
  readonly member_id?: string
  readonly memberId?: string
  readonly step_key?: string
  readonly stepKey?: string
  readonly step_id?: string
  readonly stepId?: string
  readonly role?: string
  readonly node_id?: string
  readonly nodeId?: string
  readonly depends_on?: readonly string[]
  readonly dependsOn?: readonly string[]
  readonly parallel_group?: string
  readonly parallelGroup?: string
  readonly optional?: boolean
  readonly max_attempts?: number
  readonly maxAttempts?: number
  readonly prompt?: string
  readonly title?: string
  readonly meta?: Record<string, unknown>
  readonly input?: Record<string, unknown>
}

export interface ManifestStep {
  readonly id: string
  readonly step_key?: string
  readonly title?: string
  readonly role?: string
  readonly prompt?: string
  readonly meta?: Record<string, unknown>
  readonly parallel?: readonly {
    readonly role: string
    readonly prompt?: string
    readonly meta?: Record<string, unknown>
  }[]
}

export interface ExecutionManifest {
  readonly run_id?: string
  readonly tenant?: string
  readonly trace_id?: string
  readonly template?: string
  readonly owner_session_id?: string
  readonly acp_run_id?: string
  readonly workflow?: { readonly flow_id: string; readonly version: number; readonly manifest_hash?: string }
  readonly members?: readonly ManifestMember[]
  readonly steps?: readonly ManifestStep[]
  readonly limits?: {
    readonly max_total_calls?: number
    readonly max_rework?: number
    readonly max_gates?: number
    readonly max_duration_ms?: number
    readonly max_effective_seconds?: number
  }
  readonly retry?: Partial<RetryPolicy>
  readonly meta?: Record<string, unknown>
  readonly input?: Record<string, unknown>
}

export interface NormalizedMember {
  readonly memberId: string
  readonly stepKey: string
  readonly role: string
  readonly nodeId: string
  readonly group: string
  readonly groupIndex: number
  readonly dependsOn: readonly string[]
  readonly optional: boolean
  readonly maxAttempts?: number
  readonly prompt?: string
  readonly meta: Record<string, unknown>
  readonly input?: Record<string, unknown>
}

export interface NormalizedManifest {
  readonly members: readonly NormalizedMember[]
  readonly groups: readonly (readonly NormalizedMember[])[]
  readonly digest: string
}

function str(v: unknown): string {
  return typeof v === 'string' ? v.trim() : ''
}

function asArray(v: unknown): readonly unknown[] {
  return Array.isArray(v) ? v : []
}

/** Normalize both the flat members shape and the template steps shape. */
export function normalizeManifest(manifest: ExecutionManifest): NormalizedManifest {
  const units: NormalizedMember[] = []
  if (Array.isArray(manifest.members) && manifest.members.length > 0) {
    const previousGroups: string[] = []
    manifest.members.forEach((raw, index) => {
      const memberId = str(raw.member_id) || str(raw.memberId) || str(raw.node_id) || str(raw.nodeId) || `member-${index + 1}`
      const stepKey = str(raw.step_key) || str(raw.stepKey) || str(raw.step_id) || str(raw.stepId) || memberId
      const group = str(raw.parallel_group) || str(raw.parallelGroup) || str(raw.step_id) || str(raw.stepId) || `g:${index}`
      const explicitDeps = [...asArray(raw.depends_on), ...asArray(raw.dependsOn)].map(v => String(v).trim()).filter(Boolean)
      const isParallel = Boolean(str(raw.parallel_group) || str(raw.parallelGroup))
      const dependsOn = explicitDeps.length > 0 ? explicitDeps : (isParallel ? [] : [...previousGroups])
      units.push({
        memberId, stepKey, role: str(raw.role) || str(raw.agent_id) || stepKey,
        nodeId: str(raw.node_id) || str(raw.nodeId) || stepKey, group, groupIndex: index,
        dependsOn: [...new Set(dependsOn)], optional: raw.optional === true,
        ...(raw.max_attempts ?? raw.maxAttempts ? { maxAttempts: Number(raw.max_attempts ?? raw.maxAttempts) } : {}),
        ...(raw.prompt ? { prompt: raw.prompt } : {}),
        meta: { ...(raw.meta ?? {}) }, ...(raw.input ? { input: raw.input } : {}),
      })
      // Every prior unit (siblings in a parallel group included) becomes a
      // dependency for following sequential units; same-group siblings do not
      // depend on each other.
      if (!previousGroups.includes(stepKey)) previousGroups.push(stepKey)
    })
  } else if (Array.isArray(manifest.steps) && manifest.steps.length > 0) {
    const previousGroups: string[] = []
    let index = 0
    for (const step of manifest.steps) {
      const group = str(step.id) || `step-${index}`
      if (Array.isArray(step.parallel) && step.parallel.length > 0) {
        const groupStepKeys: string[] = []
        for (const ref of step.parallel) {
          const meta = { ...(step.meta ?? {}), ...(ref.meta ?? {}) }
          const stepKey = str(meta['step_key']) || str(meta['stepKey']) || str(step.step_key) || str(step.id) || str(ref.role) || `step-${index}`
          const memberId = str(meta['member_id']) || str(meta['memberId']) || stepKey
          const explicitDeps = [...asArray(meta['depends_on']), ...asArray(meta['dependsOn'])].map(String).filter(Boolean)
          units.push({
            memberId, stepKey, role: str(ref.role) || stepKey, nodeId: stepKey, group, groupIndex: index,
            dependsOn: [...new Set(explicitDeps.length > 0 ? explicitDeps : previousGroups)],
            optional: meta['optional'] === true || meta['selection'] === 'optional',
            ...(ref.prompt || step.prompt ? { prompt: ref.prompt ?? step.prompt } : {}),
            meta, ...(meta['input'] && typeof meta['input'] === 'object' ? { input: meta['input'] as Record<string, unknown> } : {}),
          })
          groupStepKeys.push(stepKey)
          index++
        }
        for (const key of groupStepKeys) {
          if (!previousGroups.includes(key)) previousGroups.push(key)
        }
        continue
      }
      const stepKey = str(step.step_key) || str(step.id) || `step-${index}`
      units.push({
        memberId: stepKey, stepKey, role: str(step.role) || stepKey, nodeId: stepKey, group, groupIndex: index,
        dependsOn: [...previousGroups], optional: step.meta?.['optional'] === true,
        ...(step.prompt ? { prompt: step.prompt } : {}), meta: { ...(step.meta ?? {}) },
      })
      previousGroups.push(stepKey)
      index++
    }
  }
  const groupOrder: string[] = []
  const groupMap = new Map<string, NormalizedMember[]>()
  for (const member of units) {
    if (!groupMap.has(member.group)) {
      groupMap.set(member.group, [])
      groupOrder.push(member.group)
    }
    groupMap.get(member.group)!.push(member)
  }
  const normalized: NormalizedManifest = {
    members: units,
    groups: groupOrder.map(g => groupMap.get(g)!),
    digest: canonicalDigest(manifest),
  }
  return normalized
}

/** Stable Workflow ID derived from tenant + run_id (never a business id). */
export function stableWorkflowId(tenant: string, runId: string): string {
  const raw = `${tenant.length}:${tenant}|${runId.length}:${runId}`
  const digest = createHash('sha256').update(raw, 'utf8').digest('hex')
  return `wf_${digest.slice(0, 40)}`
}

export interface CallTask {
  readonly run_id: string
  readonly call_id: string
  readonly attempt: number
  readonly member_id: string
  readonly step_key: string
  readonly node_id: string
  readonly role: string
  readonly input_digest: string
  readonly input?: Record<string, unknown>
  readonly repair?: boolean
  readonly metadata?: Record<string, unknown>
}

export interface CallQueryResult {
  readonly status: CallStatus
  readonly result?: MemberResultLike
  readonly owner_epoch?: number
}

export interface WorkAgentClient {
  /** Query by call_id before any write; unknown means the old holder may still be running. */
  query(callId: string, task?: CallTask): Promise<CallQueryResult>
  /** Submit or attach the same call_id. Must be idempotent inside WA. */
  invoke(task: CallTask): Promise<MemberResultLike>
  cancel?(callId: string): Promise<void>
}

export interface StoredCall {
  readonly run_id: string
  readonly call_id: string
  readonly member_id: string
  readonly step_key: string
  readonly node_id: string
  readonly role: string
  readonly attempt: number
  readonly input_digest: string
  readonly generation: number
  readonly owner_epoch: number
  status: StoredCallStatus
  result?: MemberResultLike
  result_digest?: string
  error?: { readonly kind?: string; readonly code?: string; readonly message?: string }
  valid: boolean
  repairs: number
  readonly started_at: number
  ended_at?: number
  updated_at: number
}

export interface OutboxEvent {
  readonly event_id: string
  readonly type: string
  readonly payload: V3ExecutionEvent
  readonly created_at: number
  attempts: number
  status: 'pending' | 'delivered' | 'failed'
  next_due_at?: number
  last_error?: string
}

export interface BoundaryRecord {
  readonly gate_id: string
  readonly kind: 'blocked' | 'needs_input' | 'invalid_output' | 'call_unknown' | 'suspended'
  readonly member_id?: string
  readonly step_key?: string
  readonly reason: string
  readonly generation: number
  readonly created_at: number
  consumed_at?: number
  consumed_decision_id?: string
  consumed_answer_digest?: string
}

export interface StoredArtifact extends ArtifactRefV3 {
  readonly valid: boolean
  readonly invalidated_by?: string
  readonly created_at: number
}

export interface MemberState {
  attempts: number
  current_call_id?: string
  valid_call_id?: string
  status?: 'pending' | 'completed' | 'failed' | 'skipped'
  last_error?: string
  next_retry_at?: number
}

export interface DecisionRecord {
  readonly decision_id: string
  readonly digest: string
  readonly action: string
  readonly receipt: Record<string, unknown>
  readonly at: number
}

export interface ExecutionState {
  readonly runId: string
  readonly workflowId: string
  readonly tenant: string
  readonly traceId?: string
  readonly manifestDigest: string
  readonly manifest: ExecutionManifest
  readonly normalized: NormalizedManifest
  status: RunStatus
  generation: number
  ownerToken?: string
  ownerEpoch: number
  leaseUntil?: number
  startedAt: number
  updatedAt: number
  closedAt?: number
  calls: Record<string, StoredCall>
  members: Record<string, MemberState>
  artifacts: StoredArtifact[]
  outbox: OutboxEvent[]
  boundary?: BoundaryRecord
  decisions: Record<string, DecisionRecord>
  consumedGates?: Record<string, { decision_id: string; digest: string; at: number }>
  reworks: { member_id: string; reason: string; attempt: number; generation: number; at: number }[]
  counters: {
    calls: number
    reworks: number
    gates: number
    effective_ms: number
  }
  lastError?: string
  syncStatus?: 'in_sync' | 'pending' | 'exhausted'
}

export interface DurableWorkerOptions {
  readonly dir: string
  readonly workerId?: string
  readonly leaseMs?: number
  readonly now?: () => number
  readonly sleep?: (ms: number) => Promise<void>
  readonly retry?: RetryPolicy
  readonly maxOutboxAttempts?: number
  readonly onWarn?: (message: string) => void
}

export interface OutboxSendResult {
  readonly ok: boolean
  readonly retryable?: boolean
  readonly reason?: string
  readonly receipt?: unknown
}

export type OutboxSender = (event: OutboxEvent) => Promise<OutboxSendResult>

export interface DriveResult {
  readonly state: ExecutionState
  readonly invokedCalls: string[]
  readonly reusedCalls: string[]
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

function safeDirName(runId: string): string {
  return sha256(runId).slice(0, 32)
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

export class DurableExecutionStore {
  private readonly root: string

  constructor(dir: string) {
    this.root = join(dir, 'durable-execution')
  }

  private runDir(runId: string): string {
    return join(this.root, safeDirName(runId))
  }

  statePath(runId: string): string {
    return join(this.runDir(runId), 'state.json')
  }

  load(runId: string): ExecutionState | undefined {
    const path = this.statePath(runId)
    if (!existsSync(path)) return undefined
    try { return JSON.parse(readFileSync(path, 'utf8')) as ExecutionState } catch { return undefined }
  }

  save(state: ExecutionState): void {
    const path = this.statePath(state.runId)
    mkdirSync(join(path, '..'), { recursive: true })
    const tmp = `${path}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`
    try {
      writeFileSync(tmp, JSON.stringify(state, undefined, 2), { mode: 0o600 })
      renameSync(tmp, path)
    } catch (error) {
      try { rmSync(tmp, { force: true }) } catch { /* best effort */ }
      throw error
    }
  }

  list(): ExecutionState[] {
    const out: ExecutionState[] = []
    try {
      for (const name of readdirSync(this.root, { withFileTypes: true })) {
        if (!name.isDirectory()) continue
        const path = join(this.root, name.name, 'state.json')
        if (!existsSync(path)) continue
        try { out.push(JSON.parse(readFileSync(path, 'utf8')) as ExecutionState) } catch { /* ignore corrupt */ }
      }
    } catch { /* no root yet */ }
    return out
  }
}

export class DurableExecutionWorker {
  readonly store: DurableExecutionStore
  readonly workerId: string
  readonly leaseMs: number
  readonly now: () => number
  readonly sleep: (ms: number) => Promise<void>
  readonly policy: RetryPolicy
  readonly maxOutboxAttempts: number
  private readonly onWarn?: (message: string) => void

  constructor(options: DurableWorkerOptions) {
    this.store = new DurableExecutionStore(options.dir)
    this.workerId = options.workerId ?? `worker-${process.pid}-${randomUUID().slice(0, 8)}`
    this.leaseMs = options.leaseMs ?? 30_000
    this.now = options.now ?? Date.now
    this.sleep = options.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, Math.min(ms, 50))))
    this.policy = { ...DEFAULT_RETRY_POLICY, ...(options.retry ?? {}) }
    this.maxOutboxAttempts = options.maxOutboxAttempts ?? 3
    this.onWarn = options.onWarn
  }

  private acquireLease(state: ExecutionState, now: number): void {
    if (state.ownerToken !== undefined && state.ownerToken !== this.workerId && (state.leaseUntil ?? 0) > now) {
      throw new Error(`workflow ${state.runId} lease is held by another worker`)
    }
    if (state.ownerToken !== this.workerId) {
      state.ownerEpoch += 1
      state.ownerToken = this.workerId
    }
    state.leaseUntil = now + this.leaseMs
    state.updatedAt = now
  }

  private assertOwner(state: ExecutionState, epoch: number): void {
    if (state.ownerToken !== this.workerId || state.ownerEpoch !== epoch) {
      throw new Error('workflow ownership was taken over; stale worker commit rejected')
    }
  }

  /** Create or attach to the stable Workflow ID. Duplicate starts never create a second state. */
  startOrAttach(runId: string, manifest: ExecutionManifest, tenant = '', requestedWorkflowId?: string): ExecutionState {
    const now = this.now()
    const workflowId = requestedWorkflowId ?? stableWorkflowId(tenant, runId)
    const normalized = normalizeManifest(manifest)
    const existing = this.store.load(runId)
    if (existing !== undefined) {
      if (existing.workflowId !== workflowId) throw new Error(`workflow id mismatch for run ${runId}`)
      if (existing.manifestDigest !== normalized.digest) {
        throw new Error(`run ${runId} manifest differs from its frozen snapshot`)
      }
      return existing
    }
    const state: ExecutionState = {
      runId, workflowId, tenant, manifestDigest: normalized.digest,
      manifest: clone(manifest), normalized,
      status: 'queued', generation: 0, ownerToken: undefined, ownerEpoch: 0,
      startedAt: now, updatedAt: now, calls: {}, members: {}, artifacts: [], outbox: [],
      decisions: {}, reworks: [], counters: { calls: 0, reworks: 0, gates: 0, effective_ms: 0 },
      syncStatus: 'in_sync',
      ...(manifest.trace_id ? { traceId: manifest.trace_id } : {}),
    }
    for (const member of normalized.members) state.members[member.memberId] = { attempts: 0, status: 'pending' }
    this.store.save(state)
    return state
  }

  private emitOutbox(state: ExecutionState, type: string, eventId: string, data: Record<string, unknown>, stepId?: string, role?: string): void {
    if (state.outbox.some(e => e.event_id === eventId)) return
    const now = this.now()
    const event: V3ExecutionEvent = {
      protocol_version: PROTOCOL_VERSION, report_version: 2, source: 'acp',
      event_id: eventId, event_type: type, occurred_at: new Date(now).toISOString(),
      run_id: state.runId, ...(state.traceId ? { trace_id: state.traceId } : {}),
      ...(stepId ? { step_key: stepId } : {}),
      ...(typeof data['call_id'] === 'string' ? { call_id: data['call_id'] as string } : {}),
      ...(typeof data['attempt'] === 'number' ? { attempt: data['attempt'] as number } : {}),
      ...(typeof data['member_id'] === 'string' ? { member_id: data['member_id'] as string } : {}),
      ...(typeof data['gate_id'] === 'string' ? { gate_id: data['gate_id'] as string } : {}),
      ...(typeof data['generation'] === 'number' ? { generation: data['generation'] as number } : {}),
      payload: {
        ...data,
        ownerSessionId: state.manifest.owner_session_id,
        runId: state.manifest.acp_run_id ?? state.runId,
        template: state.manifest.template,
        stepId,
        role,
        meta: {
          ...(state.manifest.meta ?? {}),
          report_version: 2, protocol_version: PROTOCOL_VERSION,
          control_run_id: state.runId, trace_id: state.traceId,
          step_key: stepId,
        },
        data,
      },
    }
    state.outbox.push({ event_id: eventId, type, payload: event, created_at: now, attempts: 0, status: 'pending', next_due_at: now })
  }

  private memberByKey(state: ExecutionState, key: string): NormalizedMember | undefined {
    return state.normalized.members.find(m => m.memberId === key || m.stepKey === key)
  }

  private closureOf(state: ExecutionState, target: NormalizedMember): NormalizedMember[] {
    const affected = new Set<string>([target.memberId])
    let changed = true
    while (changed) {
      changed = false
      for (const m of state.normalized.members) {
        if (affected.has(m.memberId)) continue
        if (m.dependsOn.some(dep => {
          if (affected.has(dep)) return true
          const depMember = this.memberByKey(state, dep)
          return depMember !== undefined && affected.has(depMember.memberId)
        })) {
          affected.add(m.memberId)
          changed = true
        }
      }
    }
    return state.normalized.members.filter(m => affected.has(m.memberId))
  }

  private depsSatisfied(state: ExecutionState, member: NormalizedMember): boolean {
    return member.dependsOn.every(dep => {
      const depMember = this.memberByKey(state, dep)
      if (depMember === undefined) return true
      const ms = state.members[depMember.memberId]
      if (ms?.status === 'completed' && ms.valid_call_id !== undefined) {
        const call = state.calls[ms.valid_call_id]
        return call !== undefined && call.valid && call.status === 'completed'
      }
      return member.optional === true && (ms?.status === 'failed' || ms?.status === 'skipped')
    })
  }

  private checkLimits(state: ExecutionState): void {
    const limits = state.manifest.limits ?? {}
    if (state.counters.calls >= (limits.max_total_calls ?? 50)) throw new Error('workflow budget exhausted: max_total_calls')
    if (limits.max_duration_ms !== undefined && limits.max_duration_ms > 0 && this.now() - state.startedAt > limits.max_duration_ms) {
      throw new Error('workflow exceeded max_duration_ms')
    }
    if (state.counters.gates >= (limits.max_gates ?? 20)) throw new Error('workflow reached max_gates')
  }

  private retryBudgetFor(kind: string | undefined, role: string | undefined): number {
    const isReport = (role ?? '').toLowerCase().includes('report')
    if (kind === 'transient') return isReport ? this.policy.reportTransientMaxAttempts : this.policy.transientMaxAttempts
    if (kind === 'rate_limited') return this.policy.rateLimitMaxAttempts
    if (kind === 'timeout' || kind === 'runtime_lost') return this.policy.timeoutMaxAttempts
    return 1
  }

  private backoffFor(state: ExecutionState, member: NormalizedMember, attempt: number, result?: MemberResultLike): number {
    const suggested = result?.error?.retry_after_ms
    if (typeof suggested === 'number' && suggested >= 0) return Math.min(suggested, this.policy.backoffMaxMs)
    const base = Math.min(this.policy.backoffMs * 2 ** Math.max(attempt - 1, 0), this.policy.backoffMaxMs)
    const hash = sha256(`${state.runId}:${member.memberId}:${attempt}`)
    const jitter = Number.parseInt(hash.slice(0, 4), 16) % Math.max(Math.floor(base / 4), 1)
    return base + jitter
  }

  private inputDigestFor(state: ExecutionState, member: NormalizedMember, attempt: number): string {
    return canonicalDigest({
      run_id: state.runId, member_id: member.memberId, step_key: member.stepKey,
      attempt, prompt: member.prompt ?? '', input: member.input ?? state.manifest.input ?? {},
    })
  }

  private taskFor(state: ExecutionState, call: StoredCall, repair: boolean): CallTask {
    const member = this.memberByKey(state, call.member_id)
    return {
      run_id: state.runId, call_id: call.call_id, attempt: call.attempt,
      member_id: call.member_id, step_key: call.step_key, node_id: call.node_id, role: call.role,
      input_digest: call.input_digest, repair,
      ...(member?.input ? { input: member.input } : state.manifest.input ? { input: state.manifest.input } : {}),
      ...(member?.prompt ? { metadata: { ...member.meta, prompt: member.prompt } } : Object.keys(member?.meta ?? {}).length ? { metadata: member!.meta } : {}),
    }
  }

  private newCall(state: ExecutionState, member: NormalizedMember): StoredCall {
    const ms = state.members[member.memberId] ?? (state.members[member.memberId] = { attempts: 0, status: 'pending' })
    const attempt = ms.attempts + 1
    const call: StoredCall = {
      run_id: state.runId, call_id: randomUUID(), member_id: member.memberId,
      step_key: member.stepKey, node_id: member.nodeId, role: member.role, attempt,
      input_digest: this.inputDigestFor(state, member, attempt), generation: state.generation,
      owner_epoch: state.ownerEpoch, status: 'reserved', valid: false, repairs: 0,
      started_at: this.now(), updated_at: this.now(),
    }
    state.calls[call.call_id] = call
    ms.attempts = attempt
    ms.current_call_id = call.call_id
    state.counters.calls += 1
    return call
  }

  private commitFailedCall(state: ExecutionState, call: StoredCall, error: { kind?: string; code?: string; message?: string }, status: StoredCallStatus): void {
    call.status = status
    call.valid = false
    call.error = error
    call.ended_at = this.now()
    call.updated_at = call.ended_at
    state.members[call.member_id].current_call_id = undefined
    state.members[call.member_id].last_error = error.message
  }

  private commitCompletedCall(
    state: ExecutionState,
    call: StoredCall,
    member: NormalizedMember,
    result: MemberResultLike,
    allCalls: boolean,
  ): void {
    const normalized: MemberResultLike = {
      ...clone(result), run_id: state.runId, call_id: call.call_id, attempt: call.attempt,
    }
    call.result = normalized
    call.result_digest = canonicalDigest(normalized)
    call.status = 'completed'
    call.valid = true
    call.ended_at = this.now()
    call.updated_at = call.ended_at
    const ms = state.members[member.memberId]
    ms.status = 'completed'
    ms.valid_call_id = call.call_id
    ms.current_call_id = undefined
    ms.last_error = undefined
    for (const artifact of result.artifacts ?? []) {
      const raw = artifact as Record<string, unknown>
      const artifactId = str(raw['artifact_id']) || `${call.call_id}:artifact:${state.artifacts.length + 1}`
      const sha = str(raw['sha256']) || sha256(canonicalStringify(raw))
      const existing = state.artifacts.find(a => a.artifact_id === artifactId)
      if (existing !== undefined) {
        if (existing.sha256 !== sha) throw new Error(`artifact ${artifactId} conflicts with committed digest`)
        continue
      }
      state.artifacts.push({
        artifact_id: artifactId, type: str(raw['type']) || undefined,
        version: Number(raw['version'] ?? 1) || 1, sha256: sha,
        size: Number(raw['size'] ?? 0) || 0, producer_call_id: call.call_id,
        step_id: call.step_key, valid: true, created_at: this.now(),
      })
    }
    this.emitOutbox(state, 'workflow.member.finished', `evt:${state.runId}:member.finished:${call.call_id}`, {
      outcome: 'completed', result: normalized, call_id: call.call_id, attempt: call.attempt,
      member_id: call.member_id, step_key: call.step_key, all_calls: allCalls,
    }, call.step_key, call.role)
  }

  private blockedResult(state: ExecutionState, call: StoredCall, member: NormalizedMember, result: MemberResultLike, kind: BoundaryRecord['kind']): void {
    const status: StoredCallStatus = result.status === 'needs_input' ? 'needs_input' : 'blocked'
    call.result = result
    call.result_digest = canonicalDigest(result)
    call.status = status
    call.valid = false
    call.ended_at = this.now()
    call.updated_at = call.ended_at
    const ms = state.members[member.memberId]
    ms.status = 'failed'
    ms.current_call_id = call.call_id
    ms.last_error = result.reason
    state.counters.gates += 1
    const gateId = `gate:${state.runId}:${member.memberId}:${state.generation}:${state.counters.gates}`
    state.boundary = {
      gate_id: gateId, kind, member_id: member.memberId, step_key: member.stepKey,
      reason: result.reason ?? 'blocked', generation: state.generation, created_at: this.now(),
    }
    state.status = kind === 'blocked' || kind === 'needs_input' || kind === 'invalid_output' || kind === 'call_unknown'
      ? 'blocked' : 'waiting_human'
    this.emitOutbox(state, 'workflow.blocked', `evt:${state.runId}:blocked:${gateId}`, {
      blocked: { stepId: member.stepKey, reason: result.reason ?? 'blocked', role: member.role },
      gate_id: gateId, generation: state.generation, call_id: call.call_id, attempt: call.attempt,
      member_id: call.member_id, outcome: result.status,
    }, member.stepKey, member.role)
  }

  private async runMember(
    state: ExecutionState,
    member: NormalizedMember,
    client: WorkAgentClient,
    ownerEpoch: number,
    invokedCalls: string[],
    reusedCalls: string[],
  ): Promise<void> {
    const ms = state.members[member.memberId] ?? (state.members[member.memberId] = { attempts: 0, status: 'pending' })
    if (ms.status === 'completed' && ms.valid_call_id !== undefined) {
      const done = state.calls[ms.valid_call_id]
      if (done?.valid && done.status === 'completed') return
    }
    const maxAttempts = member.maxAttempts
    for (;;) {
      this.assertOwner(state, ownerEpoch)
      this.checkLimits(state)
      let call: StoredCall
      if (ms.current_call_id !== undefined && state.calls[ms.current_call_id] !== undefined) {
        call = state.calls[ms.current_call_id]!
        // Query before attaching; never blindly resend a call that may have run.
        const queried = await client.query(call.call_id, this.taskFor(state, call, false))
        if (queried.status === 'terminal' && queried.result) {
          call.status = 'running'
          const res = queried.result
          reusedCalls.push(call.call_id)
          const validation = validateMemberResult(res, { runId: state.runId, callId: call.call_id, attempt: call.attempt })
          if (validation.length === 0 && res.status === 'completed') {
            this.commitCompletedCall(state, call, member, res, false)
            this.store.save(state)
            return
          }
          // The call ran and failed; handle it through the same result path below.
          const handled = await this.handleResult(state, call, member, res, client, ownerEpoch, invokedCalls, reusedCalls, maxAttempts, validation.length > 0)
          if (handled === 'done') return
          continue
        }
        if (queried.status === 'running' || queried.status === 'accepted') {
          call.status = 'running'
          call.updated_at = this.now()
          ms.current_call_id = call.call_id
          state.status = 'running'
          this.store.save(state)
          // Attach observed in progress: caller drives again later; do not invoke.
          reusedCalls.push(call.call_id)
          return
        }
        if (queried.status === 'unknown') {
          call.status = 'unknown'
          call.updated_at = this.now()
          this.blockedResult(state, call, member, { status: 'blocked', reason: 'call outcome unknown; verify before resend' }, 'call_unknown')
          this.store.save(state)
          return
        }
        // absent: reuse the reserved call_id and submit the same call.
        call.status = 'running'
        call.updated_at = this.now()
        state.status = 'running'
        this.emitOutbox(state, 'workflow.member.started', `evt:${state.runId}:member.started:${call.call_id}`, {
          call_id: call.call_id, attempt: call.attempt, member_id: call.member_id, step_key: call.step_key,
        }, call.step_key, call.role)
        this.store.save(state)
        let result: MemberResultLike
        try {
          result = await client.invoke(this.taskFor(state, call, false))
          invokedCalls.push(call.call_id)
        } catch (error) {
          result = { status: 'failed', summary: errorMessage(error), output: null, error: { kind: 'transient', code: 'invoke_error', message: errorMessage(error) } }
        }
        const validation = validateMemberResult(result, { runId: state.runId, callId: call.call_id, attempt: call.attempt })
        const handled = await this.handleResult(state, call, member, result, client, ownerEpoch, invokedCalls, reusedCalls, maxAttempts, validation.length > 0)
        if (handled === 'done') return
        continue
      }
      // Reserve a new call only after checking the budget and persisting intent.
      call = this.newCall(state, member)
      state.status = 'running'
      this.store.save(state)
      const queried = await client.query(call.call_id, this.taskFor(state, call, false))
      if (queried.status === 'running' || queried.status === 'accepted') {
        call.status = 'running'
        this.store.save(state)
        return
      }
      if (queried.status === 'terminal' && queried.result) {
        reusedCalls.push(call.call_id)
        const res = queried.result
        const validation = validateMemberResult(res, { runId: state.runId, callId: call.call_id, attempt: call.attempt })
        const handled = await this.handleResult(state, call, member, res, client, ownerEpoch, invokedCalls, reusedCalls, maxAttempts, validation.length > 0)
        if (handled === 'done') return
        continue
      }
      if (queried.status === 'unknown') {
        call.status = 'unknown'
        this.blockedResult(state, call, member, { status: 'blocked', reason: 'call outcome unknown; verify before resend' }, 'call_unknown')
        this.store.save(state)
        return
      }
      call.status = 'running'
      call.updated_at = this.now()
      this.emitOutbox(state, 'workflow.member.started', `evt:${state.runId}:member.started:${call.call_id}`, {
        call_id: call.call_id, attempt: call.attempt, member_id: call.member_id, step_key: call.step_key,
      }, call.step_key, call.role)
      this.store.save(state)
      let result: MemberResultLike
      try {
        result = await client.invoke(this.taskFor(state, call, false))
        invokedCalls.push(call.call_id)
      } catch (error) {
        result = { status: 'failed', summary: errorMessage(error), output: null, error: { kind: 'transient', code: 'invoke_error', message: errorMessage(error) } }
      }
      const validation = validateMemberResult(result, { runId: state.runId, callId: call.call_id, attempt: call.attempt })
      const handled = await this.handleResult(state, call, member, result, client, ownerEpoch, invokedCalls, reusedCalls, maxAttempts, validation.length > 0)
      if (handled === 'done') return
    }
  }

  private async handleResult(
    state: ExecutionState,
    call: StoredCall,
    member: NormalizedMember,
    result: MemberResultLike,
    client: WorkAgentClient,
    ownerEpoch: number,
    invokedCalls: string[],
    reusedCalls: string[],
    maxAttempts: number | undefined,
    invalid: boolean,
  ): Promise<'done' | 'retry'> {
    this.assertOwner(state, ownerEpoch)
    if (invalid) {
      // Same call allows one format repair, counted in tokens and budget.
      if (call.repairs < this.policy.maxRepair) {
        call.repairs += 1
        call.status = 'running'
        call.updated_at = this.now()
        this.store.save(state)
        let repaired: MemberResultLike
        try {
          repaired = await client.invoke(this.taskFor(state, call, true))
          reusedCalls.push(call.call_id)
        } catch (error) {
          repaired = { status: 'failed', summary: errorMessage(error), output: null, error: { kind: 'transient', code: 'invoke_error', message: errorMessage(error) } }
        }
        const validation = validateMemberResult(repaired, { runId: state.runId, callId: call.call_id, attempt: call.attempt })
        if (validation.length === 0) {
          return this.handleResult(state, call, member, repaired, client, ownerEpoch, invokedCalls, reusedCalls, maxAttempts, false)
        }
      }
      this.blockedResult(state, call, member, {
        status: 'blocked', reason: 'invalid_output after one repair', output: null,
        error: { kind: 'invalid_output', code: 'schema_invalid', message: 'output failed contract validation' },
      }, 'invalid_output')
      this.store.save(state)
      return 'done'
    }
    if (result.status === 'completed') {
      this.commitCompletedCall(state, call, member, result, false)
      this.store.save(state)
      return 'done'
    }
    if (result.status === 'blocked' || result.status === 'needs_input') {
      this.blockedResult(state, call, member, result, result.status)
      this.store.save(state)
      return 'done'
    }
    if (result.status === 'cancelled') {
      this.commitFailedCall(state, call, { kind: 'cancelled', code: 'cancelled', message: result.reason ?? 'cancelled' }, 'cancelled')
      this.store.save(state)
      return 'done'
    }
    // failed
    const kind = result.error?.kind ?? 'permanent'
    const error = {
      kind, code: result.error?.code ?? 'failed', message: result.error?.message ?? result.summary ?? 'failed',
    }
    const budget = this.retryBudgetFor(kind, member.role)
    const limit = maxAttempts !== undefined ? Math.min(maxAttempts, budget) : budget
    const ms = state.members[member.memberId]
    // Effect-unknown and other non-retryable kinds stop immediately as a boundary,
    // never as a blind resend.
    if (!['transient', 'rate_limited', 'timeout', 'runtime_lost'].includes(kind)) {
      this.commitFailedCall(state, call, error, 'failed')
      if (kind === 'blocked' || kind === 'needs_input') {
        this.blockedResult(state, call, member, result, 'blocked')
      } else {
        // invalid_output/permanent/effect_unknown/cancelled: park for DSH decision.
        this.blockedResult(state, call, member, { ...result, status: 'blocked', reason: error.message }, kind === 'effect_unknown' ? 'call_unknown' : 'blocked')
      }
      this.store.save(state)
      return 'done'
    }
    const attemptsUsed = call.attempt
    const failureEventId = `evt:${state.runId}:member.finished:${call.call_id}`
    this.emitOutbox(state, 'workflow.member.finished', failureEventId, {
      outcome: 'failed', result: { ...result, run_id: state.runId, call_id: call.call_id, attempt: call.attempt },
      call_id: call.call_id, attempt: call.attempt, member_id: call.member_id, step_key: call.step_key, error, retryable: attemptsUsed < limit,
    }, call.step_key, call.role)
    this.commitFailedCall(state, call, error, 'failed')
    if (attemptsUsed >= limit || (member.maxAttempts !== undefined && attemptsUsed >= member.maxAttempts)) {
      ms.status = 'failed'
      state.status = 'failed'
      state.lastError = `${member.memberId}: ${error.message}`
      state.closedAt = this.now()
      this.emitOutbox(state, 'workflow.finished', `evt:${state.runId}:workflow.finished`, {
        status: 'failed', error: state.lastError, commit_ref: undefined,
      })
      this.store.save(state)
      return 'done'
    }
    const delay = this.backoffFor(state, member, attemptsUsed, result)
    ms.next_retry_at = this.now() + delay
    state.status = 'retry_wait'
    state.updatedAt = this.now()
    this.store.save(state)
    await this.sleep(delay)
    ms.next_retry_at = undefined
    // A retry is a new real call with a new call_id and incrementing attempt.
    const next = this.newCall(state, member)
    state.status = 'running'
    this.emitOutbox(state, 'workflow.member.started', `evt:${state.runId}:member.started:${next.call_id}`, {
      call_id: next.call_id, attempt: next.attempt, member_id: next.member_id, step_key: next.step_key,
    }, next.step_key, next.role)
    this.store.save(state)
    let nextResult: MemberResultLike
    try {
      nextResult = await client.invoke(this.taskFor(state, next, false))
      invokedCalls.push(next.call_id)
    } catch (error2) {
      nextResult = { status: 'failed', summary: errorMessage(error2), output: null, error: { kind: 'transient', code: 'invoke_error', message: errorMessage(error2) } }
    }
    const nextInvalid = validateMemberResult(nextResult, { runId: state.runId, callId: next.call_id, attempt: next.attempt }).length > 0
    return this.handleResult(state, next, member, nextResult, client, ownerEpoch, invokedCalls, reusedCalls, maxAttempts, nextInvalid)
  }

  /** Drive all ready groups, persisting every transition before notifying. */
  async drive(runId: string, manifest: ExecutionManifest, client: WorkAgentClient, tenant = ''): Promise<DriveResult> {
    const state = this.startOrAttach(runId, manifest, tenant)
    if (isTerminal(state.status)) return { state, invokedCalls: [], reusedCalls: [] }
    const now = this.now()
    this.acquireLease(state, now)
    const epoch = state.ownerEpoch
    if (state.status === 'queued') {
      state.status = 'running'
      this.emitOutbox(state, 'workflow.started', `evt:${state.runId}:workflow.started`, {
        generation: state.generation, manifest_digest: state.manifestDigest,
      })
    }
    this.store.save(state)
    const invokedCalls: string[] = []
    const reusedCalls: string[] = []
    if (state.boundary !== undefined || state.status === 'blocked' || state.status === 'waiting_human' || state.status === 'paused') {
      this.store.save(state)
      return { state, invokedCalls, reusedCalls }
    }
    for (const group of state.normalized.groups) {
      const pending = group.filter(m => {
        const ms = state.members[m.memberId]
        if (ms?.status === 'completed' && ms.valid_call_id && state.calls[ms.valid_call_id]?.valid) return false
        return true
      })
      if (pending.length === 0) continue
      if (!pending.every(m => this.depsSatisfied(state, m))) {
        // A dependency failed/exhausted: optional members may skip, required fail.
        const hard = pending.find(m => !m.optional && m.dependsOn.some(dep => {
          const dm = this.memberByKey(state, dep)
          return dm !== undefined && state.members[dm.memberId]?.status === 'failed'
        }))
        if (hard) {
          state.status = 'failed'
          state.lastError = `dependency failed for ${hard.memberId}`
          state.closedAt = this.now()
          this.emitOutbox(state, 'workflow.finished', `evt:${state.runId}:workflow.finished`, { status: 'failed', error: state.lastError })
          this.store.save(state)
          return { state, invokedCalls, reusedCalls }
        }
        continue
      }
      await Promise.all(pending.map(m => this.runMember(state, m, client, epoch, invokedCalls, reusedCalls)))
      this.store.save(state)
      if (state.boundary !== undefined || ['blocked', 'waiting_human', 'paused', 'failed', 'cancelled', 'retry_wait'].includes(state.status)) {
        return { state, invokedCalls, reusedCalls }
      }
    }
    const allDone = state.normalized.members.every(m => {
      const ms = state.members[m.memberId]
      return ms?.status === 'completed' || (m.optional && ms?.status === 'failed')
    })
    if (allDone) {
      state.status = 'succeeded'
      state.closedAt = this.now()
      state.ownerToken = undefined
      state.leaseUntil = undefined
      state.updatedAt = this.now()
      const commitManifest = {
        members: state.normalized.members
          .filter(m => state.members[m.memberId]?.valid_call_id)
          .map(m => {
            const call = state.calls[state.members[m.memberId]!.valid_call_id!]!
            return { member_id: m.memberId, call_id: call.call_id, attempt: call.attempt, result_digest: call.result_digest }
          }),
      }
      const commitRef = canonicalDigest(commitManifest)
      this.emitOutbox(state, 'workflow.finished', `evt:${state.runId}:workflow.finished`, {
        status: 'completed', commit_manifest: commitManifest, commit_ref: commitRef, generation: state.generation,
      })
    }
    this.store.save(state)
    return { state, invokedCalls, reusedCalls }
  }

  /** Read-only status used by DSH status queries and recovery scans. */
  status(runId: string): ExecutionState | undefined {
    return this.store.load(runId)
  }

  /**
   * Consume one gate/control Update. It enforces generation, single-consume
   * and request-idempotency; late decisions from an older generation are
   * rejected instead of being applied to a rerun/rework.
   */
  applyUpdate(runId: string, update: {
    readonly decision_id?: string
    readonly command_id?: string
    readonly gate_id?: string
    readonly expected_generation: number
    readonly action: string
    readonly target_member_id?: string
    readonly target_step?: string
    readonly reason?: string
    readonly payload?: unknown
  }): ExecutionState {
    const state = this.store.load(runId)
    if (state === undefined) throw new Error(`workflow run ${runId} not found`)
    const decisionId = str(update.decision_id) || str(update.command_id)
    if (!decisionId) throw new Error('decision_id or command_id is required')
    const digest = canonicalDigest({ ...update, decision_id: undefined, command_id: undefined })
    const prior = state.decisions[decisionId]
    if (prior !== undefined) {
      if (prior.digest !== digest) throw new Error(`decision ${decisionId} reused with different content`)
      return state
    }
    if (isTerminal(state.status) && update.action !== 'cancel') {
      throw new Error(`workflow ${runId} is already ${state.status}`)
    }
    if (update.expected_generation !== state.generation) {
      throw new Error(`stale generation: expected ${state.generation}, got ${update.expected_generation}`)
    }
    if (update.gate_id !== undefined) {
      const priorGate = state.consumedGates?.[update.gate_id]
      if (priorGate !== undefined && priorGate.decision_id !== decisionId) {
        throw new Error(`gate ${update.gate_id} was already consumed by another decision`)
      }
      if (state.boundary !== undefined && state.boundary.gate_id !== update.gate_id) {
        throw new Error('gate mismatch')
      }
    }
    const now = this.now()
    const consumeGate = () => {
      if (update.gate_id !== undefined) {
        state.consumedGates = { ...(state.consumedGates ?? {}), [update.gate_id]: { decision_id: decisionId, digest, at: now } }
      }
      if (state.boundary !== undefined) {
        state.boundary = { ...state.boundary, consumed_at: now, consumed_decision_id: decisionId }
        state.boundary = undefined
      }
    }
    const record = (receipt: Record<string, unknown>) => {
      state.decisions[decisionId] = { decision_id: decisionId, digest, action: update.action, receipt, at: now }
      state.updatedAt = now
      this.store.save(state)
    }
    const action = update.action
    if (action === 'pause') {
      if (state.status !== 'running' && state.status !== 'queued') throw new Error('pause requires running run')
      state.status = 'paused'
      record({ status: 'paused', generation: state.generation })
      return state
    }
    if (action === 'resume') {
      if (state.status !== 'paused') throw new Error('resume requires paused run')
      state.status = 'running'
      record({ status: 'running', generation: state.generation })
      return state
    }
    if (action === 'cancel' || action === 'reject') {
      if (isTerminal(state.status)) throw new Error(`workflow is already ${state.status}`)
      state.status = 'cancelled'
      state.closedAt = now
      state.boundary = undefined
      this.emitOutbox(state, 'workflow.finished', `evt:${state.runId}:workflow.finished`, {
        status: 'aborted', reason: update.reason ?? update.action, generation: state.generation,
      })
      record({ status: 'cancelled', generation: state.generation })
      return state
    }
    if (action === 'approve') {
      if (state.boundary !== undefined && (state.boundary.kind === 'blocked' || state.boundary.kind === 'needs_input' || state.boundary.kind === 'invalid_output' || state.boundary.kind === 'call_unknown')) {
        throw new Error('blocked work cannot be approved; use rerun, rework or reject')
      }
      if (update.gate_id !== undefined && state.boundary !== undefined && state.boundary.gate_id !== update.gate_id) {
        throw new Error('gate mismatch')
      }
      consumeGate()
      state.status = 'running'
      record({ status: 'running', generation: state.generation })
      return state
    }
    if (action === 'rerun' || action === 'rework' || action === 'request_rework' || action === 'retry_now') {
      const targetKey = str(update.target_member_id) || str(update.target_step)
      const target = targetKey ? this.memberByKey(state, targetKey) : (state.boundary?.member_id ? this.memberByKey(state, state.boundary.member_id) : undefined)
      if (target === undefined) throw new Error('target member is required for rerun/rework')
      if (action === 'retry_now' && state.status !== 'failed' && state.status !== 'retry_wait' && state.members[target.memberId]?.status !== 'failed') {
        throw new Error('retry_now requires a failed member/run')
      }
      consumeGate()
      const rework = action !== 'rerun' && action !== 'retry_now'
      const reworkLimit = state.manifest.limits?.max_rework ?? 3
      if (rework) {
        const next = state.counters.reworks + 1
        if (next > reworkLimit) throw new Error(`max_rework limit (${reworkLimit}) reached; ask the person or reject instead`)
        state.counters.reworks = next
      }
      state.generation += 1
      const affected = this.closureOf(state, target)
      const affectedIds = new Set(affected.map(m => m.memberId))
      const reason = str(update.reason) || action
      for (const m of affected) {
        const ms = state.members[m.memberId]
        if (ms?.valid_call_id) {
          const old = state.calls[ms.valid_call_id]
          if (old) {
            old.valid = false
            old.updated_at = now
          }
        }
        state.members[m.memberId] = { attempts: state.members[m.memberId]?.attempts ?? 0, status: 'pending' }
      }
      for (const artifact of state.artifacts) {
        if (artifact.valid && artifact.step_id !== undefined) {
          const owner = state.normalized.members.find(m => m.stepKey === artifact.step_id)
          if (owner && affectedIds.has(owner.memberId)) {
            ;(artifact as { valid: boolean; invalidated_by?: string }).valid = false
            ;(artifact as { valid: boolean; invalidated_by?: string }).invalidated_by = `rework:${state.counters.reworks}:g${state.generation}`
          }
        }
      }
      state.reworks.push({ member_id: target.memberId, reason, attempt: state.counters.reworks, generation: state.generation, at: now })
      state.status = 'running'
      state.closedAt = undefined
      state.ownerToken = undefined
      state.leaseUntil = undefined
      const kind = rework ? 'workflow.rework' : 'workflow.resumed'
      this.emitOutbox(state, kind, `evt:${state.runId}:${kind}:${state.generation}`, {
        target_step: target.stepKey, target_member_id: target.memberId,
        affected_member_ids: affected.map(m => m.memberId),
        attempt: state.counters.reworks, reason, generation: state.generation, action,
      }, target.stepKey, target.role)
      record({ status: 'running', generation: state.generation, affected_member_ids: affected.map(m => m.memberId) })
      return state
    }
    throw new Error(`unsupported update action ${action}`)
  }

  /** Flush committed outbox events with persisted attempt counts. Hard errors are not retried. */
  async flushOutbox(runId: string, send: OutboxSender): Promise<{ delivered: string[]; failed: string[]; pending: string[] }> {
    const state = this.store.load(runId)
    if (state === undefined) throw new Error(`workflow run ${runId} not found`)
    const delivered: string[] = []
    const failed: string[] = []
    const pending: string[] = []
    const now = this.now()
    for (const event of state.outbox) {
      if (event.status !== 'pending') continue
      if (event.next_due_at !== undefined && event.next_due_at > now) {
        pending.push(event.event_id)
        continue
      }
      let outcome: OutboxSendResult
      try {
        outcome = await send(event)
      } catch (error) {
        outcome = { ok: false, retryable: true, reason: errorMessage(error) }
      }
      event.attempts += 1
      if (outcome.ok) {
        event.status = 'delivered'
        event.next_due_at = undefined
        event.last_error = undefined
        delivered.push(event.event_id)
        continue
      }
      event.last_error = outcome.reason
      if (!outcome.retryable) {
        event.status = 'failed'
        failed.push(event.event_id)
        this.onWarn?.(`durable outbox hard failure ${event.event_id}: ${outcome.reason}`)
        continue
      }
      if (event.attempts >= this.maxOutboxAttempts) {
        event.status = 'failed'
        failed.push(event.event_id)
        state.syncStatus = 'exhausted'
        this.onWarn?.(`durable outbox exhausted ${event.event_id}: ${outcome.reason}`)
      } else {
        event.next_due_at = now + (event.attempts === 1 ? 1_000 : 2_000)
        pending.push(event.event_id)
      }
    }
    state.updatedAt = now
    this.store.save(state)
    return { delivered, failed, pending }
  }
}

export function managedOutboxSender(
  fetchImpl: typeof fetch,
  url: string,
  headers: Record<string, string> = {},
): OutboxSender {
  return async (event: OutboxEvent): Promise<OutboxSendResult> => {
    try {
      const response = await fetchImpl(url, {
        method: 'POST', headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify(event.payload),
      })
      const text = await response.text()
      const checked = validateManagedReceipt(response.status, text, {
        runId: event.payload.run_id, eventId: event.payload.event_id,
      })
      return checked.ok
        ? { ok: true, receipt: checked.receipt }
        : { ok: false, retryable: checked.retryable, reason: checked.reason }
    } catch (error) {
      return { ok: false, retryable: true, reason: errorMessage(error) }
    }
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function isTerminal(status: RunStatus): boolean {
  return status === 'succeeded' || status === 'failed' || status === 'cancelled'
}
