import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { WebSocketServer } from 'ws'
import { WorkAgentGateway } from './work-agent-gateway.js'

async function startFakeAcp(options: { mode?: 'legacy' | 'managed' | 'crash-on-prompt' } = {}) {
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' })
  await new Promise<void>(resolve => wss.once('listening', () => resolve()))
  const port = (wss.address() as { port: number }).port
  const calls: Array<{ method: string; params: any }> = []
  let promptCount = 0
  wss.on('connection', ws => {
    ws.on('message', raw => {
      const msg = JSON.parse(raw.toString())
      calls.push({ method: msg.method, params: msg.params })
      if (msg.method === 'initialize') {
        ws.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } }))
        return
      }
      if (msg.method === 'session/new') {
        ws.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-1' } }))
        return
      }
      if (msg.method === 'session/prompt') {
        promptCount += 1
        if (options.mode === 'crash-on-prompt') {
          ws.close(1011, 'crash after acceptance')
          return
        }
        if (options.mode === 'managed') {
          const task = msg.params?._meta?.structured_result_v1?.task
          const result = {
            protocol_version: '1.0', run_id: task.run_id, call_id: task.call_id, attempt: task.attempt,
            status: 'completed', summary: 'managed done', output: { ok: true }, artifacts: [], error: null, repair_count: 0,
          }
          ws.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn', _meta: { structured_result_v1: { result } } } }))
          return
        }
        ws.send(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '第一行结果\n' } } } }))
        ws.send(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '更多内容' } } } }))
        ws.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } }))
      }
    })
  })
  return {
    url: `ws://127.0.0.1:${port}/acp/reviewer`,
    calls,
    promptCount: () => promptCount,
    close: () => new Promise<void>(resolve => wss.close(() => resolve())),
  }
}

async function post(base: string, path: string, body: unknown): Promise<{ status: number; body: any }> {
  const response = await fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  return { status: response.status, body: await response.json() }
}

test('gateway translates invoke to real ACP session/prompt and deduplicates terminal calls', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wagg-test-'))
  const acp = await startFakeAcp({ mode: 'legacy' })
  const gateway = new WorkAgentGateway({ host: '127.0.0.1', port: 0, stateDir: dir, endpoints: { reviewer: acp.url } })
  try {
    const { port } = await gateway.start()
    const base = `http://127.0.0.1:${port}`
    const absent = await post(base, '/v1/calls/query', { tenant: 't', run_id: 'run-1', call_id: 'call-1' })
    assert.equal(absent.status, 200)
    assert.equal(absent.body.status, 'absent')
    const invoked = await post(base, '/v1/calls/invoke', {
      tenant: 't', run_id: 'run-1', call_id: 'call-1', attempt: 1, member_id: 'm1', step_key: 'step.one', role: 'reviewer', prompt: '请审查', input: { x: 1 },
    })
    assert.equal(invoked.status, 200)
    assert.equal(invoked.body.status, 'completed')
    assert.equal(invoked.body.summary, '第一行结果')
    assert.equal(invoked.body.output.text, '第一行结果\n更多内容')
    assert.equal(acp.promptCount(), 1)
    const methods = acp.calls.map(call => call.method)
    assert.deepEqual(methods, ['initialize', 'session/new', 'session/prompt'])
    const promptText = acp.calls[2]!.params.prompt[0].text
    assert.match(promptText, /请审查/)
    assert.match(promptText, /"call_id": "call-1"/)
    // Same call_id replayed returns the stored terminal result, no second prompt.
    const duplicate = await post(base, '/v1/calls/invoke', {
      tenant: 't', run_id: 'run-1', call_id: 'call-1', attempt: 1, member_id: 'm1', step_key: 'step.one', role: 'reviewer', prompt: '请审查',
    })
    assert.equal(duplicate.status, 200)
    assert.equal(duplicate.body.output.text, '第一行结果\n更多内容')
    assert.equal(acp.promptCount(), 1)
    const terminal = await post(base, '/v1/calls/query', { tenant: 't', run_id: 'run-1', call_id: 'call-1' })
    assert.equal(terminal.body.status, 'terminal')
    assert.equal(terminal.body.result.status, 'completed')
  } finally {
    await gateway.close()
    await acp.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('gateway supports managed_agent_v1 binding and strict structured result', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wagg-managed-'))
  const acp = await startFakeAcp({ mode: 'managed' })
  const gateway = new WorkAgentGateway({
    host: '127.0.0.1', port: 0, stateDir: dir,
    endpoints: { expert: acp.url },
    managedBindings: { expert: { agent_id: 'a1', agent_version: 1, definition_hash: 'h', package_path: '/pkg', runtime_id: 'general-runtime', grant: 'signed' } },
  })
  try {
    const { port } = await gateway.start()
    const base = `http://127.0.0.1:${port}`
    const response = await post(base, '/v1/calls/invoke', {
      tenant: 't', run_id: 'run-2', call_id: 'call-2', attempt: 1, member_id: 'm2', step_key: 'managed', role: 'expert',
      prompt: 'managed task', input: { question: 'x' }, meta: { definition_hash: 'h', agent_id: 'a1', capability_id: 'cap', job_id: 'job' },
    })
    assert.equal(response.status, 200)
    assert.equal(response.body.status, 'completed')
    assert.deepEqual(response.body.output, { ok: true })
    const sessionNew = acp.calls.find(call => call.method === 'session/new')!
    assert.equal(sessionNew.params._meta.managed_agent_v1.agent_id, 'a1')
    const prompt = acp.calls.find(call => call.method === 'session/prompt')!
    assert.equal(prompt.params._meta.structured_result_v1.task.run_id, 'run-2')
    assert.deepEqual(prompt.params._meta.structured_result_v1.task.input, { question: 'x' })
  } finally {
    await gateway.close()
    await acp.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('gateway freezes ambiguous post-prompt crash as unknown, never absent/duplicate', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wagg-unknown-'))
  const acp = await startFakeAcp({ mode: 'crash-on-prompt' })
  const gateway = new WorkAgentGateway({ host: '127.0.0.1', port: 0, stateDir: dir, endpoints: { reviewer: acp.url }, timeoutMs: 3000 })
  try {
    const { port } = await gateway.start()
    const base = `http://127.0.0.1:${port}`
    const first = await post(base, '/v1/calls/invoke', {
      tenant: 't', run_id: 'run-3', call_id: 'call-3', attempt: 1, member_id: 'm3', step_key: 's', role: 'reviewer', prompt: 'go',
    })
    assert.equal(first.status, 503)
    assert.equal(first.body.error, 'call_outcome_unknown')
    const query = await post(base, '/v1/calls/query', { tenant: 't', run_id: 'run-3', call_id: 'call-3' })
    assert.equal(query.body.status, 'unknown')
    const second = await post(base, '/v1/calls/invoke', {
      tenant: 't', run_id: 'run-3', call_id: 'call-3', attempt: 1, member_id: 'm3', step_key: 's', role: 'reviewer', prompt: 'go',
    })
    assert.equal(second.status, 409)
    assert.equal(second.body.error, 'call_outcome_unknown')
  } finally {
    await gateway.close()
    await acp.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
