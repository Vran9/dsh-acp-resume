#!/usr/bin/env node
/**
 * HTTP gateway that translates Temporal Activity call operations into the real
 * Work Agent ACP protocol (WebSocket JSON-RPC, call lifecycle aware, persistent
 * per-call terminal state for query-before-invoke idempotency).
 *
 * Endpoints:
 *   POST /v1/calls/query   {tenant, run_id, call_id} -> {found, status, result?}
 *   POST /v1/calls/invoke  {tenant, run_id, call_id, attempt, member_id, step_key, role, prompt?, input?, meta?}
 *   POST /v1/calls/cancel  {tenant, run_id, call_id, attempt} -> best-effort cancel
 *   GET  /healthz
 */
import { createHash } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import WebSocket from 'ws'

export type GatewayCallStatus = 'absent' | 'accepted' | 'running' | 'terminal' | 'unknown'

export interface GatewayAgentResult {
  protocol_version: string
  run_id: string
  call_id: string
  attempt: number
  status: 'completed' | 'blocked' | 'needs_input' | 'failed' | 'cancelled'
  summary: string
  output: Record<string, unknown> | null
  artifacts: unknown[]
  error: { kind: string; code: string; message: string; fields?: unknown[] } | null
  reason?: string
  repair_count?: number
}

export interface StoredGatewayCall {
  tenant: string
  run_id: string
  call_id: string
  attempt: number
  role: string
  member_id?: string
  step_key?: string
  status: Exclude<GatewayCallStatus, 'absent'>
  owner_epoch: number
  lease_until?: number
  endpoint?: string
  session_id?: string
  remote_session_id?: string
  result?: GatewayAgentResult
  reason?: string
  updated_at: number
}

export interface WorkAgentGatewayConfig {
  host?: string
  port?: number
  stateDir?: string
  token?: string
  /** Explicit role -> ws URL map; otherwise endpointTemplate is used. */
  endpoints?: Record<string, string>
  endpointTemplate?: string
  wsToken?: string
  cwd?: string
  timeoutMs?: number
  leaseMs?: number
  /** Optional managed_agent_v1 binding per role (or supplied in meta.managed_binding). */
  managedBindings?: Record<string, Record<string, unknown>>
}

interface AcpWsOptions {
  url: string
  token?: string
  timeoutMs: number
}

class AcpWsSession {
  private ws: WebSocket | undefined
  private nextId = 1
  private pending = new Map<number, { resolve: (value: any) => void; reject: (error: any) => void; timer: NodeJS.Timeout }>()
  private text = ''
  private closed = false

  constructor(private readonly options: AcpWsOptions) {}

  async connect(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(this.options.url, {
        ...(this.options.token ? { headers: { authorization: `Bearer ${this.options.token}` } } : {}),
      })
      this.ws = ws
      const timer = setTimeout(() => {
        ws.terminate()
        reject(new Error(`ACP WebSocket connect timeout: ${this.options.url}`))
      }, Math.min(this.options.timeoutMs, 15000))
      ws.once('open', () => {
        clearTimeout(timer)
        resolve()
      })
      ws.once('error', error => {
        clearTimeout(timer)
        reject(new Error(`ACP WebSocket error: ${error instanceof Error ? error.message : String(error)}`))
      })
      ws.on('message', (raw: WebSocket.RawData) => this.onMessage(raw.toString()))
      ws.on('close', (code, reason) => {
        this.closed = true
        for (const entry of this.pending.values()) {
          clearTimeout(entry.timer)
          entry.reject(new Error(`ACP WebSocket closed (${code}) ${reason.toString()}`))
        }
        this.pending.clear()
      })
    })
  }

  private onMessage(text: string): void {
    let msg: any
    try { msg = JSON.parse(text) } catch { return }
    if (msg && typeof msg === 'object' && msg.id !== undefined && typeof msg.method === 'string') {
      // Agent-initiated request (e.g. permission). This gateway never grants
      // extra human permission automatically; answer cancelled.
      this.send({ jsonrpc: '2.0', id: msg.id, result: { outcome: { outcome: 'cancelled' } } })
      return
    }
    if (msg && typeof msg === 'object' && msg.method === 'session/update') {
      const update = msg.params?.update ?? {}
      if (update.sessionUpdate === 'agent_message_chunk' || update.kind === 'agent_message_chunk') {
        const content = update.content
        if (typeof content?.text === 'string') this.text += content.text
        else if (typeof update.text === 'string') this.text += update.text
      }
      return
    }
    if (msg && typeof msg === 'object' && msg.id !== undefined) {
      const entry = this.pending.get(Number(msg.id))
      if (!entry) return
      this.pending.delete(Number(msg.id))
      clearTimeout(entry.timer)
      if (msg.error !== undefined) entry.reject(new Error(JSON.stringify({ code: msg.error?.code, message: msg.error?.message })))
      else entry.resolve(msg.result)
    }
  }

  private send(payload: unknown): void {
    if (!this.ws || this.closed) throw new Error('ACP connection is closed')
    this.ws.send(JSON.stringify(payload))
  }

  request(method: string, params?: unknown, timeoutMs = this.options.timeoutMs): Promise<any> {
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`ACP ${method} timeout after ${timeoutMs}ms`))
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      try {
        this.send({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) })
      } catch (error) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(error)
      }
    })
  }

  collectedText(): string {
    return this.text
  }

  close(): void {
    try { this.ws?.close() } catch { /* ignore */ }
  }
}

function hashKey(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

function resultError(message: string, kind = 'gateway', code = 'gateway_error'): GatewayAgentResult {
  return {
    protocol_version: '1.0', run_id: '', call_id: '', attempt: 1, status: 'failed',
    summary: message, output: null, artifacts: [],
    error: { kind, code, message },
  }
}

function normalizeLegacyResult(params: {
  runId: string
  callId: string
  attempt: number
  response: any
  text: string
}): GatewayAgentResult {
  const stopReason = typeof params.response?.stopReason === 'string' ? params.response.stopReason : ''
  const text = params.text.trim()
  if (stopReason === 'cancelled' || stopReason === 'canceled') {
    return {
      protocol_version: '1.0', run_id: params.runId, call_id: params.callId, attempt: params.attempt,
      status: 'cancelled', summary: 'cancelled', output: null, artifacts: [], error: null, reason: 'cancelled',
    }
  }
  if (stopReason === 'error' || stopReason === 'refusal' || (!text && stopReason !== 'end_turn' && stopReason !== 'completed')) {
    const message = text || `agent turn ended with ${stopReason || 'empty output'}`
    return {
      protocol_version: '1.0', run_id: params.runId, call_id: params.callId, attempt: params.attempt,
      status: 'failed', summary: message.slice(0, 300), output: null, artifacts: [],
      error: { kind: 'protocol', code: 'agent_turn_failed', message },
    }
  }
  const summary = (text.split(/\r?\n/).find(line => line.trim()) ?? `completed:${params.callId}`).trim().slice(0, 300)
  return {
    protocol_version: '1.0', run_id: params.runId, call_id: params.callId, attempt: params.attempt,
    status: 'completed', summary, output: { text }, artifacts: [], error: null,
  }
}

function validateStructuredResult(raw: any, runId: string, callId: string, attempt: number): GatewayAgentResult {
  if (!raw || typeof raw !== 'object') throw new Error('structured_result_v1.result missing')
  const status = raw.status
  if (!['completed', 'blocked', 'needs_input', 'failed', 'cancelled'].includes(status)) throw new Error('structured result status invalid')
  if (raw.run_id !== undefined && raw.run_id !== runId) throw new Error('structured result run_id mismatch')
  if (raw.call_id !== undefined && raw.call_id !== callId) throw new Error('structured result call_id mismatch')
  if (raw.attempt !== undefined && raw.attempt !== attempt) throw new Error('structured result attempt mismatch')
  return {
    protocol_version: typeof raw.protocol_version === 'string' ? raw.protocol_version : '1.0',
    run_id: typeof raw.run_id === 'string' ? raw.run_id : runId,
    call_id: typeof raw.call_id === 'string' ? raw.call_id : callId,
    attempt: typeof raw.attempt === 'number' ? raw.attempt : attempt,
    status,
    summary: typeof raw.summary === 'string' ? raw.summary : '',
    output: raw.output ?? null,
    artifacts: Array.isArray(raw.artifacts) ? raw.artifacts : [],
    error: raw.error ?? null,
    ...(typeof raw.reason === 'string' ? { reason: raw.reason } : {}),
    ...(typeof raw.repair_count === 'number' ? { repair_count: raw.repair_count } : {}),
  }
}

export class WorkAgentGateway {
  readonly stateDir: string
  private server: Server | undefined
  private readonly config: Required<Pick<WorkAgentGatewayConfig, 'host' | 'port' | 'stateDir' | 'endpointTemplate' | 'cwd' | 'timeoutMs' | 'leaseMs'>> & WorkAgentGatewayConfig

  constructor(config: WorkAgentGatewayConfig = {}) {
    this.config = {
      host: config.host ?? '127.0.0.1',
      port: config.port ?? 8090,
      stateDir: config.stateDir ?? process.env.WORK_AGENT_GATEWAY_STATE_DIR ?? './work-agent-gateway-state',
      endpointTemplate: config.endpointTemplate ?? process.env.WORK_AGENT_ENDPOINT_TEMPLATE ?? 'ws://acp-{role}.work.svc.cluster.local:9000/acp',
      cwd: config.cwd ?? process.env.WORK_AGENT_CWD ?? process.cwd(),
      timeoutMs: config.timeoutMs ?? Number(process.env.WORK_AGENT_ACTIVITY_TIMEOUT_MS ?? 120000),
      leaseMs: config.leaseMs ?? Number(process.env.WORK_AGENT_GATEWAY_LEASE_MS ?? 300000),
      token: config.token ?? process.env.WORK_AGENT_GATEWAY_TOKEN,
      wsToken: config.wsToken ?? process.env.ACP_WS_TOKEN,
      endpoints: config.endpoints ?? parseJsonMap(process.env.WORK_AGENT_ENDPOINTS),
      managedBindings: config.managedBindings ?? parseJsonObject(process.env.WORK_AGENT_MANAGED_BINDINGS),
    }
    this.stateDir = this.config.stateDir
    mkdirSync(this.stateDir, { recursive: true })
  }

  private recordPath(runId: string, callId: string): string {
    return join(this.stateDir, `${hashKey(`${runId}\u0000${callId}`)}.json`)
  }

  private loadRecord(runId: string, callId: string): StoredGatewayCall | undefined {
    const path = this.recordPath(runId, callId)
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8')) as StoredGatewayCall
      if (parsed && parsed.run_id === runId && parsed.call_id === callId) return parsed
    } catch { /* absent or corrupt -> treat unknown below */ }
    return undefined
  }

  private saveRecord(record: StoredGatewayCall): void {
    const path = this.recordPath(record.run_id, record.call_id)
    const tmp = `${path}.${process.pid}.${Date.now()}.tmp`
    writeFileSync(tmp, JSON.stringify(record, null, 2), { mode: 0o600 })
    renameSync(tmp, path)
  }

  private removeRecord(runId: string, callId: string): void {
    try { rmSync(this.recordPath(runId, callId), { force: true }) } catch { /* ignore */ }
  }

  private endpointFor(role: string): string {
    const mapped = this.config.endpoints?.[role]
    if (mapped) return mapped
    if (this.config.endpointTemplate.includes('{role}')) return this.config.endpointTemplate.replaceAll('{role}', encodeURIComponent(role))
    if (this.config.endpointTemplate.includes('${role}')) return this.config.endpointTemplate.replaceAll('${role}', encodeURIComponent(role))
    return `${this.config.endpointTemplate.replace(/\/$/, '')}/${encodeURIComponent(role)}`
  }

  private rotatedRecord(record: StoredGatewayCall): StoredGatewayCall {
    if (record.status === 'running' && record.lease_until !== undefined && Date.now() > record.lease_until) {
      const next: StoredGatewayCall = {
        ...record,
        status: 'unknown',
        reason: record.reason ?? 'lease expired while call was running; refuses duplicate invoke',
        updated_at: Date.now(),
      }
      this.saveRecord(next)
      return next
    }
    return record
  }

  async query(body: any): Promise<{ status: number; body: unknown }> {
    const runId = typeof body?.run_id === 'string' ? body.run_id : ''
    const callId = typeof body?.call_id === 'string' ? body.call_id : ''
    if (!runId || !callId) return { status: 400, body: { error: 'run_id and call_id are required' } }
    const record = this.loadRecord(runId, callId)
    if (!record) return { status: 200, body: { found: false, status: 'absent', callId } }
    if (record.status === 'unknown') return { status: 200, body: { found: true, status: 'unknown', reason: record.reason, callId, attempt: record.attempt } }
    const rotated = this.rotatedRecord(record)
    if (rotated.status === 'terminal') return { status: 200, body: { found: true, status: 'terminal', callId, attempt: record.attempt, result: record.result } }
    if (rotated.status === 'running' || rotated.status === 'accepted') return { status: 200, body: { found: true, status: rotated.status, callId, attempt: record.attempt } }
    return { status: 200, body: { found: true, status: 'unknown', reason: rotated.reason, callId, attempt: record.attempt } }
  }

  async invoke(body: any): Promise<{ status: number; body: unknown }> {
    const runId = typeof body?.run_id === 'string' ? body.run_id : ''
    const callId = typeof body?.call_id === 'string' ? body.call_id : ''
    const role = typeof body?.role === 'string' ? body.role : ''
    const attempt = Number.isInteger(body?.attempt) && body.attempt >= 1 ? body.attempt : 1
    if (!runId || !callId || !role) return { status: 400, body: { error: 'run_id, call_id and role are required' } }
    const existing = this.loadRecord(runId, callId)
    if (existing) {
      const rotated = this.rotatedRecord(existing)
      if (rotated.status === 'terminal' && rotated.result) return { status: 200, body: rotated.result }
      if (rotated.status === 'unknown') return { status: 409, body: { error: 'call_outcome_unknown', reason: rotated.reason } }
      return { status: 409, body: { error: 'call_in_progress', status: rotated.status } }
    }
    const endpoint = this.endpointFor(role)
    const meta = body?.meta && typeof body.meta === 'object' ? body.meta as Record<string, unknown> : {}
    const record: StoredGatewayCall = {
      tenant: typeof body?.tenant === 'string' ? body.tenant : 'default',
      run_id: runId, call_id: callId, attempt, role,
      ...(typeof body?.member_id === 'string' ? { member_id: body.member_id } : {}),
      ...(typeof body?.step_key === 'string' ? { step_key: body.step_key } : {}),
      status: 'running', owner_epoch: 1, lease_until: Date.now() + this.config.leaseMs,
      endpoint, updated_at: Date.now(),
    }
    this.saveRecord(record)
    const session = new AcpWsSession({ url: endpoint, token: this.config.wsToken, timeoutMs: this.config.timeoutMs })
    let promptSent = false
    try {
      await session.connect()
      const init = await session.request('initialize', { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'dsh-acp-execution-worker', version: '0.1.0' } })
      const binding = meta.managed_binding && typeof meta.managed_binding === 'object'
        ? meta.managed_binding as Record<string, unknown>
        : this.config.managedBindings?.[role]
      const requiresManaged = meta.runtime_kind === 'managed_acp' || typeof meta.definition_hash === 'string'
      if (requiresManaged && !binding) {
        this.removeRecord(runId, callId)
        return { status: 400, body: { error: 'managed_binding_missing', message: `role ${role} requires a signed managed_agent_v1 binding before session/new` } }
      }
      const managedTask = Boolean(binding)
      const created = await session.request('session/new', {
        cwd: typeof meta.cwd === 'string' && meta.cwd ? meta.cwd : this.config.cwd,
        mcpServers: [],
        ...(binding ? { _meta: { managed_agent_v1: binding } } : {}),
      })
      const sessionId = typeof created?.sessionId === 'string' ? created.sessionId : ''
      if (!sessionId) throw new Error('ACP session/new returned no sessionId')
      record.session_id = sessionId
      this.saveRecord(record)
      let promptParams: Record<string, unknown>
      if (managedTask) {
        const agentId = typeof meta.agent_id === 'string' && meta.agent_id
          ? meta.agent_id
          : typeof binding?.agent_id === 'string' && binding.agent_id ? binding.agent_id : role
        const jobId = typeof meta.job_id === 'string' && meta.job_id ? meta.job_id : (typeof body.step_key === 'string' ? body.step_key : role)
        const task = {
          protocol_version: '1.0', run_id: runId, call_id: callId, attempt,
          agent_id: agentId,
          agent_version: Number.isInteger(meta.agent_version) ? meta.agent_version : Number.isInteger(binding?.agent_version) ? binding!.agent_version : 1,
          job_id: jobId,
          job_revision: Number.isInteger(meta.job_revision) ? meta.job_revision : 1,
          capability_id: typeof meta.capability_id === 'string' && meta.capability_id ? meta.capability_id : jobId,
          schema_version: Number.isInteger(meta.schema_version) ? meta.schema_version : 1,
          input: body?.input && typeof body.input === 'object' ? body.input : {},
          artifacts: Array.isArray(meta.artifacts) ? meta.artifacts : [],
        }
        promptParams = {
          sessionId,
          prompt: [{ type: 'text', text: typeof body.prompt === 'string' && body.prompt ? body.prompt : '请按契约执行' }],
          _meta: { structured_result_v1: { task } },
        }
      } else {
        const prompt = typeof body.prompt === 'string' ? body.prompt : ''
        const text = [
          prompt || `请执行 ${role} 任务`,
          '',
          '本轮调用上下文（JSON）：',
          JSON.stringify({ run_id: runId, call_id: callId, attempt, member_id: body.member_id, step_key: body.step_key, role, input: body.input ?? {} }, undefined, 2),
        ].join('\n')
        promptParams = { sessionId, prompt: [{ type: 'text', text }] }
      }
      record.lease_until = Date.now() + this.config.leaseMs
      this.saveRecord(record)
      promptSent = true
      const response = await session.request('session/prompt', promptParams, this.config.timeoutMs)
      record.remote_session_id = typeof response?.sessionId === 'string' ? response.sessionId : undefined
      let result: GatewayAgentResult
      if (managedTask || response?._meta?.structured_result_v1 !== undefined) {
        const structured = response?._meta?.structured_result_v1?.result
        result = validateStructuredResult(structured, runId, callId, attempt)
      } else {
        result = normalizeLegacyResult({ runId, callId, attempt, response, text: session.collectedText() })
      }
      record.status = 'terminal'
      record.result = result
      record.lease_until = undefined
      record.updated_at = Date.now()
      this.saveRecord(record)
      return { status: 200, body: result }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (!promptSent) {
        // Nothing was submitted to the Work Agent yet; safe for Temporal retry.
        this.removeRecord(runId, callId)
        return { status: 503, body: { error: 'work_agent_unavailable', message } }
      }
      // After prompt submission the outcome is ambiguous: never delete the
      // record or invoke again; hold it as unknown for reconciliation.
      record.status = 'unknown'
      record.reason = message
      record.lease_until = undefined
      record.updated_at = Date.now()
      this.saveRecord(record)
      return { status: 503, body: { error: 'call_outcome_unknown', message } }
    } finally {
      session.close()
    }
  }

  async cancel(body: any): Promise<{ status: number; body: unknown }> {
    const runId = typeof body?.run_id === 'string' ? body.run_id : ''
    const callId = typeof body?.call_id === 'string' ? body.call_id : ''
    if (!runId || !callId) return { status: 400, body: { error: 'run_id and call_id are required' } }
    const record = this.loadRecord(runId, callId)
    if (!record) return { status: 200, body: { found: false, status: 'absent' } }
    if (record.status === 'terminal') return { status: 200, body: { found: true, status: 'terminal', result: record.result } }
    record.status = 'unknown'
    record.reason = 'cancel requested after prompt submission; awaiting reconciliation'
    record.updated_at = Date.now()
    this.saveRecord(record)
    return { status: 200, body: { found: true, status: 'unknown', reason: record.reason } }
  }

  private authorize(req: IncomingMessage): boolean {
    if (!this.config.token) return true
    return req.headers.authorization === `Bearer ${this.config.token}`
  }

  private async readBody(req: IncomingMessage): Promise<any> {
    const chunks: Buffer[] = []
    let size = 0
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      size += buf.length
      if (size > 2 * 1024 * 1024) throw new Error('request body too large')
      chunks.push(buf)
    }
    if (chunks.length === 0) return {}
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  }

  async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const send = (status: number, payload: unknown): void => {
      const raw = JSON.stringify(payload)
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(raw) })
      res.end(raw)
    }
    const url = new URL(req.url ?? '/', 'http://localhost')
    if (req.method === 'GET' && url.pathname === '/healthz') return send(200, { ok: true, service: 'work-agent-gateway' })
    if (!this.authorize(req)) return send(401, { error: 'unauthorized' })
    if (req.method !== 'POST') return send(404, { error: 'not found' })
    let body: any
    try { body = await this.readBody(req) } catch (error) { return send(400, { error: error instanceof Error ? error.message : 'invalid body' }) }
    let outcome: { status: number; body: unknown }
    if (url.pathname === '/v1/calls/query') outcome = await this.query(body)
    else if (url.pathname === '/v1/calls/invoke') outcome = await this.invoke(body)
    else if (url.pathname === '/v1/calls/cancel') outcome = await this.cancel(body)
    else return send(404, { error: 'not found' })
    send(outcome.status, outcome.body)
  }

  async start(): Promise<{ host: string; port: number }> {
    if (this.server) throw new Error('gateway already started')
    this.server = createServer((req, res) => {
      void this.handle(req, res).catch(error => {
        if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }))
      })
    })
    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', reject)
      this.server!.listen(this.config.port, this.config.host, () => resolve())
    })
    const address = this.server.address()
    const port = typeof address === 'object' && address ? address.port : this.config.port
    return { host: this.config.host, port }
  }

  async close(): Promise<void> {
    const server = this.server
    this.server = undefined
    if (!server) return
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
}

function parseJsonMap(raw: string | undefined): Record<string, string> | undefined {
  if (!raw) return undefined
  try {
    const parsed = JSON.parse(raw)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const out: Record<string, string> = {}
      for (const [key, value] of Object.entries(parsed)) if (typeof value === 'string') out[key] = value
      return out
    }
  } catch { /* fall through */ }
  return undefined
}

function parseJsonObject(raw: string | undefined): Record<string, Record<string, unknown>> | undefined {
  if (!raw) return undefined
  try {
    const parsed = JSON.parse(raw)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, Record<string, unknown>>
  } catch { /* fall through */ }
  return undefined
}

export function createWorkAgentGateway(config: WorkAgentGatewayConfig = {}): WorkAgentGateway {
  return new WorkAgentGateway(config)
}

const invokedDirectly = process.argv[1] !== undefined && process.argv[1].replace(/\\/g, '/').endsWith('/dist/work-agent-gateway.js')
if (invokedDirectly) {
  const gateway = createWorkAgentGateway({
    host: process.env.WORK_AGENT_GATEWAY_HOST ?? '0.0.0.0',
    port: Number(process.env.WORK_AGENT_GATEWAY_PORT ?? 8090),
  })
  gateway.start().then(info => {
    console.log(JSON.stringify({ service: 'work-agent-gateway', ...info, stateDir: gateway.stateDir }))
    const shutdown = () => { void gateway.close().then(() => process.exit(0)) }
    process.once('SIGINT', shutdown)
    process.once('SIGTERM', shutdown)
  }).catch(error => {
    console.error(error instanceof Error ? error.stack ?? error.message : String(error))
    process.exit(1)
  })
}

export { AcpWsSession }
