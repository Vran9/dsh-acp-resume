/**
 * Workflow engine (D27, second round): runs one workspace template over the
 * role pool. Steps run in declaration order. A `parallel` step sends its
 * prompt to every listed role at once through role auto-provisioning; a role
 * that fails (rejected send, or a turn that did not complete) is recorded as
 * `{ error }` while the others carry on, and only a step whose every role
 * failed stops the run. Prompts fill `{param}` from the call's params and
 * `{stepId}` from an earlier step's rendered results; an `ask` answer is
 * available as `{stepId_answer}`. A `role` merge sends every earlier result to
 * the merging role and records its answer; a `return_to_model` merge (last
 * step only) just ends the run with the collected results.
 *
 * A step may declare `ask: auto | required`. After the step settles, an
 * `auto` step suspends only when its output contains a valid `ask` object;
 * a `required` step always suspends, using the output's ask when present and
 * a minimal fallback otherwise. The engine is otherwise stateless: the caller
 * persists the returned checkpoint and calls `runWorkflow` again with it.
 *
 * A run may carry one working directory (D65-B): every role send of the run
 * gets it as the D64 `cwd`, so a role set up by the run is created there and
 * a role already bound to another directory fails as that member, like any
 * other failed send.
 *
 * @module dsh-acp-resume/workflow-engine
 */

import { createHash, randomUUID } from 'node:crypto'
import type { PoolSendHooks, PoolSendResult, RoleCallContext, RoleSendOptions } from './pool.js'
import type { AskCondition, AskConfig, AskExpectation, Step, Template } from './team-config.js'
import type { MemberOutcome } from './workflow-record.js'
import type { PermissionRequestResolver } from './permission-request.js'
import { DEFAULT_WORKFLOW_LIMITS, type CheckpointPlan, type PendingAsk, type SelectionCandidate, type WorkflowBlocked, type WorkflowCheckpoint, type WorkflowLimits } from './workflow-checkpoint.js'
import { artifactsForStep, renderLedgerPrompt, stepKeyFor, summarizeContext, workflowIdFor, type ContextArtifact, type ContextDecision, type ContextInput, type ContextSummary } from './workflow-context.js'

/** Stable SHA-256 digest of a template snapshot. Key order follows the parsed Template shape. */
export function templateDigest(template: Template): string {
  return createHash('sha256').update(JSON.stringify(template)).digest('hex')
}

function planSnapshot(template: Template): CheckpointPlan {
  const templateCopy = JSON.parse(JSON.stringify(template)) as Template
  return { name: template.name, digest: templateDigest(templateCopy), template: templateCopy }
}

function transientFailure(error: unknown, result?: PoolSendResult): boolean {
  const text = [
    result?.diagnostic ?? '',
    typeof error === 'string' ? error : error instanceof Error ? error.message : '',
  ].join(' ').toLowerCase()
  return /\b(busy|temporar|rate.?limit|429|503|unavailable|timeout|timed out|overload)\b/.test(text)
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

/** One planned member node, emitted before the first step so the panel can show the whole pipeline. */
export interface WorkflowPlanItem {
  readonly id: string
  readonly step_id: string
  readonly step_key: string
  readonly role: string
  readonly title: string
  readonly meta: Readonly<Record<string, unknown>>
}

/** Expand a template into one plan item per role, using the same meta merge as runStep. */
export function workflowPlan(template: Template): readonly WorkflowPlanItem[] {
  const plan: WorkflowPlanItem[] = []
  for (const step of template.steps) {
    if ('parallel' in step) {
      for (const ref of step.parallel) {
        const meta = { ...(step.meta ?? {}), ...(ref.meta ?? {}) }
        const stepKey = typeof meta['step_key'] === 'string' && meta['step_key'].trim() !== '' ? meta['step_key'].trim() : step.id
        plan.push({
          id: `${step.id}:${ref.role}`,
          step_id: step.id,
          step_key: stepKey,
          role: ref.role,
          title: typeof meta['title'] === 'string' && meta['title'].trim() !== '' ? meta['title'].trim() : (step.title?.trim() || step.id),
          meta,
        })
      }
    } else if (step.merge.mode === 'role') {
      const meta = { ...(step.meta ?? {}) }
      const stepKey = typeof meta['step_key'] === 'string' && meta['step_key'].trim() !== '' ? meta['step_key'].trim() : step.id
      plan.push({
        id: `${step.id}:${step.merge.role}`,
        step_id: step.id,
        step_key: stepKey,
        role: step.merge.role,
        title: typeof meta['title'] === 'string' && meta['title'].trim() !== '' ? meta['title'].trim() : (step.title?.trim() || step.id),
        meta,
      })
    }
  }
  return plan
}

/** Extra details a member settlement carries into events and the output store. */
export interface WorkflowMemberDetail {
  readonly output?: string
  readonly stopReason?: string
  readonly diagnostic?: string
  readonly failureKind?: string
  readonly error?: string
  readonly startedAt?: number
  readonly endedAt?: number
  readonly blocks?: readonly unknown[]
  readonly usage?: unknown
  readonly plan?: unknown
}

/**
 * Optional run observer (progress records, job progress, lifecycle events).
 * Called around every step and every role send; a throwing observer is contained.
 */
export interface WorkflowObserver {
  stepStart?(stepId: string, title?: string): void
  /** A role member is about to be sent to; returns its member seq. `chatId` is known when the pool can resolve it before the turn. */
  memberStart?(role: string, stepId: string, chatId?: string, meta?: Readonly<Record<string, unknown>>): number
  /** A role member settled; `chatId` is the chat that answered, when known. */
  memberEnd?(seq: number, outcome: MemberOutcome, chatId?: string, detail?: WorkflowMemberDetail): void
  stepEnd?(stepId: string, result: StepResult): void
  suspended?(ask: PendingAsk): void
  blocked?(blocked: WorkflowBlocked, pendingAsk: PendingAsk): void
}

/** What the engine needs from the pool. */
export interface WorkflowPool {
  sendByRole(role: string, message: string, context: RoleCallContext, signal?: AbortSignal, hooks?: PoolSendHooks, options?: RoleSendOptions): Promise<PoolSendResult>
  /** Resolve/provision a role's chat without sending, so a member's `chatId` is available at start. */
  startForRole?(role: string, context: RoleCallContext, signal?: AbortSignal, permissionResolver?: PermissionRequestResolver, cwd?: string): Promise<{ readonly chatId: string; readonly fallbackNotice?: string }>
  /** Send to an already-resolved chat (used with {@link startForRole}). */
  send?(chatId: string, message: string, signal?: AbortSignal, hooks?: PoolSendHooks): Promise<PoolSendResult>
}

/** One role's outcome in a parallel step: its answer, or why it has none. */
export type RoleResult = string | { readonly error: string }

export type StepResult =
  | { readonly id: string; readonly results: Readonly<Record<string, RoleResult>> }
  | { readonly id: string; readonly result: string }
  | { readonly id: string; readonly mode: 'return_to_model' }
  | { readonly id: string; readonly mode: 'skipped'; readonly reason: string }

/** The run's structured output (the job output, as JSON). */
export interface WorkflowResult {
  readonly template: string
  readonly status: 'completed' | 'failed' | 'aborted' | 'suspended' | 'blocked'
  /** Why the run stopped early; absent when completed, suspended, or blocked. */
  readonly error?: string
  readonly steps: readonly StepResult[]
  /** Present when the caller supplied a run id, or when the run paused/suspended. */
  readonly runId?: string
  /** Present when the run paused (`blocked` or `suspended`), carrying `gateId` for `acp_workflow_resume`. */
  readonly pendingAsk?: PendingAsk
  /** Present only when the run halted on worker `status: "blocked"` feedback for calling-agent decision. */
  readonly blocked?: WorkflowBlocked
  /** Suspended boundary type: human approval vs DSH optional selection. */
  readonly pauseKind?: 'human' | 'selection'
  /** Present when a node with optional members waits for DSH selection. */
  readonly selection?: {
    readonly decisionId: string
    readonly checkpointRevision: number
    readonly stepId: string
    readonly candidates: readonly SelectionCandidate[]
  }
  /** Present when resuming a run that collected ask answers. */
  readonly answers?: Readonly<Record<string, string>>
  /** Present in ledger mode: compact view of inputs/artifacts/decisions. */
  readonly context?: ContextSummary
}

/** Extra run-level inputs for resume, metadata, checkpoint persistence, and the run's cwd. */
/** Pre-dispatch intent persisted before a step calls any role. */
export interface WorkflowStepIntent {
  readonly runId: string
  readonly stepId: string
  readonly stepTitle?: string
  readonly stepIndex: number
  readonly attempt: number
  readonly startedAt: number
  readonly deadlineAt: number
}

export interface WorkflowRunOptions {
  /** Stable run id; the tool and panel use it across resume. */
  readonly runId?: string
  /** Absolute working directory for every role send of the run (D65-B, the D64 role `cwd`); absent keeps each role's own. */
  readonly cwd?: string
  /** Caller metadata merged over the template's `meta` for events and asks. */
  readonly meta?: Readonly<Record<string, unknown>>
  /** Run-start context items for ledger-mode templates. */
  readonly inputs?: readonly ContextInput[]
  /** Answers collected from earlier asks, keyed by step id or `<stepId>_answer`. */
  readonly answers?: Readonly<Record<string, string>>
  /** Previous checkpoint; `nextStepIndex` and `done` resume the run. */
  readonly checkpoint?: WorkflowCheckpoint
  /** Called when the run persists progress (step commit or suspension). */
  readonly onCheckpoint?: (checkpoint: WorkflowCheckpoint) => void
  /** Called before dispatching a step; a throw aborts the run before any role is called. */
  readonly onStepIntent?: (intent: WorkflowStepIntent) => void
  /** Per-step rework count, keyed by step id; increments survive checkpoints. */
  readonly attempts?: Readonly<Record<string, number>>
  /** Injectable clock for tests. */
  readonly now?: () => number
  /** Optional tighter/looser workflow budgets; persisted with the checkpoint. */
  readonly limits?: Partial<WorkflowLimits>
}

/** Render a step's results as prompt context. */
export function renderStep(step: StepResult): string {
  if ('results' in step) {
    const parts = Object.entries(step.results).map(([role, result]) => typeof result === 'string'
      ? `#### ${role}\n${result}`
      : `#### ${role} (failed)\n${result.error}`)
    return `### Step ${step.id}\n${parts.join('\n\n')}`
  }
  if ('result' in step) return `### Step ${step.id}\n${step.result}`
  return ''
}

/** Instruction for a merging role without its own prompt. */
const DEFAULT_MERGE_PROMPT = 'Merge the results below into one answer: reconcile agreements, call out disagreements, and keep anything only one source found.'

interface StepSelectionMember {
  readonly memberId: string
  readonly stepId: string
  readonly role: string
  readonly title: string
  readonly stepKey: string
  readonly applicability?: string
  readonly required: boolean
}

function selectionMembers(step: Step): readonly StepSelectionMember[] {
  if ('parallel' in step) {
    return step.parallel.map(ref => {
      const meta = { ...(step.meta ?? {}), ...(ref.meta ?? {}) }
      const str = (key: string): string => typeof meta[key] === 'string' ? (meta[key] as string).trim() : ''
      const memberId = str('member_id') || `${step.id}:${ref.role}`
      const required = str('selection') !== 'optional'
      return {
        memberId, stepId: step.id, role: ref.role,
        title: str('title') || step.title?.trim() || step.id,
        stepKey: str('step_key') || step.id,
        ...(str('applicability') === '' ? {} : { applicability: str('applicability') }),
        required,
      }
    })
  }
  if (!('merge' in step) || step.merge.mode !== 'role') return []
  const meta = step.meta ?? {}
  const str = (key: string): string => typeof meta[key] === 'string' ? (meta[key] as string).trim() : ''
  const memberId = str('member_id') || `${step.id}:${step.merge.role}`
  const required = str('selection') !== 'optional'
  return [{
    memberId, stepId: step.id, role: step.merge.role,
    title: str('title') || step.title?.trim() || step.id,
    stepKey: str('step_key') || step.id,
    ...(str('applicability') === '' ? {} : { applicability: str('applicability') }),
    required,
  }]
}

function hasOptionalMembers(step: Step): boolean {
  const members = selectionMembers(step)
  return members.some(member => !member.required)
}

function turnError(result: PoolSendResult): string | undefined {
  if (result.stopReason === 'completed') return undefined
  return `turn ended ${result.stopReason}${result.diagnostic === undefined ? '' : `: ${result.diagnostic}`}`
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Run `template` to its end, its first fatal step, its first `fail_fast`
 * member failure, or an `ask` boundary. Never rejects: a cancelled run ends
 * `aborted`, a fatal step `failed`, and an ask boundary `suspended`.
 * Every template uses the single standard context envelope: callers supply
 * structured run inputs; the engine attaches prior artifacts and decisions.
 * @param pool - role sends (auto-provisioning included).
 * @param template - a validated workspace template.
 * @param context - the calling session and its working directory.
 * @param signal - cancels every in-flight send.
 * @param observer - optional progress observer.
 * @param permissionResolver - the caller's confirmation bridge under `permission: ask`, given to every role send (seeding included); absent fails closed.
 * @param options - resume/metadata inputs and the run's working directory (D65-B).
 */
export async function runWorkflow(
  pool: WorkflowPool,
  template: Template,
  context: RoleCallContext,
  signal: AbortSignal,
  observer: WorkflowObserver = {},
  permissionResolver?: PermissionRequestResolver,
  options: WorkflowRunOptions = {},
): Promise<WorkflowResult> {
  const now = options.now ?? Date.now
  const runId = options.runId ?? randomUUID()
  const checkpoint = options.checkpoint
  const done: StepResult[] = checkpoint === undefined ? [] : [...checkpoint.done]
  const reported: StepResult[] = [...done]
  const plan = planSnapshot(template)
  if (checkpoint?.plan !== undefined) {
    if (checkpoint.plan.digest !== plan.digest || templateDigest(checkpoint.plan.template) !== checkpoint.plan.digest) {
      return {
        template: template.name,
        status: 'failed',
        error: `immutable plan digest mismatch for ${template.name}; resume the original snapshot instead of the edited template`,
        steps: reported,
        ...(options.runId === undefined ? {} : { runId }),
      }
    }
  } else if (checkpoint?.v === 2) {
    return { template: template.name, status: 'failed', error: `checkpoint ${runId} is missing its immutable plan snapshot`, steps: reported, ...(options.runId === undefined ? {} : { runId }) }
  }
  const limits: WorkflowLimits = { ...DEFAULT_WORKFLOW_LIMITS, ...(checkpoint?.limits ?? {}), ...(options.limits ?? {}) }
  const startIndex = resolveStartIndex(template, checkpoint)
  if (startIndex < 0) return { template: template.name, status: 'failed', error: `checkpoint step ${checkpoint?.nextStepId ?? ''} is not present in the immutable plan`, steps: reported, ...(options.runId === undefined ? {} : { runId }) }
  const answers: Record<string, string> = { ...(checkpoint?.answers ?? {}), ...(options.answers ?? {}) }
  const attempts: Record<string, number> = { ...(options.attempts ?? {}) }
  const rework = checkpoint?.rework
  // maxDurationMs measures active execution only. Time spent suspended at an
  // ask/selection/blocked boundary is excluded by shifting the active start
  // forward by the wait duration; legacy checkpoints fall back to the ask's
  // creation time when pausedAt is absent.
  const enteredAt = now()
  const pausedAt = checkpoint?.pausedAt ?? checkpoint?.pendingAsk?.createdAt
  const pausedMs = pausedAt === undefined || checkpoint === undefined ? 0 : Math.max(0, enteredAt - pausedAt)
  const startedAt = checkpoint === undefined ? enteredAt : (checkpoint.startedAt ?? enteredAt) + pausedMs
  const runMeta = { ...(template.meta ?? {}), ...(options.meta ?? {}) }
  const exposeRunId = options.runId !== undefined
  const inputs: readonly ContextInput[] = [...(checkpoint?.inputs ?? options.inputs ?? [])]
  const decisions: ContextDecision[] = [...(checkpoint?.decisions ?? [])]
  const artifacts: ContextArtifact[] = [...(checkpoint?.artifacts ?? (checkpoint === undefined ? [] : artifactsFromDone(template, done)))]
  const workflowId = workflowIdFor(runMeta, inputs, runId)
  const ledgerEnv: LedgerRunEnv = { workflowId, inputs, artifacts, decisions }
  const contextSummary = (): ContextSummary => summarizeContext(inputs, artifacts, decisions)
  let callsThisRun = 0
  const savedCounters = () => ({
    dynamicCalls: checkpoint?.counters?.dynamicCalls ?? 0,
    decisions: decisions.filter(decision => decision.valid !== false).length,
    calls: (checkpoint?.counters?.calls ?? 0) + callsThisRun,
    startedAt: checkpoint?.counters?.startedAt ?? startedAt,
  })
  let cpRevision = checkpoint?.revision ?? 0
  const nextRevision = () => cpRevision + 1
  const stop = (status: 'failed' | 'aborted', error: string): WorkflowResult => ({
    template: template.name,
    status,
    error,
    steps: reported,
    ...(exposeRunId ? { runId } : {}),
    context: contextSummary(),
  })

  for (let index = startIndex; index < template.steps.length; index += 1) {
    const step = template.steps[index]!
    if (signal.aborted) return stop('aborted', 'the workflow was cancelled')
    if (now() - startedAt > limits.maxDurationMs) return stop('failed', `workflow exceeded maxDurationMs (${limits.maxDurationMs})`)
    if ((checkpoint?.counters?.calls ?? 0) + callsThisRun >= limits.maxCalls) return stop('failed', `workflow exceeded maxCalls (${limits.maxCalls})`)
    let selectedForStep: Set<string> | undefined
    if (hasOptionalMembers(step)) {
      const members = selectionMembers(step)
      const decision = decisions.find(item => item.kind === 'selection' && item.stepId === step.id && item.valid !== false)
      if (decision === undefined) {
        const decisionId = randomUUID()
        const candidates: SelectionCandidate[] = members.map(member => ({
          memberId: member.memberId, stepId: member.stepId, role: member.role, title: member.title,
          stepKey: member.stepKey, ...(member.applicability === undefined ? {} : { applicability: member.applicability }),
          required: member.required,
        }))
        const nextStepId = step.id
        const revision = nextRevision()
        const saved: WorkflowCheckpoint = {
          v: 2, runId, plan, revision: nextRevision(),
          ownerSessionId: context.ownerSessionId, workspaceDir: context.workspaceDir,
          template: template.name,
          ...(Object.keys(runMeta).length === 0 ? {} : { meta: runMeta }),
          done: [...done], nextStepIndex: index, nextStepId,
          boundary: { kind: 'selection' },
          pendingSelection: { decisionId, stepId: step.id, candidates },
          answers,
          inputs: [...inputs], artifacts: [...artifacts], decisions: [...decisions],
          startedAt, pausedAt: now(), updatedAt: now(),
          ...(rework === undefined ? {} : { rework }),
          ...(Object.keys(attempts).length === 0 ? {} : { attempts }),
          counters: savedCounters(), limits,
          ...(checkpoint?.requests === undefined ? {} : { requests: checkpoint.requests }),
        }
        try {
          options.onCheckpoint?.(saved)
          cpRevision = saved.revision ?? cpRevision + 1
        } catch (error: unknown) {
          return stop('failed', `checkpoint save failed: ${message(error)}`)
        }
        return {
          template: template.name, status: 'suspended', steps: reported, runId,
          pauseKind: 'selection',
          selection: { decisionId, checkpointRevision: revision, stepId: step.id, candidates },
          context: summarizeContext(inputs, saved.artifacts ?? artifacts, saved.decisions ?? decisions),
        }
      }
      selectedForStep = new Set(decision.selectedMemberIds ?? [])
      const noRequired = members.every(member => !member.required)
      const noneSelected = members.every(member => !member.required && !selectedForStep!.has(member.memberId))
      if (noRequired && selectedForStep.size === 0 || noneSelected) {
        const skipped: StepResult = { id: step.id, mode: 'skipped', reason: decision.reason?.trim() || '未选择任何可选工作' }
        done.push(skipped)
        reported.push(skipped)
        contained(() => observer.stepEnd?.(step.id, skipped))
        continue
      }
    }
    contained(() => observer.stepStart?.(step.id, step.title))
    const notices = new Map<string, string>()
    const baseSend = observedSend(pool, observer, context, signal, permissionResolver, notices, options.cwd, ledgerEnv, runId)
    const send: StepSend = async (role, stepId, prompt, meta) => {
      let lastError: unknown
      for (let attempt = 0; attempt < 3; attempt += 1) {
        callsThisRun += 1
        try {
          const sent = await baseSend(role, stepId, prompt, meta)
          if (sent.stopReason !== 'completed' && transientFailure(undefined, sent) && attempt < 2) {
            await delay(25 * (attempt + 1))
            continue
          }
          return sent
        } catch (error: unknown) {
          lastError = error
          if (!transientFailure(error) || attempt >= 2) throw error
          await delay(25 * (attempt + 1))
        }
      }
      throw lastError instanceof Error ? lastError : new Error(String(lastError))
    }
    // A summarizer turn is not a pipeline member, so it sends directly instead
    // of going through observedSend and adding a phantom node to the run.
    const askSend: StepSend = (role, _stepId, prompt) => pool.sendByRole(
      role,
      prompt,
      context,
      signal,
      permissionResolver === undefined ? {} : { permissionResolver },
      options.cwd === undefined ? {} : { cwd: options.cwd },
    )
    const stepAttempt = (attempts[step.id] ?? 0) + 1
    if (options.onStepIntent !== undefined) {
      try {
        options.onStepIntent({
          runId, stepId: step.id, stepIndex: index, attempt: stepAttempt,
          startedAt: now(), deadlineAt: startedAt + limits.maxDurationMs,
          ...(step.title === undefined ? {} : { stepTitle: step.title }),
        })
      } catch (error: unknown) {
        return stop('failed', `step intent save failed: ${message(error)}`)
      }
    }
    const outcome = await runStep(send, step, rework, step.id, ledgerEnv, selectedForStep)
    const report = memberReport(step, outcome, notices)
    if (outcome.result !== undefined) {
      done.push(outcome.result)
      reported.push(report ?? outcome.result)
      artifacts.push(...artifactsForStep(step, outcome.result, now()).map(artifact => ({ ...artifact, callId: step.id, attempt: stepAttempt, round: stepAttempt, valid: true })))
      // Commit the completed step (result + effective artifacts + next position)
      // before notifying downstream observers.
      if (index + 1 < template.steps.length && options.onCheckpoint !== undefined) {
        const nextStepId = template.steps[index + 1]?.id
        const progress: WorkflowCheckpoint = {
          v: 2, runId, plan, revision: nextRevision(),
          ownerSessionId: context.ownerSessionId, workspaceDir: context.workspaceDir,
          template: template.name,
          ...(Object.keys(runMeta).length === 0 ? {} : { meta: runMeta }),
          done: [...done], nextStepIndex: index + 1,
          ...(nextStepId === undefined ? {} : { nextStepId }),
          answers, inputs: [...inputs], artifacts: [...artifacts], decisions: [...decisions],
          startedAt, updatedAt: now(),
          ...(checkpoint?.requests === undefined ? {} : { requests: checkpoint.requests }),
          ...(rework === undefined ? {} : { rework }),
          ...(Object.keys(attempts).length === 0 ? {} : { attempts }),
          counters: savedCounters(), limits,
        }
        try {
          options.onCheckpoint(progress)
          cpRevision = progress.revision ?? cpRevision + 1
        } catch (error: unknown) {
          return stop('failed', `checkpoint save failed: ${message(error)}`)
        }
      }
      contained(() => observer.stepEnd?.(step.id, report ?? (outcome.result as StepResult)))
    }
    if (signal.aborted) return stop('aborted', 'the workflow was cancelled')
    if (now() - startedAt > limits.maxDurationMs) return stop('failed', `workflow exceeded maxDurationMs (${limits.maxDurationMs})`)
    if ((checkpoint?.counters?.calls ?? 0) + callsThisRun >= limits.maxCalls) return stop('failed', `workflow exceeded maxCalls (${limits.maxCalls})`)
    if (outcome.fatal !== undefined) return stop('failed', `step ${step.id}: ${outcome.fatal}`)
    if (step.onError === 'fail_fast' && outcome.failedMember === true) {
      return stop('failed', `step ${step.id}: one or more roles failed`)
    }
    const feedback = outcome.result === undefined ? undefined : extractStepFeedback(step, outcome.result)
    if (feedback?.kind === 'failed') {
      return stop('failed', `step ${step.id}: ${feedback.reason}`)
    }
    if (feedback?.kind === 'blocked') {
      const reworkCleared = rework !== undefined && rework.targetStep === step.id
      const blocked: WorkflowBlocked = {
        stepId: step.id,
        reason: feedback.reason,
        ...(feedback.role === undefined ? {} : { role: feedback.role }),
      }
      const config = askConfigOf(step)
      const pendingAsk = normalizeAsk(feedback.rawAsk, step, config, runMeta, runId, now)
        ?? blockedPendingAsk(step, feedback.reason, config, runMeta, runId, now)
      const nextStepIndex = index + 1
      const nextStepId = template.steps[nextStepIndex]?.id
      const saved: WorkflowCheckpoint = {
        v: 2,
        runId,
        plan,
        revision: nextRevision(),
        counters: savedCounters(),
        limits,
        ...(checkpoint?.requests === undefined ? {} : { requests: checkpoint.requests }),
        ...(checkpoint?.pendingAsk === undefined ? {} : {}),
        ownerSessionId: context.ownerSessionId,
        workspaceDir: context.workspaceDir,
        template: template.name,
        ...(Object.keys(runMeta).length === 0 ? {} : { meta: runMeta }),
        done: [...done],
        nextStepIndex,
        ...(nextStepId === undefined ? {} : { nextStepId }),
        pendingAsk,
        blocked,
        answers,
        inputs: [...inputs],
        artifacts: [...artifacts],
        decisions: [...decisions],
        startedAt,
        pausedAt: now(),
        updatedAt: now(),
        ...(reworkCleared || rework === undefined ? {} : { rework }),
        ...(Object.keys(attempts).length === 0 ? {} : { attempts }),
      }
      try {
        options.onCheckpoint?.(saved)
        cpRevision = saved.revision ?? cpRevision + 1
      } catch (error: unknown) {
        return stop('failed', `checkpoint save failed: ${message(error)}`)
      }
      contained(() => observer.blocked?.(blocked, pendingAsk))
      return {
        template: template.name,
        status: 'blocked',
        steps: reported,
        runId,
        blocked,
        pendingAsk,
        context: contextSummary(),
      }
    }
    const ask = feedback?.kind === 'needs_input'
      ? (normalizeAsk(feedback.rawAsk, step, askConfigOf(step), runMeta, runId, now)
        ?? blockedPendingAsk(step, feedback.reason, askConfigOf(step), runMeta, runId, now))
      : await askForStep(askSend, step, outcome, done, runMeta, runId, now)
    if (ask !== undefined) {
      // `resume: step` re-runs the gate itself so its role sees the answer.
      const rerunStep = askConfigOf(step).resume === 'step' && done.at(-1)?.id === step.id
      // The target step re-completed: the rework is over; its attempt count stays.
      const reworkCleared = rework !== undefined && rework.targetStep === step.id
      const nextStepIndex = rerunStep ? index : index + 1
      const nextStepId = template.steps[nextStepIndex]?.id
      const savedArtifacts = rerunStep ? artifacts.filter(artifact => artifact.stepId !== step.id) : [...artifacts]
      const saved: WorkflowCheckpoint = {
        v: 2,
        runId,
        plan,
        revision: nextRevision(),
        counters: savedCounters(),
        limits,
        ...(checkpoint?.requests === undefined ? {} : { requests: checkpoint.requests }),
        ...(checkpoint?.pendingAsk === undefined ? {} : {}),
        ownerSessionId: context.ownerSessionId,
        workspaceDir: context.workspaceDir,
        template: template.name,
        ...(Object.keys(runMeta).length === 0 ? {} : { meta: runMeta }),
        done: rerunStep ? done.slice(0, -1) : [...done],
        nextStepIndex,
        ...(nextStepId === undefined ? {} : { nextStepId }),
        pendingAsk: ask,
        answers,
        inputs: [...inputs],
        artifacts: savedArtifacts,
        decisions: [...decisions],
        startedAt,
        pausedAt: now(),
        updatedAt: now(),
        ...(reworkCleared || rework === undefined ? {} : { rework }),
        ...(Object.keys(attempts).length === 0 ? {} : { attempts }),
      }
      try {
        options.onCheckpoint?.(saved)
        cpRevision = saved.revision ?? cpRevision + 1
      } catch (error: unknown) {
        return stop('failed', `checkpoint save failed: ${message(error)}`)
      }
      contained(() => observer.suspended?.(ask))
      return {
        template: template.name,
        status: 'suspended',
        steps: reported,
        runId,
        pendingAsk: ask,
        context: summarizeContext(inputs, savedArtifacts, decisions),
      }
    }
  }
  const completed: WorkflowResult = {
    template: template.name,
    status: 'completed',
    steps: reported,
    ...(exposeRunId ? { runId } : {}),
    ...(checkpoint !== undefined && Object.keys(answers).length > 0 ? { answers } : {}),
    context: contextSummary(),
  }
  return completed
}

function artifactsFromDone(template: Template, done: readonly StepResult[]): ContextArtifact[] {
  const byId = new Map(template.steps.map(step => [step.id, step]))
  const out: ContextArtifact[] = []
  for (const result of done) {
    const step = byId.get(result.id)
    if (step !== undefined) out.push(...artifactsForStep(step, result, 0))
  }
  return out
}

/** Add creation receipts only to the caller's JSON. Later workers receive the original answers. */
function resolveStartIndex(template: Template, checkpoint: WorkflowCheckpoint | undefined): number {
  if (checkpoint === undefined) return 0
  if (
    checkpoint.rework !== undefined &&
    template.steps[checkpoint.nextStepIndex]?.id === checkpoint.rework.targetStep
  ) {
    return checkpoint.nextStepIndex
  }
  if (checkpoint.nextStepId !== undefined && checkpoint.nextStepId !== '') {
    const anchored = template.steps.findIndex(step => step.id === checkpoint.nextStepId)
    return anchored
  }
  return checkpoint.nextStepIndex <= template.steps.length ? checkpoint.nextStepIndex : -1
}

type StepFeedback =
  | { readonly kind: 'blocked'; readonly reason: string; readonly role?: string; readonly rawAsk?: unknown }
  | { readonly kind: 'needs_input'; readonly reason: string; readonly role?: string; readonly rawAsk?: unknown }
  | { readonly kind: 'failed'; readonly reason: string; readonly role?: string }

function feedbackReason(value: Record<string, unknown>, stepId: string, status: string): string {
  for (const key of ['reason', 'error', 'message', 'detail'] as const) {
    const candidate = value[key]
    if (typeof candidate === 'string' && candidate.trim() !== '') return candidate.trim()
  }
  const ask = value['ask'] ?? value['pendingAsk']
  if (typeof ask === 'object' && ask !== null && !Array.isArray(ask)) {
    const text = (ask as Record<string, unknown>)['text']
    if (typeof text === 'string' && text.trim() !== '') return text.trim()
  }
  return `step ${stepId} reported status ${status}`
}

/**
 * Inspect domain-agnostic worker feedback (`status: "blocked" | "needs_input" | "failed"`).
 * Workers only report facts about their own step and never name a `target_step`.
 */
function extractStepFeedback(step: Step, result: StepResult): StepFeedback | undefined {
  const entries: Array<{ role?: string; text: string }> = []
  if ('results' in result) {
    for (const [role, value] of Object.entries(result.results)) {
      if (typeof value === 'string') entries.push({ role, text: value })
    }
  } else if ('result' in result) {
    const role = 'merge' in step && step.merge.mode === 'role' ? step.merge.role : undefined
    entries.push({ ...(role === undefined ? {} : { role }), text: result.result })
  }
  for (const entry of entries) {
    for (const value of jsonObjectCandidates(entry.text)) {
      const status = typeof value['status'] === 'string' ? value['status'].trim() : ''
      if (status === 'blocked') {
        return {
          kind: 'blocked',
          reason: feedbackReason(value, step.id, status),
          ...(entry.role === undefined ? {} : { role: entry.role }),
          rawAsk: value['ask'] ?? value['pendingAsk'],
        }
      }
      if (status === 'needs_input') {
        return {
          kind: 'needs_input',
          reason: feedbackReason(value, step.id, status),
          ...(entry.role === undefined ? {} : { role: entry.role }),
          rawAsk: value['ask'] ?? value['pendingAsk'],
        }
      }
      if (status === 'failed') {
        return {
          kind: 'failed',
          reason: feedbackReason(value, step.id, status),
          ...(entry.role === undefined ? {} : { role: entry.role }),
        }
      }
    }
  }
  return undefined
}

function computedAskKey(config: AskConfig, step: Step, runId: string): string {
  const prefix = config.key?.trim() ?? ''
  return prefix === '' || prefix.includes('{') ? `${runId}:${step.id}` : `${prefix}:${runId}:${step.id}`
}

function blockedPendingAsk(
  step: Step,
  reason: string,
  config: AskConfig,
  runMeta: Readonly<Record<string, unknown>>,
  runId: string,
  now: () => number,
): PendingAsk {
  const label = step.title?.trim() || step.id
  const customOptions = configuredOptions(config)
  const about = config.about?.trim() ?? ''
  const key = computedAskKey(config, step, runId)
  return {
    gateId: randomUUID(),
    runId,
    sourceStep: step.id,
    title: `${label}需要处理`,
    text: reason,
    options: customOptions,
    recommend: Math.min(config.recommend ?? 0, Math.max(0, customOptions.length - 1)),
    allowFreeText: config.allowFreeText ?? true,
    ...(about === '' ? {} : { about }),
    key,
    createdAt: now(),
    meta: askMeta(step, runMeta),
  }
}

function memberReport(step: Step, outcome: { result?: StepResult; fatal?: string }, notices: ReadonlyMap<string, string>): StepResult | undefined {
  const { result } = outcome
  if (notices.size === 0) return result
  if (result && 'results' in result) {
    const results = { ...result.results }
    for (const [role, notice] of notices) {
      const value = results[role]
      results[role] = typeof value === 'string' ? `[${notice}]\n${value}` : { error: `[${notice}]\n${value.error}` }
    }
    return { id: step.id, results }
  }
  if ('merge' in step && step.merge.mode === 'role') {
    const receipt = `[${notices.get(step.merge.role)}]`
    if (result && 'result' in result) return { id: step.id, result: `${receipt}\n${result.result}` }
    if (outcome.fatal !== undefined) return { id: step.id, results: { [step.merge.role]: { error: `${receipt}\n${outcome.fatal}` } } }
  }
  return result
}

/** One role send in a given step. */
type StepSend = (role: string, stepId: string, prompt: string, meta?: Readonly<Record<string, unknown>>) => Promise<PoolSendResult>

function contained<T>(call: () => T): T | undefined {
  try {
    return call()
  } catch {
    return undefined
  }
}

/** Member outcome of a settled (or rejected) send. */
function outcomeOf(result: PoolSendResult | undefined, signal: AbortSignal): MemberOutcome {
  if (signal.aborted || result?.stopReason === 'aborted') return 'cancelled'
  return result?.stopReason === 'completed' ? 'completed' : 'failed'
}

function detailOf(result: PoolSendResult | undefined, startedAt: number): WorkflowMemberDetail {
  if (result === undefined) return { startedAt, endedAt: Date.now() }
  return {
    output: result.output,
    stopReason: result.stopReason,
    ...(result.diagnostic === undefined ? {} : { diagnostic: result.diagnostic }),
    ...(result.failureKind === undefined ? {} : { failureKind: result.failureKind }),
    ...(result.blocks === undefined ? {} : { blocks: result.blocks }),
    ...(result.usage === undefined ? {} : { usage: result.usage }),
    ...(result.plan === undefined ? {} : { plan: result.plan }),
    startedAt,
    endedAt: Date.now(),
  }
}

/**
 * Wrap each role send in the observer's member start and end. When the pool can
 * resolve a role's chat before the turn, the start carries its `chatId`; a
 * pool that only offers `sendByRole` still works and reports it at settlement.
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function resolveContextPointer(root: unknown, pointer: string): { found: boolean; value?: unknown } {
  if (!pointer || pointer === '/' || pointer === '$') return { found: true, value: root }
  let path = pointer.trim()
  if (path.startsWith('$')) {
    path = path.slice(1)
    if (path.startsWith('.')) path = path.slice(1).replace(/\./g, '/')
  }
  path = path.replace(/^\//, '')
  if (!path) return { found: true, value: root }
  let current: unknown = root
  for (const raw of path.split('/')) {
    const segment = raw.replace(/~1/g, '/').replace(/~0/g, '~')
    if (Array.isArray(current)) {
      if (!/^(0|[1-9]\d*)$/.test(segment)) return { found: false }
      current = current[Number(segment)]
    } else if (isRecord(current)) {
      if (!(segment in current)) return { found: false }
      current = current[segment]
    } else {
      return { found: false }
    }
  }
  return { found: true, value: current }
}

/**
 * Build the managed-agent structured Task envelope from frozen step metadata
 * (capability/job/version + field bindings) and the run context ledger. Only
 * active when the compiled step is a managed_acp binding; legacy steps return
 * undefined and keep the natural-language path untouched.
 */
export function managedTaskMeta(
  meta: Readonly<Record<string, unknown>> | undefined,
  role: string,
  stepId: string,
  ledger: LedgerRunEnv,
  runId: string,
): Record<string, unknown> | undefined {
  if (meta === undefined) return undefined
  if (typeof meta['definition_hash'] !== 'string' || !Array.isArray(meta['input_bindings'])) return undefined
  const bindings = meta['input_bindings'] as readonly Record<string, unknown>[]
  const inputSchema = isRecord(meta['input_schema']) ? meta['input_schema'] : undefined
  const eventRoot = ledger.inputs.find(item => item.key === 'event' || item.key === 'original_event')?.data ?? ledger.inputs[0]?.data
  const humanRoot = ledger.decisions.at(-1)
  const artifacts = ledger.artifacts.filter(item => item.valid !== false)
  const input: Record<string, unknown> = {}
  for (const binding of bindings) {
    if (!isRecord(binding) || typeof binding['target_field'] !== 'string') continue
    const target = binding['target_field']
    const sourceType = typeof binding['source_type'] === 'string' ? binding['source_type'] : ''
    const pointer = typeof binding['json_pointer'] === 'string' ? binding['json_pointer'] : ''
    let resolved: { found: boolean; value?: unknown } = { found: false }
    if (sourceType === 'constant' || binding['on_missing'] === 'default') {
      if ('default_value' in binding) resolved = { found: true, value: binding['default_value'] }
    } else if (sourceType === 'event') {
      resolved = resolveContextPointer(eventRoot, pointer)
    } else if (sourceType === 'human_decision') {
      resolved = resolveContextPointer(humanRoot, pointer)
    } else if (sourceType === 'artifact') {
      const member = typeof binding['source_member_id'] === 'string' ? binding['source_member_id'] : ''
      const node = typeof binding['source_node_id'] === 'string' ? binding['source_node_id'] : ''
      const artifact = [...artifacts].reverse().find(item =>
        (member !== '' && (item.callId === member || item.stepKey === member || item.stepId === member))
        || (node !== '' && (item.stepId === node || item.stepKey === node)))
      if (artifact !== undefined) {
        resolved = resolveContextPointer(artifact.data, pointer)
        // Structured managed artifacts wrap the payload under result.output;
        // keep compatibility with that envelope when the direct pointer misses.
        if (!resolved.found && isRecord(artifact.data) && isRecord(artifact.data['result'])) {
          const inner = artifact.data['result']
          resolved = resolveContextPointer(inner, pointer)
          if (!resolved.found && isRecord(inner['output'])) resolved = resolveContextPointer(inner['output'], pointer)
        }
      }
    }
    if (!resolved.found) {
      if (binding['on_missing'] === 'default' && 'default_value' in binding) {
        input[target] = binding['default_value']
        continue
      }
      if (sourceType === 'constant' && 'default_value' in binding) {
        input[target] = binding['default_value']
        continue
      }
      throw new Error(`managed input binding ${target} (${sourceType}${pointer ? ` ${pointer}` : ''}) has no value for step ${stepId}`)
    }
    input[target] = resolved.value
  }
  if (inputSchema !== undefined && Array.isArray(inputSchema['required'])) {
    for (const required of inputSchema['required']) {
      if (typeof required === 'string' && !(required in input)) {
        throw new Error(`managed task input ${required} is required for step ${stepId} and has no binding`)
      }
    }
  }
  const agentId = typeof meta['agent_id'] === 'string' && meta['agent_id'].trim() !== '' ? meta['agent_id'] : role
  const agentVersion = typeof meta['agent_version'] === 'number' ? meta['agent_version'] : 0
  const jobId = typeof meta['job_id'] === 'string' && meta['job_id'].trim() !== '' ? meta['job_id'] : (typeof meta['step_key'] === 'string' ? meta['step_key'] : stepId)
  // V3 identity: an executor may pre-reserve call_id/attempt/member_id in the
  // frozen member metadata. Without it the legacy role-based identity stays
  // byte-compatible for old runs.
  const preReservedCallId = typeof meta['call_id'] === 'string' && meta['call_id'].trim() !== '' ? meta['call_id'].trim() : ''
  const memberId = typeof meta['member_id'] === 'string' && meta['member_id'].trim() !== '' ? meta['member_id'].trim() : ''
  const callId = preReservedCallId !== '' ? preReservedCallId : (memberId !== '' ? `${runId}:${stepId}:${memberId}` : `${runId}:${stepId}:${role}`)
  const attempt = typeof meta['attempt'] === 'number' && Number.isInteger(meta['attempt']) && meta['attempt'] >= 1 ? meta['attempt'] : 1
  return {
    structured_result_v1: {
      task: {
        protocol_version: '1.0',
        run_id: runId,
        call_id: callId,
        attempt,
        ...(memberId === '' ? {} : { member_id: memberId }),
        agent_id: agentId,
        agent_version: agentVersion,
        job_id: jobId,
        job_revision: typeof meta['job_revision'] === 'number' ? meta['job_revision'] : 1,
        capability_id: typeof meta['capability_id'] === 'string' ? meta['capability_id'] : jobId,
        schema_version: typeof meta['schema_version'] === 'number' ? meta['schema_version'] : 1,
        input,
        artifacts: [],
      },
    },
  }
}

function observedSend(
  pool: WorkflowPool,
  observer: WorkflowObserver,
  context: RoleCallContext,
  signal: AbortSignal,
  permissionResolver: PermissionRequestResolver | undefined,
  notices: Map<string, string>,
  cwd: string | undefined,
  ledger: LedgerRunEnv,
  runId: string,
): StepSend {
  return async (role, stepId, prompt, meta) => {
    const startedAt = Date.now()
    let resolved: { readonly chatId: string; readonly fallbackNotice?: string } | undefined
    try {
      resolved = pool.startForRole === undefined
        ? undefined
        : await pool.startForRole(role, context, signal, permissionResolver, cwd)
    } catch (error: unknown) {
      const seq = contained(() => observer.memberStart?.(role, stepId, undefined, meta))
      if (seq !== undefined) {
        contained(() => observer.memberEnd?.(seq, 'failed', undefined, { error: message(error), startedAt, endedAt: Date.now() }))
      }
      throw error
    }
    const seq = contained(() => observer.memberStart?.(role, stepId, resolved?.chatId, meta))
    const managedMeta = managedTaskMeta(meta, role, stepId, ledger, runId)
    const hooks: PoolSendHooks = {
      ...(permissionResolver === undefined ? {} : { permissionResolver }),
      onBackendFallback: notice => { notices.set(role, notice) },
      ...(managedMeta === undefined ? {} : { turnMeta: managedMeta }),
    }
    if (resolved?.fallbackNotice !== undefined) hooks.onBackendFallback?.(resolved.fallbackNotice)
    let result: PoolSendResult | undefined
    try {
      result = resolved !== undefined && pool.send !== undefined
        ? await pool.send(resolved.chatId, prompt, signal, hooks)
        : await pool.sendByRole(role, prompt, context, signal, hooks, cwd === undefined ? {} : { cwd })
      return result
    } finally {
      if (seq !== undefined) {
        contained(() => observer.memberEnd?.(seq, outcomeOf(result, signal), result?.chatId ?? resolved?.chatId, detailOf(result, startedAt)))
      }
    }
  }
}

interface LedgerRunEnv {
  readonly workflowId: string
  readonly inputs: readonly ContextInput[]
  readonly artifacts: readonly ContextArtifact[]
  readonly decisions: readonly ContextDecision[]
}

async function runStep(
  send: StepSend,
  step: Step,
  rework: Readonly<WorkflowCheckpoint['rework']> | undefined,
  reworkTargetId: string,
  ledger: LedgerRunEnv,
  selectedMembers?: ReadonlySet<string>,
): Promise<{ readonly result?: StepResult; readonly fatal?: string; readonly failedMember?: boolean }> {
  // A rework run re-enters at the target step; the reason/supplement ride into
  // the prompt so the role knows what to fix instead of repeating itself.
  const reworkPrefix = rework !== undefined && rework.targetStep === reworkTargetId
    ? reworkPrompt(rework)
    : ''
  if ('merge' in step) {
    if (step.merge.mode === 'return_to_model') return { result: { id: step.id, mode: 'return_to_model' } }
    const basePrompt = step.merge.prompt ?? DEFAULT_MERGE_PROMPT
    const prompt = renderLedgerPrompt({
      task: basePrompt,
      stepId: step.id,
      stepKey: stepKeyFor(step),
      workflowId: ledger.workflowId,
      inputs: ledger.inputs,
      artifacts: ledger.artifacts,
      decisions: ledger.decisions,
      reworkPrefix,
    })
    try {
      const sent = await send(step.merge.role, step.id, prompt, step.meta)
      const error = turnError(sent)
      return error === undefined
        ? { result: { id: step.id, result: sent.output } }
        : { fatal: `merge role ${step.merge.role}: ${error}`, failedMember: true }
    } catch (error: unknown) {
      return { fatal: `merge role ${step.merge.role}: ${message(error)}`, failedMember: true }
    }
  }
  const activeMembers = step.parallel.filter(ref => {
    if (selectedMembers === undefined) return true
    const meta = { ...(step.meta ?? {}), ...(ref.meta ?? {}) }
    const selection = typeof meta['selection'] === 'string' ? meta['selection'].trim() : ''
    if (selection !== 'optional') return true
    const memberId = typeof meta['member_id'] === 'string' && meta['member_id'].trim() !== '' ? meta['member_id'].trim() : `${step.id}:${ref.role}`
    return selectedMembers.has(memberId)
  })
  const settled = await Promise.all(activeMembers.map(async (ref): Promise<[string, RoleResult]> => {
    const basePrompt = ref.prompt ?? step.prompt ?? ''
    const prompt = renderLedgerPrompt({
      task: basePrompt,
      stepId: step.id,
      stepKey: stepKeyFor(step, ref.meta),
      workflowId: ledger.workflowId,
      inputs: ledger.inputs,
      artifacts: ledger.artifacts,
      decisions: ledger.decisions,
      reworkPrefix,
    })
    try {
      const sent = await send(ref.role, step.id, prompt, { ...(step.meta ?? {}), ...(ref.meta ?? {}) })
      const error = turnError(sent)
      return [ref.role, error === undefined ? sent.output : { error }]
    } catch (error: unknown) {
      return [ref.role, { error: message(error) }]
    }
  }))
  const results = Object.fromEntries(settled)
  const failedMember = settled.some(([, result]) => typeof result !== 'string')
  const allFailed = settled.every(([, result]) => typeof result !== 'string')
  return {
    result: { id: step.id, results },
    ...(allFailed ? { fatal: 'every role failed' } : {}),
    ...(failedMember ? { failedMember: true } : {}),
  }
}

/** Rejected results of a reworked step's roles, removed when the step re-runs. */
function reworkPrompt(rework: NonNullable<WorkflowCheckpoint['rework']>): string {
  const attempt = (rework.attempt ?? 1)
  return `[rework:第${attempt}次] 上一次本步结果被打回，原因：${rework.reason}`
    + `${rework.supplement === undefined ? '' : `\n补充要求：${rework.supplement}`}\n请针对原因修正后重新输出，不要复述旧结论。\n\n`
}

function askConfigOf(step: Step): AskConfig {
  if (step.ask === undefined) return { policy: 'never' }
  return typeof step.ask === 'string' ? { policy: step.ask } : step.ask
}

function stepOutputTexts(result: StepResult): string[] {
  if ('results' in result) return Object.values(result.results).filter((value): value is string => typeof value === 'string')
  if ('result' in result) return [result.result]
  return []
}

function valueAtPath(root: Record<string, unknown>, path: string | undefined): unknown {
  if (path === undefined || path.trim() === '') return root
  let value: unknown = root
  for (const key of path.split('.')) {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
    value = (value as Record<string, unknown>)[key]
  }
  return value
}

function isNonEmpty(value: unknown): boolean {
  if (value === undefined || value === null) return false
  if (typeof value === 'string') return value.trim() !== ''
  if (Array.isArray(value)) return value.length > 0
  if (typeof value === 'object') return Object.keys(value as Record<string, unknown>).length > 0
  return true
}

function conditionMet(condition: AskCondition, done: readonly StepResult[]): boolean {
  for (let index = done.length - 1; index >= 0; index -= 1) {
    const step = done[index]
    if (step?.id !== condition.step) continue
    return stepOutputTexts(step).some(text => {
      const parsed = parseJsonObject(text)
      if (parsed === undefined) return false
      const value = valueAtPath(parsed, condition.path)
      return (condition.nonEmpty ?? true) ? isNonEmpty(value) : value !== undefined
    })
  }
  return false
}

/** First output that breaks the declared contract, or undefined when all outputs satisfy it. */
function expectationFailure(expectation: AskExpectation, result: StepResult): string | undefined {
  for (const text of stepOutputTexts(result)) {
    const parsed = parseJsonObject(text)
    if ((expectation.json ?? true) && parsed === undefined) return text
    if (parsed === undefined) continue
    if (expectation.path !== undefined) {
      const value = valueAtPath(parsed, expectation.path)
      if ((expectation.nonEmpty ?? true) ? !isNonEmpty(value) : value === undefined) return text
    } else if ((expectation.nonEmpty ?? true) && !isNonEmpty(parsed)) {
      return text
    }
  }
  return undefined
}

/** Return a pending ask for a step, or undefined to continue. */
async function askForStep(
  send: StepSend,
  step: Step,
  outcome: { readonly result?: StepResult; readonly fatal?: string },
  done: readonly StepResult[],
  runMeta: Readonly<Record<string, unknown>>,
  runId: string,
  now: () => number,
): Promise<PendingAsk | undefined> {
  const config = askConfigOf(step)
  if (config.policy === 'never' || outcome.result === undefined) return undefined
  if (config.when !== undefined && !conditionMet(config.when, done)) return undefined
  const asked = extractAsk(outcome.result, step, config, runMeta, runId, now)
  if (asked !== undefined) return asked
  if (config.expect !== undefined) {
    const failed = expectationFailure(config.expect, outcome.result)
    if (failed !== undefined) {
      const generated = await askFromModel(send, outcome.result, step, config, runMeta, runId, now)
      if (generated !== undefined) return generated
      return synthesizeAsk(outcome.result, step, {
        ...config,
        title: config.title ?? '需要补充信息',
        text: config.text ?? failed,
        allowFreeText: config.allowFreeText ?? true,
      }, runMeta, runId, now)
    }
  }
  if (config.policy === 'auto') return undefined
  // Only a step that must stop reaches here; let the configured role write the
  // card before falling back to a short generic sentence. An explicit
  // title+text in the template wins over the summarizer.
  const configuredCopy = (config.title ?? '').trim() !== '' && (config.text ?? '').trim() !== ''
  if (!configuredCopy) {
    const generated = await askFromModel(send, outcome.result, step, config, runMeta, runId, now)
    if (generated !== undefined) return generated
  }
  return synthesizeAsk(outcome.result, step, config, runMeta, runId, now)
}

/**
 * Ask the configured role to write the confirmation card from the step output.
 * The engine only parses the contracted JSON object; the copy itself is the
 * model's, so no string rules decide what the operator reads.
 */
async function askFromModel(
  send: StepSend,
  result: StepResult,
  step: Step,
  config: AskConfig,
  runMeta: Readonly<Record<string, unknown>>,
  runId: string,
  now: () => number,
): Promise<PendingAsk | undefined> {
  const role = config.summarize
  if (role === undefined || role.trim() === '') return undefined
  const prompt = [
    '请基于下面的步骤输出，写一张人工确认卡。只输出一个 JSON 对象，不要输出任何其他文字：',
    '{"ask":{"title":"...","text":"..."}}',
    '要求：title 不超过 30 字，说清要确认的动作、设备和对象；text 用 2–4 句自然语言，说清已完成什么、关键结论、对业务的影响，以及确认和取消分别会发生什么。',
    '总结必须由你重新组织：不要复制原始输出，不要出现 ### 标题、角色名、JSON、日志或代码块。',
    '',
    '当前步骤输出：',
    renderStep(result),
  ].join('\n')
  try {
    const sent = await send(role, step.id, prompt, step.meta)
    if (turnError(sent) !== undefined) return undefined
    const value = parseJsonObject(sent.output)
    if (value === undefined) return undefined
    const candidate = value['ask'] ?? value['pendingAsk']
    return normalizeAsk(candidate, step, config, runMeta, runId, now)
  } catch {
    return undefined
  }
}

function askMeta(step: Step, runMeta: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> {
  return {
    ...runMeta,
    ...(step.meta ?? {}),
    step_id: step.id,
  }
}

function extractAsk(
  result: StepResult,
  step: Step,
  config: AskConfig,
  runMeta: Readonly<Record<string, unknown>>,
  runId: string,
  now: () => number,
): PendingAsk | undefined {
  const texts: string[] = []
  if ('results' in result) {
    for (const value of Object.values(result.results)) if (typeof value === 'string') texts.push(value)
  } else if ('result' in result) {
    texts.push(result.result)
  }
  for (const text of texts) {
    // An expert often wraps its answer in prose or several JSON blocks. Scan
    // every balanced object instead of only the first-to-last brace span,
    // otherwise a valid trailing {"ask": ...} is thrown away with the prose.
    for (const value of jsonObjectCandidates(text)) {
      const candidate = value['ask'] ?? value['pendingAsk']
      const ask = normalizeAsk(candidate, step, config, runMeta, runId, now)
      if (ask !== undefined) return ask
    }
  }
  return undefined
}

function configuredOptions(config: AskConfig): string[] {
  if (config.options === undefined) return []
  return config.options.filter(option => option.trim() !== '')
}

function mergeAskAbout(configAbout: string, sourceAbout: string): string {
  if (configAbout === '') return sourceAbout
  if (sourceAbout === '') return configAbout
  if (sourceAbout.includes(configAbout)) return sourceAbout
  if (configAbout.includes(sourceAbout)) return configAbout
  return `${configAbout}\n${sourceAbout}`
}

function normalizeAsk(
  value: unknown,
  step: Step,
  config: AskConfig,
  runMeta: Readonly<Record<string, unknown>>,
  runId: string,
  now: () => number,
): PendingAsk | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const source = value as Record<string, unknown>
  const title = typeof source['title'] === 'string' ? source['title'].trim() : ''
  const text = typeof source['text'] === 'string'
    ? source['text'].trim()
    : typeof source['prompt'] === 'string'
      ? source['prompt'].trim()
      : typeof source['message'] === 'string'
        ? source['message'].trim()
        : ''
  if (title === '' || text === '') return undefined
  const sourceOptions = Array.isArray(source['options'])
    ? source['options'].filter((option): option is string => typeof option === 'string' && option.trim() !== '')
    : []
  const options = sourceOptions.length > 0 ? sourceOptions : configuredOptions(config)
  const rawRecommend = typeof source['recommend'] === 'number' && Number.isSafeInteger(source['recommend']) && source['recommend'] >= 0
    ? source['recommend']
    : (config.recommend ?? 0)
  const recommend = Math.min(rawRecommend, Math.max(0, options.length - 1))
  const allowFreeText = typeof source['allowFreeText'] === 'boolean'
    ? source['allowFreeText']
    : (config.allowFreeText ?? false)
  const sourceAbout = typeof source['about'] === 'string' ? source['about'].trim() : ''
  const configAbout = config.about?.trim() ?? ''
  // Config about carries routing markers such as gate=delivery. An expert's
  // about is useful context, but it must never replace the marker.
  const rawAbout = mergeAskAbout(configAbout, sourceAbout)
  const rawKey = typeof source['key'] === 'string' && source['key'].trim() !== ''
    ? source['key'].trim()
    : computedAskKey(config, step, runId)
  return {
    gateId: randomUUID(),
    runId,
    sourceStep: step.id,
    title,
    text,
    options,
    recommend,
    allowFreeText,
    ...(rawAbout.trim() === '' ? {} : { about: rawAbout }),
    ...(rawKey === '' ? {} : { key: rawKey }),
    createdAt: now(),
    meta: askMeta(step, runMeta),
  }
}

function synthesizeAsk(
  result: StepResult,
  step: Step,
  config: AskConfig,
  runMeta: Readonly<Record<string, unknown>>,
  runId: string,
  now: () => number,
): PendingAsk {
  const filledTitle = config.title ?? ''
  // The summary field is written by the expert (AI), so the engine only passes
  // it through. When the output carries none, keep the card short rather than
  // dumping the rendered step report or running string heuristics on it.
  const summary = stepResultSummary(result)
  const summaryLine = summary.split(/\r?\n/).map(line => line.trim()).find(line => line !== '') ?? ''
  const title = filledTitle.trim() !== ''
    ? filledTitle
    : summaryLine !== ''
      ? clipAtSentence(`请确认：${summaryLine}`, 80)
      : step.title === undefined || step.title.trim() === ''
        ? `需要你确认：${step.id}`
        : `需要你确认：${step.title.trim()}`
  const filledText = config.text ?? ''
  const text = filledText.trim() !== ''
    ? filledText
    : summary !== ''
      ? summary
      : `“${step.title?.trim() || step.id}”已完成，请确认是否继续。`
  const customOptions = configuredOptions(config)
  const options = customOptions.length > 0 ? customOptions : ['继续执行', '终止流程']
  const recommend = Math.min(config.recommend ?? 0, Math.max(0, options.length - 1))
  const allowFreeText = config.allowFreeText ?? true
  const about = config.about ?? ''
  const key = computedAskKey(config, step, runId)
  return {
    gateId: randomUUID(),
    runId,
    sourceStep: step.id,
    title,
    text,
    options,
    recommend,
    allowFreeText,
    ...(about.trim() === '' ? {} : { about }),
    key,
    createdAt: now(),
    meta: askMeta(step, runMeta),
  }
}

/**
 * Pass through the summary the expert wrote in its contracted JSON output.
 * This is deliberately not a text parser: when the output has no summary
 * field, callers either use a configured summarizer role or show a short
 * fallback, rather than guessing which part of the raw report is meaningful.
 */
function stepResultSummary(result: StepResult): string {
  for (const text of stepOutputTexts(result)) {
    const value = parseJsonObject(text)
    if (value === undefined) continue
    const summary = typeof value['summary'] === 'string' ? value['summary'].trim() : ''
    if (summary !== '') return clipAtSentence(summary, 600)
    const output = value['output']
    if (typeof output === 'object' && output !== null && !Array.isArray(output)) {
      const nested = (output as Record<string, unknown>)['summary']
      if (typeof nested === 'string' && nested.trim() !== '') return clipAtSentence(nested.trim(), 600)
    }
  }
  return ''
}

function parseJsonObject(text: string): Record<string, unknown> | undefined {
  const trimmed = text.trim()
  if (trimmed === '') return undefined
  const candidates = [trimmed]
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed)
  if (fenced?.[1] !== undefined) candidates.push(fenced[1].trim())
  const first = trimmed.indexOf('{')
  const last = trimmed.lastIndexOf('}')
  if (first >= 0 && last > first) candidates.push(trimmed.slice(first, last + 1))
  for (const candidate of candidates) {
    try {
      const value: unknown = JSON.parse(candidate)
      if (typeof value === 'object' && value !== null && !Array.isArray(value)) return value as Record<string, unknown>
    } catch {
      /* try the next shape */
    }
  }
  return undefined
}

/** Clip at a sentence or line boundary so a summary never ends mid-word. */
function clipAtSentence(text: string, limit: number): string {
  const chars = Array.from(text)
  if (chars.length <= limit) return text
  const head = chars.slice(0, limit).join('')
  const cut = Math.max(
    head.lastIndexOf('。'),
    head.lastIndexOf('！'),
    head.lastIndexOf('？'),
    head.lastIndexOf('.'),
    head.lastIndexOf('\n'),
  )
  if (cut >= Math.floor(limit / 2)) return head.slice(0, cut + 1).trim()
  return `${head.trim()}…`
}

/** Every balanced JSON object in text, in order, ignoring braces inside strings. */
function jsonObjectCandidates(text: string): Record<string, unknown>[] {
  const found: Record<string, unknown>[] = []
  for (let start = text.indexOf('{'); start >= 0; start = text.indexOf('{', start + 1)) {
    let depth = 0
    let inString = false
    let escaped = false
    for (let i = start; i < text.length; i += 1) {
      const ch = text[i]
      if (inString) {
        if (escaped) escaped = false
        else if (ch === '\\') escaped = true
        else if (ch === '"') inString = false
        continue
      }
      if (ch === '"') {
        inString = true
        continue
      }
      if (ch === '{') {
        depth += 1
      } else if (ch === '}') {
        depth -= 1
        if (depth === 0) {
          try {
            const value: unknown = JSON.parse(text.slice(start, i + 1))
            if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
              found.push(value as Record<string, unknown>)
            }
          } catch {
            /* not JSON; keep scanning */
          }
          break
        }
      }
    }
  }
  return found
}
