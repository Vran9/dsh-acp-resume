#!/usr/bin/env node
/**
 * Protocol-only mock ACP child for managed-agent tests. Raw NDJSON JSON-RPC
 * (no SDK), records every request `_meta` to MANAGED_LOG, and supports
 * deterministic failure modes through MANAGED_MODE.
 */
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'

const mode = process.env.MANAGED_MODE ?? 'ok'
const logPath = process.env.MANAGED_LOG
const sessionFile = process.env.MANAGED_SESSION_FILE
const decoder = new TextDecoder()
let buffer = ''
let active = 0
let closed = false

function write(obj: unknown): void {
  process.stdout.write(JSON.stringify(obj) + '\n')
}
function result(id: number | string, value: unknown): void {
  write({ jsonrpc: '2.0', id, result: value })
}
function error(id: number | string, code: number, message: string): void {
  write({ jsonrpc: '2.0', id, error: { code, message } })
}
function log(entry: unknown): void {
  if (logPath) appendFileSync(logPath, JSON.stringify(entry) + '\n')
}
function sessions(): Record<string, any> {
  if (!sessionFile || !existsSync(sessionFile)) return {}
  try { return JSON.parse(readFileSync(sessionFile, 'utf8')) } catch { return {} }
}
function saveSessions(table: Record<string, any>): void {
  if (sessionFile) writeFileSync(sessionFile, JSON.stringify(table))
}

function handle(msg: any): void {
  const { id, method, params } = msg
  const meta = params?._meta
  log({ method, sessionId: params?.sessionId, meta })
  if (method === 'initialize') {
    const managed = mode === 'no_cap'
      ? undefined
      : { supported: true, protocol_version: mode === 'old_cap' ? '0.9' : '1.0' }
    result(id, {
      protocolVersion: 1,
      agentCapabilities: { loadSession: true, promptCapabilities: { image: false, audio: false, embeddedContext: false }, sessionCapabilities: {} },
      agentInfo: { name: 'mock-managed', version: '1.0.0' },
      ...(managed === undefined ? {} : { _meta: { managed_agent_v1: managed, structured_result_v1: { supported: true, protocol_version: '1.0' } } }),
    })
    return
  }
  if (method === 'session/new') {
    const binding = meta?.managed_agent_v1
    if (!binding && process.env.MANAGED_ALLOW_UNBOUND !== '1') {
      error(id, -32602, 'managed_agent_v1 binding metadata is required')
      return
    }
    if (mode === 'reject_grant') {
      error(id, -32012, 'UNAUTHORIZED: grant expired')
      return
    }
    const sessionId = randomUUID()
    const table = sessions()
    table[sessionId] = { binding, tool_binding: meta?.tool_binding }
    saveSessions(table)
    result(id, {
      sessionId,
      ...(binding === undefined ? {} : {
        _meta: { managed_agent_v1: { loaded: true, protocol_version: '1.0', definition_hash: binding.definition_hash, agent_id: binding.agent_id, agent_version: binding.agent_version } },
      }),
    })
    return
  }
  if (method === 'session/load') {
    const table = sessions()
    if (process.env.MANAGED_LOAD_MISSING === '1' || table[params?.sessionId] === undefined) {
      error(id, -32002, 'SESSION_STATE_MISSING: rebuild required')
      return
    }
    const binding = meta?.managed_agent_v1
    const toolBinding = meta?.tool_binding
    const stored = table[params.sessionId].binding
    const storedTool = table[params.sessionId].tool_binding
    if (toolBinding !== undefined || storedTool !== undefined) {
      if (!toolBinding || !storedTool || toolBinding.agent_id !== storedTool.agent_id || toolBinding.purpose !== storedTool.purpose) {
        error(id, -32011, 'SESSION_BINDING_MISMATCH')
        return
      }
      result(id, { _meta: { tool_binding: { loaded: true, agent_id: toolBinding.agent_id } } })
      return
    }
    if (!binding || binding.definition_hash !== stored.definition_hash || binding.agent_version !== stored.agent_version) {
      error(id, -32011, 'SESSION_BINDING_MISMATCH')
      return
    }
    result(id, { _meta: { managed_agent_v1: { loaded: true, definition_hash: binding.definition_hash } } })
    return
  }
  if (method === 'session/prompt') {
    if (mode === 'chat' && (meta?.managed_agent_v1?.purpose === 'chat' || meta?.tool_binding?.purpose === 'chat') && !meta?.structured_result_v1) {
      write({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '直接回复' } } } })
      result(id, { stopReason: 'end_turn' })
      return
    }
    const envelope = meta?.structured_result_v1
    const task = envelope?.task
    if (!task) {
      error(id, -32602, 'structured_result_v1 task metadata is required')
      return
    }
    write({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'working' } } } })
    write({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: ' done' } } } })
    const okResult = {
      protocol_version: '1.0', run_id: task.run_id, call_id: task.call_id, attempt: task.attempt,
      status: 'completed', summary: '联网测试完成', output: { ok: true, echo_system: task.input?.system },
      artifacts: [], error: null,
    }
    if (mode === 'missing_result') {
      result(id, { stopReason: 'end_turn' })
      return
    }
    if (mode === 'invalid_result') {
      okResult.status = 'blocked'
      ;(okResult as any).reason = '资料不足'
      result(id, { stopReason: 'end_turn', _meta: { structured_result_v1: { result: okResult } } })
      return
    }
    if (mode === 'mismatch_result') {
      okResult.call_id = 'someone-else'
      result(id, { stopReason: 'end_turn', _meta: { structured_result_v1: { result: okResult } } })
      return
    }
    result(id, { stopReason: 'end_turn', _meta: { structured_result_v1: { result: okResult } } })
    return
  }
  if (method === 'session/cancel') {
    if (id !== undefined) result(id, {})
    return
  }
  if (id !== undefined) error(id, -32601, `Method not found: ${method}`)
}

function maybeExit(): void {
  if (closed && active === 0) process.exit(0)
}
process.stdin.on('data', (chunk: Buffer) => {
  buffer += decoder.decode(chunk, { stream: true })
  let nl: number
  while ((nl = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, nl).trim()
    buffer = buffer.slice(nl + 1)
    if (!line) continue
    active += 1
    try { handle(JSON.parse(line)) } catch (err: any) { process.stderr.write(`mock error: ${err?.message || err}\n`) }
    active -= 1
  }
  maybeExit()
})
process.stdin.on('end', () => { closed = true; maybeExit() })
process.stdin.resume()
