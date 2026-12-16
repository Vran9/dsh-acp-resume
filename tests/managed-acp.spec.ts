import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { AcpConnectionError, openAcpConnection, type AcpConnection, type AcpSessionSpec } from '../src/connection.ts'
import { AcpSessionPool, type BackendSpec, type PoolSendResult } from '../src/pool.ts'
import { DEFAULT_DISPOSE_EOF_GRACE_MS, DEFAULT_DISPOSE_GRACE_MS } from '../src/run.ts'
import { structuredPromptMeta, type StructuredTaskMeta } from '../src/structured-protocol.ts'
import { nodeSpawn } from './helpers/node-spawn.ts'

const mockManaged = fileURLToPath(new URL('./mock-managed-acp-server.ts', import.meta.url))
const dirs: string[] = []
const connections: AcpConnection[] = []
const pools: AcpSessionPool[] = []

function tempDir(prefix = 'acp-managed-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}
afterEach(async () => {
  await Promise.allSettled(connections.splice(0).map(c => c.dispose()))
  await Promise.allSettled(pools.splice(0).map(p => p.disposeAll()))
  for (const dir of dirs.splice(0)) { try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }) } catch { /* windows handle race */ } }
})

function makeSpec(env: Record<string, string>, overrides: Partial<AcpSessionSpec> = {}): AcpSessionSpec {
  return {
    command: process.execPath,
    args: [mockManaged],
    cwd: tempDir(),
    permission: 'reject',
    env,
    disposeEofGraceMs: DEFAULT_DISPOSE_EOF_GRACE_MS,
    disposeGraceMs: DEFAULT_DISPOSE_GRACE_MS,
    spawn: nodeSpawn,
    ...overrides,
  }
}
function binding(agentID: string, hash = 'a'.repeat(64)): Record<string, unknown> {
  return { agent_id: agentID, agent_version: 1, definition_hash: hash, package_path: `/data/agent-packages/${agentID}/v1`, runtime_id: 'general-runtime', grant: 'signed-token' }
}
function task(overrides: Partial<StructuredTaskMeta> = {}): StructuredTaskMeta {
  return {
    protocol_version: '1.0', run_id: 'run-1', call_id: 'call-1', attempt: 1,
    agent_id: 'gz-power-analyst', agent_version: 1, job_id: 'industry-review', job_revision: 1,
    capability_id: 'industry.assess', schema_version: 1,
    input: { system: '生产管理系统' }, ...overrides,
  }
}
function requestLog(path: string): any[] {
  return readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
}
function managedSpec(env: Record<string, string>, overrides: Partial<AcpSessionSpec> = {}): AcpSessionSpec {
  return makeSpec(env, {
    structuredResult: true,
    requestMeta: {
      sessionNew: { managed_agent_v1: binding('gz-power-analyst') },
      sessionLoad: { managed_agent_v1: binding('gz-power-analyst') },
    },
    ...overrides,
  })
}
async function open(spec: AcpSessionSpec, mode: Parameters<typeof openAcpConnection>[1] = { mode: 'new' }): Promise<AcpConnection> {
  const conn = await openAcpConnection(spec, mode)
  connections.push(conn)
  return conn
}
async function startupError(promise: Promise<unknown>): Promise<AcpConnectionError> {
  const err = await promise.then(() => undefined, (e: unknown) => e)
  expect(err).toBeInstanceOf(AcpConnectionError)
  return err as AcpConnectionError
}

describe('managed ACP capability and structured meta', () => {
  it('advertises managed capability, sends session/new _meta and reads structured result from final response', async () => {
    const dir = tempDir()
    const log = join(dir, 'requests.jsonl')
    const sessionFile = join(dir, 'sessions.json')
    const conn = await open(managedSpec({ MANAGED_LOG: log, MANAGED_SESSION_FILE: sessionFile }))
    const chunks: string[] = []
    const res = await conn.prompt(
      [{ type: 'text', text: '按契约执行' }],
      new AbortController().signal,
      text => chunks.push(text),
      undefined,
      undefined,
      structuredPromptMeta(task()),
    )
    expect(res.stopReason).toBe('completed')
    expect(chunks.join('')).toBe('working done')
    expect(res.structuredResult).toMatchObject({
      status: 'completed', run_id: 'run-1', call_id: 'call-1', attempt: 1,
      output: { ok: true, echo_system: '生产管理系统' },
    })
    const entries = requestLog(log)
    const newReq = entries.find(e => e.method === 'session/new')
    expect(newReq.meta.managed_agent_v1).toMatchObject({ agent_id: 'gz-power-analyst', definition_hash: 'a'.repeat(64), agent_version: 1 })
    const promptReq = entries.find(e => e.method === 'session/prompt')
    expect(promptReq.meta.structured_result_v1.task.call_id).toBe('call-1')
  })

  it('rejects backends lacking managed_agent_v1 or advertising an old version', async () => {
    for (const mode of ['no_cap', 'old_cap']) {
      const err = await startupError(openAcpConnection(managedSpec({ MANAGED_MODE: mode }), { mode: 'new' }))
      expect(err.stage).toBe('initialize')
      expect(err.category).toBe('protocol')
      expect((err.cause as Error | undefined)?.message ?? '').toContain('ACP_MANAGED_CAPABILITY_MISSING')
    }
    // Legacy non-managed path keeps working on the same backend.
    const legacy = await open(makeSpec({ MANAGED_MODE: 'no_cap', MANAGED_ALLOW_UNBOUND: '1' }))
    expect(legacy.remoteSessionId).toBeTruthy()
  }, 15000)

  it('fails clearly on missing or invalid structured results instead of returning fake success', async () => {
    const missing = await open(managedSpec({ MANAGED_MODE: 'missing_result' }))
    const missingRes = await missing.prompt([{ type: 'text', text: 'go' }], new AbortController().signal, undefined, undefined, undefined, structuredPromptMeta(task()))
    expect(missingRes.stopReason).toBe('error')
    expect(missingRes.diagnostic).toContain('structured_result_missing')
    expect(missingRes.structuredResult).toBeUndefined()

    const invalid = await open(managedSpec({ MANAGED_MODE: 'invalid_result' }))
    const invalidRes = await invalid.prompt([{ type: 'text', text: 'go' }], new AbortController().signal, undefined, undefined, undefined, structuredPromptMeta(task()))
    expect(invalidRes.stopReason).toBe('error')
    expect(invalidRes.diagnostic).toContain('structured_result_invalid')
    expect(invalidRes.diagnostic).toContain('$.output')

    const mismatch = await open(managedSpec({ MANAGED_MODE: 'mismatch_result' }))
    const mismatchRes = await mismatch.prompt([{ type: 'text', text: 'go' }], new AbortController().signal, undefined, undefined, undefined, structuredPromptMeta(task()))
    expect(mismatchRes.stopReason).toBe('error')
    expect(mismatchRes.diagnostic).toContain('$.correlation')
  })

  it('session/load re-verifies binding meta and rejects mismatch or missing state', async () => {
    const dir = tempDir()
    const sessionFile = join(dir, 'sessions.json')
    const log = join(dir, 'requests.jsonl')
    const spec = managedSpec({ MANAGED_LOG: log, MANAGED_SESSION_FILE: sessionFile })
    const first = await open(spec)
    const sessionId = first.remoteSessionId
    await first.dispose()
    const loaded = await open(spec, { mode: 'load', sessionId })
    const res = await loaded.prompt([{ type: 'text', text: 'resume' }], new AbortController().signal, undefined, undefined, undefined, structuredPromptMeta(task({ call_id: 'call-resume' })))
    expect(res.structuredResult?.call_id).toBe('call-resume')
    const loadReq = requestLog(log).find(e => e.method === 'session/load')
    expect(loadReq.meta.managed_agent_v1.definition_hash).toBe('a'.repeat(64))

    const wrongMeta = {
      sessionNew: { managed_agent_v1: binding('gz-power-analyst', 'b'.repeat(64)) },
      sessionLoad: { managed_agent_v1: binding('gz-power-analyst', 'b'.repeat(64)) },
    }
    const wrongBinding = managedSpec({ MANAGED_SESSION_FILE: sessionFile }, { requestMeta: wrongMeta })
    const mismatch = await startupError(openAcpConnection(wrongBinding, { mode: 'load', sessionId }))
    expect(mismatch.stage).toBe('load-session')

    const missing = await startupError(openAcpConnection(managedSpec({ MANAGED_LOAD_MISSING: '1', MANAGED_SESSION_FILE: sessionFile }), { mode: 'load', sessionId }))
    expect(missing.stage).toBe('load-session')
  })

  it('pool isolates two managed roles sharing one backend by binding and session', async () => {
    const workspace = tempDir('acp-managed-ws-')
    mkdirSync(join(workspace, '.agents'), { recursive: true })
    const log = join(workspace, 'requests.jsonl')
    const roleA = binding('industry-a', '1'.repeat(64))
    const roleB = binding('industry-b', '2'.repeat(64))
    const yaml = `version: 1
roles:
  - name: industry-a
    backend: general-runtime
    cwd: .
    meta:
      runtime_kind: managed_acp
      managed_binding:
        agent_id: industry-a
        agent_version: 1
        definition_hash: "${'1'.repeat(64)}"
        package_path: /data/agent-packages/industry-a/v1
        runtime_id: general-runtime
        grant: token-a
  - name: industry-b
    backend: general-runtime
    cwd: .
    meta:
      runtime_kind: managed_acp
      managed_binding:
        agent_id: industry-b
        agent_version: 1
        definition_hash: "${'2'.repeat(64)}"
        package_path: /data/agent-packages/industry-b/v1
        runtime_id: general-runtime
        grant: token-b
templates: []
`
    writeFileSync(join(workspace, '.agents', 'acp-team.yml'), yaml)
    const registryPath = join(tempDir(), 'registry.json')
    const backend: BackendSpec = {
      name: 'general-runtime', description: 'managed runtime',
      specBase: {
        command: process.execPath, args: [mockManaged], permission: 'reject',
        env: { MANAGED_LOG: log, MANAGED_SESSION_FILE: join(workspace, 'sessions.json') },
        disposeEofGraceMs: 500, disposeGraceMs: 500, spawn: nodeSpawn,
      },
    }
    const pool = new AcpSessionPool({
      specBase: {
        command: process.execPath, args: [mockManaged], permission: 'reject', env: {},
        disposeEofGraceMs: 500, disposeGraceMs: 500, spawn: nodeSpawn,
      },
      backends: new Map([['general-runtime', backend]]),
      registryPath, idleTimeoutMs: 30_000,
      dispatch: { select: () => 'general-runtime' },
    })
    pools.push(pool)
    const ctx = { ownerSessionId: 'session-1', workspaceDir: workspace }
    const taskA = task({ run_id: 'run-a', call_id: 'call-a', agent_id: 'industry-a', input: { system: 'A系统' } })
    const taskB = task({ run_id: 'run-b', call_id: 'call-b', agent_id: 'industry-b', input: { system: 'B系统' } })
    const resA = await pool.sendByRole('industry-a', '分析A', ctx, new AbortController().signal, { turnMeta: structuredPromptMeta(taskA) }) as PoolSendResult
    const resB = await pool.sendByRole('industry-b', '分析B', ctx, new AbortController().signal, { turnMeta: structuredPromptMeta(taskB) }) as PoolSendResult
    expect(resA.chatId).not.toBe(resB.chatId)
    expect(resA.structuredResult).toMatchObject({ call_id: 'call-a', output: { echo_system: 'A系统' } })
    expect(resB.structuredResult).toMatchObject({ call_id: 'call-b', output: { echo_system: 'B系统' } })
    const entries = requestLog(log)
    const sessionNews = entries.filter(e => e.method === 'session/new')
    expect(sessionNews.map(e => e.meta.managed_agent_v1.agent_id).sort()).toEqual(['industry-a', 'industry-b'])
    expect(sessionNews.map(e => e.meta.managed_agent_v1.definition_hash).sort()).toEqual(['1'.repeat(64), '2'.repeat(64)])
    const prompts = entries.filter(e => e.method === 'session/prompt')
    expect(prompts).toHaveLength(2)
    expect(prompts[0].sessionId).not.toBe(prompts[1].sessionId)
    void roleA
    void roleB
  })
})
