import { Client, Connection } from '@temporalio/client'
import { stableWorkflowId } from './manifest.js'
import type { ControlSignal, TemporalRunInput, WorkflowStatus } from './workflows.js'

export interface TemporalClientConfig {
  address?: string
  namespace?: string
  taskQueue?: string
}

export interface StartedRun {
  workflowId: string
  temporalRunId: string
  existed: boolean
}

function configWithDefaults(config: TemporalClientConfig = {}): Required<TemporalClientConfig> {
  return {
    address: config.address || process.env.TEMPORAL_ADDRESS || '127.0.0.1:7233',
    namespace: config.namespace || process.env.TEMPORAL_NAMESPACE || 'default',
    taskQueue: config.taskQueue || process.env.TEMPORAL_TASK_QUEUE || 'orchestration-execution',
  }
}

export async function withTemporalClient<T>(config: TemporalClientConfig, fn: (client: Client, cfg: Required<TemporalClientConfig>) => Promise<T>): Promise<T> {
  const cfg = configWithDefaults(config)
  const connection = await Connection.connect({
    address: cfg.address,
    ...(process.env.TEMPORAL_TLS === '1' ? { tls: true as const } : {}),
  })
  const client = new Client({ connection, namespace: cfg.namespace })
  try {
    return await fn(client, cfg)
  } finally {
    await connection.close()
  }
}

/** Start once per (tenant, run_id); an already-started Workflow is attached, never duplicated. */
export async function startExecutionWorkflow(input: TemporalRunInput, config: TemporalClientConfig = {}): Promise<StartedRun> {
  if (!input.tenant || !input.runId) throw new Error('tenant and runId are required')
  const workflowId = stableWorkflowId(input.tenant, input.runId)
  return withTemporalClient(config, async (client, cfg) => {
    const handle = client.workflow.getHandle(workflowId)
    try {
      const description = await handle.describe()
      return { workflowId, temporalRunId: description.runId, existed: true }
    } catch (error) {
      const name = error instanceof Error ? error.name : ''
      if (!name.includes('NotFound')) throw error
    }
    try {
      const started = await client.workflow.start('executionWorkflow', {
        workflowId,
        taskQueue: cfg.taskQueue,
        args: [input],
      })
      return { workflowId, temporalRunId: started.firstExecutionRunId, existed: false }
    } catch (error) {
      const name = error instanceof Error ? error.name : ''
      if (!name.includes('AlreadyStarted') && !String(error).includes('already started')) throw error
      const description = await handle.describe()
      return { workflowId, temporalRunId: description.runId, existed: true }
    }
  }, )
}

export async function sendControlSignal(tenant: string, runId: string, control: ControlSignal, config: TemporalClientConfig = {}): Promise<void> {
  const workflowId = stableWorkflowId(tenant, runId)
  await withTemporalClient(config, async client => {
    await client.workflow.getHandle(workflowId).signal('control', control)
  })
}

export async function queryWorkflowStatus(tenant: string, runId: string, config: TemporalClientConfig = {}): Promise<WorkflowStatus> {
  const workflowId = stableWorkflowId(tenant, runId)
  return withTemporalClient(config, async client => {
    return await client.workflow.getHandle(workflowId).query<WorkflowStatus>('status')
  })
}

export async function waitForWorkflowResult(tenant: string, runId: string, config: TemporalClientConfig = {}): Promise<WorkflowStatus> {
  const workflowId = stableWorkflowId(tenant, runId)
  return withTemporalClient(config, async client => {
    return await client.workflow.getHandle(workflowId).result() as WorkflowStatus
  })
}
