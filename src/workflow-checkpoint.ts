/**
 * Durable checkpoints for a workflow that stopped at an `ask` boundary.
 * A checkpoint is the only state a resumed run needs: completed step results,
 * the next step index, the pending question, and answers already collected.
 * Writes are atomic; a corrupt or missing file simply means "not suspended".
 *
 * @module dsh-acp-resume/workflow-checkpoint
 */

import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { StepResult } from './workflow-engine.js'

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

export interface WorkflowCheckpoint {
  readonly v: 1
  readonly runId: string
  readonly ownerSessionId: string
  readonly workspaceDir: string
  readonly template: string
  readonly params: Readonly<Record<string, string>>
  readonly meta?: Readonly<Record<string, unknown>>
  readonly done: readonly StepResult[]
  readonly nextStepIndex: number
  /** Stable step id anchor for `nextStepIndex`; protects resume across template edits. */
  readonly nextStepId?: string
  readonly pendingAsk: PendingAsk
  /** Present when the run paused on worker `status: "blocked"` feedback for coordinator decision. */
  readonly blocked?: WorkflowBlocked
  readonly answers: Readonly<Record<string, string>>
  readonly startedAt: number
  readonly updatedAt: number
  /** Present while a rework is active; cleared once the target step re-completes. */
  readonly rework?: WorkflowRework
  /** How many times each step has been reworked, keyed by step id. */
  readonly attempts?: Readonly<Record<string, number>>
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

  save(checkpoint: WorkflowCheckpoint): void {
    try {
      if (!SAFE_ID.test(checkpoint.runId)) throw new Error(`runId ${JSON.stringify(checkpoint.runId)} is not a safe file name`)
      mkdirSync(this.root, { recursive: true })
      const file = this.fileFor(checkpoint.runId)
      const temporary = `${file}.${process.pid}.tmp`
      writeFileSync(temporary, JSON.stringify(checkpoint), { mode: 0o600 })
      renameSync(temporary, file)
    } catch (error: unknown) {
      this.warn(`acp-resume: workflow checkpoint ${checkpoint.runId} could not be written: ${message(error)}`)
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
      record['v'] !== 1 ||
      typeof record['runId'] !== 'string' ||
      typeof record['ownerSessionId'] !== 'string' ||
      typeof record['workspaceDir'] !== 'string' ||
      typeof record['template'] !== 'string' ||
      !Array.isArray(record['done']) ||
      typeof record['nextStepIndex'] !== 'number' ||
      typeof record['pendingAsk'] !== 'object' ||
      record['pendingAsk'] === null ||
      typeof record['answers'] !== 'object' ||
      record['answers'] === null
    ) return undefined
    if (record['nextStepId'] !== undefined && typeof record['nextStepId'] !== 'string') return undefined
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
    return value as WorkflowCheckpoint
  } catch {
    return undefined
  }
}
