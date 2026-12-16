/**
 * Durable workflow execution journal: pre-dispatch intents, per-step commits,
 * event outbox (same event id replay), rework invalidation, single-owner run
 * locks and approval/business-action idempotency.
 *
 * The journal is independent from the observation event bus: a failed observer
 * or delivery never rolls back a committed step. All writes are atomic
 * (temp file + rename) and every mutation checks the caller's owner generation
 * and monotonic revision.
 */
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export interface StepIntent {
  readonly runId: string
  readonly stepId: string
  readonly attempt: number
  readonly stepIndex: number
  readonly startedAt: number
  readonly deadlineAt: number
  readonly inputsDigest?: string
  readonly planDigest?: string
}

export interface JournalArtifact {
  readonly artifactId: string
  readonly stepId: string
  readonly callId: string
  readonly attempt: number
  readonly digest: string
  readonly valid: boolean
  readonly invalidatedBy?: string
  readonly invalidatedAt?: number
}

export interface JournalEvent {
  readonly eventId: string
  readonly type: string
  readonly payload: Readonly<Record<string, unknown>>
  readonly createdAt: number
  readonly deliveries: number
  deliveredAt?: number
}

export interface JournalCommit {
  readonly runId: string
  readonly ownerToken: string
  readonly generation: number
  readonly expectedRevision: number
  readonly stepId: string
  readonly callId: string
  readonly status: 'completed' | 'blocked' | 'failed' | 'cancelled'
  readonly resultDigest: string
  readonly nextStepIndex: number
  readonly nextStepId?: string
  readonly artifacts?: readonly Omit<JournalArtifact, 'valid'>[]
  readonly events?: readonly { readonly eventId: string; readonly type: string; readonly payload: Readonly<Record<string, unknown>> }[]
  readonly now: number
}

export interface RunState {
  readonly runId: string
  readonly revision: number
  readonly ownerToken?: string
  readonly generation: number
  readonly leaseUntil?: number
  readonly terminal: boolean
  readonly nextStepIndex: number
  readonly nextStepId?: string
  readonly committedCalls: Readonly<Record<string, { readonly status: string; readonly resultDigest: string; readonly at: number }>>
  readonly artifacts: readonly JournalArtifact[]
  readonly events: readonly JournalEvent[]
  readonly reworks: readonly { readonly stepId: string; readonly reason: string; readonly attempt: number; readonly at: number }[]
  readonly updatedAt: number
}

export interface GateRecord {
  readonly gateId: string
  readonly runId: string
  readonly objectDigest: string
  readonly round: number
  readonly expiresAt: number
  readonly consumedAt?: number
  readonly consumedAnswerDigest?: string
}

export interface ActionRecord {
  readonly operationKey: string
  readonly payloadDigest: string
  readonly status: 'pending' | 'confirmed' | 'unknown' | 'denied'
  readonly attempts: number
  readonly receipts: readonly unknown[]
  readonly updatedAt: number
}

export type LockResult =
  | { readonly acquired: true; readonly generation: number; readonly ownerToken: string }
  | { readonly acquired: false; readonly reason: 'held'; readonly generation: number; readonly ownerToken?: string }

export type CommitResult =
  | { readonly ok: true; readonly state: RunState }
  | { readonly ok: false; readonly reason: 'locked' | 'generation_mismatch' | 'revision_conflict' | 'run_not_found' | 'duplicate_call' }

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

function assertSafe(value: string, label: string): void {
  if (!SAFE_ID.test(value)) throw new Error(`${label} ${JSON.stringify(value)} is not a safe identifier`)
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export class WorkflowJournal {
  private readonly root: string

  constructor(dir: string, private readonly onWarn?: (message: string) => void) {
    this.root = join(dir, 'journal')
  }

  private runDir(runId: string): string {
    assertSafe(runId, 'runId')
    return join(this.root, runId)
  }

  private statePath(runId: string): string {
    return join(this.runDir(runId), 'state.json')
  }

  private atomicWrite(path: string, content: string): void {
    mkdirSync(join(path, '..'), { recursive: true })
    const tmp = `${path}.${process.pid}.${Date.now()}.tmp`
    try {
      writeFileSync(tmp, content, { mode: 0o600 })
      renameSync(tmp, path)
    } catch (error: unknown) {
      try { rmSync(tmp, { force: true }) } catch { /* best effort */ }
      if (this.onWarn !== undefined) this.onWarn(`workflow journal write failed: ${message(error)}`)
      throw new Error(`workflow journal write failed: ${message(error)}`)
    }
  }

  /** Persist a pre-dispatch intent. A write failure must prevent dispatch. */
  writeIntent(intent: StepIntent): string {
    assertSafe(intent.runId, 'runId')
    assertSafe(intent.stepId, 'stepId')
    if (!Number.isInteger(intent.attempt) || intent.attempt < 1) throw new Error('intent attempt must be >= 1')
    const path = join(this.runDir(intent.runId), 'intents', `${intent.stepId}-${intent.attempt}.json`)
    this.atomicWrite(path, JSON.stringify({ ...intent, recordedAt: Date.now() }))
    return path
  }

  readIntent(runId: string, stepId: string, attempt: number): StepIntent | undefined {
    try {
      return JSON.parse(readFileSync(join(this.runDir(runId), 'intents', `${stepId}-${attempt}.json`), 'utf8')) as StepIntent
    } catch {
      return undefined
    }
  }

  private emptyState(runId: string): RunState {
    return {
      runId, revision: 0, generation: 0, terminal: false, nextStepIndex: 0,
      committedCalls: {}, artifacts: [], events: [], reworks: [], updatedAt: Date.now(),
    }
  }

  load(runId: string): RunState | undefined {
    try {
      return JSON.parse(readFileSync(this.statePath(runId), 'utf8')) as RunState
    } catch {
      return undefined
    }
  }

  listUnfinished(): RunState[] {
    let names: string[] = []
    try { names = readdirSync(this.root, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name) } catch { return [] }
    const out: RunState[] = []
    for (const name of names) {
      const state = this.load(name)
      if (state !== undefined && !state.terminal) out.push(state)
    }
    return out
  }

  /**
   * Acquire or renew the single-owner run lock. A stale lease can be taken
   * over, which increments the generation and fences out the old owner.
   */
  acquireLock(runId: string, ownerToken: string, now: number, leaseMs: number): LockResult {
    assertSafe(runId, 'runId')
    assertSafe(ownerToken, 'ownerToken')
    const state = this.load(runId) ?? this.emptyState(runId)
    if (state.ownerToken !== undefined && state.ownerToken !== ownerToken && (state.leaseUntil ?? 0) > now) {
      return { acquired: false, reason: 'held', generation: state.generation, ...(state.ownerToken === undefined ? {} : { ownerToken: state.ownerToken }) }
    }
    const generation = state.ownerToken === ownerToken ? state.generation : state.generation + 1
    const next: RunState = { ...state, ownerToken, generation, leaseUntil: now + leaseMs, updatedAt: now }
    this.save(next)
    return { acquired: true, generation, ownerToken }
  }

  releaseLock(runId: string, ownerToken: string, generation: number, now = Date.now()): RunState {
    const state = this.requireState(runId)
    if (state.ownerToken !== ownerToken || state.generation !== generation) throw new Error('workflow run lock is not owned by this holder generation')
    const next: RunState = { ...state, ownerToken: undefined, leaseUntil: undefined, updatedAt: now }
    this.save(next)
    return next
  }

  private requireState(runId: string): RunState {
    return this.load(runId) ?? this.emptyState(runId)
  }

  private save(state: RunState): void {
    assertSafe(state.runId, 'runId')
    this.atomicWrite(this.statePath(state.runId), JSON.stringify(state, undefined, 2))
  }

  /**
   * Commit one completed call (one parallel member or single step). Requires
   * the current owner generation and the exact next revision. Duplicate
   * call ids are rejected without re-running anything.
   */
  commitStep(commit: JournalCommit): CommitResult {
    assertSafe(commit.runId, 'runId')
    const state = this.load(commit.runId)
    if (state === undefined) return { ok: false, reason: 'run_not_found' }
    if (state.ownerToken !== commit.ownerToken || state.generation !== commit.generation) return { ok: false, reason: 'generation_mismatch' }
    if ((state.leaseUntil ?? 0) < commit.now) return { ok: false, reason: 'locked' }
    if (state.committedCalls[commit.callId] !== undefined) return { ok: false, reason: 'duplicate_call' }
    if (state.revision !== commit.expectedRevision) return { ok: false, reason: 'revision_conflict' }
    const committedCalls = {
      ...state.committedCalls,
      [commit.callId]: { status: commit.status, resultDigest: commit.resultDigest, at: commit.now },
    }
    const newArtifacts: JournalArtifact[] = []
    for (const artifact of commit.artifacts ?? []) {
      const existing = state.artifacts.find(a => a.artifactId === artifact.artifactId)
      if (existing !== undefined) {
        if (existing.digest !== artifact.digest) throw new Error(`artifact ${artifact.artifactId} conflicts with a committed digest`)
        continue
      }
      newArtifacts.push({ ...artifact, valid: true })
    }
    const events: JournalEvent[] = [...state.events]
    for (const event of commit.events ?? []) {
      if (events.some(e => e.eventId === event.eventId)) continue
      events.push({ ...event, createdAt: commit.now, deliveries: 0 })
    }
    const next: RunState = {
      ...state,
      revision: state.revision + 1,
      terminal: commit.status !== 'completed' && commit.status !== 'blocked' ? true : state.terminal,
      nextStepIndex: commit.nextStepIndex,
      ...(commit.nextStepId === undefined ? { nextStepId: undefined } : { nextStepId: commit.nextStepId }),
      committedCalls,
      artifacts: [...state.artifacts, ...newArtifacts],
      events,
      updatedAt: commit.now,
    }
    this.save(next)
    return { ok: true, state: next }
  }

  /** Mark a run terminal (completed/failed/cancelled) under the current owner. */
  finishRun(runId: string, ownerToken: string, generation: number, now: number): RunState {
    const state = this.requireState(runId)
    if (state.ownerToken !== ownerToken || state.generation !== generation) throw new Error('workflow run lock is not owned by this holder generation')
    const next: RunState = { ...state, terminal: true, updatedAt: now, leaseUntil: undefined, ownerToken: undefined }
    this.save(next)
    return next
  }

  /**
   * Rework invalidates artifacts produced by the target step and downstream
   * steps, preserving history; invalid artifacts must not be consumed.
   */
  beginRework(runId: string, ownerToken: string, generation: number, targetStepId: string, affectedStepIds: readonly string[], reason: string, now: number): RunState {
    const state = this.requireState(runId)
    if (state.ownerToken !== ownerToken || state.generation !== generation) throw new Error('workflow run lock is not owned by this holder generation')
    const affected = new Set([targetStepId, ...affectedStepIds])
    const attempt = state.reworks.filter(r => r.stepId === targetStepId).length + 1
    const next: RunState = {
      ...state,
      revision: state.revision + 1,
      artifacts: state.artifacts.map(a => affected.has(a.stepId) && a.valid
        ? { ...a, valid: false, invalidatedBy: `rework:${attempt}`, invalidatedAt: now }
        : a),
      reworks: [...state.reworks, { stepId: targetStepId, reason, attempt, at: now }],
      events: [...state.events, {
        eventId: `rework:${targetStepId}:${attempt}`, type: 'workflow.rework', payload: { targetStepId, reason, attempt }, createdAt: now, deliveries: 0,
      }],
      updatedAt: now,
    }
    this.save(next)
    return next
  }

  effectiveArtifacts(runId: string): JournalArtifact[] {
    return (this.load(runId)?.artifacts ?? []).filter(a => a.valid)
  }

  emitEvent(runId: string, eventId: string, type: string, payload: Readonly<Record<string, unknown>>, now: number): RunState {
    const state = this.requireState(runId)
    if (state.events.some(e => e.eventId === eventId)) return state
    const next: RunState = {
      ...state,
      events: [...state.events, { eventId, type, payload, createdAt: now, deliveries: 0 }],
      updatedAt: now,
    }
    this.save(next)
    return next
  }

  pendingEvents(runId: string): JournalEvent[] {
    return (this.load(runId)?.events ?? []).filter(e => e.deliveredAt === undefined)
  }

  /** Deliver pending events; a failed send leaves the same event id pending for replay. */
  deliverPendingEvents(runId: string, send: (event: JournalEvent) => void, now: number): { delivered: string[]; failed: string[] } {
    const state = this.requireState(runId)
    const delivered: string[] = []
    const failed: string[] = []
    const events = state.events.map(event => {
      if (event.deliveredAt !== undefined) return event
      try {
        send(event)
        delivered.push(event.eventId)
        return { ...event, deliveries: (event.deliveries ?? 0) + 1, deliveredAt: now }
      } catch {
        failed.push(event.eventId)
        return { ...event, deliveries: (event.deliveries ?? 0) + 1 }
      }
    })
    if (delivered.length > 0 || failed.length > 0) this.save({ ...state, events, updatedAt: now })
    return { delivered, failed }
  }

  // --- Approval gates (single consumption, expiry, object digest bind) ---

  private gatePath(gateId: string): string {
    assertSafe(gateId, 'gateId')
    return join(this.root, 'approvals', `${gateId}.json`)
  }

  registerGate(record: Omit<GateRecord, 'consumedAt' | 'consumedAnswerDigest'>): GateRecord {
    const existing = this.readGate(record.gateId)
    if (existing !== undefined) {
      if (existing.objectDigest !== record.objectDigest || existing.round !== record.round) throw new Error('approval gate already registered with different object/round')
      return existing
    }
    this.atomicWrite(this.gatePath(record.gateId), JSON.stringify(record, undefined, 2))
    return record
  }

  readGate(gateId: string): GateRecord | undefined {
    try { return JSON.parse(readFileSync(this.gatePath(gateId), 'utf8')) as GateRecord } catch { return undefined }
  }

  consumeGate(gateId: string, objectDigest: string, answer: string, now: number): { accepted: true; record: GateRecord } | { accepted: false; reason: 'not_found' | 'expired' | 'digest_mismatch' | 'already_consumed' } {
    const gate = this.readGate(gateId)
    if (gate === undefined) return { accepted: false, reason: 'not_found' }
    if (gate.objectDigest !== objectDigest) return { accepted: false, reason: 'digest_mismatch' }
    if (now > gate.expiresAt) return { accepted: false, reason: 'expired' }
    if (gate.consumedAt !== undefined) return { accepted: false, reason: 'already_consumed' }
    const updated: GateRecord = {
      ...gate,
      consumedAt: now,
      consumedAnswerDigest: digest(answer),
    }
    this.atomicWrite(this.gatePath(gateId), JSON.stringify(updated, undefined, 2))
    return { accepted: true, record: updated }
  }

  // --- Idempotent business actions (verify before resend) ---

  private actionPath(operationKey: string): string {
    assertSafe(operationKey.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 120), 'operationKey')
    return join(this.root, 'actions', `${operationKey.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 120)}.json`)
  }

  readAction(operationKey: string): ActionRecord | undefined {
    try { return JSON.parse(readFileSync(this.actionPath(operationKey), 'utf8')) as ActionRecord } catch { return undefined }
  }

  /**
   * Record the intent before calling a business action. A repeated call with
   * the same key returns `reuse: true`; the caller must not resend blindly —
   * an `unknown` outcome must first be verified against the service.
   */
  beginAction(operationKey: string, payloadDigest: string, now: number): { record: ActionRecord; reuse: boolean } {
    const existing = this.readAction(operationKey)
    if (existing !== undefined) {
      if (existing.payloadDigest !== payloadDigest) throw new Error('operation key reused with a different payload digest')
      return { record: existing, reuse: true }
    }
    const record: ActionRecord = { operationKey, payloadDigest, status: 'pending', attempts: 0, receipts: [], updatedAt: now }
    this.atomicWrite(this.actionPath(operationKey), JSON.stringify(record, undefined, 2))
    return { record, reuse: false }
  }

  recordActionReceipt(operationKey: string, status: ActionRecord['status'], receipt: unknown, now: number, incrementAttempt = true): ActionRecord {
    const existing = this.readAction(operationKey)
    if (existing === undefined) throw new Error(`business action ${operationKey} has no persisted intent`)
    const next: ActionRecord = {
      ...existing,
      status,
      attempts: existing.attempts + (incrementAttempt ? 1 : 0),
      receipts: [...existing.receipts, receipt],
      updatedAt: now,
    }
    this.atomicWrite(this.actionPath(operationKey), JSON.stringify(next, undefined, 2))
    return next
  }
}

function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}
