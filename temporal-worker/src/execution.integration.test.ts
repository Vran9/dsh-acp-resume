import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { Client } from '@temporalio/client'
import { TestWorkflowEnvironment } from '@temporalio/testing'
import { Worker } from '@temporalio/worker'
import { WebSocketServer } from 'ws'
import * as activities from './activities.js'
import { WorkAgentGateway } from './work-agent-gateway.js'
import { startExecutionWorkflow } from './client.js'

async function fakeAgentServer(options: { blockExposureOnce?: boolean } = {}) {
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' })
  await new Promise<void>(resolve => wss.once('listening', () => resolve()))
  const port = (wss.address() as { port: number }).port
  const invocations: Array<{ call_id: string; role: string }> = []
  const blockedOnce = new Set<string>()
  wss.on('connection', ws => {
    ws.on('message', raw => {
      const msg = JSON.parse(raw.toString())
      if (msg.method === 'initialize') {
        ws.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true }, _meta: { managed_agent_v1: { supported: true, protocol_version: '1.0' } } } }))
        return
      }
      if (msg.method === 'session/new') {
        ws.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: `sess-${msg.params?._meta?.managed_agent_v1?.agent_id ?? 'x'}` } }))
        return
      }
      if (msg.method === 'session/prompt') {
        const task = msg.params?._meta?.structured_result_v1?.task
        if (!task) {
          ws.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'structured task required' } }))
          return
        }
        const role = String(task.agent_id)
        invocations.push({ call_id: task.call_id, role })
        let status: 'completed' | 'blocked' | 'needs_input' = 'completed'
        if (options.blockExposureOnce && role === 'reviewerB' && blockedOnce.size === 0) {
          blockedOnce.add(task.call_id)
          status = 'needs_input'
        }
        const base: any = {
          protocol_version: '1.0', run_id: task.run_id, call_id: task.call_id, attempt: task.attempt,
          status, artifacts: [], error: null, repair_count: 0,
        }
        const result = status === 'completed'
          ? { ...base, summary: `done ${role}`, output: { text: `ok:${role}` } }
          : { ...base, summary: `need input ${role}`, output: null, reason: `need input ${role}` }
        ws.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn', _meta: { structured_result_v1: { result } } } }))
      }
    })
  })
  return {
    url: `ws://127.0.0.1:${port}/acp`,
    invocations,
    close: () => new Promise<void>(resolve => wss.close(() => resolve())),
  }
}

async function waitStatus(client: Client, workflowId: string, predicate: (status: any) => boolean, timeoutMs = 20000): Promise<any> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const status = await client.workflow.getHandle(workflowId).query('status')
    if (predicate(status)) return status
    if (Date.now() > deadline) throw new Error(`timed out waiting for workflow status, last=${JSON.stringify(status)}`)
    await new Promise(resolve => setTimeout(resolve, 100))
  }
}

test('real Temporal test server: parallel member ids, blocked wait + resume, and duplicate start attach', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'temporal-worker-it-'))
  const acp = await fakeAgentServer({ blockExposureOnce: true })
  const gateway = new WorkAgentGateway({
    host: '127.0.0.1', port: 0, stateDir: join(dir, 'gateway-state'),
    endpoints: { reviewerA: acp.url, reviewerB: acp.url, merger: acp.url },
    managedBindings: Object.fromEntries(['reviewerA', 'reviewerB', 'merger'].map(role => [role, {
      agent_id: role, agent_version: 1, definition_hash: 'h-'.repeat(32), package_path: '/pkg', runtime_id: 'general-runtime', grant: 'signed-grant',
    }])),
    timeoutMs: 10000,
  })
  const env = await TestWorkflowEnvironment.createLocal()
  const oldGatewayUrl = process.env.WORK_AGENT_GATEWAY_URL
  const oldEventsUrl = process.env.AD_DISPATCH_EXECUTION_EVENTS_URL
  const reportedEvents: any[] = []
  let receiptSeq = 0
  const fakeAd = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', chunk => chunks.push(Buffer.from(chunk)))
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      const event = body.event
      reportedEvents.push(body)
      receiptSeq += 1
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        code: 0,
        data: {
          protocol_version: '1.0', run_id: event.run_id, event_id: event.event_id,
          seq: receiptSeq, duplicate: false, disposition: 'applied',
        },
      }))
    })
  })
  await new Promise<void>(resolve => fakeAd.listen(0, '127.0.0.1', () => resolve()))
  const adAddress = fakeAd.address() as { port: number }
  let worker: Worker | undefined
  try {
    const { port } = await gateway.start()
    process.env.WORK_AGENT_GATEWAY_URL = `http://127.0.0.1:${port}`
    process.env.AD_DISPATCH_EXECUTION_EVENTS_URL = `http://127.0.0.1:${adAddress.port}/api/v1/ad-dispatch/execution/events`
    worker = await Worker.create({
      connection: env.nativeConnection,
      namespace: env.namespace,
      taskQueue: 'orchestration-execution',
      workflowsPath: fileURLToPath(new URL('./workflows.js', import.meta.url)),
      activities,
    })
    const client = new Client({ connection: env.nativeConnection, namespace: env.namespace })
    const input = {
      tenant: 'default', runId: 'run-it-1', traceId: 'trace-it-1', reportToAd: true,
      input: { vuln_uuid: 'vuln-it-1' },
      manifest: {
        members: [
          { member_id: 'intel', step_key: 'intel.risk', role: 'reviewerA', parallel_group: 'analysis', prompt: 'intel prompt' },
          { member_id: 'exposure', step_key: 'asset.expose', role: 'reviewerB', parallel_group: 'analysis', prompt: 'exposure prompt' },
          { member_id: 'report', step_key: 'report.write', role: 'merger', depends_on: ['intel', 'exposure'], prompt: 'merge prompt' },
        ],
      },
    }
    await worker.runUntil(async () => {
      const handle = await client.workflow.start('executionWorkflow', {
        workflowId: 'wf-it-run-1', taskQueue: 'orchestration-execution', args: [input],
      })
      const blocked = await waitStatus(client, 'wf-it-run-1', status => status.status === 'blocked')
      assert.equal(blocked.generation, 1)
      assert.equal(blocked.blocked?.memberId, 'exposure')
      const callIds = acp.invocations.map(item => item.call_id)
      assert.ok(callIds.includes('call:run-it-1:intel:g1:a1'), `intel call id in ${callIds.join(',')}`)
      assert.ok(callIds.includes('call:run-it-1:exposure:g1:a1'), `exposure call id in ${callIds.join(',')}`)
      assert.notEqual(callIds.find(id => id.includes(':exposure:')), callIds.find(id => id.includes(':intel:')))
      // The merge member must not run while the parallel sibling is blocked.
      assert.equal(acp.invocations.filter(item => item.role === 'merger').length, 0)

      await client.workflow.getHandle('wf-it-run-1').signal('control', {
        decisionId: 'decision-it-1', action: 'resume', expectedGeneration: 1, targetMemberId: 'exposure', reason: 'approved by test', answer: 'go ahead',
      })
      const done = await waitStatus(client, 'wf-it-run-1', status => status.status === 'completed')
      assert.equal(done.generation, 1)
      assert.equal(done.outcomes.intel?.status, 'completed')
      assert.equal(done.outcomes.exposure?.status, 'completed')
      assert.equal(done.outcomes.report?.status, 'completed')
      // Completed sibling is not invoked again; only downstream merge runs after resume.
      assert.equal(acp.invocations.filter(item => item.role === 'reviewerA').length, 1)
      assert.equal(acp.invocations.filter(item => item.role === 'reviewerB').length, 1)
      assert.equal(acp.invocations.filter(item => item.role === 'merger').length, 1)
      assert.ok(acp.invocations.some(item => item.call_id === 'call:run-it-1:report:g1:a1'))
      const eventTypes = reportedEvents.map(item => item.event?.event_type)
      assert.ok(eventTypes.includes('workflow.started'))
      assert.ok(eventTypes.includes('workflow.member.started'))
      assert.ok(eventTypes.includes('workflow.member.finished'))
      assert.ok(eventTypes.includes('workflow.suspended'))
      assert.ok(eventTypes.includes('workflow.finished'))
      const exposureFinished = reportedEvents.find(item => item.event?.event_type === 'workflow.member.finished' && item.event?.call_id === 'call:run-it-1:exposure:g1:a1')
      assert.equal(exposureFinished.event.payload.result.status, 'needs_input')
      assert.equal(exposureFinished.event.payload.result.call_id, 'call:run-it-1:exposure:g1:a1')
      assert.equal(exposureFinished.event.payload.result.run_id, 'run-it-1')
      assert.equal(exposureFinished.source, 'acp')
      const finalEvent = reportedEvents.find(item => item.event?.event_type === 'workflow.finished')
      assert.equal(finalEvent.event.payload.commit_manifest.members.length, 3)
      void handle
    })
  } finally {
    if (oldGatewayUrl === undefined) delete process.env.WORK_AGENT_GATEWAY_URL
    else process.env.WORK_AGENT_GATEWAY_URL = oldGatewayUrl
    if (oldEventsUrl === undefined) delete process.env.AD_DISPATCH_EXECUTION_EVENTS_URL
    else process.env.AD_DISPATCH_EXECUTION_EVENTS_URL = oldEventsUrl
    await new Promise<void>(resolve => fakeAd.close(() => resolve()))
    await env.teardown()
    await gateway.close()
    await acp.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('startExecutionWorkflow attaches an already started stable workflow instead of duplicating it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'temporal-worker-attach-'))
  const env = await TestWorkflowEnvironment.createLocal()
  const namespace = env.namespace ?? 'default'
  let worker: Worker | undefined
  const oldAddress = process.env.TEMPORAL_ADDRESS
  const oldNamespace = process.env.TEMPORAL_NAMESPACE
  const oldGatewayUrl = process.env.WORK_AGENT_GATEWAY_URL
  try {
    process.env.WORK_AGENT_GATEWAY_URL = ''
    process.env.TEMPORAL_ADDRESS = env.address
    process.env.TEMPORAL_NAMESPACE = namespace
    worker = await Worker.create({
      connection: env.nativeConnection,
      namespace,
      taskQueue: 'attach-queue',
      workflowsPath: fileURLToPath(new URL('./workflows.js', import.meta.url)),
      activities,
    })
    const input = {
      tenant: 'default', runId: 'run-attach-1', reportToAd: false,
      manifest: { members: [{ member_id: 'only', step_key: 'only', role: 'role', prompt: 'x' }] },
    }
    await worker.runUntil(async () => {
      // Start with the local stub path so this test does not need an ACP server.
      process.env.TEMPORAL_ALLOW_LOCAL_STUB = '1'
      const first = await startExecutionWorkflow(input, { taskQueue: 'attach-queue', address: env.address, namespace })
      assert.equal(first.existed, false)
      const second = await startExecutionWorkflow(input, { taskQueue: 'attach-queue', address: env.address, namespace })
      assert.equal(second.existed, true)
      assert.equal(second.workflowId, first.workflowId)
      const handle = new Client({ connection: env.nativeConnection, namespace }).workflow.getHandle(first.workflowId)
      const status = await waitStatus({ workflow: { getHandle: () => handle } } as unknown as Client, first.workflowId, s => s.status === 'completed')
      assert.equal(status.outcomes.only?.status, 'completed')
    })
  } finally {
    delete process.env.TEMPORAL_ALLOW_LOCAL_STUB
    if (oldAddress === undefined) delete process.env.TEMPORAL_ADDRESS
    else process.env.TEMPORAL_ADDRESS = oldAddress
    if (oldNamespace === undefined) delete process.env.TEMPORAL_NAMESPACE
    else process.env.TEMPORAL_NAMESPACE = oldNamespace
    if (oldGatewayUrl === undefined) delete process.env.WORK_AGENT_GATEWAY_URL
    else process.env.WORK_AGENT_GATEWAY_URL = oldGatewayUrl
    await env.teardown()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('real Temporal test server: request_rework reruns target and downstream only, preserving parallel sibling', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'temporal-worker-rework-'))
  const acp = await fakeAgentServer({ blockExposureOnce: true })
  const gateway = new WorkAgentGateway({
    host: '127.0.0.1', port: 0, stateDir: join(dir, 'gateway-state'),
    endpoints: { reviewerA: acp.url, reviewerB: acp.url, merger: acp.url },
    managedBindings: Object.fromEntries(['reviewerA', 'reviewerB', 'merger'].map(role => [role, {
      agent_id: role, agent_version: 1, definition_hash: 'h-'.repeat(32), package_path: '/pkg', runtime_id: 'general-runtime', grant: 'signed-grant',
    }])),
    timeoutMs: 10000,
  })
  const env = await TestWorkflowEnvironment.createLocal()
  const oldGatewayUrl = process.env.WORK_AGENT_GATEWAY_URL
  let worker: Worker | undefined
  try {
    const { port } = await gateway.start()
    process.env.WORK_AGENT_GATEWAY_URL = `http://127.0.0.1:${port}`
    worker = await Worker.create({
      connection: env.nativeConnection,
      namespace: env.namespace,
      taskQueue: 'rework-queue',
      workflowsPath: fileURLToPath(new URL('./workflows.js', import.meta.url)),
      activities,
    })
    const client = new Client({ connection: env.nativeConnection, namespace: env.namespace })
    const input = {
      tenant: 'default', runId: 'run-rework-1', reportToAd: false,
      manifest: {
        members: [
          { member_id: 'intel', step_key: 'intel.risk', role: 'reviewerA', parallel_group: 'analysis', prompt: 'intel' },
          { member_id: 'exposure', step_key: 'asset.expose', role: 'reviewerB', parallel_group: 'analysis', prompt: 'exposure' },
          { member_id: 'report', step_key: 'report.write', role: 'merger', depends_on: ['intel', 'exposure'], prompt: 'merge' },
        ],
      },
    }
    await worker.runUntil(async () => {
      await client.workflow.start('executionWorkflow', { workflowId: 'wf-rework-1', taskQueue: 'rework-queue', args: [input] })
      const blocked = await waitStatus(client, 'wf-rework-1', status => status.status === 'blocked')
      assert.equal(blocked.generation, 1)
      await client.workflow.getHandle('wf-rework-1').signal('control', {
        decisionId: 'rework-decision-1', action: 'request_rework', expectedGeneration: 1, targetMemberId: 'exposure', reason: 'redo exposure',
      })
      const second = await waitStatus(client, 'wf-rework-1', status => status.status === 'completed' && status.generation === 2)
      assert.equal(second.status, 'completed')
      assert.equal(second.generation, 2)
      assert.equal(second.reworkCount, 1)
      assert.ok(second.invalidated.includes('exposure'))
      assert.ok(second.invalidated.includes('report'))
      assert.ok(!second.invalidated.includes('intel'))
      const calls = acp.invocations.map(item => item.call_id)
      assert.equal(calls.filter(id => id.includes(':intel:')).length, 1)
      assert.equal(calls.filter(id => id.includes(':exposure:')).length, 2)
      assert.equal(calls.filter(id => id.includes(':report:')).length, 1)
      assert.ok(calls.includes('call:run-rework-1:intel:g1:a1'))
      assert.ok(calls.includes('call:run-rework-1:exposure:g2:a2'))
      assert.ok(calls.includes('call:run-rework-1:report:g2:a2'))
      assert.ok(!calls.some(id => id.includes(':intel:g2:')))
    })
  } finally {
    if (oldGatewayUrl === undefined) delete process.env.WORK_AGENT_GATEWAY_URL
    else process.env.WORK_AGENT_GATEWAY_URL = oldGatewayUrl
    await env.teardown()
    await gateway.close()
    await acp.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
