/**
 * Managed-expert direct follow-up (`acpResume/send`) regressions:
 * - a managed `agent_chat:<agent_id>` chat refreshes its short-lived binding
 *   grant through `prepareDirectSend` before the quiet direct send and before
 *   the `notifyOwner: true` job-backed send, and the fresh `_meta` reaches the
 *   reconnecting `session/load` and `session/prompt` without being persisted;
 * - ordinary (non `agent_chat:`) chats do not fetch or carry managed metadata;
 * - a `prepareDirectSend` failure becomes a clear `RemoteError` that does not
 *   echo credentials from the underlying error.
 *
 * @module dsh-acp-resume/tests/panel-managed-direct-send.spec
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import type { JobHandle, JobOutcome, JobSpec } from '@deepseek-ai/dsh-jobs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AcpSessionPool } from '../src/pool.js'
import { AcpResumePanelService, type PanelChatDeps } from '../src/panel.js'
import { prepareAgentChatDirectSend, type AgentConnection } from '../src/agent-catalog.js'
import type { ChatJobsFace } from '../src/tools.js'
import { nodeSpawn } from './helpers/node-spawn.js'

const MOCK_SERVER = fileURLToPath(new URL('./mock-acp-server.ts', import.meta.url))
const MOCK_MANAGED = fileURLToPath(new URL('./mock-managed-acp-server.ts', import.meta.url))
const OWNER = 'session-aaaa1111-1111-4111-8111-111111111111'

const tempDirs: string[] = []
const pools: AcpSessionPool[] = []
const contexts: Context[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makePool(server: string, env: Record<string, string>, registryPath: string): AcpSessionPool {
  const pool = new AcpSessionPool({
    specBase: {
      command: process.execPath,
      args: [server],
      permission: 'reject',
      env,
      disposeEofGraceMs: 500,
      disposeGraceMs: 500,
      spawn: nodeSpawn,
    },
    registryPath,
    idleTimeoutMs: 60_000,
  })
  pools.push(pool)
  return pool
}

function makeService(pool: AcpSessionPool, panelChat?: PanelChatDeps): AcpResumePanelService {
  const ctx = new Context()
  contexts.push(ctx)
  return new AcpResumePanelService(ctx, pool, undefined, undefined, undefined, () => true, undefined, panelChat)
}

function chatBinding(grant: string): Record<string, unknown> {
  return {
    purpose: 'chat',
    agent_id: 'writer',
    agent_version: 1,
    definition_hash: 'a'.repeat(64),
    package_path: '/data/agent-packages/writer/v1',
    runtime_id: 'general-runtime',
    run_id: 'chat:' + OWNER,
    grant,
  }
}

function connectionFetch(binding: Record<string, unknown>): { send: typeof fetch; urls: string[] } {
  const urls: string[] = []
  const send = (async (url: string | URL | Request) => {
    urls.push(String(url))
    return new Response(JSON.stringify({
      code: 0,
      data: {
        agent_id: 'writer',
        role: 'writer',
        name: '写作专家',
        runtime_kind: 'managed_acp',
        supported_modes: ['chat'],
        connection: {
          kind: 'managed_acp',
          endpoint_url: 'ws://managed/writer',
          managed_binding: binding,
        },
      },
    }))
  }) as typeof fetch
  return { send, urls }
}

function wireEntries(logPath: string): any[] {
  return readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
}

interface RecordedJob {
  readonly spec: JobSpec
  readonly done: Promise<JobOutcome>
}

function makeJobsRegistry(): { jobs: ChatJobsFace; started: RecordedJob[] } {
  const started: RecordedJob[] = []
  let seq = 0
  const jobs: ChatJobsFace = {
    start(spec: JobSpec) {
      const id = `${spec.kind}-test${++seq}` as ReturnType<ChatJobsFace['start']>
      const handle: JobHandle = { id, append: () => {}, updateProgress: () => {} }
      const hooks = spec.run(handle)
      started.push({ spec, done: hooks.done })
      return id
    },
  }
  return { jobs, started }
}

async function waitFor(predicate: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20))
  expect(predicate()).toBe(true)
}

async function startManagedChat(pool: AcpSessionPool, grant = 'secret-1'): Promise<string> {
  const binding = chatBinding(grant) as Record<string, unknown>
  const chat = await pool.start(makeTempDir('panel-managed-cwd-'), undefined, {
    label: 'agent_chat:writer',
    ownerSessionId: OWNER,
    requestMeta: { sessionNew: { managed_agent_v1: binding }, sessionLoad: { managed_agent_v1: binding } },
    transientMeta: true,
  })
  return chat.chatId
}

afterEach(async () => {
  while (pools.length > 0) await pools.pop()!.disposeAll()
  while (contexts.length > 0) await contexts.pop()!.fiber.dispose()
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

describe('acpResume/send managed expert direct follow-up', () => {
  it('quiet send refreshes the managed binding grant and passes turnMeta/requestMeta to pool.send without persisting the grant', async () => {
    const dir = makeTempDir('panel-managed-quiet-')
    const registryPath = join(dir, 'registry.json')
    const logPath = join(dir, 'wire.log')
    const env = { MANAGED_MODE: 'chat', MANAGED_LOG: logPath, MANAGED_SESSION_FILE: join(dir, 'sessions.json') }
    const pool = makePool(MOCK_MANAGED, env, registryPath)
    const chatId = await startManagedChat(pool)
    await pool.close(chatId)

    const { send, urls } = connectionFetch(chatBinding('secret-2'))
    const registered: AgentConnection[] = []
    const prepareDirectSend = vi.fn((owner: string, info: { label?: string }) => prepareAgentChatDirectSend(owner, info, {
      catalogEnabled: true,
      env: { DSH_EXECUTION_BASE_URL: 'http://ad.local' },
      send,
      registerConnectionBackend: connection => { registered.push(connection); return 'default' },
    }))
    const panel = makeService(pool, { prepareDirectSend })

    await expect(panel.send(chatId, '追问一下', OWNER)).resolves.toEqual({ direct: true })
    await waitFor(() => pool.turnEntries(chatId).some(entry => entry.kind === 'turn' && entry.message === '追问一下'))
    expect(pool.turnEntries(chatId).at(-1)).toMatchObject({ kind: 'turn', stopReason: 'completed', freshSession: false })

    expect(prepareDirectSend).toHaveBeenCalledTimes(1)
    expect(prepareDirectSend.mock.calls[0]?.[0]).toBe(OWNER)
    expect(prepareDirectSend.mock.calls[0]?.[1]).toMatchObject({ chatId, label: 'agent_chat:writer', ownerSessionId: OWNER })
    expect(registered).toHaveLength(1)
    expect(registered[0]?.connection.endpoint_url).toBe('ws://managed/writer')
    expect(urls[0]).toContain('/execution/agent-connection')
    expect(urls[0]).toContain('agent_id=writer')
    expect(urls[0]).toContain('mode=chat')

    const wire = wireEntries(logPath)
    expect(wire.find(entry => entry.method === 'session/new')?.meta?.managed_agent_v1?.grant).toBe('secret-1')
    expect(wire.find(entry => entry.method === 'session/load')?.meta?.managed_agent_v1?.grant).toBe('secret-2')
    expect(wire.find(entry => entry.method === 'session/prompt')?.meta?.managed_agent_v1?.grant).toBe('secret-2')
    expect(readFileSync(registryPath, 'utf8')).not.toContain('secret-')
  }, 20_000)

  it('notifyOwner=true send also refreshes the managed binding and merges turnMeta with the job hooks', async () => {
    const dir = makeTempDir('panel-managed-notify-')
    const registryPath = join(dir, 'registry.json')
    const logPath = join(dir, 'wire.log')
    const env = { MANAGED_MODE: 'chat', MANAGED_LOG: logPath, MANAGED_SESSION_FILE: join(dir, 'sessions.json') }
    const pool = makePool(MOCK_MANAGED, env, registryPath)
    const chatId = await startManagedChat(pool)
    await pool.close(chatId)

    const { send } = connectionFetch(chatBinding('secret-3'))
    const prepareDirectSend = vi.fn((owner: string, info: { label?: string }) => prepareAgentChatDirectSend(owner, info, {
      catalogEnabled: true,
      env: { DSH_EXECUTION_BASE_URL: 'http://ad.local' },
      send,
      registerConnectionBackend: () => 'default',
    }))
    const { jobs, started } = makeJobsRegistry()
    const panel = makeService(pool, { jobs: () => jobs, prepareDirectSend })

    const res = await panel.send(chatId, '同步给主会话', OWNER, true)
    expect(res.jobId).toBeTruthy()
    expect(prepareDirectSend).toHaveBeenCalledTimes(1)
    expect(started).toHaveLength(1)
    await expect(started[0]!.done).resolves.toMatchObject({ status: 'completed' })

    const wire = wireEntries(logPath)
    expect(wire.find(entry => entry.method === 'session/load')?.meta?.managed_agent_v1?.grant).toBe('secret-3')
    expect(wire.find(entry => entry.method === 'session/prompt')?.meta?.managed_agent_v1?.grant).toBe('secret-3')
    expect(readFileSync(registryPath, 'utf8')).not.toContain('secret-')
  }, 20_000)

  it('non agent_chat chats do not fetch or carry managed metadata', async () => {
    const dir = makeTempDir('panel-plain-')
    const registryPath = join(dir, 'registry.json')
    const pool = makePool(MOCK_SERVER, { MOCK_TEXT: '普通回复' }, registryPath)
    const chat = await pool.start(makeTempDir('panel-plain-cwd-'), undefined, { label: '普通会话', ownerSessionId: OWNER })
    const send = vi.fn(async () => { throw new Error('fetch must not be called for ordinary chats') })
    const registered = vi.fn(() => 'default')
    const prepareDirectSend = vi.fn((owner: string, info: { label?: string }) => prepareAgentChatDirectSend(owner, info, {
      catalogEnabled: true,
      env: { DSH_EXECUTION_BASE_URL: 'http://ad.local' },
      send: send as unknown as typeof fetch,
      registerConnectionBackend: registered,
    }))
    const panel = makeService(pool, { prepareDirectSend })

    await expect(panel.send(chat.chatId, '你好', OWNER)).resolves.toEqual({ direct: true })
    await waitFor(() => pool.turnEntries(chat.chatId).some(entry => entry.kind === 'turn' && entry.message === '你好'))
    expect(pool.turnEntries(chat.chatId).at(-1)).toMatchObject({ kind: 'turn', stopReason: 'completed' })
    expect(prepareDirectSend).toHaveBeenCalledTimes(1)
    expect(send).not.toHaveBeenCalled()
    expect(registered).not.toHaveBeenCalled()
  }, 20_000)

  it('prepareDirectSend failure returns a clear RemoteError without leaking credentials', async () => {
    const dir = makeTempDir('panel-managed-fail-')
    const registryPath = join(dir, 'registry.json')
    const pool = makePool(MOCK_SERVER, { MOCK_TEXT: '不应发送' }, registryPath)
    const chat = await pool.start(makeTempDir('panel-fail-cwd-'), undefined, { label: 'agent_chat:writer', ownerSessionId: OWNER })
    const secretError = new Error('gateway rejected request: grant=super-secret-grant-token-123 authorization=Bearer abcdefghijklmnop')
    const { jobs, started } = makeJobsRegistry()
    const panel = makeService(pool, { jobs: () => jobs, prepareDirectSend: async () => { throw secretError } })

    for (const send of [
      () => panel.send(chat.chatId, '静默追问', OWNER),
      () => panel.send(chat.chatId, '同步追问', OWNER, true),
    ]) {
      try {
        await send()
        throw new Error('expected RemoteError')
      } catch (error: unknown) {
        expect(error).toBeInstanceOf(RemoteError)
        const remote = error as RemoteError
        expect(remote.code).toBe('gateway/bad-request')
        expect(remote.message).not.toContain('super-secret-grant-token-123')
        expect(remote.message).not.toContain('abcdefghijklmnop')
        expect(remote.message).not.toContain('grant=')
      }
    }
    expect(pool.turnEntries(chat.chatId)).toHaveLength(0)
    expect(pool.chatInfo(chat.chatId)?.inFlight).toBeUndefined()
    expect(started).toHaveLength(0)
  })
})

describe('prepareAgentChatDirectSend', () => {
  it('returns undefined without fetching when catalog is disabled or the chat label is not agent_chat:', async () => {
    const send = vi.fn(async () => { throw new Error('must not fetch') })
    const registered = vi.fn(() => 'default')
    await expect(prepareAgentChatDirectSend(OWNER, { label: 'agent_chat:writer' }, {
      catalogEnabled: false, env: {}, send: send as unknown as typeof fetch, registerConnectionBackend: registered,
    })).resolves.toBeUndefined()
    await expect(prepareAgentChatDirectSend(OWNER, { label: '普通会话' }, {
      catalogEnabled: true, env: {}, send: send as unknown as typeof fetch, registerConnectionBackend: registered,
    })).resolves.toBeUndefined()
    await expect(prepareAgentChatDirectSend(OWNER, {}, {
      catalogEnabled: true, env: {}, send: send as unknown as typeof fetch, registerConnectionBackend: registered,
    })).resolves.toBeUndefined()
    expect(send).not.toHaveBeenCalled()
    expect(registered).not.toHaveBeenCalled()
  })

  it('refreshes builtin_acp registrations and returns transient tool_binding metadata', async () => {
    const toolBinding = {
      runtime_kind: 'builtin_acp', agent_id: 'intel-analyst', role: 'intel_analyst', job_id: '',
      purpose: 'chat', run_id: 'chat:' + OWNER, call_id: '', grant: 'builtin-secret-1',
    }
    const send = (async () => new Response(JSON.stringify({
      code: 0,
      data: {
        agent_id: 'intel-analyst', role: 'intel_analyst', runtime_kind: 'builtin_acp', supported_modes: ['chat'],
        connection: { kind: 'builtin_acp', backend: 'intel', endpoint_url: 'ws://acp-intel:9000/acp', protocol: 'acp', tool_binding: toolBinding },
      },
    }))) as typeof fetch
    const registered: AgentConnection[] = []
    await expect(prepareAgentChatDirectSend(OWNER, { label: 'agent_chat:intel-analyst' }, {
      catalogEnabled: true, env: { DSH_EXECUTION_BASE_URL: 'http://ad.local' }, send,
      registerConnectionBackend: connection => { registered.push(connection); return 'ad_intel_analyst' },
    })).resolves.toEqual({
      turnMeta: { tool_binding: toolBinding },
      requestMeta: {
        sessionNew: { tool_binding: toolBinding },
        sessionLoad: { tool_binding: toolBinding },
      },
    })
    expect(registered).toHaveLength(1)
    expect(registered[0]?.connection.endpoint_url).toBe('ws://acp-intel:9000/acp')
  })

  it('rejects mismatched or incomplete managed bindings before registering the backend', async () => {
    const cases: Record<string, unknown>[] = [
      { ...chatBinding('secret-x'), purpose: 'delegate' },
      { ...chatBinding('secret-x'), agent_id: 'someone-else' },
      { ...chatBinding('secret-x'), run_id: 'chat:other-session' },
      { ...chatBinding('secret-x'), grant: '' },
      { ...chatBinding('secret-x'), agent_version: 0 },
      { ...chatBinding('secret-x'), definition_hash: '' },
    ]
    for (const binding of cases) {
      const { send } = connectionFetch(binding)
      const registered = vi.fn(() => 'default')
      await expect(prepareAgentChatDirectSend(OWNER, { label: 'agent_chat:writer' }, {
        catalogEnabled: true, env: { DSH_EXECUTION_BASE_URL: 'http://ad.local' }, send, registerConnectionBackend: registered,
      })).rejects.toThrow('托管专家聊天授权不完整或会话不匹配')
      expect(registered).not.toHaveBeenCalled()
    }
  })

  it('rejects unsupported connection kinds', async () => {
    const send = (async () => new Response(JSON.stringify({
      code: 0,
      data: {
        agent_id: 'writer', role: 'writer', runtime_kind: 'remote', supported_modes: ['chat'],
        connection: { kind: 'http_remote', endpoint_url: 'http://example.invalid/acp' },
      },
    }))) as typeof fetch
    const registered = vi.fn(() => 'default')
    await expect(prepareAgentChatDirectSend(OWNER, { label: 'agent_chat:writer' }, {
      catalogEnabled: true, env: { DSH_EXECUTION_BASE_URL: 'http://ad.local' }, send, registerConnectionBackend: registered,
    })).rejects.toThrow('该专家当前不支持 ACP 直连对话')
    expect(registered).not.toHaveBeenCalled()
  })
})
