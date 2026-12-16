#!/usr/bin/env node
import { readFile } from 'node:fs/promises'
import { queryWorkflowStatus, sendControlSignal, startExecutionWorkflow, waitForWorkflowResult } from './client.js'
import type { ControlSignal, TemporalRunInput } from './workflows.js'

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(name)
  return index >= 0 ? process.argv[index + 1] : undefined
}

function has(name: string): boolean {
  return process.argv.includes(name)
}

async function main(): Promise<void> {
  const command = process.argv[2]
  const tenant = arg('--tenant') ?? 'default'
  const runId = arg('--run-id')
  if (!runId) throw new Error('--run-id is required')
  if (command === 'start') {
    const manifestPath = arg('--manifest')
    if (!manifestPath) throw new Error('--manifest <file> is required')
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as TemporalRunInput['manifest']
    const input: TemporalRunInput = {
      tenant,
      runId,
      manifest,
      reportToAd: has('--report-to-ad'),
      ...(arg('--trace-id') ? { traceId: arg('--trace-id') } : {}),
    }
    const started = await startExecutionWorkflow(input, { taskQueue: arg('--task-queue') })
    if (has('--wait')) {
      const result = await waitForWorkflowResult(tenant, runId)
      console.log(JSON.stringify({ ...started, result }))
    } else {
      console.log(JSON.stringify(started))
    }
    return
  }
  if (command === 'signal') {
    const raw = arg('--control')
    if (!raw) throw new Error('--control <json> is required')
    await sendControlSignal(tenant, runId, JSON.parse(raw) as ControlSignal)
    console.log(JSON.stringify({ ok: true }))
    return
  }
  if (command === 'status') {
    console.log(JSON.stringify(await queryWorkflowStatus(tenant, runId)))
    return
  }
  throw new Error('usage: cli.js <start|signal|status> --run-id <id> ...')
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : String(error))
  process.exit(1)
})
