/**
 * Durable checkpoints for a workflow that stopped at an `ask` boundary.
 * A checkpoint is the only state a resumed run needs: completed step results,
 * the next step index, the pending question, and answers already collected.
 * Writes are atomic; a corrupt or missing file simply means "not suspended".
 *
 * @module dsh-acp-resume/workflow-checkpoint
 */

import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import type { Template } from './team-config.js'
import { join } from 'node:path'
import type { StepResult } from './workflow-engine.js'
import type { ContextArtifact, ContextDecision, ContextInput } from './workflow-context.js'

/** The question a workflow is waiting on. `options` may be empty for free text. */
export interface PendingAsk {
  readonly gateId: string
  readonly runId: string
  readonly sourceStep: string
  readonly title: string
  readonly text: string
  readonly options: readonly string[]
  readonly recommend: number
  readonly allowFreeText: boolean
  readonly about?: string
  readonly key?: string
  readonly createdAt: number
  readonly meta?: Readonly<Record<string, unknown>>
}

/** An active rework: the run re-enters at `targetStep` with `reason` in its prompt. */
export interface WorkflowRework {
  readonly targetStep: string
  readonly reason: string
  readonly attempt: number
  readonly supplement?: string
  /** When true, the target step's role session(s) are reset before re-running. */
  readonly freshSession?: boolean
}

/** A step that halted on worker feedback and returned control to the calling agent. */
export interface WorkflowBlocked {
  readonly stepId: string
  readonly reason: string
  readonly role?: string
}

/** Immutable execution plan snapshot stored with a checkpoint so resume never re-resolves a same-name template. */
export interface CheckpointPlan {
  readonly name: string
  readonly digest: string
  readonly template: Template
}

export interface CheckpointCounters {
  readonly dynamicCalls: number
  readonly decisions: number
  readonly calls: number
  readonly startedAt: number
}

export interface CheckpointRequest {
  readonly requestId: string
  readonly action: string
  readonly state: 'accepted' | 'completed'
  readonly acceptedAt: number
  readonly updatedAt: number
  readonly result?: unknown
}

export interface SelectionCandidate {
  readonly memberId: string
  readonly stepId: string
  readonly role: string
  readonly title: string
  readonly stepKey: string
  readonly applicability?: string
  readonly required: boolean
}

export interface PendingSelection {
  readonly decisionId: string
  readonly stepId: string
  readonly candidates: readonly SelectionCandidate[]
}

export interface WorkflowLimits {
  readonly maxReworkPerNode: number
  readonly maxDynamicCalls: number
  readonly maxDecisions: number
  readonly maxCalls: number
  readonly maxDurationMs: number
}

export const DEFAULT_WORKFLOW_LIMITS: WorkflowLimits = {
  maxReworkPerNode: 2,
  maxDynamicCalls: 3,
  maxDecisions: 20,
  maxCalls: 50,
  maxDurationMs: 30 * 60 * 1000,
}

export interface WorkflowCheckpoint {
  readonly v: 1 | 2
  readonly runId: string
  readonly ownerSessionId: string
  readonly workspaceDir: string
  readonly template: string
  /** Immutable template snapshot (v2 checkpoints); omitted only by legacy v1 fixtures. */
  readonly plan?: CheckpointPlan
  /** Monotonic write revision; the next save must write current + 1. */
  readonly revision?: number
  readonly meta?: Readonly<Record<string, unknown>>
  readonly done: readonly StepResult[]
  readonly nextStepIndex: number
  /** Stable step id anchor for `nextStepIndex`; protects resume across template edits. */
  readonly nextStepId?: string
  /** Human/question boundary. Present for ask/blocked boundaries; selection boundaries use `selection`. */
  readonly pendingAsk?: PendingAsk
  readonly boundary?: { readonly kind: 'ask' | 'blocked' | 'selection'; readonly gateId?: string }
  readonly pendingSelection?: PendingSelection
  /** Present when the run paused on worker `status: "blocked"` feedback for coordinator decision. */
  readonly blocked?: WorkflowBlocked
  readonly answers: Readonly<Record<string, string>>
  /** Ledger-mode run inputs (immutable during the run). */
  readonly inputs?: readonly ContextInput[]
  /** Ledger-mode step outputs accumulated before the checkpoint. */
  readonly artifacts?: readonly ContextArtifact[]
  /** Ledger-mode structured human decisions collected so far. */
  readonly decisions?: readonly ContextDecision[]
  readonly startedAt: number
  readonly updatedAt: number
  /** Wall-clock time when the run suspended awaiting external input. Wait time is excluded from maxDurationMs. */
  readonly pausedAt?: number
  /** Present while a rework is active; cleared once the target step re-completes. */
  readonly rework?: WorkflowRework
  /** How many times each step has been reworked, keyed by step id. */
  readonly attempts?: Readonly<Record<string, number>>
  /** Persisted budget counters (v2). */
  readonly counters?: CheckpointCounters
  readonly limits?: Partial<WorkflowLimits>
  /** Accepted/completed resume requests keyed by requestId for idempotent replay. */
  readonly requests?: Readonly<Record<string, CheckpointRequest>>
  /** Request currently holding the execution lease (persisted before any role send). */
  readonly activeRequest?: { readonly requestId: string; readonly action: string; readonly acceptedAt: number; readonly leaseUntil: number }
}

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function code(error: unknown): unknown {
  return typeof error === 'object' && error !== null ? Reflect.get(error, 'code') : undefined
}

export class WorkflowCheckpointStore {
  private readonly root: string

  constructor(
    dir: string,
    private readonly onWarn?: (message: string) => void,
  ) {
    this.root = join(dir, 'checkpoints')
  }

  save(checkpoint: WorkflowCheckpoint): WorkflowCheckpoint {
    if (!SAFE_ID.test(checkpoint.runId)) throw new Error(`runId ${JSON.stringify(checkpoint.runId)} is not a safe file name`)
    return this.withLock(checkpoint.runId, () => this.saveWithinLock(checkpoint))
  }

  /** Save without taking the lock; callers must already hold `withLock(runId)`. */
  saveWithinLock(checkpoint: WorkflowCheckpoint): WorkflowCheckpoint {
      const current = this.load(checkpoint.runId)
      const expected = checkpoint.revision ?? 1
      if (current !== undefined) {
        const currentRev = current.revision ?? 1
        if (currentRev !== expected - 1) {
          throw new Error(`workflow checkpoint ${checkpoint.runId} revision conflict: base ${expected - 1}, current ${currentRev}`)
        }
      }
      const rooted = { ...checkpoint, v: 2 as const, revision: expected }
      mkdirSync(this.root, { recursive: true })
      const file = this.fileFor(checkpoint.runId)
      const temporary = `${file}.${process.pid}.${Date.now()}.tmp`
      try {
        writeFileSync(temporary, JSON.stringify(rooted), { mode: 0o600 })
        renameSync(temporary, file)
      } catch (error: unknown) {
        try { rmSync(temporary, { force: true }) } catch { /* best effort */ }
        throw new Error(`workflow checkpoint ${checkpoint.runId} could not be written: ${message(error)}`)
      }
      return rooted
  }

  /** Cross-process mutex around one run's checkpoint read-modify-write. */
  withLock<T>(runId: string, fn: () => T): T {
    if (!SAFE_ID.test(runId)) throw new Error(`runId ${JSON.stringify(runId)} is not a safe file name`)
    mkdirSync(this.root, { recursive: true })
    const lock = `${this.fileFor(runId)}.lock`
    const deadline = Date.now() + 2500
    let acquired = false
    while (!acquired) {
      try {
        mkdirSync(lock)
        acquired = true
      } catch (error: unknown) {
        if (code(error) !== 'EEXIST') throw error
        try {
          if (Date.now() - statSync(lock).mtimeMs > 30_000) { rmSync(lock, { recursive: true, force: true }); continue }
        } catch { /* lock disappeared */ }
        if (Date.now() > deadline) throw new Error(`workflow checkpoint ${runId} is locked by another process`)
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10)
      }
    }
    try {
      return fn()
    } finally {
      try { rmSync(lock, { recursive: true, force: true }) } catch { /* best effort */ }
    }
  }

  /** Completed request results survive checkpoint removal for idempotent replay. */
  saveRequestRecord(runId: string, record: CheckpointRequest): void {
    if (!SAFE_ID.test(runId) || !SAFE_ID.test(record.requestId)) throw new Error('unsafe request record id')
    const dir = join(this.root, 'requests', runId)
    mkdirSync(dir, { recursive: true })
    const file = join(dir, `${record.requestId}.json`)
    const temp = `${file}.${process.pid}.tmp`
    writeFileSync(temp, JSON.stringify(record), { mode: 0o600 })
    renameSync(temp, file)
  }

  loadRequestRecord(runId: string, requestId: string): CheckpointRequest | undefined {
    if (!SAFE_ID.test(runId) || !SAFE_ID.test(requestId)) return undefined
    try {
      return JSON.parse(readFileSync(join(this.root, 'requests', runId, `${requestId}.json`), 'utf8')) as CheckpointRequest
    } catch {
      return undefined
    }
  }

  load(runId: string): WorkflowCheckpoint | undefined {
    try {
      if (!SAFE_ID.test(runId)) return undefined
      return parse(readFileSync(this.fileFor(runId), 'utf8'))
    } catch (error: unknown) {
      if (code(error) !== 'ENOENT') this.warn(`acp-resume: workflow checkpoint ${runId} could not be read: ${message(error)}`)
      return undefined
    }
  }

  remove(runId: string): void {
    try {
      if (!SAFE_ID.test(runId)) return
      rmSync(this.fileFor(runId), { force: true })
    } catch (error: unknown) {
      if (code(error) !== 'ENOENT') this.warn(`acp-resume: workflow checkpoint ${runId} could not be removed: ${message(error)}`)
    }
  }

  list(ownerSessionId?: string): readonly WorkflowCheckpoint[] {
    try {
      const files = readdirSync(this.root).filter(name => name.endsWith('.json'))
      const values: WorkflowCheckpoint[] = []
      for (const name of files) {
        const checkpoint = parse(readFileSync(join(this.root, name), 'utf8'))
        if (checkpoint === undefined) continue
        if (ownerSessionId !== undefined && checkpoint.ownerSessionId !== ownerSessionId) continue
        values.push(checkpoint)
      }
      values.sort((a, b) => b.updatedAt - a.updatedAt)
      return values
    } catch (error: unknown) {
      if (code(error) !== 'ENOENT') this.warn(`acp-resume: workflow checkpoints could not be listed: ${message(error)}`)
      return []
    }
  }

  /** Newest checkpoint for one run; identical to {@link load}. */
  get(runId: string): WorkflowCheckpoint | undefined {
    return this.load(runId)
  }

  /** Epoch ms of the newest checkpoint write, or 0. */
  updatedAt(runId: string): number {
    try {
      return SAFE_ID.test(runId) ? statSync(this.fileFor(runId)).mtimeMs : 0
    } catch {
      return 0
    }
  }

  private fileFor(runId: string): string {
    if (!SAFE_ID.test(runId)) throw new Error(`runId ${JSON.stringify(runId)} is not a safe file name`)
    return join(this.root, `${runId}.json`)
  }

  private warn(text: string): void {
    try {
      this.onWarn?.(text)
    } catch {
      /* a warning sink cannot replace the failure */
    }
  }
}

function parse(raw: string): WorkflowCheckpoint | undefined {
  try {
    const value: unknown = JSON.parse(raw)
    if (typeof value !== 'object' || value === null) return undefined
    const record = value as Record<string, unknown>
    if (
      (record['v'] !== 1 && record['v'] !== 2) ||
      typeof record['runId'] !== 'string' ||
      typeof record['ownerSessionId'] !== 'string' ||
      typeof record['workspaceDir'] !== 'string' ||
      typeof record['template'] !== 'string' ||
      !Array.isArray(record['done']) ||
      typeof record['nextStepIndex'] !== 'number' ||
      (record['pendingAsk'] !== undefined && (typeof record['pendingAsk'] !== 'object' || record['pendingAsk'] === null)) ||
      typeof record['answers'] !== 'object' ||
      record['answers'] === null
    ) return undefined
    if (record['pausedAt'] !== undefined && (typeof record['pausedAt'] !== 'number' || !Number.isFinite(record['pausedAt']) || record['pausedAt'] < 0)) return undefined
    if (record['nextStepId'] !== undefined && typeof record['nextStepId'] !== 'string') return undefined
    if (record['revision'] !== undefined && (typeof record['revision'] !== 'number' || !Number.isSafeInteger(record['revision']) || record['revision'] < 1)) return undefined
    if (record['plan'] !== undefined) {
      const plan = record['plan'] as Record<string, unknown>
      if (typeof plan !== 'object' || plan === null || typeof plan['name'] !== 'string' || typeof plan['digest'] !== 'string' || typeof plan['template'] !== 'object' || plan['template'] === null) return undefined
    }
    if (record['blocked'] !== undefined) {
      const blocked = record['blocked'] as Record<string, unknown>
      if (
        typeof blocked !== 'object' || blocked === null ||
        typeof blocked['stepId'] !== 'string' ||
        typeof blocked['reason'] !== 'string' ||
        (blocked['role'] !== undefined && typeof blocked['role'] !== 'string')
      ) return undefined
    }
    if (record['rework'] !== undefined) {
      const rework = record['rework'] as Record<string, unknown>
      if (
        typeof rework !== 'object' || rework === null ||
        typeof rework['targetStep'] !== 'string' ||
        typeof rework['reason'] !== 'string' ||
        typeof rework['attempt'] !== 'number' ||
        (rework['freshSession'] !== undefined && typeof rework['freshSession'] !== 'boolean')
      ) return undefined
    }
    if (record['attempts'] !== undefined) {
      const attempts = record['attempts']
      if (typeof attempts !== 'object' || attempts === null || Array.isArray(attempts)) return undefined
      for (const value of Object.values(attempts as Record<string, unknown>)) {
        if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) return undefined
      }
    }
    for (const field of ['inputs', 'artifacts', 'decisions'] as const) {
      const list = record[field]
      if (list === undefined) continue
      if (!Array.isArray(list)) return undefined
      for (const item of list) {
        if (typeof item !== 'object' || item === null || Array.isArray(item)) return undefined
      }
    }
    return value as WorkflowCheckpoint
  } catch {
    return undefined
  }
}
