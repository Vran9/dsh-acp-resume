/**
 * Stopping a running turn (`acp_chat_stop`, D59) over a REAL pool and
 * mock-server subprocesses: a stop takes the D6 cancel path (best-effort
 * `session/cancel`, local `aborted`, connection released) and keeps the
 * registry entry, so the next send reconnects through `session/load`; a chat
 * with nothing in flight answers `stopped: false` without throwing or touching
 * its process; role addressing follows steer, so a role without a chat (not
 * yet referenced, or still being set up) is an error; a job-backed turn's job ends
 * `killed`; a send still in its reconnect window is stopped too. The steer
 * description now points at stop instead of job_kill / close. Keyless; no model.
 *
 * @module dsh-acp-resume/tests/stop.spec
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { JobId, JobRegistry } from '@deepseek-ai/dsh-jobs'
import LocalJobRegistry from '@deepseek-ai/dsh-jobs-local'
import type { SubprocessHandle, SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { AcpSessionPool } from '../src/pool.ts'
import { registerChatTools, type RoleSupport, type ToolsRegistryFace } from '../src/tools.ts'
import { nodeSpawn } from './helpers/node-spawn.ts'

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

type Definition = Parameters<ToolsRegistryFace['register']>[0]

async function until(predicate: () => boolean, what: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise(r => setTimeout(r, 10))
  }
}

/** True once the child process has exited; checked without waiting on it. */
async function exited(handle: SubprocessHandle): Promise<boolean> {
  return await Promise.race([
    handle.done.then(() => true, () => true),
    new Promise<boolean>((resolve) => { setTimeout(() => { resolve(false) }, 0) }),
  ])
}

interface MountOptions {
  readonly jobs?: JobRegistry
  readonly roles?: RoleSupport
}

/** The chat tools over a real pool; every spawned agent process is kept for exit checks. */
function mountTools(env: Record<string, string>, options: MountOptions = {}) {
  const tools = new Map<string, Definition>()
  const registry: ToolsRegistryFace = {
    register(definition) {
      tools.set(definition.name, definition)
      return () => { tools.delete(definition.name) }
    },
  }
  const handles: SubprocessHandle[] = []
  const registryPath = join(tempDir('acp-resume-stop-'), 'registry.json')
  const pool = new AcpSessionPool({
    specBase: {
      command: process.execPath,
      args: [mockServer],
      permission: 'reject',
      env,
      disposeEofGraceMs: 500,
      disposeGraceMs: 500,
      spawn: (spec: SubprocessSpawnSpec) => {
        const handle = nodeSpawn(spec)
        handles.push(handle)
        return handle
      },
    },
    registryPath,
    idleTimeoutMs: 600_000,
  })
  pools.push(pool)
  const fakeCtx = { effect: (fn: () => () => void) => { fn() } }
  registerChatTools(fakeCtx as unknown as Context, registry, pool, 'acp_chat_', options.jobs, options.roles)
  const call = async (name: string, args: Record<string, unknown>, agentId: string | null = 'session-a'): Promise<Record<string, unknown>> => {
    const definition = tools.get(`acp_chat_${name}`)
    if (definition === undefined) throw new Error(`tool acp_chat_${name} not registered`)
    const run = { signal: new AbortController().signal, callId: `call-${name}`, rootCallId: `call-${name}`, ...(agentId === null ? {} : { agent: { id: agentId } }) }
    return await definition.execute(args, run as unknown as ToolRunContext) as Record<string, unknown>
  }
  const remoteOf = (chatId: string): string | undefined => {
    const file = JSON.parse(readFileSync(registryPath, 'utf8')) as { sessions: { chatId: string; remoteSessionId: string }[] }
    return file.sessions.find(s => s.chatId === chatId)?.remoteSessionId
  }
  return { tools, pool, call, handles, remoteOf }
}

/** A settled view of a pending call, so a rejection is never left unhandled. */
function settle(promise: Promise<unknown>): Promise<{ ok: true; value: unknown } | { ok: false; error: Error }> {
  return promise.then(value => ({ ok: true as const, value }), (error: unknown) => ({ ok: false as const, error: error as Error }))
}

describe('acp_chat_stop', () => {
  it('stops the in-flight turn: local aborted, session/cancel sent, process exited, registry unchanged', async () => {
    const cancels = join(tempDir('acp-resume-stop-cancel-'), 'cancels')
    const { call, pool, handles, remoteOf } = mountTools({ MOCK_TEXT: 'partial', MOCK_HANG_PROMPTS: '1', MOCK_CANCEL_FILE: cancels })
    const { chatId, remoteSessionId } = await call('start', { cwd: process.cwd() }) as { chatId: string; remoteSessionId: string }
    const sending = settle(call('send', { chatId, message: 'long task' }))
    await until(() => pool.chatInfo(chatId)?.inFlight !== undefined, 'the turn to start')

    const stopped = await call('stop', { chatId })
    expect(stopped).toMatchObject({ stopped: true, stopReason: 'aborted' })
    expect(stopped.text).toContain(`the running turn of chat ${chatId} was stopped (aborted)`)
    expect(stopped.text).toContain('acp_chat_send reconnects it')

    // The turn settled locally as aborted; the inline send reports it as a failed turn.
    const sent = await sending
    expect(sent.ok).toBe(false)
    expect(sent.ok ? '' : sent.error.message).toMatch(/^the agent stopped before finishing/)
    expect(pool.turnEntries(chatId).at(-1)).toMatchObject({ kind: 'turn', message: 'long task', stopReason: 'aborted' })
    expect(readFileSync(cancels, 'utf8')).toMatch(/^cancel /)
    // The process is gone by the time stop returns; the record is kept as it was.
    expect(handles).toHaveLength(1)
    expect(await exited(handles[0]!)).toBe(true)
    expect(pool.chatInfo(chatId)?.active).toBe(false)
    expect(pool.knows(chatId)).toBe(true)
    expect(remoteOf(chatId)).toBe(remoteSessionId)
  })

  it('leaves the chat resumable: the next send reconnects through session/load with context', async () => {
    const dir = tempDir('acp-resume-stop-resume-')
    const hold = join(dir, 'hold')
    const { call, pool, handles } = mountTools({ MOCK_REMEMBER: '1', MOCK_SESSION_STORE: join(dir, 's.json'), MOCK_PROMPT_HOLD: hold })
    const { chatId, remoteSessionId } = await call('start', { cwd: process.cwd() }) as { chatId: string; remoteSessionId: string }
    expect(await call('send', { chatId, message: 'alpha' })).toEqual({ text: 'remember:none' })

    writeFileSync(hold, 'held')
    const sending = settle(call('send', { chatId, message: 'beta' }))
    await until(() => pool.chatInfo(chatId)?.inFlight !== undefined, 'the held turn to start')
    expect(await call('stop', { chatId })).toMatchObject({ stopped: true, stopReason: 'aborted' })
    expect((await sending).ok).toBe(false)
    rmSync(hold)

    // A second process loads the same remote session; the stopped prompt never reached the history.
    expect(await call('send', { chatId, message: 'gamma' })).toEqual({ text: 'remember:alpha' })
    expect(handles).toHaveLength(2)
    expect(pool.chatInfo(chatId)).toMatchObject({ active: true, remoteSessionId })
  })

  it('answers stopped: false without throwing when nothing is in flight, and leaves an idle process alone', async () => {
    const { call, pool, handles } = mountTools({ MOCK_TEXT: 'done', MOCK_HANG_PROMPTS: '2' })
    const { chatId } = await call('start', { cwd: process.cwd() }) as { chatId: string }
    // Fresh live chat, nothing sent yet: the idle process stays.
    const fresh = await call('stop', { chatId })
    expect(fresh).toEqual({ text: `chat ${chatId} has no turn in flight; nothing was stopped`, stopped: false })
    expect(pool.chatInfo(chatId)?.active).toBe(true)
    expect(await exited(handles[0]!)).toBe(false)
    // After a completed turn.
    expect(await call('send', { chatId, message: 'hi' })).toEqual({ text: 'done' })
    expect(await call('stop', { chatId })).toMatchObject({ stopped: false })
    expect(pool.chatInfo(chatId)?.active).toBe(true)
    // A second stop of the same turn.
    const sending = settle(call('send', { chatId, message: 'long' }))
    await until(() => pool.chatInfo(chatId)?.inFlight !== undefined, 'the second turn to start')
    expect(await call('stop', { chatId })).toMatchObject({ stopped: true })
    await sending
    expect(await call('stop', { chatId })).toMatchObject({ stopped: false })
    // Released: no live connection at all.
    expect(pool.chatInfo(chatId)?.active).toBe(false)
    expect(await call('stop', { chatId })).toMatchObject({ stopped: false })
    // An unknown chat is still an error, with the list hint.
    await expect(call('stop', { chatId: 'chat-missing' })).rejects.toThrow('unknown chat chat-missing; call acp_chat_list to see known chats')
  })

  it('takes role instead of chatId when roles are on, and keeps the chatId-only schema when they are off', async () => {
    const root = tempDir('acp-resume-stop-ws-')
    mkdirSync(join(root, '.agents'))
    writeFileSync(join(root, '.agents', 'acp-team.yml'), 'roles:\n  - name: reviewer\n')
    const hold = join(root, 'hold')
    const newReady = join(root, 'new-ready')
    const newGo = join(root, 'new-go')
    const { call, pool, tools } = mountTools({ MOCK_TEXT: 'ok', MOCK_PROMPT_HOLD: hold, MOCK_NEWSESSION_READY: newReady, MOCK_NEWSESSION_GO: newGo },
      { roles: { workspaceDirFor: () => root } })
    type Schema = { properties: Record<string, unknown>; required?: string[] }
    const schema = tools.get('acp_chat_stop')?.parameters as Schema
    expect(Object.keys(schema.properties).sort()).toEqual(['chatId', 'instance', 'role'])
    expect(schema.required ?? []).not.toContain('chatId')
    expect(tools.get('acp_chat_stop')?.description).toContain('Pass role instead of chatId to stop the running turn of a workspace role')

    // A role without a chat in this session is an error, as for steer, never a quiet `stopped: false`.
    const noChat = 'role reviewer has no chat in this session, so it has no turn to stop'
    await expect(call('stop', { role: 'reviewer' })).rejects.toThrow(noChat)
    await expect(call('stop', { chatId: 'c', role: 'reviewer' })).rejects.toThrow('pass either chatId or role, not both')
    await expect(call('stop', { role: 'reviewer' }, null)).rejects.toThrow(/role needs a calling DSH session/)

    // While its first send is still setting the chat up, the role has no chat yet, and that turn will still run.
    const provisioning = settle(call('send', { role: 'reviewer', message: 'hi' }))
    await until(() => existsSync(newReady), 'the role chat to be setting up')
    await expect(call('stop', { role: 'reviewer' })).rejects.toThrow(noChat)
    writeFileSync(newGo, '')
    expect(await provisioning).toEqual({ ok: true, value: { text: 'ok', chatId: expect.stringMatching(/^chat-/), role: 'reviewer' } })
    const chatId = pool.resolveRole('reviewer', 'session-a') as string
    writeFileSync(hold, 'held')
    const sending = settle(call('send', { role: 'reviewer', message: 'long' }))
    await until(() => pool.chatInfo(chatId)?.inFlight !== undefined, 'the role turn to start')
    expect(await call('stop', { role: 'reviewer' })).toMatchObject({ stopped: true, stopReason: 'aborted' })
    expect((await sending).ok).toBe(false)
    expect(pool.turnEntries(chatId).at(-1)).toMatchObject({ message: 'long', stopReason: 'aborted' })
    // The role stays bound to its chat; only the process went away.
    expect(pool.resolveRole('reviewer', 'session-a')).toBe(chatId)
    rmSync(hold)

    const off = mountTools({ MOCK_TEXT: 'ok' })
    const offSchema = off.tools.get('acp_chat_stop')?.parameters as Schema
    expect(Object.keys(offSchema.properties)).toEqual(['chatId'])
    expect(offSchema.required).toContain('chatId')
    expect(off.tools.get('acp_chat_stop')?.description).not.toMatch(/\brole\b/)
  })

  it('ends a job-backed turn\'s job killed (D17) without job_kill', async () => {
    const ctx = new Context()
    await ctx.plugin(LocalJobRegistry)
    ctx.jobs.attachController('stop-spec')
    cleanups.push(() => ctx.fiber.dispose())
    const ready = join(tempDir('acp-resume-stop-job-'), 'ready')
    const { call } = mountTools({ MOCK_TEXT: 'partial so far', MOCK_HANG_PROMPTS: '1', MOCK_READY_FILE: ready }, { jobs: ctx.jobs })
    // Headless calls: an owned job would need the agent registry, which this host does not load.
    const { chatId } = await call('start', { cwd: process.cwd() }, null) as { chatId: string }
    const { jobId } = await call('send', { chatId, message: 'long task' }, null) as { jobId: JobId }
    await until(() => existsSync(ready), 'the job turn to reach the agent')
    expect(ctx.jobs.get(jobId).status).toBe('running')

    expect(await call('stop', { chatId }, null)).toMatchObject({ stopped: true, stopReason: 'aborted' })
    const settled = await ctx.jobs.wait(jobId, 5000)
    expect(settled.status).toBe('killed')
    expect(settled.detail).toContain('the agent stopped before finishing')
    // The partial answer stays readable.
    expect(ctx.jobs.read(jobId).chunks.map(c => c.text).join('')).toBe('partial so far')
  })

  it('stops a send still reconnecting: the open window is aborted and the record kept', async () => {
    const dir = tempDir('acp-resume-stop-window-')
    const loadReady = join(dir, 'load-ready')
    const { call, pool, remoteOf } = mountTools({
      MOCK_SESSION_STORE: join(dir, 's.json'), MOCK_REMEMBER: '1',
      MOCK_LOAD_READY: loadReady, MOCK_LOAD_GO: join(dir, 'load-go'),
    })
    const { chatId, remoteSessionId } = await call('start', { cwd: process.cwd() }) as { chatId: string; remoteSessionId: string }
    await pool.close(chatId)
    const sending = settle(call('send', { chatId, message: 'after release' }))
    await until(() => existsSync(loadReady), 'session/load to be in progress')

    expect(await call('stop', { chatId })).toMatchObject({ stopped: true, stopReason: 'aborted' })
    const sent = await sending
    expect(sent.ok ? '' : sent.error.message).toMatch(/was released before the prompt started/)
    expect(pool.chatInfo(chatId)?.active).toBe(false)
    expect(remoteOf(chatId)).toBe(remoteSessionId)
    expect(() => { pool.assertSendable(chatId) }).not.toThrow()
  })

  it('is what the steer description and its unsupported-backend error point to, instead of job_kill / close', async () => {
    const { tools, call } = mountTools({ MOCK_TEXT: 'x', MOCK_NO_STEER: '1', MOCK_HANG_PROMPTS: '1' })
    const steer = tools.get('acp_chat_steer')?.description ?? ''
    expect(steer).toContain('To stop the turn immediately use acp_chat_stop instead.')
    expect(steer).not.toMatch(/job_kill|acp_chat_close/)
    expect(tools.get('acp_chat_stop')?.description).toBe(
      'Stop a chat\'s running turn now. The agent may leave work half-done; the chat stays resumable (next send reconnects). '
      + 'For a running background job, job_kill does the same; either way the job ends killed. '
      + 'Idempotent: a chat with no turn in flight returns `stopped: false`.',
    )
    const { chatId } = await call('start', { cwd: process.cwd() }) as { chatId: string }
    const sending = settle(call('send', { chatId, message: 'long' }))
    await expect(call('steer', { chatId, message: 'x' })).rejects.toThrow(
      'this backend does not support mid-turn steering; let the turn finish (you will be notified), or stop it with acp_chat_stop and send again',
    )
    expect(await call('stop', { chatId })).toMatchObject({ stopped: true })
    await sending
  })
})
