/**
 * Dispatch card data on the host (D63) over a REAL pool, mock-server
 * subprocesses, and the REAL process-local job registry: the send and
 * workflow results carry `presentationMeta` (the chat, role, team outside the
 * default team, job id) while the model-facing text is unchanged; a role's
 * first background send names the chat its provisioning then creates; a send
 * by chatId keeps its earlier value; the other chat tools declare no
 * presentation. Background job labels prefix a non-default team (C). Keyless.
 *
 * @module dsh-acp-resume/tests/dispatch-card.spec
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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
import { registerChatTools, type ToolsRegistryFace } from '../src/tools.ts'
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
type Meta = Record<string, unknown>

/** Default team `reviewer` (+ a template), and team `perf` named 性能组 with its own `reviewer`. */
function workspace(): string {
  const root = tempDir('acp-resume-card-ws-')
  mkdirSync(join(root, '.agents', 'acp-teams'), { recursive: true })
  writeFileSync(join(root, '.agents', 'acp-team.yml'), 'roles:\n  - name: reviewer\ntemplates:\n  - name: solo\n    params: [target]\n    steps:\n      - id: s\n        parallel: [reviewer]\n        prompt: "{target}"\n')
  writeFileSync(join(root, '.agents', 'acp-teams', 'perf.yml'), 'name: 性能组\nroles:\n  - name: reviewer\n')
  return root
}

async function liveAgent(ctx: Context, rawId: string): Promise<Agent> {
  const id = SessionId(rawId)
  const scopeFiber = ctx.plugin(() => {})
  const agent = {
    id, options: {}, session: Session.create(id), inbox: unsupportedInbox(), status: 'idle' as const, ctx: scopeFiber.ctx,
    send: () => {}, followup: () => {}, steer: () => ({ outcome: Promise.resolve({ status: 'rejected' as const }) }),
    inject: () => {}, cancel() {}, runMaintenance: <T>(job: (signal: AbortSignal) => Promise<T>) => job(new AbortController().signal),
    whenIdle() { return Promise.resolve() },
  } as unknown as Agent
  await ctx.agents.register(agent)
  return agent
}

/** Host with agents + jobs, a pool over the mock, and the chat tools (with roles) mounted; `jobs: false` mounts the inline send. */
async function mount(options: { jobs: boolean }) {
  const ctx = new Context()
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(LocalJobRegistry)
  ctx.jobs.attachController('dispatch-card-spec')
  cleanups.push(() => ctx.fiber.dispose())
  const agent = await liveAgent(ctx, 'session-card')
  const store = join(tempDir('acp-resume-card-store-'), 's.json')
  const pool = new AcpSessionPool({
    specBase: { command: process.execPath, args: [mockServer], permission: 'reject', env: { MOCK_TEXT: 'done', MOCK_SESSION_STORE: store }, disposeEofGraceMs: 500, disposeGraceMs: 500, spawn: nodeSpawn },
    registryPath: join(tempDir('acp-resume-card-reg-'), 'registry.json'),
    idleTimeoutMs: 600_000,
  })
  cleanups.push(() => pool.disposeAll())
  const root = workspace()
  const tools = new Map<string, Definition>()
  const fake = { effect: (fn: () => () => void) => { fn() } }
  registerChatTools(fake as unknown as Context, { register: d => { tools.set(d.name, d); return () => {} } }, pool, 'acp_chat_',
    options.jobs ? ctx.jobs : undefined, { workspaceDirFor: () => root })
  let seq = 0
  const call = async (name: string, args: Record<string, unknown>): Promise<{ value: Meta; meta: unknown; rendered: unknown }> => {
    const definition = tools.get(name)
    if (definition === undefined) throw new Error(`tool ${name} not registered`)
    seq += 1
    const run = { signal: new AbortController().signal, callId: `c${seq}`, rootCallId: `c${seq}`, agent } as unknown as ToolRunContext
    const value = await definition.execute(args, run) as Meta
    const output = definition.output as { render(args: unknown, value: unknown): unknown; presentationMeta?: (args: unknown, value: unknown) => unknown }
    return { value, meta: output.presentationMeta?.(args, value), rendered: output.render(args, value) }
  }
  return { ctx, agent, pool, tools, call }
}

describe('dispatch card data (D63)', () => {
  it('a role\'s first background send names the chat its provisioning creates; the model text and job label are unchanged in the default team', async () => {
    const { ctx, agent, pool, call } = await mount({ jobs: true })
    const { value, meta, rendered } = await call('acp_chat_send', { role: 'reviewer', message: '审阅 a.ts\n第二行' })
    const jobId = value.jobId as JobId
    expect(meta).toEqual({ chatId: value.chatId, role: 'reviewer', jobId })
    expect(String(value.chatId)).toMatch(/^chat-[0-9a-f-]{36}$/)
    // The model reads only the receipt text.
    expect(rendered).toEqual([{ type: 'text', text: value.text }])
    expect(String(value.text)).not.toContain(String(value.chatId))
    expect(ctx.jobs.get(jobId, agent.id).label).toBe('reviewer: 审阅 a.ts')
    expect((await ctx.jobs.wait(jobId, 15_000, agent.id)).status).toBe('completed')
    // The chat the card points to is the one provisioning created.
    expect(pool.resolveRole('reviewer', agent.id)).toBe(value.chatId)
    // Later sends reuse it.
    const again = await call('acp_chat_send', { role: 'reviewer', message: 'next' })
    expect(again.meta).toEqual({ chatId: value.chatId, role: 'reviewer', jobId: again.value.jobId })
    await ctx.jobs.wait(again.value.jobId as JobId, 15_000, agent.id)
  }, 30_000)

  it('prefixes the job label with the team name outside the default team, and carries the team in the card data', async () => {
    const { ctx, agent, pool, call } = await mount({ jobs: true })
    pool.setActiveTeam(agent.id, 'perf')
    const { value, meta } = await call('acp_chat_send', { role: 'reviewer', message: '压测 /api' })
    const jobId = value.jobId as JobId
    expect(ctx.jobs.get(jobId, agent.id).label).toBe('[性能组] reviewer: 压测 /api')
    expect(meta).toEqual({ chatId: value.chatId, role: 'reviewer', team: '性能组', jobId })
    await ctx.jobs.wait(jobId, 15_000, agent.id)
    expect(pool.resolveRole('reviewer', agent.id, 'perf')).toBe(value.chatId)
    // A send by chatId keeps its old value; the card takes the chat from the call's arguments.
    const byChat = await call('acp_chat_send', { chatId: value.chatId, message: 'by id' })
    expect(Object.keys(byChat.value).sort()).toEqual(['jobId', 'text'])
    expect(byChat.meta).toEqual({ chatId: value.chatId, jobId: byChat.value.jobId })
    expect(ctx.jobs.get(byChat.value.jobId as JobId, agent.id).label).toBe('reviewer: by id')
    await ctx.jobs.wait(byChat.value.jobId as JobId, 15_000, agent.id)
  }, 30_000)

  it('inline sends: by chatId the value is only the answer; by role it also names the chat; workflows name their template', async () => {
    const { pool, agent, call } = await mount({ jobs: false })
    const role = await call('acp_chat_send', { role: 'reviewer', message: 'hi' })
    const chatId = pool.resolveRole('reviewer', agent.id)
    expect(role.value).toEqual({ text: 'done', chatId, role: 'reviewer' })
    expect(role.meta).toEqual({ chatId, role: 'reviewer' })
    expect(role.rendered).toEqual([{ type: 'text', text: 'done' }])
    const byChat = await call('acp_chat_send', { chatId, message: 'again' })
    expect(byChat.value).toEqual({ text: 'done' })
    expect(byChat.meta).toEqual({ chatId })
    const workflow = await call('acp_workflow', { template: 'solo', params: { target: 'a.ts' } })
    expect(workflow.meta).toEqual({ template: 'solo' })
    expect(Object.keys(workflow.value)).toEqual(['text'])
  }, 30_000)

  it('declares no presentation on start, steer, stop, close, list, or the team list', async () => {
    const { tools } = await mount({ jobs: true })
    for (const name of ['acp_chat_start', 'acp_chat_steer', 'acp_chat_stop', 'acp_chat_close', 'acp_chat_list', 'acp_team_list']) {
      const definition = tools.get(name)
      expect(definition, name).toBeDefined()
      expect((definition!.output as { presentationMeta?: unknown }).presentationMeta, name).toBeUndefined()
    }
    for (const name of ['acp_chat_send', 'acp_workflow']) {
      expect(typeof (tools.get(name)!.output as { presentationMeta?: unknown }).presentationMeta, name).toBe('function')
    }
  })
})
