/**
 * Call-time working directory for role sends (D64) over a REAL pool and
 * mock-server subprocesses (`MOCK_ECHO_CWD` answers with the process cwd and
 * the session cwd the client announced): a `cwd` passed with the first
 * reference sets up the role's chat there, the registry keeps it and a
 * reconnect reuses it; the same directory later (also as `/a/`) is accepted,
 * a different one refuses with both paths and leaves the chat alone; no
 * `cwd` keeps the blueprint's; a chatId send refuses `cwd`; `startForRole`
 * follows the same rules; a background send refuses a mismatch before any
 * job exists and carries the cwd in its card data. Keyless; no model.
 *
 * @module dsh-acp-resume/tests/role-cwd.spec
 */
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { unsupportedInbox } from '@deepseek-ai/dsh-agent-loop-testkit'
import type { JobId } from '@deepseek-ai/dsh-jobs'
import LocalJobRegistry from '@deepseek-ai/dsh-jobs-local'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { AcpSessionPool } from '../src/pool.ts'
import { registerChatTools, type RoleSupport, type ToolsRegistryFace } from '../src/tools.ts'
import { nodeSpawn } from './helpers/node-spawn.ts'

const mockServer = fileURLToPath(new URL('./mock-acp-server.ts', import.meta.url))
const dirs: string[] = []
const cleanups: (() => unknown)[] = []

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

type Definition = Parameters<ToolsRegistryFace['register']>[0]
const OWNER = 'session-cwd'

/** A workspace whose `reviewer` is configured at `<root>/configured`, plus two task directories. */
function workspace(): { root: string; configured: string; taskA: string; taskB: string } {
  const root = tempDir('acp-resume-cwd-ws-')
  mkdirSync(join(root, '.agents'), { recursive: true })
  writeFileSync(join(root, '.agents', 'acp-team.yml'), 'roles:\n  - name: reviewer\n    cwd: configured\n  - name: scout\n')
  const configured = join(root, 'configured')
  mkdirSync(configured)
  const taskA = tempDir('acp-resume-cwd-task-a-')
  const taskB = tempDir('acp-resume-cwd-task-b-')
  return { root, configured, taskA, taskB }
}

function makePool(): { pool: AcpSessionPool; registryPath: string } {
  const registryPath = join(tempDir('acp-resume-cwd-reg-'), 'registry.json')
  const pool = new AcpSessionPool({
    specBase: {
      command: process.execPath, args: [mockServer], permission: 'reject',
      env: { MOCK_ECHO_CWD: '1', MOCK_SESSION_STORE: join(tempDir('acp-resume-cwd-store-'), 's.json') },
      disposeEofGraceMs: 500, disposeGraceMs: 500, spawn: nodeSpawn,
    },
    registryPath,
    idleTimeoutMs: 600_000,
  })
  cleanups.push(() => pool.disposeAll())
  return { pool, registryPath }
}

function registryCwd(registryPath: string, chatId: string): string | undefined {
  const file = JSON.parse(readFileSync(registryPath, 'utf8')) as { sessions: { chatId: string; cwd: string }[] }
  return file.sessions.find(row => row.chatId === chatId)?.cwd
}

/** The mock's answer under MOCK_ECHO_CWD: the agent process's cwd, then the session cwd it was given. */
function echoed(text: string): { process: string; session: string } {
  const [processCwd = '', session = ''] = text.split('\n')
  return { process: processCwd, session }
}

/** The chat tools with roles over `pool`; `jobs` mounts the background send, else the inline one. */
function mountTools(pool: AcpSessionPool, root: string, jobs?: Context['jobs'], roles = true) {
  const tools = new Map<string, Definition>()
  const fake = { effect: (fn: () => () => void) => { fn() } }
  const support: RoleSupport | undefined = roles ? { workspaceDirFor: () => root } : undefined
  registerChatTools(fake as unknown as Context, { register: d => { tools.set(d.name, d); return () => {} } }, pool, 'acp_chat_', jobs, support)
  let seq = 0
  const call = async (name: string, args: Record<string, unknown>, agent: unknown = { id: OWNER }): Promise<Record<string, unknown>> => {
    seq += 1
    const run = { signal: new AbortController().signal, callId: `c${seq}`, rootCallId: `c${seq}`, agent } as unknown as ToolRunContext
    return await tools.get(`acp_chat_${name}`)!.execute(args, run) as Record<string, unknown>
  }
  return { tools, call }
}

describe('role send cwd (D64)', () => {
  it('sets up an unbound role\'s chat in the passed directory; the registry keeps it and a reconnect reuses it', async () => {
    const { root, taskA } = workspace()
    const { pool, registryPath } = makePool()
    const { call } = mountTools(pool, root)
    const first = await call('send', { role: 'reviewer', message: 'hi', cwd: `${taskA}/` })
    const chatId = first.chatId as string
    expect(echoed(first.text as string)).toEqual({ process: realpathSync(taskA), session: resolve(taskA) })
    expect(pool.chatInfo(chatId)?.cwd).toBe(resolve(taskA))
    expect(registryCwd(registryPath, chatId)).toBe(resolve(taskA))
    // Released and reconnected through session/load: same directory, no cwd needed.
    await pool.close(chatId)
    const again = await call('send', { role: 'reviewer', message: 'again' })
    expect(again.chatId).toBe(chatId)
    expect(echoed(again.text as string)).toEqual({ process: realpathSync(taskA), session: resolve(taskA) })
  }, 30_000)

  it('refuses a different directory for a bound role with both paths, leaving the chat untouched; the same one (with a trailing slash) is fine', async () => {
    const { root, taskA, taskB } = workspace()
    const { pool, registryPath } = makePool()
    const { call } = mountTools(pool, root)
    const first = await call('send', { role: 'reviewer', message: 'hi', cwd: taskA })
    const chatId = first.chatId as string
    const turnsBefore = pool.turnEntries(chatId).length
    const refused = call('send', { role: 'reviewer', message: 'move', cwd: taskB })
    await expect(refused).rejects.toThrow(`acp-resume: role reviewer is already bound to a chat at ${resolve(taskA)}; to work in ${resolve(taskB)} release it first or use another role name`)
    expect(pool.turnEntries(chatId)).toHaveLength(turnsBefore)
    expect(pool.resolveRole('reviewer', OWNER)).toBe(chatId)
    expect(registryCwd(registryPath, chatId)).toBe(resolve(taskA))
    expect(pool.listChats()).toHaveLength(1)
    // The same directory, spelled with a trailing slash or a `.` segment, is the same.
    for (const same of [`${taskA}/`, join(taskA, '.')]) {
      const ok = await call('send', { role: 'reviewer', message: 'same', cwd: same })
      expect(ok.chatId).toBe(chatId)
    }
    // Released by role (unbound), the role can move.
    await call('close', { role: 'reviewer' })
    const moved = await call('send', { role: 'reviewer', message: 'moved', cwd: taskB })
    expect(moved.chatId).not.toBe(chatId)
    expect(echoed(moved.text as string).session).toBe(resolve(taskB))
  }, 30_000)

  it('keeps the configured cwd when none is passed', async () => {
    const { root, configured } = workspace()
    const { pool } = makePool()
    const { call } = mountTools(pool, root)
    const sent = await call('send', { role: 'reviewer', message: 'hi' })
    expect(echoed(sent.text as string).session).toBe(configured)
    expect(pool.chatInfo(sent.chatId as string)?.cwd).toBe(configured)
  }, 30_000)

  it('refuses cwd on a chatId send, with roles on or off, and refuses a relative or missing directory before setting anything up', async () => {
    const { root, taskA } = workspace()
    const { pool } = makePool()
    const chat = await pool.start(taskA, undefined, { ownerSessionId: OWNER })
    for (const roles of [true, false]) {
      const { tools, call } = mountTools(pool, root, undefined, roles)
      const properties = (tools.get('acp_chat_send')!.parameters as { properties: Record<string, unknown> }).properties
      expect(Object.hasOwn(properties, 'cwd')).toBe(roles)
      await expect(call('send', { chatId: chat.chatId, message: 'x', cwd: taskA }))
        .rejects.toThrow(`cwd applies only to a role send (it sets where the role's chat is created); chat ${chat.chatId} keeps the working directory it started in`)
    }
    const { call } = mountTools(pool, root)
    await expect(call('send', { role: 'scout', message: 'x', cwd: 'relative/dir' })).rejects.toThrow('acp-resume: cwd for role scout must be an absolute path: relative/dir')
    await expect(call('send', { role: 'scout', message: 'x', cwd: join(taskA, 'missing') })).rejects.toThrow(/cwd for role scout is not an accessible directory/)
    expect(pool.resolveRole('scout', OWNER)).toBeUndefined()
    expect(pool.listChats()).toHaveLength(1)
  }, 30_000)

  it('startForRole follows the same rules', async () => {
    const { root, taskA, taskB } = workspace()
    const { pool } = makePool()
    const context = { ownerSessionId: OWNER, workspaceDir: root }
    const started = await pool.startForRole('scout', context, undefined, undefined, `${taskA}/`)
    expect(started.cwd).toBe(resolve(taskA))
    expect((await pool.startForRole('scout', context, undefined, undefined, taskA)).chatId).toBe(started.chatId)
    await expect(pool.startForRole('scout', context, undefined, undefined, taskB)).rejects.toThrow(`role scout is already bound to a chat at ${resolve(taskA)}; to work in ${resolve(taskB)}`)
    expect((await pool.startForRole('scout', context)).chatId).toBe(started.chatId)
  }, 30_000)

  it('background send: a mismatch is a tool error before any job exists; a first send with cwd runs there and carries it in the card data', async () => {
    const { root, taskA, taskB } = workspace()
    const ctx = new Context()
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(LocalJobRegistry)
    ctx.jobs.attachController('role-cwd-spec')
    cleanups.push(() => ctx.fiber.dispose())
    const id = SessionId(OWNER)
    const scopeFiber = ctx.plugin(() => {})
    const agent = {
      id, options: {}, session: Session.create(id), inbox: unsupportedInbox(), status: 'idle' as const, ctx: scopeFiber.ctx,
      send: () => {}, followup: () => {}, steer: () => ({ outcome: Promise.resolve({ status: 'rejected' as const }) }),
      inject: () => {}, cancel() {}, runMaintenance: <T>(job: (signal: AbortSignal) => Promise<T>) => job(new AbortController().signal),
      whenIdle() { return Promise.resolve() },
    } as unknown as Agent
    await ctx.agents.register(agent)
    const { pool } = makePool()
    const { tools, call } = mountTools(pool, root, ctx.jobs)
    const args = { role: 'reviewer', message: 'go', cwd: taskA }
    const first = await call('send', args, agent)
    const output = tools.get('acp_chat_send')!.output as { presentationMeta: (a: unknown, v: unknown) => unknown }
    expect(output.presentationMeta(args, first)).toEqual({ chatId: first.chatId, role: 'reviewer', cwd: taskA, jobId: first.jobId })
    expect((await ctx.jobs.wait(first.jobId as JobId, 15_000, agent.id)).status).toBe('completed')
    expect(pool.chatInfo(first.chatId as string)?.cwd).toBe(resolve(taskA))
    await expect(call('send', { role: 'reviewer', message: 'move', cwd: taskB }, agent)).rejects.toThrow(/already bound to a chat at .*; to work in /)
    expect(ctx.jobs.list(agent.id)).toHaveLength(1)
  }, 30_000)
})
