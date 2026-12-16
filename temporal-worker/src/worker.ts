#!/usr/bin/env node
/**
 * Independent Temporal Node Worker for V3 orchestration execution.
 *
 * Environment:
 *   TEMPORAL_ADDRESS       default 127.0.0.1:7233
 *   TEMPORAL_NAMESPACE     default default
 *   TEMPORAL_TASK_QUEUE    default orchestration-execution
 *   TEMPORAL_TLS           "1" enables TLS (optional TEMPORAL_SERVER_NAME)
 *   WORK_AGENT_GATEWAY_URL HTTP Work Agent gateway (query-before-invoke)
 *   WORK_AGENT_GATEWAY_TOKEN optional bearer token
 *   AD_DISPATCH_EXECUTION_EVENTS_URL managed V3 event endpoint
 *   AD_DISPATCH_TOKEN optional bearer token
 *   TEMPORAL_ALLOW_LOCAL_STUB "1" only for local smoke tests, never production
 */
import { fileURLToPath } from 'node:url'
import { NativeConnection, Worker } from '@temporalio/worker'
import * as activities from './activities.js'

export interface WorkerRuntimeOptions {
  address?: string
  namespace?: string
  taskQueue?: string
  workflowsPath?: string
}

export async function createExecutionWorker(options: WorkerRuntimeOptions = {}): Promise<{ worker: Worker; connection: NativeConnection }> {
  const address = options.address ?? process.env.TEMPORAL_ADDRESS ?? '127.0.0.1:7233'
  const namespace = options.namespace ?? process.env.TEMPORAL_NAMESPACE ?? 'default'
  const taskQueue = options.taskQueue ?? process.env.TEMPORAL_TASK_QUEUE ?? 'orchestration-execution'
  const tls = process.env.TEMPORAL_TLS === '1'
  const connection = await NativeConnection.connect({
    address,
    ...(tls ? { tls: true as const } : {}),
  })
  const workflowsPath = options.workflowsPath ?? fileURLToPath(new URL('./workflows.js', import.meta.url))
  const worker = await Worker.create({
    connection,
    namespace,
    taskQueue,
    activities,
    workflowsPath,
  })
  return { worker, connection }
}

export async function runWorker(): Promise<void> {
  const { worker, connection } = await createExecutionWorker()
  const shutdown = () => worker.shutdown()
  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)
  try {
    console.log(JSON.stringify({
      service: 'dsh-acp-execution-worker',
      temporal: process.env.TEMPORAL_ADDRESS ?? '127.0.0.1:7233',
      namespace: process.env.TEMPORAL_NAMESPACE ?? 'default',
      taskQueue: process.env.TEMPORAL_TASK_QUEUE ?? 'orchestration-execution',
      status: 'started',
    }))
    await worker.run()
  } finally {
    await connection.close()
  }
}

const invokedDirectly = process.argv[1] !== undefined && process.argv[1].replace(/\\/g, '/').endsWith('/dist/worker.js')
if (invokedDirectly) {
  runWorker().catch(error => {
    console.error(error instanceof Error ? error.stack ?? error.message : String(error))
    process.exit(1)
  })
}
