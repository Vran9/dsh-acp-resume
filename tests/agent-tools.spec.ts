import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { AcpSessionPool, type BackendSpec } from '../src/pool.ts'
import { compilePlan } from '../src/plan.ts'
import { agentTools, buildDelegatePlan } from '../src/agent-tools.ts'
import { AGENT_CATALOG_INSTRUCTIONS } from '../src/team-prompt.ts'
import type { AgentCatalogItem } from '../src/agent-catalog.ts'
import { nodeSpawn } from './helpers/node-spawn.ts'

const mockServer = fileURLToPath(new URL('./mock-acp-server.ts', import.meta.url))
const dirs: string[] = []
const pools: AcpSessionPool[] = []
afterEach(async () => {
  await Promise.allSettled(pools.splice(0).map(p => p.disposeAll()))
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const catalogItem: AgentCatalogItem = {
  role: 'intel_analyst', agent_id: 'intel-analyst', name: '情报研判专家',
  description: '评估漏洞情报风险', runtime_kind: 'builtin_acp',
  use_when: ['研判风险'], avoid_when: ['下发策略'],
  builtin_skills: [], supported_modes: ['chat', 'delegate', 'workflow'],
  jobs: [{
    job_id: 'intel_risk', job_revision: 1, name: '漏洞情报研判',
    required_inputs: [], optional_inputs: [], outputs: [], skills: [], tools: [], read_only: true,
  }],
  available: true, unavailable_reasons: [],
}

function toolContext(session = 'session-1', signal = new AbortController().signal): ToolRunContext {
  return { signal, agent: { id: session }, callId: 'call-1', rootCallId: 'call-1' } as unknown as ToolRunContext
}

function respond(url: string, init: RequestInit, routes: Record<string, (body?: any) => any>): Response {
  const path = new URL(url).pathname
  const key = Object.keys(routes).find(k => path.endsWith(k))
  if (!key) return new Response(JSON.stringify({ code: 404, msg: 'not found' }), { status: 404 })
  const body = init.body ? JSON.parse(String(init.body)) : undefined
  return new Response(JSON.stringify({ code: 0, data: routes[key](body) }))
}

describe('agent tools (AD unified catalog)', () => {
  it('defaults conversational expert collaboration to agent_chat', () => {
    const tools = agentTools({ pool: {} as AcpSessionPool, env: {}, send: fetch, registerConnectionBackend: () => 'backend' })
    const chat = tools.find(t => t.name === 'agent_chat')!
    const delegate = tools.find(t => t.name === 'agent_delegate')!
    expect(chat.description).toContain('默认入口')
    expect(delegate.description).toContain('优先用 agent_chat')
    expect(AGENT_CATALOG_INSTRUCTIONS).toContain('默认优先用 agent_chat')
    expect(AGENT_CATALOG_INSTRUCTIONS).toContain('supported_modes 不含 chat')
  })

  it('agent_discover returns safe catalog with supported modes and no endpoint', async () => {
    const env = { DSH_EXECUTION_TENANT: 'default', DSH_EXECUTION_BASE_URL: 'http://ad.local', DSH_PLUGIN_TOKEN: 'plugin-token' }
    const xdrItem: AgentCatalogItem = {
      role: 'ext_xdr_alert_analyze_agent', agent_id: 'ext-xdr-alert-analyze-agent', name: 'XDR告警分析智能体',
      description: '安全事件、告警分析', runtime_kind: 'builtin_acp',
      use_when: [], avoid_when: [], builtin_skills: [], supported_modes: ['chat', 'delegate', 'workflow'],
      jobs: [{
        job_id: 'general_v1', job_revision: 1, name: '通用任务',
        required_inputs: [], optional_inputs: [], outputs: [], skills: [], tools: [], read_only: true,
      }],
      available: true, unavailable_reasons: [],
    }
    const called: string[] = []
    const send = (async (url: string) => {
      called.push(url)
      return respond(url, {}, {
        '/execution/roles': () => ({ roles: {}, catalog: [catalogItem, xdrItem], catalog_revision: 'rev-1' }),
      })
    }) as typeof fetch
    const pool = new AcpSessionPool({
      specBase: { command: process.execPath, args: [mockServer], permission: 'reject', env: {}, disposeEofGraceMs: 200, disposeGraceMs: 200, spawn: nodeSpawn },
      registryPath: join(mkdtempSync(join(tmpdir(), 'agent-tools-')), 'registry.json'),
      idleTimeoutMs: 600_000,
    })
    pools.push(pool)
    const tools = agentTools({ pool, env, send, registerConnectionBackend: () => 'ad_intel_analyst' })
    const discover = tools.find(t => t.name === 'agent_discover')!
    const out = await discover.execute({ mode: 'chat', query: '情报' }, toolContext()) as { text: string }
    const parsed = JSON.parse(out.text)
    expect(parsed.catalog_revision).toBe('rev-1')
    expect(parsed.agents).toHaveLength(1)
    expect(parsed.agents[0]).toMatchObject({ agent_id: 'intel-analyst', supported_modes: ['chat', 'delegate', 'workflow'] })
    expect(out.text).not.toContain('endpoint')
    expect(called.some(u => u.endsWith('/execution/roles'))).toBe(true)
    const spaced = await discover.execute({ mode: 'chat', query: 'XDR 告警' }, toolContext()) as { text: string }
    expect(JSON.parse(spaced.text).agents.map((a: any) => a.agent_id)).toEqual(['ext-xdr-alert-analyze-agent'])
    const fullWidth = await discover.execute({ query: 'XDR　告警' }, toolContext()) as { text: string }
    expect(JSON.parse(fullWidth.text).agents.map((a: any) => a.agent_id)).toEqual(['ext-xdr-alert-analyze-agent'])
  })

  it('buildDelegatePlan maps required inputs and keeps single-step dynamic plan', () => {
    const plan = buildDelegatePlan({
      ...catalogItem,
      jobs: [{ ...catalogItem.jobs[0], required_inputs: ['scope', 'evidence', 'message_id'] }],
    }, { ...catalogItem.jobs[0], required_inputs: ['scope', 'evidence', 'message_id'] }, { hasEntity: true }) as any
    expect(plan.mode).toBe('dynamic')
    expect(plan.pipeline.stages[0]).toMatchObject({ id: 'work', kind: 'member', agent: 'intel_analyst', job_id: 'intel_risk' })
    expect(plan.inputs).toMatchObject({ scope: 'scope.v1', evidence: 'evidence.v1', message_id: 'message_id.v1' })
    expect(plan.pipeline.stages[0].inputs).toMatchObject({ scope: '$input.scope', evidence: '$input.evidence', message_id: '$input.message_id' })
    expect(plan.limits).toEqual({ max_calls: 1, max_rework: 0, max_depth: 1 })
  })

  it('agent_delegate auto-binds message context, registers and starts Temporal run', async () => {
    const env = { DSH_EXECUTION_TENANT: 'default', DSH_EXECUTION_BASE_URL: 'http://ad.local', DSH_PLUGIN_TOKEN: 'plugin-token' }
    let postedPlan: any
    let registeredBody: any
    const send = (async (url: string, init: RequestInit = {}) => {
      return respond(url, init, {
        '/execution/roles': () => ({ roles: { intel_analyst: { family: 'builtin', read_only: true, isolated: false } }, catalog: [catalogItem], catalog_revision: 'rev-1' }),
        '/execution/chat-context': () => ({ dsh_session_id: 'session-1', session_id: 'chat-1', subject: 'u1', message_found: true, message_id: 'evt-1', next_task_index: 0 }),
        '/execution/chat-plans': (body: any) => { registeredBody = body; postedPlan = body.plan; return { run_id: 'run-1' } },
        '/execution/runs/run-1/context': () => ({
          run_id: 'run-1', session_id: 'session-1', tenant: 'default', subject: 'u1', status: 'queued',
          input: { request: { text: '分析漏洞', sha256: 'sha' }, evidence: { message_id: 'evt-1', session_id: 'chat-1' } },
          engine: 'temporal', report_version: 2,
          orchestration: {
            capability: 'async_decision_v1', plan: postedPlan,
            grants: { intel_analyst: { family: 'builtin', read_only: true, isolated: false } },
          },
        }),
      })
    }) as typeof fetch
    const started: any[] = []
    const client = {
      start: async (input: any) => { started.push(input); return { workflowId: 'wf-1', temporalRunId: 'tr-1', existed: false } },
      query: async () => ({ status: 'running', generation: 1 }),
      signal: async () => {},
    }
    const pool = new AcpSessionPool({
      specBase: { command: process.execPath, args: [mockServer], permission: 'reject', env: {}, disposeEofGraceMs: 200, disposeGraceMs: 200, spawn: nodeSpawn },
      registryPath: join(mkdtempSync(join(tmpdir(), 'agent-tools-delegate-')), 'registry.json'),
      idleTimeoutMs: 600_000,
    })
    pools.push(pool)
    const tools = agentTools({ pool, env, send, client: client as any, registerConnectionBackend: () => 'ad_intel_analyst' })
    const delegate = tools.find(t => t.name === 'agent_delegate')!
    const out = await delegate.execute({ agent_id: 'intel-analyst', title: ' 研判漏洞风险 ' }, toolContext()) as { text: string }
    const parsed = JSON.parse(out.text)
    expect(parsed).toMatchObject({ status: 'accepted', run_id: 'run-1', workflow_id: 'wf-1', agent_id: 'intel-analyst', role: 'intel_analyst', job_id: 'intel_risk', message_id: 'evt-1', task_index: 0 })
    expect(registeredBody).toMatchObject({ message_id: 'evt-1', task_index: 0, title: '研判漏洞风险' })
    expect(postedPlan.mode).toBe('dynamic')
    expect(postedPlan).not.toHaveProperty('title')
    expect(started).toHaveLength(1)
    expect(started[0].runId).toBe('run-1')
  })

  it('agent_plan register passes title as a sibling field without changing the plan', async () => {
    const env = { DSH_EXECUTION_TENANT: 'default', DSH_EXECUTION_BASE_URL: 'http://ad.local', DSH_PLUGIN_TOKEN: 'plugin-token' }
    let registeredBody: any
    const send = (async (url: string, init: RequestInit = {}) => {
      return respond(url, init, {
        '/execution/roles': () => ({ roles: { intel_analyst: { family: 'builtin', read_only: true, isolated: false } }, catalog: [catalogItem], catalog_revision: 'rev-1' }),
        '/execution/chat-context': () => ({ dsh_session_id: 'session-1', session_id: 'chat-1', subject: 'u1', message_found: true, message_id: 'evt-2', next_task_index: 0 }),
        '/execution/chat-plans': (body: any) => { registeredBody = body; return { run_id: 'run-2' } },
      })
    }) as typeof fetch
    const pool = new AcpSessionPool({
      specBase: { command: process.execPath, args: [mockServer], permission: 'reject', env: {}, disposeEofGraceMs: 200, disposeGraceMs: 200, spawn: nodeSpawn },
      registryPath: join(mkdtempSync(join(tmpdir(), 'agent-tools-plan-title-')), 'registry.json'),
      idleTimeoutMs: 600_000,
    })
    pools.push(pool)
    const tools = agentTools({ pool, env, send, registerConnectionBackend: () => 'ad_intel_analyst' })
    const planTool = tools.find(t => t.name === 'agent_plan')!
    const plan = buildDelegatePlan(catalogItem, catalogItem.jobs[0]!, { hasEntity: false })
    const out = await planTool.execute({ action: 'register', plan: JSON.stringify(plan), title: '漏洞情报研判' }, toolContext()) as { text: string }
    expect(JSON.parse(out.text)).toMatchObject({ status: 'registered', run_id: 'run-2' })
    expect(registeredBody).toMatchObject({ message_id: 'evt-2', task_index: 0, title: '漏洞情报研判' })
    expect(registeredBody.plan).not.toHaveProperty('title')
  })

  it('compiles general delegates and mixed pipelines, preserving the selected job and upstream bindings', () => {
    const job = { ...catalogItem.jobs[0]!, job_id: 'general_v1', contract_mode: 'general_v1', capability_id: 'general_v1', input_schema: { type: 'object' } }
    const agent = { ...catalogItem, role: 'writer', runtime_kind: 'managed_acp', jobs: [job] }
    const plan = buildDelegatePlan(agent, job, { hasEntity: true }) as any
    const grants = { writer: { family: 'test', read_only: true, meta: { agent_id: 'writer', job_id: job.job_id, capability_id: job.capability_id } },
      intel_analyst: { family: 'test', read_only: true, meta: { job_id: 'intel_risk' } } }
    expect(compilePlan(plan, grants).manifest.members[0]?.meta).toMatchObject({
      job_id: 'general_v1', bindings: { request: '$input.request', context: '$input.context' } })
    const node = plan.pipeline.stages[0]
    const parallel = compilePlan({ ...plan, limits: { ...plan.limits, max_calls: 2 },
      pipeline: { ...plan.pipeline, stages: [{ id: node.id, pattern: 'parallel_channels', join: 'all',
        agents: ['writer', 'intel_analyst'], inputs: { request: '$input.request' }, output: node.output }] } }, grants)
    expect(parallel.manifest.members.map(member => member.meta.job_id)).toEqual(['general_v1', 'intel_risk', undefined])
    node.depends_on = ['review']
    node.inputs.upstream = 'review.output'
    plan.pipeline.stages.unshift({ id: 'review', kind: 'member', agent: 'intel_analyst', job_id: 'intel_risk', inputs: { request: '$input.request' }, output: 'review.v1' })
    plan.limits.max_calls = 2
    for (const mode of ['dynamic', 'fixed']) {
      const run = compilePlan({ ...plan, mode }, grants)
      expect(run.calls).toBe(2)
      expect(run.manifest.members[1]?.meta).toMatchObject({ job_id: 'general_v1', bindings: { upstream: 'review.output' } })
    }
    const old = buildDelegatePlan(agent, { ...job, job_id: 'default', capability_id: 'default', contract_mode: 'simple', required_inputs: ['task'] }) as any
    expect(old.pipeline.stages[0].inputs.task).toBe('$input.message')
    expect(compilePlan(old, grants).calls).toBe(1)
  })

  it('renews managed chat grants for prompt and load without persisting them in the pool', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'managed-chat-'))
    dirs.push(dir)
    const env = { DSH_EXECUTION_BASE_URL: 'http://ad.local', DSH_PLUGIN_TOKEN: 'plugin-token', MANAGED_MODE: 'chat',
      MANAGED_LOG: join(dir, 'wire.log'), MANAGED_SESSION_FILE: join(dir, 'mock.json') }
    let serial = 0
    const send = (async (url: string, init: RequestInit = {}) => respond(url, init, {
      '/execution/agent-connection': () => ({
        agent_id: 'writer', role: 'writer', runtime_kind: 'managed_acp', supported_modes: ['chat'],
        connection: { kind: 'managed_acp', endpoint_url: 'ws://general/acp', managed_binding: {
          purpose: 'chat', agent_id: 'writer', agent_version: 1, definition_hash: 'abc', run_id: 'chat:session-1', grant: 'secret-' + ++serial,
        } },
      }),
    })) as typeof fetch
    const registryPath = join(dir, 'registry.json')
    const specBase = { command: process.execPath, args: [fileURLToPath(new URL('./mock-managed-acp-server.ts', import.meta.url))],
      permission: 'reject' as const, env, disposeEofGraceMs: 200, disposeGraceMs: 200, spawn: nodeSpawn }
    const pool = new AcpSessionPool({ specBase, registryPath, idleTimeoutMs: 600_000 })
    pools.push(pool)
    pool.registerBackend({ name: 'writer', description: 'writer', specBase })
    const chat = agentTools({ pool, env, send, registerConnectionBackend: () => 'writer', workspaceDirFor: () => dir }).find(t => t.name === 'agent_chat')!
    const first = await chat.execute({ agent_id: 'writer', message: '你好' }, toolContext()) as any
    expect(first.text).toContain('直接回复')
    expect(first.text).not.toContain('secret-')
    await pool.close(first.chat_id)
    const args = { agent_id: 'writer', message: '继续', chat_id: first.chat_id }
    await chat.execute(args, toolContext())
    await expect(chat.execute(args, toolContext('other'))).rejects.toThrow()
    expect(readFileSync(registryPath, 'utf8')).not.toContain('secret-')
    const wire = readFileSync(env.MANAGED_LOG, 'utf8').trim().split('\n').map(s => JSON.parse(s))
    expect(wire.filter(m => m.method.startsWith('session/')).map(m => m.meta?.managed_agent_v1?.grant).filter(Boolean))
      .toEqual(['secret-1', 'secret-1', 'secret-2', 'secret-2'])
  })

  it('agent_chat uses AD-resolved connection dynamically and supports follow-up chat_id', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agent-tools-chat-'))
    dirs.push(dir)
    const env = { DSH_EXECUTION_TENANT: 'default', DSH_EXECUTION_BASE_URL: 'http://ad.local', DSH_PLUGIN_TOKEN: 'plugin-token', MOCK_TEXT: '第一轮答复' }
    const send = (async (url: string, init: RequestInit = {}) => respond(url, init, {
      '/execution/agent-connection': () => ({
        agent_id: 'intel-analyst', role: 'intel_analyst', name: '情报研判专家', runtime_kind: 'builtin_acp',
        supported_modes: ['chat', 'delegate', 'workflow'],
        connection: { kind: 'builtin_acp', backend: 'intel-analyst', endpoint_url: 'ws://acp-intel:9000/acp', protocol: 'acp', permission: 'reject',
          tool_binding: { runtime_kind: 'builtin_acp', agent_id: 'intel-analyst', role: 'intel_analyst', job_id: '', purpose: 'chat', run_id: 'chat:session-1', call_id: '', grant: 'tool-grant-1' } },
      }),
    })) as typeof fetch
    const pool = new AcpSessionPool({
      specBase: { command: process.execPath, args: [mockServer], permission: 'reject', env, disposeEofGraceMs: 200, disposeGraceMs: 200, spawn: nodeSpawn },
      registryPath: join(dir, 'registry.json'),
      idleTimeoutMs: 600_000,
    })
    pools.push(pool)
    const registerConnectionBackend = (connection: any) => {
      const name = `ad_${connection.role}`
      const spec: BackendSpec = {
        name, description: connection.name,
        specBase: {
          command: process.execPath, args: [mockServer], permission: 'reject', env,
          disposeEofGraceMs: 200, disposeGraceMs: 200, spawn: nodeSpawn,
        },
      }
      pool.registerBackend(spec)
      return name
    }
    const tools = agentTools({ pool, env, send, registerConnectionBackend, workspaceDirFor: () => dir })
    const chat = tools.find(t => t.name === 'agent_chat')!
    const first = JSON.parse((await chat.execute({ agent_id: 'intel-analyst', message: '你好' }, toolContext()) as { text: string }).text)
    expect(first).toMatchObject({ agent_id: 'intel-analyst', reply: '第一轮答复' })
    expect(first.chat_id).toMatch(/^chat-/)
    const second = JSON.parse((await chat.execute({ agent_id: 'intel-analyst', message: '继续', chat_id: first.chat_id }, toolContext()) as { text: string }).text)
    expect(second.chat_id).toBe(first.chat_id)
    expect(second.reply).toBe('第一轮答复')
  })

  it('renews builtin chat tool_binding grants for prompt and load without persisting them', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'builtin-chat-'))
    dirs.push(dir)
    const env = { DSH_EXECUTION_BASE_URL: 'http://ad.local', DSH_PLUGIN_TOKEN: 'plugin-token', MANAGED_MODE: 'chat',
      MANAGED_ALLOW_UNBOUND: '1', MANAGED_LOG: join(dir, 'wire.log'), MANAGED_SESSION_FILE: join(dir, 'mock.json') }
    let serial = 0
    const send = (async (url: string, init: RequestInit = {}) => respond(url, init, {
      '/execution/agent-connection': () => ({
        agent_id: 'intel-analyst', role: 'intel_analyst', runtime_kind: 'builtin_acp', supported_modes: ['chat', 'delegate', 'workflow'],
        connection: { kind: 'builtin_acp', backend: 'intel-analyst', endpoint_url: 'ws://builtin/intel', protocol: 'acp', permission: 'reject',
          tool_binding: { runtime_kind: 'builtin_acp', agent_id: 'intel-analyst', role: 'intel_analyst', job_id: '', purpose: 'chat',
            run_id: 'chat:session-1', call_id: '', grant: 'secret-' + ++serial } },
      }),
    })) as typeof fetch
    const registryPath = join(dir, 'registry.json')
    const specBase = { command: process.execPath, args: [fileURLToPath(new URL('./mock-managed-acp-server.ts', import.meta.url))],
      permission: 'reject' as const, env, disposeEofGraceMs: 200, disposeGraceMs: 200, spawn: nodeSpawn }
    const pool = new AcpSessionPool({ specBase, registryPath, idleTimeoutMs: 600_000 })
    pools.push(pool)
    pool.registerBackend({ name: 'intel-analyst', description: 'intel', specBase })
    const chat = agentTools({ pool, env, send, registerConnectionBackend: () => 'intel-analyst', workspaceDirFor: () => dir }).find(t => t.name === 'agent_chat')!
    const first = await chat.execute({ agent_id: 'intel-analyst', message: '你好' }, toolContext()) as any
    expect(first.text).toContain('直接回复')
    expect(first.text).not.toContain('secret-')
    await pool.close(first.chat_id)
    const args = { agent_id: 'intel-analyst', message: '继续', chat_id: first.chat_id }
    await chat.execute(args, toolContext())
    await expect(chat.execute(args, toolContext('other'))).rejects.toThrow()
    expect(readFileSync(registryPath, 'utf8')).not.toContain('secret-')
    expect(readFileSync(registryPath, 'utf8')).not.toContain('tool_binding')
    const wire = readFileSync(env.MANAGED_LOG, 'utf8').trim().split('\n').map(s => JSON.parse(s))
    expect(wire.filter(m => m.method.startsWith('session/')).map(m => m.meta?.tool_binding?.grant).filter(Boolean))
      .toEqual(['secret-1', 'secret-1', 'secret-2', 'secret-2'])
  })
})
