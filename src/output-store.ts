/**
 * Full, untruncated per-member workflow output, keyed by
 * `(runId, stepId, role)`. The turn log is deliberately capped; this store is
 * the durable source a panel or webhook uses when it needs the exact answer,
 * structured blocks, usage, and timestamps. Writes are atomic and failures
 * only warn: a storage problem never changes the workflow result.
 *
 * @module dsh-acp-resume/output-store
 */

import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { redactDeep } from './redact.js'

/** One member's full result. `blocks` is the normalized turn timeline, when available. */
export interface WorkflowMemberOutput {
  readonly runId: string
  readonly stepId: string
  readonly role: string
  readonly ownerSessionId?: string
  readonly chatId?: string
  readonly output: string
  readonly stopReason?: string
  readonly diagnostic?: string
  readonly failureKind?: string
  readonly error?: string
  readonly startedAt?: number
  readonly endedAt?: number
  readonly blocks?: readonly unknown[]
  readonly usage?: unknown
  readonly plan?: unknown
  readonly meta?: Readonly<Record<string, unknown>>
}

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

function safe(value: string): boolean {
  return SAFE_ID.test(value)
}

function encoded(value: string): string {
  return encodeURIComponent(value)
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function code(error: unknown): unknown {
  return typeof error === 'object' && error !== null ? Reflect.get(error, 'code') : undefined
}

export class OutputStore {
  private readonly root: string

  /**
   * @param dir - the workflows directory (normally `<registry dir>/workflows`).
   * @param onWarn - receives storage failures; never throws.
   * @param retainRuns - newest run directories kept on write.
   */
  constructor(
    dir: string,
    private readonly onWarn?: (message: string) => void,
    private readonly retainRuns = 100,
  ) {
    this.root = join(dir, 'outputs')
  }

  save(record: WorkflowMemberOutput): void {
    try {
      if (!safe(record.runId)) throw new Error(`runId ${JSON.stringify(record.runId)} is not a safe file name`)
      const dir = this.runDir(record.runId)
      mkdirSync(dir, { recursive: true })
      const file = join(dir, `${encoded(record.stepId)}__${encoded(record.role)}.json`)
      const temporary = `${file}.${process.pid}.tmp`
      writeFileSync(temporary, JSON.stringify(redactDeep(record)), { mode: 0o600 })
      renameSync(temporary, file)
      this.prune()
    } catch (error: unknown) {
      this.warn(`acp-resume: workflow output for ${record.runId}/${record.stepId}/${record.role} could not be written: ${message(error)}`)
    }
  }

  read(runId: string, stepId: string, role: string): WorkflowMemberOutput | undefined {
    try {
      if (!safe(runId)) return undefined
      const file = join(this.runDir(runId), `${encoded(stepId)}__${encoded(role)}.json`)
      return parse(readFileSync(file, 'utf8'))
    } catch (error: unknown) {
      if (code(error) !== 'ENOENT') this.warn(`acp-resume: workflow output for ${runId}/${stepId}/${role} could not be read: ${message(error)}`)
      return undefined
    }
  }

  list(runId: string): readonly WorkflowMemberOutput[] {
    try {
      if (!safe(runId)) return []
      const dir = this.runDir(runId)
      const files = readdirSync(dir).filter(name => name.endsWith('.json'))
      const records: WorkflowMemberOutput[] = []
      for (const name of files) {
        try {
          const parsed = parse(readFileSync(join(dir, name), 'utf8'))
          if (parsed !== undefined) records.push(parsed)
        } catch {
          /* a bad file is skipped */
        }
      }
      records.sort((a, b) => (a.endedAt ?? 0) - (b.endedAt ?? 0))
      return records
    } catch (error: unknown) {
      if (code(error) !== 'ENOENT') this.warn(`acp-resume: workflow outputs for ${runId} could not be listed: ${message(error)}`)
      return []
    }
  }

  remove(runId: string): void {
    try {
      if (!safe(runId)) return
      rmSync(this.runDir(runId), { recursive: true, force: true })
    } catch (error: unknown) {
      this.warn(`acp-resume: workflow outputs for ${runId} could not be removed: ${message(error)}`)
    }
  }

  private runDir(runId: string): string {
    if (!safe(runId)) throw new Error(`runId ${JSON.stringify(runId)} is not a safe file name`)
    return join(this.root, runId)
  }

  private prune(): void {
    try {
      const entries = readdirSync(this.root, { withFileTypes: true })
        .filter(entry => entry.isDirectory() && safe(entry.name))
        .map(entry => ({ name: entry.name, mtime: statSync(join(this.root, entry.name)).mtimeMs }))
        .sort((a, b) => b.mtime - a.mtime)
      for (const entry of entries.slice(this.retainRuns)) {
        rmSync(join(this.root, entry.name), { recursive: true, force: true })
      }
    } catch (error: unknown) {
      if (code(error) !== 'ENOENT') this.warn(`acp-resume: workflow output pruning failed: ${message(error)}`)
    }
  }

  private warn(text: string): void {
    try {
      this.onWarn?.(text)
    } catch {
      /* a warning sink cannot replace the failure */
    }
  }
}

function parse(raw: string): WorkflowMemberOutput | undefined {
  try {
    const value: unknown = JSON.parse(raw)
    if (typeof value !== 'object' || value === null) return undefined
    const record = value as Record<string, unknown>
    if (
      typeof record['runId'] !== 'string' ||
      typeof record['stepId'] !== 'string' ||
      typeof record['role'] !== 'string' ||
      typeof record['output'] !== 'string'
    ) return undefined
    return value as WorkflowMemberOutput
  } catch {
    return undefined
  }
}
