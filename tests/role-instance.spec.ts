/**
 * D90 parallel role instances (`instance` parameter):
 * - D6 registry round-trip byte compatibility when `instance` is omitted
 * - Roster `(owner, team, role, instance)` isolation (resolve / register / remove / bindingOf)
 * - Real pool + mock-acp-server parallel instances of one role in separate cwds
 * - Per-instance D64 cwd validation and updated default-instance conflict guidance
 * - Tools (`send` / `steer` / `stop` / `close` / `list` + `presentationMeta` + background jobs)
 * Keyless; no model.
 *
 * @module dsh-acp-resume/tests/role-instance.spec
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
import { Roster, toRosterTable, type RosterTable } from '../src/roster.ts'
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
const OWNER = 'session-d90'

function workspace(): { root: string; taskA: string; taskB: string } {
  const root = tempDir('acp-d90-ws-')
  mkdirSync(join(root, '.agents'), { recursive: true })
  writeFileSync(join(root, '.agents', 'acp-team.yml'), 'roles:\n  - name: reviewer\n  - name: coder\n')
  const taskA = tempDir('acp-d90-repo-a-')
  const taskB = tempDir('acp-d90-repo-b-')
  return { root, taskA, taskB }
}

function makePool(extraEnv: Record<string, string> = {}): { pool: AcpSessionPool; registryPath: string } {
  const registryPath = join(tempDir('acp-d90-reg-'), 'registry.json')
  const pool = new AcpSessionPool({
    specBase: {
      command: process.execPath,
      args: [mockServer],
      permission: 'reject',
      env: {
        MOCK_ECHO_CWD: '1',
        MOCK_SESSION_STORE: join(tempDir('acp-d90-store-'), 's.json'),
        ...extraEnv,
      },
      disposeEofGraceMs: 500,
      disposeGraceMs: 500,
      spawn: nodeSpawn,
    },
    registryPath,
    idleTimeoutMs: 600_000,
  })
  cleanups.push(() => pool.disposeAll())
  return { pool, registryPath }
}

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

function echoed(text: string): { process: string; session: string } {
  const [processCwd = '', session = ''] = text.split('\n')
  return { process: processCwd, session }
}

describe('D90 role multi-instance roster & persistence', () => {
  it('keeps legacy single-instance registry.json byte-identical on read/write round-trip (D6)', () => {
    const legacy = {
      version: 1,
      sessions: [
        {
          chatId: 'chat-legacy-1',
          remoteSessionId: 'rem-1',
          cwd: '/tmp/ws',
          label: 'reviewer',
          ownerSessionId: OWNER,
          backend: 'default',
          command: 'node',
          args: ['server.js'],
          lastActive: 1700000000000,
        },
      ],
      rosters: {
        [OWNER]: {
          entries: [
            { role: 'reviewer', chatId: 'chat-legacy-1', backend: 'default' },
          ],
        },
      },
    }
    const beforeBytes = JSON.stringify(legacy, null, 2)
    let persisted: RosterTable = legacy.rosters
    const roster = new Roster({
      readRosters: () => persisted,
      writeRosters: (next) => { persisted = next },
    })
    // Re-registering the default instance produces the exact same structure without `instance` or `team`.
    roster.register('reviewer', 'chat-legacy-1', 'default', OWNER)
    const afterBytes = JSON.stringify({ ...legacy, rosters: persisted }, null, 2)
    expect(afterBytes).toBe(beforeBytes)
    expect(Object.hasOwn(persisted[OWNER]!.entries[0]!, 'instance')).toBe(false)
    expect(Object.hasOwn(persisted[OWNER]!.entries[0]!, 'team')).toBe(false)
    expect(toRosterTable(legacy.rosters)[OWNER]?.entries).toEqual([
      { role: 'reviewer', chatId: 'chat-legacy-1', backend: 'default' },
    ])
  })

  it('isolates default and named instances by (owner, team, role, instance)', () => {
    let table: RosterTable = {}
    const roster = new Roster({
      readRosters: () => table,
      writeRosters: (next) => { table = next },
    })
    roster.register('reviewer', 'chat-def', 'kiro', OWNER)
    roster.register('reviewer', 'chat-a', 'kiro', OWNER, 'default', 'repo-a')
    roster.register('reviewer', 'chat-b', 'kiro', OWNER, 'default', 'repo-b')
    roster.register('reviewer', 'chat-perf-a', 'kiro', OWNER, 'perf', 'repo-a')

    expect(roster.resolve('reviewer', OWNER)?.chatId).toBe('chat-def')
    expect(roster.resolve('reviewer', OWNER, 'default', 'repo-a')?.chatId).toBe('chat-a')
    expect(roster.resolve('reviewer', OWNER, 'default', 'repo-b')?.chatId).toBe('chat-b')
    expect(roster.resolve('reviewer', OWNER, 'perf', 'repo-a')?.chatId).toBe('chat-perf-a')
    expect(roster.resolve('reviewer', OWNER, 'perf')?.chatId).toBeUndefined()

    expect(roster.bindingOf('chat-def', OWNER)).toEqual({ role: 'reviewer', team: 'default' })
    expect(roster.bindingOf('chat-a', OWNER)).toEqual({ role: 'reviewer', team: 'default', instance: 'repo-a' })
    expect(roster.bindingOf('chat-perf-a', OWNER)).toEqual({ role: 'reviewer', team: 'perf', instance: 'repo-a' })

    // Removing one instance leaves the default and sibling instances intact.
    expect(roster.remove('reviewer', OWNER, 'default', 'repo-a')).toBe(true)
    expect(roster.resolve('reviewer', OWNER, 'default', 'repo-a')).toBeUndefined()
    expect(roster.resolve('reviewer', OWNER)?.chatId).toBe('chat-def')
    expect(roster.resolve('reviewer', OWNER, 'default', 'repo-b')?.chatId).toBe('chat-b')
    expect(roster.resolve('reviewer', OWNER, 'perf', 'repo-a')?.chatId).toBe('chat-perf-a')
  })
})

describe('D90 role multi-instance pool & tools', () => {
  it('runs parallel named instances of the same role in distinct cwds, enforces per-instance D64 cwd, and unbinds independently', async () => {
    const { root, taskA, taskB } = workspace()
    const { pool, registryPath } = makePool()
    const { call } = mountTools(pool, root)

    // Launch two named instances of `reviewer` in parallel across two repositories.
    const [resA, resB] = await Promise.all([
      call('send', { role: 'reviewer', instance: 'repo-a', cwd: taskA, message: 'review A' }),
      call('send', { role: 'reviewer', instance: 'repo-b', cwd: taskB, message: 'review B' }),
    ])
    const chatA = resA.chatId as string
    const chatB = resB.chatId as string
    expect(chatA).not.toBe(chatB)
    expect(resA.instance).toBe('repo-a')
    expect(resB.instance).toBe('repo-b')
    expect(echoed(resA.text as string)).toEqual({ process: realpathSync(taskA), session: resolve(taskA) })
    expect(echoed(resB.text as string)).toEqual({ process: realpathSync(taskB), session: resolve(taskB) })

    // Default instance stays separate from named instances.
    const resDef = await call('send', { role: 'reviewer', message: 'review root' })
    expect(resDef.chatId).not.toBe(chatA)
    expect(resDef.chatId).not.toBe(chatB)
    expect(resDef.instance).toBeUndefined()
    expect(echoed(resDef.text as string).session).toBe(resolve(root))

    // Follow-up to `repo-a` reuses its exact chat; conflicting cwd is rejected per-instance.
    const followA = await call('send', { role: 'reviewer', instance: 'repo-a', message: 'follow-up A' })
    expect(followA.chatId).toBe(chatA)
    await expect(call('send', { role: 'reviewer', instance: 'repo-a', cwd: taskB, message: 'wrong cwd' }))
      .rejects.toThrow(`acp-resume: role reviewer (instance repo-a) is already bound to a chat at ${resolve(taskA)}; to work in ${resolve(taskB)} release it first or pass another instance`)
    // Default instance conflict now mentions passing `instance`.
    await expect(call('send', { role: 'reviewer', cwd: taskB, message: 'wrong cwd default' }))
      .rejects.toThrow(`acp-resume: role reviewer is already bound to a chat at ${resolve(root)}; to work in ${resolve(taskB)} release it first or use another role name (or pass instance to open a separate instance)`)

    // Pool info projects memory-only `instance` and registry persists only on named entries.
    expect(pool.chatInfo(chatA)?.instance).toBe('repo-a')
    expect(pool.chatInfo(chatB)?.instance).toBe('repo-b')
    expect(pool.chatInfo(resDef.chatId as string)?.instance).toBeUndefined()
    const rawReg = JSON.parse(readFileSync(registryPath, 'utf8')) as { rosters: Record<string, { entries: { role: string; instance?: string; chatId: string }[] }> }
    const entries = rawReg.rosters[OWNER]!.entries
    expect(entries.find(e => e.chatId === chatA)?.instance).toBe('repo-a')
    expect(entries.find(e => e.chatId === chatB)?.instance).toBe('repo-b')
    expect(Object.hasOwn(entries.find(e => e.chatId === resDef.chatId)!, 'instance')).toBe(false)

    // `acp_chat_list` surfaces `(instance <name>)` on named instances and keeps default instance plain.
    const listed = await call('list', {})
    const text = listed.text as string
    expect(text).toContain(`role reviewer (instance repo-a) | ${chatA}`)
    expect(text).toContain(`role reviewer (instance repo-b) | ${chatB}`)
    expect(text).toContain(`role reviewer | ${resDef.chatId as string}`)

    // Releasing `repo-a` unbinds only `repo-a`, leaving `repo-b` and default intact.
    const closed = await call('close', { role: 'reviewer', instance: 'repo-a' })
    expect(closed.text as string).toContain('role reviewer (instance repo-a) released')
    expect(pool.resolveRole('reviewer', OWNER, 'default', 'repo-a')).toBeUndefined()
    expect(pool.resolveRole('reviewer', OWNER, 'default', 'repo-b')).toBe(chatB)
    expect(pool.resolveRole('reviewer', OWNER)).toBe(resDef.chatId)
  }, 30_000)

  it('rejects instance with chatId and rejects invalid instance names across send/steer/stop/close', async () => {
    const { root, taskA } = workspace()
    const { pool } = makePool()
    const chat = await pool.start(taskA, undefined, { ownerSessionId: OWNER })
    for (const roles of [true, false]) {
      const { tools, call } = mountTools(pool, root, undefined, roles)
      for (const toolName of ['send', 'steer', 'stop', 'close']) {
        const props = (tools.get(`acp_chat_${toolName}`)!.parameters as { properties: Record<string, unknown> }).properties
        expect(Object.hasOwn(props, 'instance')).toBe(roles)
      }
      await expect(call('send', { chatId: chat.chatId, instance: 'repo-a', message: 'x' }))
        .rejects.toThrow('instance applies only to a role call')
      await expect(call('steer', { chatId: chat.chatId, instance: 'repo-a', message: 'x' }))
        .rejects.toThrow('instance applies only to a role call')
      await expect(call('stop', { chatId: chat.chatId, instance: 'repo-a' }))
        .rejects.toThrow('instance applies only to a role call')
      await expect(call('close', { chatId: chat.chatId, instance: 'repo-a' }))
        .rejects.toThrow('instance applies only to a role call')
    }
    const { call } = mountTools(pool, root)
    for (const bad of ['   ', 'bad name', 'a/b', 'x'.repeat(33)]) {
      await expect(call('send', { role: 'reviewer', instance: bad, message: 'x' }))
        .rejects.toThrow(/invalid instance name/)
    }
  }, 30_000)

  it('carries instance in background send presentationMeta and job label, and routes steer/stop to the named instance only', async () => {
    const { root, taskA, taskB } = workspace()
    const ctx = new Context()
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(LocalJobRegistry)
    ctx.jobs.attachController('role-instance-spec')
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

    const holdFile = join(tempDir('acp-d90-hold-'), 'hold')
    const { pool } = makePool({ MOCK_PROMPT_HOLD: holdFile })
    const { tools, call } = mountTools(pool, root, ctx.jobs)

    const argsA = { role: 'reviewer', instance: 'repo-a', cwd: taskA, message: 'check alpha' }
    const argsB = { role: 'reviewer', instance: 'repo-b', cwd: taskB, message: 'check beta' }
    const firstA = await call('send', argsA, agent)
    const firstB = await call('send', argsB, agent)
    const output = tools.get('acp_chat_send')!.output as { presentationMeta: (a: unknown, v: unknown) => unknown }
    expect(output.presentationMeta(argsA, firstA)).toEqual({
      chatId: firstA.chatId,
      role: 'reviewer',
      instance: 'repo-a',
      cwd: taskA,
      jobId: firstA.jobId,
    })
    expect(firstA.text as string).toContain('role reviewer (instance repo-a)')
    const jobA = ctx.jobs.list(agent.id).find(j => j.id === firstA.jobId)
    expect(jobA?.label).toBe('reviewer/repo-a: check alpha')

    // Wait for both initial sends to finish provisioning and complete.
    expect((await ctx.jobs.wait(firstA.jobId as JobId, 15_000, agent.id)).status).toBe('completed')
    expect((await ctx.jobs.wait(firstB.jobId as JobId, 15_000, agent.id)).status).toBe('completed')

    // Hold the next prompt on both instances, steer repo-a, and stop only repo-b.
    writeFileSync(holdFile, '1')
    const runA = await call('send', { role: 'reviewer', instance: 'repo-a', message: 'slow a' }, agent)
    const runB = await call('send', { role: 'reviewer', instance: 'repo-b', message: 'slow b' }, agent)
    for (let i = 0; i < 40; i += 1) {
      if (pool.chatInfo(firstA.chatId as string)?.inFlight && pool.chatInfo(firstB.chatId as string)?.inFlight) break
      await new Promise(r => setTimeout(r, 25))
    }
    const steered = await call('steer', { role: 'reviewer', instance: 'repo-a', message: 'extra note for a' }, agent)
    expect(steered.queued).toBe(true)
    expect(steered.text as string).toContain(firstA.chatId as string)

    const stopped = await call('stop', { role: 'reviewer', instance: 'repo-b' }, agent)
    expect(stopped.stopped).toBe(true)
    expect(stopped.text as string).toContain(firstB.chatId as string)

    // Release hold so repo-a completes normally while repo-b ends killed.
    rmSync(holdFile, { force: true })
    expect((await ctx.jobs.wait(runA.jobId as JobId, 15_000, agent.id)).status).toBe('completed')
    expect((await ctx.jobs.wait(runB.jobId as JobId, 15_000, agent.id)).status).toBe('killed')
  }, 30_000)
})
