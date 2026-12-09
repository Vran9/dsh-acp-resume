/**
 * Side-panel Remote service tests (D15, PANEL-DESIGN §3.6.1). The service
 * class is instantiated directly under cordis and its methods are called the
 * way the Gateway's source mode would (no real Gateway): over a REAL pool and
 * mock-server subprocesses, as in pool.spec. Covers the method-to-pool
 * mapping (list state with title/turnCount, close keeps the record, purge
 * drops it), the detail reads `turns` and `turn` (D18: previews with
 * more-flags, the limit, full text, events, unknown chat/turn, bad arguments), unknown and malformed chatIds, the Remote markers the Gateway
 * discovers, and the `apply` wiring lifetime. Keyless; no model.
 *
 * @module dsh-acp-resume/tests/panel.spec
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import { remoteMethods } from '@deepseek-ai/dsh-typert-protocol'
import { SessionStore } from '@deepseek-ai/dsh-session'
import SubagentRuntime from '@deepseek-ai/dsh-subagent'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import type { BackendStatusService, BackendStatusSnapshot } from '../src/backend-status.ts'
import * as acp from '../src/index.ts'
import { WorkflowLog } from '../src/workflow-log.ts'
import { BackendReadinessService } from '../src/backend-readiness.ts'
import { AcpResumeInfoService, AcpResumePanelService, PANEL_SERVICE_KEY } from '../src/panel.ts'
import { AcpSessionPool, type BackendSpec } from '../src/pool.ts'
import { nodeSpawn } from './helpers/node-spawn.ts'
import { dispatcherHost } from './helpers/dispatcher-host.ts'
import { mountWorkingDirectoryFixture } from './helpers/working-directory-fixture.ts'

const mockServer = fileURLToPath(new URL('./mock-acp-server.ts', import.meta.url))

const dirs: string[] = []
const pools: AcpSessionPool[] = []
const cleanups: (() => unknown)[] = []

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  await Promise.allSettled(pools.splice(0).map(p => p.disposeAll()))
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function makePool(env: Record<string, string> = {}, backends?: ReadonlyMap<string, BackendSpec>): { pool: AcpSessionPool; registryPath: string } {
  const registryPath = join(tempDir('acp-resume-panel-'), 'registry.json')
  const pool = new AcpSessionPool({
    specBase: {
      command: process.execPath,
      args: [mockServer],
      permission: 'reject',
      env,
      disposeEofGraceMs: 500,
      disposeGraceMs: 500,
      spawn: nodeSpawn,
    },
    registryPath,
    idleTimeoutMs: 600_000,
    ...(backends === undefined ? {} : { backends }),
  })
  pools.push(pool)
  return { pool, registryPath }
}

/** Mount the service under a bare cordis root and return it as the Gateway would resolve it. */
async function mountPanel(
  pool: AcpSessionPool,
  backendStatus?: BackendStatusService,
  workspaceDirFor?: (sessionId: string) => Promise<string | undefined> | string | undefined,
  rolesEnabled?: () => boolean,
): Promise<{ ctx: Context; panel: AcpResumePanelService }> {
  const ctx = new Context()
  const fiber = await ctx.plugin({
    name: 'panel-under-test',
    apply: (c: Context) => { new AcpResumePanelService(c, pool, undefined, backendStatus, workspaceDirFor, rolesEnabled) },
  })
  cleanups.push(() => fiber.dispose())
  return { ctx, panel: ctx.get(PANEL_SERVICE_KEY) as unknown as AcpResumePanelService }
}

function registryChatIds(registryPath: string): string[] {
  const file = JSON.parse(readFileSync(registryPath, 'utf8')) as { sessions: { chatId: string }[] }
  return file.sessions.map(s => s.chatId)
}

/** The rejection's Remote code (Gateway discrimination is by `code`, never instanceof). */
async function rejectionCode(promise: Promise<unknown>): Promise<string | undefined> {
  const error = await promise.then(() => undefined, (e: unknown) => e)
  expect(error).toBeInstanceOf(Error)
  return (error as { code?: string }).code
}

describe('AcpResumePanelService', () => {
  it('registers under acpResume with the Remote markers the Gateway discovers', async () => {
    const { pool } = makePool()
    const { panel } = await mountPanel(pool)
    expect(panel.typertRemote.namespace).toBe('acpResume')
    expect(remoteMethods(panel).map(m => m.exportName ?? m.method).sort()).toEqual([
      'backends', 'cancelWorkflow', 'chatOptions', 'checkBackends', 'close', 'deliveries', 'list',
      'presetStatus', 'purge', 'restoreDispatcher', 'resumeWorkflow', 'retryDelivery', 'send', 'setChatEffort', 'setChatModel',
      'setTeam', 'sinks', 'start', 'steer', 'teamConfig', 'teamRoles', 'teamState', 'testSink', 'turn', 'turns', 'usage', 'watch',
      'watchEvents', 'workflowOutput', 'workflowRun', 'workflows',
    ])
  })

  it('reads readiness with no chats and calls the probe only for the explicit check', async () => {
    const { pool } = makePool()
    const untouched: BackendStatusSnapshot = {
      checking: false, dispatchEnabled: false,
      backends: [{ id: 'codex', label: 'Codex', configured: true, compatibility: 'unknown', readiness: 'unverified' }],
    }
    const checked: BackendStatusSnapshot = {
      checking: false, dispatchEnabled: true, defaultBackend: 'codex',
      backends: [{ id: 'codex', label: 'Codex', configured: true, version: '0.170.0', compatibility: 'supported', readiness: 'ready' }],
    }
    let current = untouched
    const snapshot = vi.fn(() => current)
    const check = vi.fn(async () => { current = checked; return checked })
    const { panel } = await mountPanel(pool, { snapshot, check })
    expect(panel.list()).toEqual([])
    expect(panel.backends()).toBe(untouched)
    expect(panel.backends()).toBe(untouched)
    expect(snapshot).toHaveBeenCalledTimes(2)
    expect(check).not.toHaveBeenCalled()
    await expect(panel.checkBackends()).resolves.toBe(checked)
    expect(check).toHaveBeenCalledTimes(1)
    expect(panel.backends()).toBe(checked)
    expect(panel.list()).toEqual([])
  })

  it('returns a disabled empty readiness snapshot without the optional service', async () => {
    const { pool } = makePool()
    const { panel } = await mountPanel(pool)
    const empty = { backends: [], checking: false, dispatchEnabled: false }
    expect(panel.backends()).toEqual(empty)
    await expect(panel.checkBackends()).resolves.toEqual(empty)
  })

  it('projects only live ACP reports, including changes in model, missing effort and release', async () => {
    const select = (id: string, currentValue: string, name: string) => ({ id, name: id, type: 'select', currentValue,
      options: [{ value: currentValue, name }] })
    const neon = select('model', 'gemini-4-neon', 'Gemini 4 Neon')
    const { pool, registryPath } = makePool({
      MOCK_CONFIG_OPTIONS: JSON.stringify([neon, select('thought_level', 'high', 'High')]),
      MOCK_UPDATED_OPTIONS: JSON.stringify([select('model', 'other', 'Another model')]),
      MOCK_SESSION_STORE: join(tempDir('d41-sessions-'), 'store.json'),
    })
    const snapshot: BackendStatusSnapshot = { checking: false, dispatchEnabled: true, backends: [
      { id: 'default', label: 'agy', configured: true, compatibility: 'supported', readiness: 'ready',
        configuredModel: 'gemini-4-neon', configuredEffort: 'high' },
    ] }
    const { panel } = await mountPanel(pool, { snapshot: () => snapshot, check: async () => snapshot })
    expect(panel.backends().backends[0]?.report).toBeUndefined()
    const first = await pool.start(process.cwd())
    const initial = { source: 'session', model: 'gemini-4-neon', modelName: 'Gemini 4 Neon', effort: 'high',
      chatId: first.chatId, at: expect.any(Number) }
    expect(panel.backends().backends[0]?.report).toEqual(initial)
    const second = await pool.start(process.cwd())
    expect((await panel.checkBackends()).backends[0]?.report).toEqual({ ...initial, chatId: second.chatId })
    await pool.send(first.chatId, 'report a new model')
    expect(panel.backends().backends[0]?.report).toEqual({ source: 'session', model: 'other', modelName: 'Another model',
      chatId: first.chatId, at: expect.any(Number) })
    await pool.close(first.chatId)
    expect(panel.backends().backends[0]?.report?.model).toBe('gemini-4-neon')
    await pool.close(second.chatId)
    expect(panel.backends().backends[0]?.report).toBeUndefined()
    expect(readFileSync(registryPath, 'utf8')).not.toContain('gemini-4-neon')
    expect(snapshot.backends[0]?.report).toBeUndefined()
  })

  it('reads legacy model state from session/load without falling back to plugin configuration', async () => {
    const { pool } = makePool({ MOCK_SESSION_STORE: join(tempDir('d41-resume-'), 'store.json'),
      MOCK_LOAD_MODELS: JSON.stringify({ currentModelId: 'resumed', availableModels: [{ modelId: 'resumed', name: 'Resumed model' }] }) })
    const snapshot: BackendStatusSnapshot = { checking: false, dispatchEnabled: true, backends: [{
      id: 'default', label: 'Kiro', configured: true, compatibility: 'supported', readiness: 'ready', configuredEffort: 'high',
    }] }
    const { panel } = await mountPanel(pool, { snapshot: () => snapshot, check: async () => snapshot })
    const { chatId } = await pool.start(process.cwd())
    expect(panel.backends().backends[0]?.report).toBeUndefined()
    await pool.close(chatId)
    await pool.send(chatId, 'resume')
    expect(panel.backends().backends[0]?.report).toEqual({ source: 'session', chatId, at: expect.any(Number),
      model: 'resumed', modelName: 'Resumed model' })
  })

  it('list reflects started chats, then title and turnCount after a completed turn', async () => {
    const { pool } = makePool({ MOCK_REMEMBER: '1' })
    const { panel } = await mountPanel(pool)
    expect(panel.list()).toEqual([])
    const chat = await pool.start(process.cwd(), undefined, { label: '审阅' })
    const [fresh] = panel.list()
    expect(fresh).toMatchObject({ chatId: chat.chatId, remoteSessionId: chat.remoteSessionId, label: '审阅', active: true })
    expect(fresh).not.toHaveProperty('title')
    expect(fresh).not.toHaveProperty('turnCount')
    await pool.send(chat.chatId, '记住暗号P')
    await pool.send(chat.chatId, '暗号是什么')
    expect(panel.list()).toEqual(pool.listChats())
    expect(panel.list()[0]).toMatchObject({ title: '记住暗号P', turnCount: 2, active: true })
  })

  it('list rows carry backend and backendCount', async () => {
    const review: BackendSpec = {
      name: 'review', description: 'review',
      specBase: { command: process.execPath, args: [mockServer], permission: 'reject', env: {}, disposeEofGraceMs: 500, disposeGraceMs: 500, spawn: nodeSpawn },
    }
    const { pool } = makePool({}, new Map([['review', review]]))
    const { panel } = await mountPanel(pool)
    const chat = await pool.start(process.cwd(), undefined, { backend: 'review' })
    expect(panel.list()).toEqual([expect.objectContaining({ chatId: chat.chatId, backend: 'review', backendCount: 2 })])
  })

  it('list keeps the passable name default and shows the command basename as backendDisplay', async () => {
    const { pool, registryPath } = makePool()
    const { panel } = await mountPanel(pool)
    const chat = await pool.start(process.cwd())
    expect(panel.list()).toEqual([expect.objectContaining({ chatId: chat.chatId, backend: 'default', backendDisplay: basename(process.execPath) })])
    expect(readFileSync(registryPath, 'utf8')).toContain('"default"')
  })

  it('list keeps the user-chosen name for a named backend', async () => {
    const review: BackendSpec = {
      name: 'review', description: 'review',
      specBase: { command: process.execPath, args: [mockServer], permission: 'reject', env: {}, disposeEofGraceMs: 500, disposeGraceMs: 500, spawn: nodeSpawn },
    }
    const { pool } = makePool({}, new Map([['review', review]]))
    const { panel } = await mountPanel(pool)
    await pool.start(process.cwd(), undefined, { backend: 'review' })
    await pool.start(process.cwd())
    expect(panel.list().map(r => r.backend).sort()).toEqual(['default', 'review'])
    expect(panel.list().map(r => r.backendDisplay).sort()).toEqual([basename(process.execPath), 'review'].sort())
  })

  it('projects a running prompt in list and as the first synthetic turns entry', async () => {
    const dir = tempDir('acp-resume-panel-running-')
    const hold = join(dir, 'hold')
    writeFileSync(hold, 'held')
    const { pool } = makePool({ MOCK_PROMPT_HOLD: hold })
    const { panel } = await mountPanel(pool)
    const chat = await pool.start(process.cwd())
    const pending = pool.send(chat.chatId, '进行中消息')
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(panel.list()[0]?.inFlight).toMatchObject({ chatId: chat.chatId, message: '进行中消息', startedAt: expect.any(Number) })
    const turns = panel.turns(chat.chatId, 50)
    expect(turns.entries[0]).toMatchObject({ kind: 'running', message: '进行中消息', startedAt: expect.any(Number) })
    expect(turns.total).toBe(0)
    rmSync(hold)
    await pending
    expect(panel.turns(chat.chatId, 50).entries[0]).toMatchObject({ kind: 'turn', message: '进行中消息' })
  })

  it('rejects every owner-aware operation for another viewing session before touching the chat', async () => {
    const { pool } = makePool()
    const { panel } = await mountPanel(pool)
    const { chatId } = await pool.start(process.cwd(), undefined, { ownerSessionId: 'A' })
    const error = `chat ${chatId} belongs to another DSH session`
    expect(() => panel.chatOptions(chatId, 'B')).toThrow(error)
    for (const call of [() => panel.close(chatId, 'B'), () => panel.purge(chatId, 'B'),
      () => panel.setChatModel(chatId, 'model', 'B'), () => panel.setChatEffort(chatId, 'high', 'B')]) {
      await expect(call()).rejects.toMatchObject({ code: 'gateway/bad-request', message: error })
    }
    expect(panel.chatOptions(chatId, 'A')).toMatchObject({ supported: true })
    await expect(panel.setChatModel(chatId, 'missing', 'A')).rejects.toMatchObject({
      code: 'gateway/bad-request', message: 'backend does not offer model "missing" for this chat',
    })
    expect(pool.chatInfo(chatId)?.active).toBe(true)
  })

  it('streams an existing in-flight chat to a DSH session other than its owner', async () => {
    const dir = tempDir('acp-panel-cross-session-')
    const gate = join(dir, 'next')
    const { pool } = makePool({ MOCK_TEXT: 'worker output', MOCK_NEXT_CHUNK_GATE: gate })
    const { panel } = await mountPanel(pool)
    const { chatId } = await pool.start(dir, undefined, { ownerSessionId: 'owner-A' })
    const firstChunk = Promise.withResolvers<void>()
    const pending = pool.send(chatId, 'work', undefined, { onText: () => firstChunk.resolve() })
    const controller = new AbortController()
    try {
      await firstChunk.promise
      const stream = panel.watch(chatId, 'viewer-B', controller.signal)[Symbol.asyncIterator]()
      expect((await stream.next()).value).toMatchObject({ kind: 'snapshot', text: 'worker output' })
      writeFileSync(gate, '')
      expect((await stream.next()).value).toMatchObject({ kind: 'snapshot', text: 'worker output + next' })
      writeFileSync(gate + '.finish', '')
      expect((await stream.next()).value).toMatchObject({ kind: 'settled' })
      expect((await stream.next()).done).toBe(true)
    } finally {
      controller.abort()
      writeFileSync(gate, '')
      writeFileSync(gate + '.finish', '')
      await pending
    }
  })

  it('rejects unknown chats and settles immediately for an idle chat', async () => {
    const { pool } = makePool()
    const { panel } = await mountPanel(pool)
    const { chatId } = await pool.start(process.cwd(), undefined, { ownerSessionId: 'owner' })
    const open = (id: string, owner: string) => panel.watch(id, owner, new AbortController().signal)[Symbol.asyncIterator]()
    expect(remoteMethods(panel).find(row => row.method === 'watch')?.mode).toBe('stream')
    await expect(open('missing', 'other').next()).rejects.toMatchObject({ code: 'acp-resume/unknown-chat' })
    const it = open(chatId, 'owner')
    expect(await it.next()).toMatchObject({ value: { kind: 'settled', seq: 0 } })
    expect((await it.next()).done).toBe(true)
  })

  it('rejects close from a legacy panel without sessionId and tells it to update', async () => {
    const { pool } = makePool()
    const { panel } = await mountPanel(pool)
    const { chatId } = await pool.start(process.cwd(), undefined, { ownerSessionId: 'A' })
    await expect(panel.close(chatId)).rejects.toThrow(/sessionId is required; upgrade the ACP Resume plugin/)
    expect(pool.chatInfo(chatId)?.active).toBe(true)
  })

  it('close releases the process and keeps the record; the next send reconnects', async () => {
    const { pool, registryPath } = makePool()
    const { panel } = await mountPanel(pool)
    const chat = await pool.start(process.cwd(), undefined, { ownerSessionId: 'owner' })
    await expect(panel.close(chat.chatId, 'owner')).resolves.toBeNull()
    expect(panel.list()).toHaveLength(1)
    expect(panel.list()[0]).toMatchObject({ chatId: chat.chatId, active: false })
    expect(registryChatIds(registryPath)).toEqual([chat.chatId])
    // Closing an already released chat is a no-op, not an error.
    await expect(panel.close(chat.chatId, 'owner')).resolves.toBeNull()
    const again = await pool.send(chat.chatId, 'p')
    expect(again.stopReason).toBe('completed')
    expect(panel.list()[0]?.active).toBe(true)
  })

  it('purge releases the process and deletes the record; the chat is gone from list', async () => {
    const { pool, registryPath } = makePool()
    const { panel } = await mountPanel(pool)
    const kept = await pool.start(process.cwd(), undefined, { ownerSessionId: 'owner' })
    const dropped = await pool.start(process.cwd(), undefined, { ownerSessionId: 'owner' })
    // Without the third argument the result carries no remote outcome (D54); older callers see exactly this.
    await expect(panel.purge(dropped.chatId, 'owner')).resolves.toEqual({})
    expect(panel.list().map(c => c.chatId)).toEqual([kept.chatId])
    expect(registryChatIds(registryPath)).toEqual([kept.chatId])
    expect(pool.knows(dropped.chatId)).toBe(false)
    await expect(pool.send(dropped.chatId, 'p')).rejects.toThrow(/unknown chat/)
  })

  it('rejects an unknown chatId with acp-resume/unknown-chat and leaves the pool untouched', async () => {
    const { pool, registryPath } = makePool()
    const { panel } = await mountPanel(pool)
    const chat = await pool.start(process.cwd(), undefined, { ownerSessionId: 'owner' })
    expect(await rejectionCode(panel.close('chat-nope'))).toBe('acp-resume/unknown-chat')
    expect(await rejectionCode(panel.purge('chat-nope'))).toBe('acp-resume/unknown-chat')
    // A purged chat is unknown from then on.
    await panel.purge(chat.chatId, 'owner')
    expect(await rejectionCode(panel.purge(chat.chatId, 'owner'))).toBe('acp-resume/unknown-chat')
    expect(await rejectionCode(panel.close(chat.chatId, 'owner'))).toBe('acp-resume/unknown-chat')
    expect(registryChatIds(registryPath)).toEqual([])
  })

  it('rejects a missing or malformed chatId itself (source mode passes a missing field as undefined)', async () => {
    const { pool } = makePool()
    const { panel } = await mountPanel(pool)
    const chat = await pool.start(process.cwd())
    const invoke = panel as unknown as Record<'close' | 'purge', (chatId: unknown) => Promise<null>>
    for (const bad of [undefined, '', 3, null, { chatId: chat.chatId }]) {
      expect(await rejectionCode(invoke.close(bad))).toBe('gateway/bad-request')
      expect(await rejectionCode(invoke.purge(bad))).toBe('gateway/bad-request')
    }
    expect(panel.list()).toHaveLength(1)
    expect(panel.list()[0]?.active).toBe(true)
  })

  it('teamRoles validates sessionId at D44 tier A, isolates workspaces per owner, handles missing/invalid config, and never mutates the registry', async () => {
    const wsWithRoles = tempDir('acp-team-ws-roles-')
    mkdirSync(join(wsWithRoles, '.agents'), { recursive: true })
    writeFileSync(join(wsWithRoles, '.agents', 'acp-team.yml'), [
      'version: 1',
      'roles:',
      '  - name: coder',
      '    summary: Writes code',
      '  - name: reviewer',
      '    summary: Reviews code',
    ].join('\n'))
    const wsWithoutRoles = tempDir('acp-team-ws-empty-')
    const wsInvalid = tempDir('acp-team-ws-invalid-')
    mkdirSync(join(wsInvalid, '.agents'), { recursive: true })
    writeFileSync(join(wsInvalid, '.agents', 'acp-team.yml'), 'version: 99\nroles: not-a-list\n')

    const dirsBySession: Record<string, string> = {
      'owner-A': wsWithRoles,
      'owner-B': wsWithoutRoles,
      'owner-bad': wsInvalid,
    }
    let rolesOn = true
    const { pool, registryPath } = makePool()
    const { panel } = await mountPanel(pool, undefined, id => dirsBySession[id], () => rolesOn)

    // D44 tier A validation on missing/empty/malformed sessionId.
    const invoke = panel as unknown as { teamRoles: (sessionId: unknown) => Promise<readonly string[]> }
    for (const bad of [undefined, '', '   ', 42, null, {}]) {
      expect(await rejectionCode(invoke.teamRoles(bad))).toBe('gateway/bad-request')
    }
    await expect(invoke.teamRoles('')).rejects.toThrow(/sessionId is required; upgrade the ACP Resume plugin/)

    // Owner-scoped resolution: owner-A sees its defined roles; owner-B/invalid/unknown see [].
    expect(await panel.teamRoles('owner-A')).toEqual(['coder', 'reviewer'])
    expect(await panel.teamRoles('owner-B')).toEqual([])
    expect(await panel.teamRoles('owner-bad')).toEqual([])
    expect(await panel.teamRoles('owner-unknown')).toEqual([])
    // Unprovisioned roles never create or touch the registry file.
    expect(existsSync(registryPath)).toBe(false)

    // Even with an existing registry file, reading teamRoles + list leaves the registry byte-for-byte identical.
    await pool.start(wsWithRoles, undefined, { ownerSessionId: 'owner-A' })
    const beforeBytes = readFileSync(registryPath)
    expect(await panel.teamRoles('owner-A')).toEqual(['coder', 'reviewer'])
    expect(panel.list()).toHaveLength(1)
    const afterBytes = readFileSync(registryPath)
    expect(Buffer.compare(beforeBytes, afterBytes)).toBe(0)

    // When roles feature switch is off, teamRoles returns [].
    rolesOn = false
    expect(await panel.teamRoles('owner-A')).toEqual([])
  })
})

/** Source-mode invocation of the detail reads with arbitrary (possibly malformed) arguments. */
type DetailInvoke = Record<'turns' | 'turn', (...args: unknown[]) => unknown>

describe('AcpResumePanelService detail reads (D18)', () => {
  it('turns returns the chat row, the entries oldest first as previews, and the retained total', async () => {
    const { pool } = makePool({ MOCK_REMEMBER: '1' })
    const { panel } = await mountPanel(pool)
    const chat = await pool.start(process.cwd(), undefined, { label: '审阅' })
    expect(panel.turns(chat.chatId, 50)).toEqual({ chat: pool.listChats()[0], entries: [], total: 0 })
    await pool.send(chat.chatId, '记住暗号M')
    await pool.send(chat.chatId, '暗号是什么')
    const answer = panel.turns(chat.chatId, 50)
    expect(answer.total).toBe(2)
    expect(answer.chat).toMatchObject({ chatId: chat.chatId, label: '审阅', turnCount: 2, title: '记住暗号M', active: true })
    expect(answer.entries).toMatchObject([
      { seq: 1, kind: 'turn', message: '记住暗号M', messageMore: false, outputMore: false, stopReason: 'completed', freshSession: false },
      { seq: 2, kind: 'turn', message: '暗号是什么', output: 'remember:记住暗号M' },
    ])
    expect(answer.entries[0]).not.toHaveProperty('diagnostic')
  })

  it('turns defaults to 50 entries and honors limit by returning the newest ones', async () => {
    const { pool } = makePool()
    const { panel } = await mountPanel(pool)
    const chat = await pool.start(process.cwd())
    for (let i = 1; i <= 3; i += 1) await pool.send(chat.chatId, `m${i}`)
    const invoke = panel as unknown as DetailInvoke
    expect((invoke.turns(chat.chatId, undefined) as { entries: unknown[] }).entries).toHaveLength(3)
    const newest = panel.turns(chat.chatId, 2)
    expect(newest.entries.map(e => e.seq)).toEqual([2, 3])
    expect(newest.total).toBe(3)
  })

  it('cuts previews to 320 characters, reports full outputLines, and turn returns it whole', async () => {
    const longOutput = Array.from({ length: 10 }, (_, i) => `第${i + 1}行${'长'.repeat(40)}`).join('\n')
    const longMessage = `问${'题'.repeat(399)}`
    const { pool } = makePool({ MOCK_TEXT: longOutput })
    const { panel } = await mountPanel(pool)
    const chat = await pool.start(process.cwd())
    await pool.send(chat.chatId, longMessage)
    const [entry] = panel.turns(chat.chatId, 50).entries
    expect(entry).toMatchObject({ messageMore: true, outputMore: true, outputLines: 10 })
    expect(Array.from((entry as { message: string }).message)).toHaveLength(320)
    expect(Array.from((entry as { output: string }).output)).toHaveLength(320)
    expect(panel.turn(chat.chatId, 1)).toMatchObject({ seq: 1, kind: 'turn', message: longMessage, output: longOutput })
  })

  it('flags a text-only turn that carries usage with hasMeta, so the detail page fetches it (D58 review #6)', async () => {
    const { pool } = makePool({ MOCK_TEXT: '纯文本', MOCK_RAW_SESSION_UPDATE: JSON.stringify([{ sessionUpdate: 'usage_update', used: 12, size: 100 }]) })
    const { panel } = await mountPanel(pool)
    const chat = await pool.start(process.cwd())
    await pool.send(chat.chatId, 'q')
    const [entry] = panel.turns(chat.chatId, 50).entries
    expect(entry).toMatchObject({ kind: 'turn', output: '纯文本', hasMeta: true })
    expect(entry).not.toHaveProperty('blockCount')
    expect(panel.turn(chat.chatId, 1)).toMatchObject({ usage: { used: 12, size: 100 } })
    // A turn with neither blocks nor meta carries no flag.
    const plain = makePool({ MOCK_TEXT: '只有文字' })
    const mounted = await mountPanel(plain.pool)
    const other = await plain.pool.start(process.cwd())
    await plain.pool.send(other.chatId, 'q')
    expect(mounted.panel.turns(other.chatId, 50).entries[0]).not.toHaveProperty('hasMeta')
  })

  it('cuts an agent-reported session title to 40 characters in list() and turns(), like the first-turn title (D58 review #16)', async () => {
    const long = `会话标题${'长'.repeat(60)}`
    const { pool } = makePool({ MOCK_TEXT: '答', MOCK_RAW_SESSION_UPDATE: JSON.stringify([{ sessionUpdate: 'session_info_update', title: long }]) })
    const { panel } = await mountPanel(pool)
    const chat = await pool.start(process.cwd())
    await pool.send(chat.chatId, 'q')
    const expected = Array.from(long).slice(0, 40).join('')
    expect(pool.chatInfo(chat.chatId)?.title).toBe(long)
    expect(panel.list().find(row => row.chatId === chat.chatId)?.title).toBe(expected)
    expect(panel.turns(chat.chatId, 50).chat.title).toBe(expected)
  })

  it('counts a turn\'s structured blocks in turns() and returns the blocks only with turn() (D58)', async () => {
    const updates = [
      { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '先想' } },
      { sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Read', kind: 'read', status: 'completed' },
    ]
    const { pool } = makePool({ MOCK_TEXT: '答', MOCK_RAW_SESSION_UPDATE: JSON.stringify(updates) })
    const { panel } = await mountPanel(pool)
    const chat = await pool.start(process.cwd())
    await pool.send(chat.chatId, 'q')
    const [entry] = panel.turns(chat.chatId, 50).entries
    expect(entry).toMatchObject({ kind: 'turn', output: '答', blockCount: 3 })
    expect(entry).not.toHaveProperty('blocks')
    expect((panel.turn(chat.chatId, 1) as { blocks?: { kind: string }[] }).blocks?.map(block => block.kind)).toEqual(['thought', 'tool', 'text'])
    // A text-only turn stores no blocks, so its summary carries no count.
    const plain = makePool({ MOCK_TEXT: '纯文本' })
    const mounted = await mountPanel(plain.pool)
    const other = await plain.pool.start(process.cwd())
    await plain.pool.send(other.chatId, 'q')
    expect(mounted.panel.turns(other.chatId, 50).entries[0]).not.toHaveProperty('blockCount')
  })

  it('carries a failed turn with its diagnostic', async () => {
    const { pool } = makePool({ MOCK_CRASH_PROMPTS: '1' })
    const { panel } = await mountPanel(pool)
    const chat = await pool.start(process.cwd())
    await pool.send(chat.chatId, 'crash')
    const [failed] = panel.turns(chat.chatId, 50).entries
    expect(failed).toMatchObject({ kind: 'turn', stopReason: 'error' })
    expect((failed as { diagnostic?: string }).diagnostic).toMatch(/process-exit/)
  })

  it('shows a reconnect event as an event entry', async () => {
    const dir = tempDir('acp-resume-panel-event-')
    const registryPath = join(dir, 'registry.json')
    writeFileSync(registryPath, JSON.stringify({
      version: 1,
      sessions: [{ chatId: 'chat-other', remoteSessionId: 'remote-x', cwd: process.cwd(), command: '/opt/other-agent', args: ['acp'], lastActive: 1 }],
    }))
    const pool = new AcpSessionPool({
      specBase: { command: process.execPath, args: [mockServer], permission: 'reject', env: {}, disposeEofGraceMs: 500, disposeGraceMs: 500, spawn: nodeSpawn },
      registryPath, idleTimeoutMs: 600_000,
    })
    pools.push(pool)
    const { panel } = await mountPanel(pool)
    await pool.send('chat-other', 'hello').catch(() => undefined)
    const [event] = panel.turns('chat-other', 50).entries
    expect(event).toMatchObject({ seq: 1, kind: 'event', event: 'reconnect-failed', message: 'hello' })
    expect(panel.turn('chat-other', 1)).toMatchObject({ kind: 'event', event: 'reconnect-failed' })
  })

  it('rejects an unknown chat with acp-resume/unknown-chat, also after a purge removed the log', async () => {
    const { pool } = makePool()
    const { panel } = await mountPanel(pool)
    const invoke = panel as unknown as DetailInvoke
    expect(await rejectionCode(Promise.resolve().then(() => invoke.turns('chat-nope', 5)))).toBe('acp-resume/unknown-chat')
    expect(await rejectionCode(Promise.resolve().then(() => invoke.turn('chat-nope', 1)))).toBe('acp-resume/unknown-chat')
    const chat = await pool.start(process.cwd(), undefined, { ownerSessionId: 'owner' })
    await pool.send(chat.chatId, 'x')
    await panel.purge(chat.chatId, 'owner')
    expect(await rejectionCode(Promise.resolve().then(() => invoke.turns(chat.chatId, 5)))).toBe('acp-resume/unknown-chat')
    expect(await rejectionCode(Promise.resolve().then(() => invoke.turn(chat.chatId, 1)))).toBe('acp-resume/unknown-chat')
  })

  it('rejects an entry the log does not hold with acp-resume/unknown-turn', async () => {
    const { pool } = makePool()
    const { panel } = await mountPanel(pool)
    const chat = await pool.start(process.cwd())
    await pool.send(chat.chatId, 'x')
    const invoke = panel as unknown as DetailInvoke
    for (const seq of [2, 0, -1, 999]) {
      expect(await rejectionCode(Promise.resolve().then(() => invoke.turn(chat.chatId, seq)))).toBe('acp-resume/unknown-turn')
    }
  })

  it('validates its own arguments (source mode passes missing fields as undefined)', async () => {
    const { pool } = makePool()
    const { panel } = await mountPanel(pool)
    const chat = await pool.start(process.cwd())
    const invoke = panel as unknown as DetailInvoke
    for (const bad of [undefined, '', 3, null, {}]) {
      expect(await rejectionCode(Promise.resolve().then(() => invoke.turns(bad, 5)))).toBe('gateway/bad-request')
      expect(await rejectionCode(Promise.resolve().then(() => invoke.turn(bad, 1)))).toBe('gateway/bad-request')
    }
    for (const limit of [0, -1, 1.5, '5', null, 201, Number.NaN, Infinity]) {
      expect(await rejectionCode(Promise.resolve().then(() => invoke.turns(chat.chatId, limit)))).toBe('gateway/bad-request')
    }
    for (const seq of [undefined, '1', null, 1.5, Number.NaN]) {
      expect(await rejectionCode(Promise.resolve().then(() => invoke.turn(chat.chatId, seq)))).toBe('gateway/bad-request')
    }
  })
})

/** Stub `tools` service: `register` returns an unregister function. */
class StubTools extends Service {
  constructor(ctx: Context) {
    super(ctx, 'tools')
  }

  register(): () => void {
    return () => {}
  }
}

async function host(): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(SessionProjectionRegistry)
  await mountWorkingDirectoryFixture(ctx)
  await ctx.plugin(SubagentRuntime)
  await ctx.plugin(LocalSubprocessRuntime)
  return ctx
}

async function until(predicate: () => boolean, what: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise(r => setTimeout(r, 10))
  }
}

describe('apply (panel wiring)', () => {
  it('registers the panel service with the tools and withdraws it with the tools service and the plugin', async () => {
    const ctx = await host()
    const registryPath = join(tempDir('acp-resume-panel-apply-'), 'registry.json')
    const fiber = await ctx.plugin(acp, { command: process.execPath, args: [mockServer], registryPath })
    cleanups.push(() => fiber.dispose())
    // No tools service yet: no pool, no panel.
    await new Promise(r => setTimeout(r, 50))
    expect(ctx.get(PANEL_SERVICE_KEY)).toBeUndefined()

    const tools = await ctx.plugin(StubTools)
    await until(() => ctx.get(PANEL_SERVICE_KEY) !== undefined, 'panel registration')
    const panel = ctx.get(PANEL_SERVICE_KEY) as unknown as AcpResumePanelService
    expect(panel.list()).toEqual([])
    await until(() => !panel.backends().checking, 'backend discovery')
    expect(panel.backends()).toMatchObject({
      dispatchEnabled: true,
      defaultBackend: 'default',
      backends: expect.arrayContaining([
        expect.objectContaining({ id: 'default', compatibility: 'custom', readiness: 'unverified', reason: 'custom-unverified' }),
      ]),
    })

    await tools.dispose()
    await until(() => ctx.get(PANEL_SERVICE_KEY) === undefined, 'panel withdrawal with the tools service')
    // A returning tools service brings the panel back over the same pool.
    await ctx.plugin(StubTools)
    await until(() => ctx.get(PANEL_SERVICE_KEY) !== undefined, 'panel re-registration')

    await fiber.dispose()
    expect(ctx.get(PANEL_SERVICE_KEY)).toBeUndefined()
  })

  it('updates only the probe budget through Loader while the same pool finishes an in-flight turn', async () => {
    const { ctx, dir, mainOverride } = await dispatcherHost()
    const hold = join(dir, 'hold')
    writeFileSync(hold, 'held')
    const config = { ...mainOverride.config, command: process.execPath, args: [mockServer], agentEngine: 'none',
      env: { MOCK_PROMPT_HOLD: hold, MOCK_TEXT: 'completed across budget change' } }
    const id = mainOverride.id
    await ctx.loader.root.update([{ id, name: 'dsh-acp-resume', config }])
    await ctx.loader.await()
    const owner = ctx.loader.resolve(id).fiber
    const panel = ctx.get(PANEL_SERVICE_KEY) as unknown as AcpResumePanelService
    await panel.checkBackends()
    const pool = panel['pool']
    const dispose = vi.spyOn(pool, 'disposeAll')
    const chat = await pool.start(dir)
    const pending = pool.send(chat.chatId, 'held')
    try {
      await until(() => !!panel.list()[0]?.inFlight, 'active turn')
      await ctx.loader.update(id, { config: { ...config, probeTimeoutMs: 25 } })
      await ctx.loader.await()
      // Cordis may return a fresh service proxy at each lookup. Compare the owning
      // fiber and the pool behind the current Remote without passing proxies to Vitest.
      expect(ctx.loader.resolve(id).fiber === owner).toBe(true)
      const current = ctx.get(PANEL_SERVICE_KEY) as unknown as AcpResumePanelService
      expect(current['pool'] === pool).toBe(true)
      expect(dispose).not.toHaveBeenCalled()
      const resolver = vi.spyOn(ctx.subprocess, 'resolveExecutable').mockImplementationOnce((_, __, signal) =>
        new Promise((_, reject) => signal!.addEventListener('abort', () => reject(signal!.reason), { once: true })))
      try {
        const checked = await panel.checkBackends()
        expect(checked.backends[0]).toMatchObject({ configured: true, readiness: 'unverified', reason: 'probe-timeout' })
        expect(panel.backends()).toEqual(checked)
      } finally { resolver.mockRestore() }
      expect(panel.list()[0]?.inFlight?.chatId).toBe(chat.chatId)
    } finally {
      rmSync(hold)
      dispose.mockRestore()
      await pending
    }
    expect(await pending).toMatchObject({ remoteSessionId: chat.remoteSessionId, output: 'completed across budget change', freshSession: false })
  })

  it('retains timeout and handshake failure as distinct Remote reasons on read and recheck', async () => {
    const { pool } = makePool()
    const base = { label: 'CLI', configured: true, compatibility: 'supported' } as const
    const data: BackendStatusSnapshot = { checking: false, dispatchEnabled: true, backends: [
      { ...base, id: 'slow', readiness: 'unverified', reason: 'probe-timeout' },
      { ...base, id: 'failed', readiness: 'unavailable', reason: 'handshake-failed' },
    ] }
    const { panel } = await mountPanel(pool, { snapshot: () => data, check: async () => data })
    expect(panel.backends()).toEqual(data)
    expect(await panel.checkBackends()).toEqual(data)
  })

  it('keeps the workflow history DTO readable with workflow execution disabled', async () => {
    const ctx = await host()
    const dir = tempDir('acp-resume-history-')
    const log = new WorkflowLog(join(dir, 'workflows'))
    log.appendRunStart('owner', 'r', 'review', 1)
    log.appendRunEnd('owner', 'r', 2, 'completed', [])
    await ctx.plugin(StubTools)
    const fiber = await ctx.plugin(acp, {
      command: 'fixture-acp', discoverBackends: false, registryPath: join(dir, 'registry.json'), workflow: false,
    })
    cleanups.push(() => fiber.dispose())
    const info = ctx.get('acpResumeInfo') as unknown as AcpResumeInfoService
    expect(info.features()).toEqual({ chatToolsEnabled: true, rolesEnabled: true, workflowEnabled: false, startToolName: 'acp_chat_start' })
    const panel = ctx.get(PANEL_SERVICE_KEY) as unknown as AcpResumePanelService
    expect(panel.workflows('owner')).toEqual({
      running: [], recent: [{ runId: 'r', template: 'review', startedAt: 1, endedAt: 2, status: 'completed', steps: [] }],
    })
    expect(panel.workflows('another-owner')).toEqual({ running: [], recent: [] })
  })

  it('keeps one-shot and the configuration Remote without starting panel services or detection when disabled', async () => {
    const ctx = await host()
    const check = vi.spyOn(BackendReadinessService.prototype, 'check')
    const registryPath = join(tempDir('acp-resume-panel-apply-'), 'registry.json')
    const fiber = await ctx.plugin(acp, {
      command: process.execPath, args: [mockServer], registryPath, enableChatTools: false, toolPrefix: 'worker_',
    })
    cleanups.push(() => fiber.dispose())
    const info = ctx.get('acpResumeInfo') as unknown as AcpResumeInfoService
    expect(info.typertRemote.namespace).toBe('acpResumeInfo')
    expect(remoteMethods(info).map(m => m.exportName ?? m.method)).toEqual(['features'])
    expect(info.features()).toEqual({ chatToolsEnabled: false, rolesEnabled: true, workflowEnabled: false, startToolName: 'worker_start' })
    expect(ctx.subagents.getProvider('acp-resume')).toBeDefined()
    await ctx.plugin(StubTools)
    expect(ctx.get(PANEL_SERVICE_KEY)).toBeUndefined()
    expect(check).not.toHaveBeenCalled()
    expect(existsSync(registryPath)).toBe(false)
    await fiber.dispose()
    expect(ctx.get('acpResumeInfo')).toBeUndefined()
    check.mockRestore()
  })

  it('wires teamRoles through ctx.sessions + workingDirectory and reflects rolesEnabled on features', async () => {
    const ctx = await host()
    await ctx.plugin(SessionStore)
    await ctx.plugin(StubTools)
    const wsA = tempDir('acp-apply-ws-a-')
    mkdirSync(join(wsA, '.agents'), { recursive: true })
    writeFileSync(join(wsA, '.agents', 'acp-team.yml'), 'version: 1\nroles:\n  - name: architect\n  - name: tester\n')
    const wsB = tempDir('acp-apply-ws-b-')
    const sessionA = ctx.sessions.create('session-a', { meta: { cwd: wsA } })
    const sessionB = ctx.sessions.create('session-b', { meta: { cwd: wsB } })
    const registryPath = join(tempDir('acp-apply-team-roles-'), 'registry.json')
    const fiber = await ctx.plugin(acp, {
      command: 'fixture-acp', discoverBackends: false, registryPath, roles: true,
    })
    cleanups.push(() => fiber.dispose())
    const panel = ctx.get(PANEL_SERVICE_KEY) as unknown as AcpResumePanelService
    expect(await panel.teamRoles(sessionA.id)).toEqual(['architect', 'tester'])
    expect(await panel.teamRoles(sessionB.id)).toEqual([])
    expect(await panel.teamRoles('session-missing')).toEqual([])
    expect(existsSync(registryPath)).toBe(false)

    // With roles: false, features exposes rolesEnabled: false and teamRoles returns [].
    await fiber.dispose()
    const disabledFiber = await ctx.plugin(acp, {
      command: 'fixture-acp', discoverBackends: false, registryPath, roles: false,
    })
    cleanups.push(() => disabledFiber.dispose())
    const info = ctx.get('acpResumeInfo') as unknown as AcpResumeInfoService
    expect(info.features().rolesEnabled).toBe(false)
    const disabledPanel = ctx.get(PANEL_SERVICE_KEY) as unknown as AcpResumePanelService
    expect(await disabledPanel.teamRoles(sessionA.id)).toEqual([])
  })

  it('teamState and setTeam enforce D44 sessionId checks, report per-team counts/errors, switch active team, and enforce ruling 1 (D57)', async () => {
    const wsMulti = tempDir('acp-panel-multi-')
    mkdirSync(join(wsMulti, '.agents', 'acp-teams'), { recursive: true })
    writeFileSync(join(wsMulti, '.agents', 'acp-team.yml'), 'name: 主队\nroles:\n  - name: reviewer\n  - name: scout\n')
    writeFileSync(join(wsMulti, '.agents', 'acp-teams', 'perf.yml'), 'name: 性能专项\nroles:\n  - name: reviewer\n  - name: bench\n')
    writeFileSync(join(wsMulti, '.agents', 'acp-teams', 'broken.yml'), 'roles: [unclosed')

    const wsNoDefault = tempDir('acp-panel-nodef-')
    mkdirSync(join(wsNoDefault, '.agents', 'acp-teams'), { recursive: true })
    writeFileSync(join(wsNoDefault, '.agents', 'acp-teams', 'alpha.yml'), 'roles:\n  - name: a1\n')
    writeFileSync(join(wsNoDefault, '.agents', 'acp-teams', 'beta.yml'), 'roles:\n  - name: b1\n')

    const hold = join(wsMulti, 'hold')
    const { pool } = makePool({ MOCK_PROMPT_HOLD: hold })
    const dirs: Record<string, string> = { 'owner-A': wsMulti, 'owner-B': wsNoDefault }
    let rolesOn = true
    const { panel } = await mountPanel(pool, undefined, id => dirs[id], () => rolesOn)

    // D44 tier A validation.
    const raw = panel as unknown as { teamState: (s: unknown) => Promise<unknown>; setTeam: (s: unknown, t: unknown) => Promise<unknown> }
    expect(await rejectionCode(raw.teamState(''))).toBe('gateway/bad-request')
    expect(await rejectionCode(raw.setTeam('', 'perf'))).toBe('gateway/bad-request')
    expect(await rejectionCode(raw.setTeam('owner-A', ''))).toBe('gateway/bad-request')
    expect(await rejectionCode(raw.setTeam('owner-A', 'nonexistent'))).toBe('gateway/bad-request')

    // Provision one idle default role and one running perf role to check counts & list().team projection.
    await pool.sendByRole('scout', 'hi', { ownerSessionId: 'owner-A', workspaceDir: wsMulti })
    pool.setActiveTeam('owner-A', 'perf')
    writeFileSync(hold, 'held')
    const runningTurn = pool.sendByRole('bench', 'long', { ownerSessionId: 'owner-A', workspaceDir: wsMulti })
    const deadline = Date.now() + 5000
    while (pool.listChats().filter(c => c.inFlight !== undefined).length === 0 && Date.now() < deadline) await new Promise(r => setTimeout(r, 20))

    try {
      const state = await panel.teamState('owner-A')
      expect(state).toMatchObject({
        activeTeam: 'perf',
        definedRoles: ['reviewer', 'bench'],
        teams: [
          { id: 'default', label: '主队', roleCount: 2, provisionedCount: 1, runningCount: 0 },
          { id: 'perf', label: '性能专项', roleCount: 2, provisionedCount: 1, runningCount: 1 },
        ],
      })
      expect(state.errors?.map(e => e.id)).toEqual(['broken'])
      expect(await panel.teamRoles('owner-A')).toEqual(['reviewer', 'bench'])
      expect(panel.list()).toEqual(expect.arrayContaining([
        expect.objectContaining({ role: 'scout', team: 'default' }),
        expect.objectContaining({ role: 'bench', team: 'perf' }),
      ]))

      // Switch back to default via setTeam; running count on perf stays visible in switcher options.
      const switched = await panel.setTeam('owner-A', 'default')
      expect(switched.activeTeam).toBe('default')
      expect(switched.definedRoles).toEqual(['reviewer', 'scout'])
      expect(switched.teams.find(t => t.id === 'perf')).toMatchObject({ provisionedCount: 1, runningCount: 1 })
      expect(await panel.teamRoles('owner-A')).toEqual(['reviewer', 'scout'])
    } finally {
      rmSync(hold, { force: true })
      await runningTurn
    }

    // Ruling 1: no default file + >=2 named teams -> activeTeam undefined until user selects via setTeam.
    const noDef = await panel.teamState('owner-B')
    expect(noDef.activeTeam).toBeUndefined()
    expect(noDef.definedRoles).toEqual([])
    expect(noDef.teams.map(t => t.id)).toEqual(['alpha', 'beta'])
    const picked = await panel.setTeam('owner-B', 'beta')
    expect(picked.activeTeam).toBe('beta')
    expect(picked.definedRoles).toEqual(['b1'])

    // roles: false rejects setTeam and returns empty teamState.
    rolesOn = false
    expect(await panel.teamState('owner-A')).toEqual({ teams: [], definedRoles: [] })
    expect(await rejectionCode(panel.setTeam('owner-A', 'perf'))).toBe('gateway/bad-request')
  })
})
