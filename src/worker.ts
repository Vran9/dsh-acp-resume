#!/usr/bin/env node
/**
 * Local durable worker command:
 *   node --experimental-strip-types src/worker.ts --dir <state-dir> [--ad-url <url>]
 *
 * It flushes persisted outbox events through the managed AD webhook contract.
 * Invoking work agents is injected by the deployment adapter (local test
 * harness or Temporal Activity); this entry never connects to 156 by default.
 */
import { DurableExecutionWorker, managedOutboxSender, type OutboxEvent, type OutboxSendResult } from './execution-worker.js'

function arg(name: string): string | undefined {
  const idx = process.argv.indexOf(name)
  return idx >= 0 ? process.argv[idx + 1] : undefined
}

export async function flushOnce(dir: string, adUrl?: string, token?: string): Promise<Record<string, unknown>> {
  const worker = new DurableExecutionWorker({ dir })
  const states = worker.store.list()
  const sender = adUrl
    ? managedOutboxSender(fetch, adUrl.replace(/\/$/, ''), token ? { authorization: `Bearer ${token}` } : {})
    : async (event: OutboxEvent): Promise<OutboxSendResult> => ({ ok: false, retryable: true, reason: `no ad url for ${event.event_id}` })
  const summary: Record<string, unknown> = { runs: states.length, flushed: {} }
  const flushed: Record<string, unknown> = {}
  for (const state of states) {
    flushed[state.runId] = await worker.flushOutbox(state.runId, sender)
  }
  summary.flushed = flushed
  return summary
}

const invokedDirectly = process.argv[1] !== undefined && process.argv[1].replace(/\\/g, '/').endsWith('/src/worker.ts')
if (invokedDirectly) {
  const dir = arg('--dir') ?? process.env.DURABLE_EXECUTION_DIR
  if (!dir) {
    console.error('missing --dir or DURABLE_EXECUTION_DIR')
    process.exit(2)
  }
  const adUrl = arg('--ad-url') ?? process.env.AD_DISPATCH_ACP_EVENTS_URL
  const token = arg('--token') ?? process.env.AD_DISPATCH_ACP_TOKEN
  flushOnce(dir, adUrl, token).then(result => {
    console.log(JSON.stringify(result))
  }).catch(error => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exit(1)
  })
}
