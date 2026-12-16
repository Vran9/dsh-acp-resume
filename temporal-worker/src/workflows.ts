import {
  CancellationScope,
  ApplicationFailure,
  condition,
  defineQuery,
  defineSignal,
  isCancellation,
  proxyActivities,
  setHandler,
} from '@temporalio/workflow'
import type * as activities from './activities.js'
import { normalizeTemporalManifest, reworkClosure, type TemporalManifest } from './manifest.js'

export interface TemporalRunInput {
  tenant: string
  runId: string
  traceId?: string
  manifest: TemporalManifest
  reportToAd?: boolean
  /** Frozen run input passed to every member activity (never rebuilt at runtime). */
  input?: Record<string, unknown>
  context?: {
    artifacts?: unknown[]
    decisions?: unknown[]
    members?: unknown[]
  }
  limits?: {
    maxRework?: number
    maxTotalCalls?: number
  }
}

export interface ControlSignal {
  decisionId: string
  action: 'pause' | 'resume' | 'cancel' | 'retry_now' | 'rerun' | 'request_rework'
  expectedGeneration: number
  targetMemberId?: string
  reason?: string
  answer?: string
}

export interface ControlRecord {
  decisionId: string
  action: ControlSignal['action']
  generation: number
  outcome: 'applied' | 'rejected'
  reason?: string
  targetMemberId?: string
}

export interface BlockedInfo {
  memberId: string
  stepKey: string
  role: string
  reason: string
  resumeStatus: 'blocked' | 'needs_input' | 'failed'
}

export interface WorkflowStatus {
  runId: string
  traceId?: string
  status: 'running' | 'paused' | 'blocked' | 'completed' | 'failed' | 'cancelled'
  generation: number
  reworkCount: number
  paused: boolean
  cancelled: boolean
  controlEpoch: number
  outcomes: Record<string, activities.MemberActivityResult>
  invalidated: string[]
  controls: ControlRecord[]
  blocked?: BlockedInfo
  lastError?: string
  syncError?: string
}

export const controlSignal = defineSignal<[ControlSignal]>('control')
export const statusQuery = defineQuery<WorkflowStatus>('status')

const { invokeMemberActivity, reportEventActivity } = proxyActivities<typeof activities>({
  startToCloseTimeout: '5 minutes',
  heartbeatTimeout: '30 seconds',
  retry: {
    initialInterval: '1s',
    backoffCoefficient: 2,
    maximumInterval: '30s',
    maximumAttempts: 3,
    nonRetryableErrorTypes: ['HardError', 'InvalidMemberResult', 'InvalidInput', 'GatewayNotConfigured', 'CallUnknown'],
  },
})

function resultPayload(runId: string, callId: string, attempt: number, result: activities.MemberActivityResult): Record<string, unknown> {
  const base: Record<string, unknown> = {
    protocol_version: '1.0',
    run_id: runId,
    call_id: callId,
    attempt,
    status: result.status,
    summary: result.summary ?? '',
    output: result.output === undefined ? null : result.output,
    reason: result.reason ?? result.errorMessage ?? result.status,
    artifacts: result.artifacts ?? [],
    repair_count: result.repairCount ?? 0,
  }
  if (result.status === 'failed') {
    base.error = {
      kind: result.errorKind ?? 'worker',
      code: result.errorCode ?? 'ACTIVITY_FAILED',
      message: result.errorMessage ?? result.summary ?? 'member failed',
    }
  }
  return base
}

export async function executionWorkflow(input: TemporalRunInput): Promise<WorkflowStatus> {
  if (!input.tenant || !input.runId) throw ApplicationFailure.create({ type: 'InvalidInput', nonRetryable: true, message: 'tenant and runId are required' })
  const manifest = normalizeTemporalManifest(input.manifest)
  const maxRework = input.limits?.maxRework ?? 3
  const maxCalls = input.limits?.maxTotalCalls ?? 50
  const state: WorkflowStatus = {
    runId: input.runId,
    ...(input.traceId ? { traceId: input.traceId } : {}),
    status: 'running',
    generation: 1,
    reworkCount: 0,
    paused: false,
    cancelled: false,
    controlEpoch: 0,
    outcomes: {},
    invalidated: [],
    controls: [],
  }
  const attempts: Record<string, number> = {}
  const activeScopes = new Map<string, CancellationScope>()
  const appliedDecisions = new Set<string>()
  let callsUsed = 0
  let waitAnnounced = ''
  const pendingControlEmits: Array<{ eventType: string; eventId: string; payload: Record<string, unknown>; generation: number }> = []

  const emit = async (eventType: string, eventId: string, payload: Record<string, unknown>, extra: Partial<activities.ReportEventInput> = {}): Promise<void> => {
    if (!input.reportToAd) return
    try {
      await reportEventActivity({
        source: 'acp', tenant: input.tenant, eventType, eventId, runId: input.runId,
        ...(input.traceId ? { traceId: input.traceId } : {}),
        generation: state.generation, payload, ...extra,
      })
    } catch (error) {
      // AD keeps a durable inbox/outbox and reconciles retries; a webhook error
      // must never make the deterministic Workflow invent another outcome.
      state.syncError = error instanceof Error ? error.message : String(error)
    }
  }

  const flushControlEmits = async (): Promise<void> => {
    while (pendingControlEmits.length > 0) {
      const item = pendingControlEmits.shift()!
      await emit(item.eventType, item.eventId, item.payload, { generation: item.generation })
    }
  }

  const blockingOutcomes = (): Array<{ member: (typeof manifest.members)[number]; outcome: activities.MemberActivityResult }> => {
    const list: Array<{ member: (typeof manifest.members)[number]; outcome: activities.MemberActivityResult }> = []
    for (const member of manifest.members) {
      const outcome = state.outcomes[member.memberId]
      if (outcome && outcome.status !== 'completed' && !(outcome.status === 'cancelled' && member.optional)) {
        list.push({ member, outcome })
      }
    }
    return list
  }

  setHandler(controlSignal, (control: ControlSignal) => {
    if (appliedDecisions.has(control.decisionId)) return
    appliedDecisions.add(control.decisionId)
    const reject = (reason: string): void => {
      state.controls.push({ decisionId: control.decisionId, action: control.action, generation: state.generation, outcome: 'rejected', reason, ...(control.targetMemberId ? { targetMemberId: control.targetMemberId } : {}) })
    }
    if (state.status === 'completed' || state.status === 'failed' || state.status === 'cancelled') {
      return reject('run is terminal')
    }
    if (control.expectedGeneration !== state.generation) {
      return reject(`stale generation: expected ${control.expectedGeneration}, current ${state.generation}`)
    }
    const apply = (): void => {
      if (control.action === 'pause') {
        if (state.status !== 'running' && state.status !== 'paused') return reject('pause not allowed in current status')
        state.paused = true
        state.status = 'paused'
      } else if (control.action === 'resume') {
        if (state.status === 'paused') {
          state.paused = false
          state.status = 'running'
        } else if (state.status === 'blocked') {
          const blocked = blockingOutcomes()
          let targets = blocked
          if (control.targetMemberId) targets = blocked.filter(item => item.member.memberId === control.targetMemberId || item.member.stepKey === control.targetMemberId)
          else if (blocked.length > 1) return reject('resume of multiple blocked members requires targetMemberId')
          if (targets.length === 0) return reject('no blocked member to resume')
          if (targets.some(item => item.outcome.status === 'failed')) return reject('failed member requires retry_now or rerun')
          for (const item of targets) {
            state.outcomes[item.member.memberId] = {
              ...item.outcome,
              status: 'completed',
              summary: control.answer?.trim() || control.reason?.trim() || `approved by control ${control.decisionId}`,
              output: { decision_id: control.decisionId, answer: control.answer ?? control.reason ?? 'approved', resumed_from: item.outcome.status },
            }
          }
          state.paused = false
          state.status = 'running'
          delete state.blocked
        } else {
          return reject('resume requires paused or blocked status')
        }
      } else if (control.action === 'cancel') {
        state.cancelled = true
        state.status = 'cancelled'
        for (const scope of activeScopes.values()) scope.cancel()
      } else if (control.action === 'retry_now') {
        const retryable = blockingOutcomes().filter(item => item.outcome.status === 'failed' || item.outcome.status === 'blocked' || item.outcome.status === 'needs_input')
        if (retryable.length === 0) return reject('no failed or blocked member to retry')
        if (callsUsed + retryable.length > maxCalls) return reject('max_total_calls budget reached')
        for (const item of retryable) {
          delete state.outcomes[item.member.memberId]
          attempts[item.member.memberId] = (attempts[item.member.memberId] ?? 1) + 1
        }
        state.status = 'running'
        state.paused = false
        delete state.blocked
      } else if (control.action === 'rerun' || control.action === 'request_rework') {
        const target = control.targetMemberId?.trim()
        if (!target) return reject('targetMemberId is required')
        if (state.reworkCount >= maxRework) return reject('max rework limit reached')
        let closure: string[]
        try {
          closure = reworkClosure(manifest, target)
        } catch (error) {
          return reject(error instanceof Error ? error.message : String(error))
        }
        if (callsUsed + closure.length > maxCalls) return reject('max_total_calls budget reached')
        for (const id of closure) {
          delete state.outcomes[id]
          attempts[id] = (attempts[id] ?? 1) + 1
        }
        state.generation += 1
        state.reworkCount += 1
        state.invalidated = [...new Set([...state.invalidated, ...closure])]
        state.status = 'running'
        state.paused = false
        delete state.blocked
        pendingControlEmits.push({
          eventType: 'workflow.rework',
          eventId: `evt:${input.runId}:rework:${control.decisionId}`,
          payload: { reason: control.reason ?? control.action, decision_id: control.decisionId, affected_member_ids: closure },
          generation: state.generation,
        })
      } else {
        return reject('unsupported action')
      }
      state.controlEpoch += 1
      state.controls.push({ decisionId: control.decisionId, action: control.action, generation: state.generation, outcome: 'applied', ...(control.targetMemberId ? { targetMemberId: control.targetMemberId } : {}) })
      if (control.action === 'pause') {
        pendingControlEmits.push({ eventType: 'workflow.paused', eventId: `evt:${input.runId}:paused:${control.decisionId}`, payload: { reason: control.reason ?? 'paused', decision_id: control.decisionId }, generation: state.generation })
      } else if (control.action === 'resume' || control.action === 'retry_now' || control.action === 'rerun' || control.action === 'request_rework') {
        pendingControlEmits.push({ eventType: 'workflow.resumed', eventId: `evt:${input.runId}:resumed:${control.decisionId}`, payload: { reason: control.reason ?? control.action, decision_id: control.decisionId }, generation: state.generation })
      }
    }
    apply()
  })
  setHandler(statusQuery, () => state)

  await emit('workflow.started', `evt:${input.runId}:workflow.started`, { manifest_digest: manifest.digest, engine: 'temporal', members: manifest.members.map(m => ({ member_id: m.memberId, step_key: m.stepKey, role: m.role, depends_on: m.dependsOn })) })

  const resolveMemberId = (dep: string): string | undefined => {
    const found = manifest.members.find(m => m.memberId === dep || m.stepKey === dep)
    return found?.memberId
  }

  for (;;) {
    await flushControlEmits()
    if (state.cancelled) break
    if (state.paused) {
      await condition(() => !state.paused || state.cancelled)
      continue
    }
    const blocking = blockingOutcomes()
    if (blocking.length > 0) {
      // A blocked/needs_input/failed member parks the Workflow at an explicit
      // wait point. It never emits workflow.finished and never auto-retries a
      // semantic block; only a control decision (resume/retry/rework/cancel)
      // advances or terminates the run.
      const first = blocking[0]!
      const resumeStatus = first.outcome.status as BlockedInfo['resumeStatus']
      const reason = first.outcome.reason ?? first.outcome.errorMessage ?? first.outcome.status
      state.status = 'blocked'
      state.paused = false
      state.blocked = { memberId: first.member.memberId, stepKey: first.member.stepKey, role: first.member.role, reason, resumeStatus }
      const waitKey = `${state.generation}:${first.member.memberId}:${resumeStatus}:${blocking.length}`
      if (waitAnnounced !== waitKey) {
        waitAnnounced = waitKey
        const eventType = resumeStatus === 'needs_input' ? 'workflow.suspended' : 'workflow.blocked'
        await emit(eventType, `evt:${input.runId}:wait:${waitKey}`, {
          reason,
          blocked: { step_id: first.member.stepKey, member_id: first.member.memberId, role: first.member.role, reason, status: resumeStatus },
          ...(resumeStatus === 'needs_input' ? { ask: { text: reason, sourceStep: first.member.stepKey } } : {}),
        }, { memberId: first.member.memberId, stepKey: first.member.stepKey, callId: first.outcome.callId, attempt: first.outcome.attempt })
      }
      const epochAtWait = state.controlEpoch
      await condition(() => state.cancelled || state.controlEpoch !== epochAtWait)
      if (state.cancelled) break
      waitAnnounced = ''
      continue
    }
    const pending = manifest.members.filter(m => state.outcomes[m.memberId] === undefined)
    if (pending.length === 0) break
    const ready = pending.filter(member => member.dependsOn.every(dep => {
      const id = resolveMemberId(dep)
      if (!id) return false
      const outcome = state.outcomes[id]
      if (!outcome) return false
      const def = manifest.members.find(m => m.memberId === id)
      return outcome.status === 'completed' || (outcome.status === 'cancelled' && def?.optional === true)
    }))
    if (ready.length === 0) {
      state.status = 'failed'
      state.lastError = 'dependency cycle or unresolved dependency in manifest'
      break
    }
    if (callsUsed + ready.length > maxCalls) {
      state.status = 'failed'
      state.lastError = 'max_total_calls budget reached'
      break
    }
    callsUsed += ready.length
    await Promise.all(ready.map(async member => {
      if (state.cancelled) return
      const attempt = attempts[member.memberId] ?? 1
      // Member identity is part of call_id: two parallel experts sharing a
      // step_key must never collide on the same idempotency key.
      const callId = `call:${input.runId}:${member.memberId}:g${state.generation}:a${attempt}`
      const scope = new CancellationScope({ cancellable: true })
      const scopePromise = scope.run(async () => {
        await emit('workflow.member.started', `evt:${input.runId}:member.started:${callId}`, {
          member_id: member.memberId, step_key: member.stepKey, role: member.role, call_id: callId, attempt, generation: state.generation,
          depends_on: member.dependsOn,
        }, { memberId: member.memberId, stepKey: member.stepKey, callId, attempt })
        const prior: Record<string, unknown> = {}
        for (const other of manifest.members) {
          const done = state.outcomes[other.memberId]
          if (done?.status === 'completed' && other.memberId !== member.memberId) {
            prior[other.memberId] = { step_key: other.stepKey, role: other.role, summary: done.summary, output: done.output }
          }
        }
        const result = await invokeMemberActivity({
          tenant: input.tenant, runId: input.runId, callId,
          memberId: member.memberId, stepKey: member.stepKey, role: member.role,
          attempt, generation: state.generation,
          ...(member.prompt ? { prompt: member.prompt } : {}),
          input: { ...(input.input ?? {}), ...(member.input ?? {}), upstream: prior },
          meta: { ...member.meta, ...(input.context?.artifacts ? { artifacts: input.context.artifacts } : {}), ...(input.context?.decisions ? { decisions: input.context.decisions } : {}) },
        })
        if (state.cancelled) return
        state.outcomes[member.memberId] = result
        await emit('workflow.member.finished', `evt:${input.runId}:member.finished:${callId}`, {
          member_id: member.memberId, step_key: member.stepKey, role: member.role,
          call_id: callId, attempt, outcome: result.status,
          result: resultPayload(input.runId, callId, attempt, result),
        }, { memberId: member.memberId, stepKey: member.stepKey, callId, attempt })
      })
      activeScopes.set(member.memberId, scope)
      try {
        await scopePromise
      } catch (error) {
        if (isCancellation(error) || state.cancelled) return
        const message = error instanceof Error ? error.message : String(error)
        const failed: activities.MemberActivityResult = {
          memberId: member.memberId, stepKey: member.stepKey, callId, attempt,
          status: 'failed', errorKind: 'worker', errorCode: 'ACTIVITY_FAILED', errorMessage: message,
        }
        state.outcomes[member.memberId] = failed
        state.lastError = message
        await emit('workflow.member.finished', `evt:${input.runId}:member.finished:${callId}`, {
          member_id: member.memberId, step_key: member.stepKey, role: member.role,
          call_id: callId, attempt, outcome: failed.status,
          result: resultPayload(input.runId, callId, attempt, failed),
        }, { memberId: member.memberId, stepKey: member.stepKey, callId, attempt })
      } finally {
        activeScopes.delete(member.memberId)
      }
    }))
    if (state.cancelled) break
  }

  if (state.cancelled) {
    state.status = 'cancelled'
  } else if (blockingOutcomes().length > 0) {
    // Defensive: should not escape the wait loop above.
    state.status = 'blocked'
  } else {
    const results = Object.values(state.outcomes)
    if (results.some(r => r.status === 'failed')) state.status = 'failed'
    else if (results.some(r => r.status === 'blocked' || r.status === 'needs_input')) state.status = 'blocked'
    else if (manifest.members.every(m => state.outcomes[m.memberId]?.status === 'completed' || (m.optional && state.outcomes[m.memberId]?.status === 'cancelled'))) state.status = 'completed'
    else state.status = 'failed'
  }

  await flushControlEmits()
  if (state.status === 'blocked') return state
  const finishedType = state.status === 'cancelled' ? 'run.cancelled' : 'workflow.finished'
  const finishedPayload = state.status === 'completed'
    ? {
        status: 'completed',
        commit_ref: `temporal:${input.runId}:g${state.generation}`,
        commit_manifest: {
          members: manifest.members
            .filter(m => state.outcomes[m.memberId] !== undefined)
            .map(m => ({
              member_id: m.memberId,
              step_key: m.stepKey,
              call_id: state.outcomes[m.memberId]?.callId,
              status: state.outcomes[m.memberId]?.status,
            })),
        },
      }
    : { status: state.status, reason: state.lastError ?? state.status }
  await emit(finishedType, `evt:${input.runId}:workflow.finished:g${state.generation}`, finishedPayload)
  return state
}
