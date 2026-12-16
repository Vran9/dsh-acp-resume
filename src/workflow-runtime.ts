/**
 * Shared workflow-side runtime: the lifecycle bus, full output store, ask
 * checkpoints, and the abort controllers of in-flight runs. The tool layer
 * emits through it; the panel reads and cancels through it. Keeping it
 * separate from the session pool means a storage or event failure never
 * changes a workflow result.
 *
 * @module dsh-acp-resume/workflow-runtime
 */

import { dirname, join } from 'node:path'
import { AcpEventBus, type AcpEvent, type AcpEventInput } from './event-bus.js'
import { OutputStore, type WorkflowMemberOutput } from './output-store.js'
import { WorkflowCheckpointStore } from './workflow-checkpoint.js'
import { WorkflowJournal } from './workflow-journal.js'

export interface WorkflowRuntimeOptions {
  readonly onWarn?: (message: string) => void
  readonly retainOutputs?: number
}

export class WorkflowRuntime {
  readonly bus: AcpEventBus
  readonly outputs: OutputStore
  readonly checkpoints: WorkflowCheckpointStore
  readonly journal: WorkflowJournal
  private readonly controllers = new Map<string, AbortController>()

  /**
   * @param baseDir - the plugin's durable workflow directory (normally `<registry dir>/workflows`).
   */
  constructor(baseDir: string, options: WorkflowRuntimeOptions = {}) {
    this.bus = new AcpEventBus()
    this.outputs = new OutputStore(baseDir, options.onWarn, options.retainOutputs ?? 100)
    this.checkpoints = new WorkflowCheckpointStore(baseDir, options.onWarn)
    this.journal = new WorkflowJournal(baseDir, options.onWarn)
  }

  emit(input: AcpEventInput): AcpEvent {
    return this.bus.emit(input)
  }

  register(runId: string, controller: AbortController): void {
    this.controllers.set(runId, controller)
  }

  unregister(runId: string): void {
    this.controllers.delete(runId)
  }

  cancel(runId: string, reason = 'acp-resume: workflow cancelled'): boolean {
    const controller = this.controllers.get(runId)
    if (controller === undefined) return false
    controller.abort(new Error(reason))
    this.controllers.delete(runId)
    return true
  }

  saveOutput(record: WorkflowMemberOutput): void {
    this.outputs.save(record)
  }
}

/** Default workflow directory beneath a registry path's parent. */
export function workflowDirFor(registryPath: string): string {
  return join(dirname(registryPath), 'workflows')
}
