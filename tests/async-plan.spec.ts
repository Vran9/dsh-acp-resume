import { test, expect, vi } from 'vitest'
import { planRequest } from '../src/async-plan.js'
import { compilePlan } from '../src/plan.js'
import { asyncPlanTool } from '../src/tools.js'

const plan={api_version:'dsh.plan/v1',id:'example',version:1,mode:'fixed',inputs:{source:'text.v1'},limits:{max_calls:2,max_rework:1,max_depth:1},
pipeline:{pattern:'combined_pipeline',stages:[{id:'work',kind:'member',agent:'writer',inputs:{source:'$input.source'},output:'text.v1'}]},result:'work.output'}
const grants={writer:{family:'alpha',read_only:true}}
const data={run_id:'run',session_id:'session',tenant:'tenant',subject:'person',status:'queued',input:{source:'abc'},engine:'temporal',report_version:2,orchestration:{capability:'async_decision_v1',plan,grants}}
const env={DSH_EXECUTION_TENANT:'tenant',DSH_EXECUTION_CONTEXT_URL_TEMPLATE:'http://127.0.0.1/product-b/{tenant}/task/{run_id}', DSH_EXECUTION_ROLES_URL:'http://127.0.0.1/roles', DSH_PLUGIN_TOKEN:'test-token'}
const client={start:vi.fn(async()=>({workflowId:'workflow',temporalRunId:'temporal',existed:false})),query:vi.fn(),signal:vi.fn()}
function product(extra={}){
 return vi.fn(async(url: string)=>new Response(JSON.stringify({code:0,data:url.endsWith('/roles') ? { roles: grants } : {...data,...extra}})))
}
test('portable product adapter starts and signals without any status query',async()=>{
 expect(asyncPlanTool().name).toBe('acp_plan')
 const send=product()
 expect(await planRequest({action:'start',runId:'run'},'session',env,client,send)).toMatchObject({status:'accepted'})
 expect(send).toHaveBeenCalledWith('http://127.0.0.1/product-b/tenant/task/run',expect.anything())
 const decision={gate_id:'g',kind:'planning',member_id:'m'}
 const req={action:'resume',runId:'run',decisionId:'d',expectedGeneration:2,gateId:'g',answer:'["writer"]'}
 expect(await planRequest(req,'session',env,client,product({status:'blocked',generation:2,decision}))).toMatchObject({status:'submitted'})
 expect(client.query).not.toHaveBeenCalled()
 expect(client.signal).toHaveBeenCalledTimes(1)
 await expect(planRequest(req,'session',env,client,product({generation:2,decision:{...decision,kind:'human'}}))).rejects.toThrow(/approval/)
 await expect(planRequest(req,'session',env,client,product({generation:3,decision}))).rejects.toThrow(/stale/)
 expect(client.signal).toHaveBeenCalledTimes(1)
})
test('transient GET failures are retried before failing the plan request', async () => {
  let contextCalls = 0
  const send = vi.fn(async (url: string) => {
    if (url.endsWith('/roles')) return new Response(JSON.stringify({ code: 0, data: { roles: grants } }))
    contextCalls++
    if (contextCalls < 3) throw new TypeError('fetch failed')
    return new Response(JSON.stringify({ code: 0, data }))
  })
  const out = await planRequest({ action: 'start', runId: 'run' }, 'session', env, client, send)
  expect(out).toMatchObject({ status: 'accepted' })
  expect(contextCalls).toBe(3)
})
test('missing control ids bind to the fresh gate while explicit stale values still fail',async()=>{
 const decision={gate_id:'g',kind:'planning',member_id:'m'}
 const signal=vi.fn(async()=>undefined)
 const freshClient={...client,signal}
 const out=await planRequest({action:'resume',runId:'run',answer:'["writer"]'},'session',env,freshClient as any,product({status:'blocked',generation:2,decision}))
 expect(out).toMatchObject({status:'submitted',run_id:'run',decision_id:'resume:run:g:2:m'})
 expect(signal).toHaveBeenCalledWith('tenant','run',expect.objectContaining({action:'resume',expectedGeneration:2,gateId:'g'}))
 await expect(planRequest({action:'resume',runId:'run',gateId:'other'},'session',env,freshClient as any,product({status:'blocked',generation:2,decision}))).rejects.toThrow(/stale/)
})
test('human resume auto-binds trusted gate credentials and opaque artifacts',async()=>{
 const artifacts=[{
   artifact_key:'delivery_receipt',type:'delivery.receipt.v1',gate_id:'g',generation:2,digest:'d',card_id:'7',
   summary:'submitted',ref:{plan_id:'dlv_1'},content:{state:'submitted'},
 }]
 const decision={gate_id:'g',card_id:'7',kind:'human',answered:true,answer:'approve',proof:'secret-proof',digest:'d',artifacts}
 const signal=vi.fn(async()=>undefined)
 const forged={
   action:'resume',runId:'run',gateId:'g',cardId:'999',proof:'forged-proof',answer:'cancel',
   artifacts:[{artifact_key:'forged'}],
 }
 const out=await planRequest(forged as any,'session',env,{...client,signal} as any,product({status:'blocked',generation:2,decision}))
 expect(out).toMatchObject({status:'submitted',decision_id:'resume:run:g:2:7'})
 expect(signal).toHaveBeenCalledTimes(1)
 const control=signal.mock.calls[0][2] as any
 expect(control).toMatchObject({gateId:'g',expectedGeneration:2,cardId:'7',answer:'approve',proof:'secret-proof'})
 expect(control.artifacts).toEqual(artifacts)

 const invalidSignal=vi.fn(async()=>undefined)
 await expect(planRequest(
   {action:'resume',runId:'run'},'session',env,{...client,signal:invalidSignal} as any,
   product({status:'blocked',generation:2,decision:{...decision,artifacts:['not-an-object']}}),
 )).rejects.toThrow(/invalid gate artifacts/)
 expect(invalidSignal).not.toHaveBeenCalled()
})

test('wrong owner, mutable start, unapproved write, unknown data and cycle fail closed',async()=>{
 await expect(planRequest({action:'start',runId:'run'},'other',env,client,product())).rejects.toThrow(/untrusted/)
 await expect(planRequest({action:'start',runId:'run',plan:'replacement'},'session',env,client,product())).rejects.toThrow(/replace/)
 expect(()=>compilePlan(plan,{writer:{family:'alpha'}})).toThrow(/approval/)
 const patch=(v:object)=>({...plan,pipeline:{...plan.pipeline,stages:[{...plan.pipeline.stages[0],...v}]}})
 expect(()=>compilePlan(patch({inputs:{x:'$input.private'}}),grants)).toThrow(/undeclared/)
 expect(()=>compilePlan(patch({depends_on:['work']}),grants)).toThrow(/forward/)
 expect(()=>compilePlan(patch({extra:true}),grants)).toThrow(/invalid plan/)
})

test('dynamic chat registration uses configurable/default backend URL and preserves task index', async () => {
  const dynamicPlan = { ...plan, mode: 'dynamic' }
  const env2 = { ...env, DSH_EXECUTION_BASE_URL: 'http://127.0.0.1:9999', DSH_PLAN_ENABLED: '1', DSH_PLAN_GRANTS: JSON.stringify(grants) }
  const send = product({ run_id: undefined })
  send.mockImplementation(async (url: string) => new Response(JSON.stringify({ code: 0, data: url.endsWith('/roles') ? { roles: grants } : url.endsWith('/chat-plans') ? { run_id: 'reg-run' } : data })))
  const result = await planRequest({ action: 'register', plan: dynamicPlan, messageId: 'msg-1', taskIndex: 2 }, 'session', env2, client, send)
  expect(result).toMatchObject({ status: 'registered', run_id: 'reg-run' })
  const call = send.mock.calls.at(-1) as any[]
  expect(call[0]).toBe('http://127.0.0.1:9999/api/v1/ad-dispatch/execution/chat-plans')
  expect(JSON.parse(call[1].body)).toMatchObject({ message_id: 'msg-1', task_index: 2 })
  await expect(planRequest({ action: 'register', plan: dynamicPlan, messageId: 'msg-1', taskIndex: 0 }, 'session', { ...env2, DSH_PLAN_ENABLED: 'drain' }, client, send)).resolves.toMatchObject({status:'registered'})
})

test('status returns fresh decision without approval proof and never exposes grants', async () => {
  const decision = { gate_id: 'g', card_id: '7', kind: 'human', answered: true, answer: 'approve', proof: 'secret-proof', digest: 'd',
    artifacts: [{ artifact_key: 'delivery_receipt', type: 'delivery.receipt.v1', summary: 'submitted-secret-summary' }] }
  const query = vi.fn(async () => ({ status: 'blocked', generation: 2, blocked: { gateId: 'g', kind: 'human', memberId: 'm', stepKey: 'm', role: 'r', reason: 'wait', resumeStatus: 'blocked' }, syncError: '' }))
  const statusClient = { ...client, query }
  const out = await planRequest({ action: 'status', runId: 'run' }, 'session', env, statusClient as any, product({ status: 'blocked', generation: 2, decision }))
  expect(out).toMatchObject({ status: 'blocked', run_status: 'blocked', generation: 2 })
  expect((out as any).decision.proof).toBeUndefined()
  expect((out as any).decision.artifacts).toBeUndefined()
  expect((out as any).decision.card_id).toBe('7')
  expect(JSON.stringify(out)).not.toContain('secret-proof')
  expect(JSON.stringify(out)).not.toContain('submitted-secret-summary')
})

test('coordinator session can read/control a chat run but cannot start it', async () => {
  const coordinatorData = { ...data, coordinator_session_id: 'coord-session' }
  const query = vi.fn(async () => ({ status: 'blocked', generation: 2, blocked: { gateId: 'g', kind: 'human', memberId: 'm', stepKey: 'm', role: 'r', reason: 'wait', resumeStatus: 'blocked' }, syncError: '' }))
  const coordinatorClient = { ...client, query }
  const out = await planRequest({ action: 'status', runId: 'run' }, 'coord-session', env, coordinatorClient as any, product(coordinatorData))
  expect(out).toMatchObject({ run_id: 'run', status: 'blocked' })
  await expect(planRequest({ action: 'start', runId: 'run' }, 'coord-session', env, coordinatorClient as any, product(coordinatorData))).rejects.toThrow(/start/)
})

test('discover and preview read managed roles from AD roles endpoint with plugin token', async () => {
  const rolesEnv = {
    DSH_EXECUTION_TENANT: 'tenant',
    DSH_EXECUTION_BASE_URL: 'http://127.0.0.1:9999',
    DSH_PLUGIN_TOKEN: 'plugin-token',
  }
  const roles = {
    writer: { family: 'alpha', read_only: true, isolated: false },
    managed_reviewer: { family: 'deepseek', read_only: true, isolated: true },
  }
  const calls: any[] = []
  const send = vi.fn(async (url: string, init?: any) => {
    calls.push({ url, init })
    if (url.endsWith('/api/v1/ad-dispatch/execution/roles')) {
      return new Response(JSON.stringify({ code: 0, data: { roles } }))
    }
    throw new Error('unexpected url ' + url)
  }) as any
  const discovered = await planRequest({ action: 'discover' }, 'session', rolesEnv, client, send)
  expect((discovered as any).roles).toEqual(['managed_reviewer', 'writer'])
  expect(calls[0].url).toBe('http://127.0.0.1:9999/api/v1/ad-dispatch/execution/roles')
  expect(calls[0].init.headers.Authorization).toBe('Bearer plugin-token')
  expect(calls[0].init.headers['x-ad-dispatch-tenant']).toBe('tenant')

  const managedPlan = {
    ...plan,
    pipeline: { pattern: 'combined_pipeline', stages: [{ id: 'work', kind: 'member', agent: 'managed_reviewer', inputs: { source: '$input.source' }, output: 'text.v1' }] },
  }
  const preview = await planRequest({ action: 'preview', plan: JSON.stringify(managedPlan) }, 'session', rolesEnv, client, send) as any
  expect(preview).toMatchObject({ calls: 1 })
  // Preview (safe projection) and start (full frozen grant meta) share one plan hash.
  const full = compilePlan(managedPlan, {
    managed_reviewer: {
      family: 'deepseek', read_only: true, isolated: true,
      meta: { source: 'managed_agent', runtime_kind: 'managed_acp', agent_id: 'managed-reviewer', agent_version: 2, definition_hash: 'h', isolated: true },
    },
  })
  expect(preview.hash).toBe(full.planHash)
})

test('start passes frozen managed grant meta into manifest and rejects revoked or incomplete grants', async () => {
  const frozenMeta = {
    source: 'managed_agent', runtime_kind: 'managed_acp', isolated: true,
    agent_id: 'managed-reviewer', agent_version: 2, definition_hash: 'hash-v2',
    runtime_id: 'general-runtime', job_id: 'review', job_revision: 1, capability_id: 'cap.review', schema_version: 1,
  }
  const managedPlan = {
    ...plan,
    pipeline: { pattern: 'combined_pipeline', stages: [{ id: 'work', kind: 'member', agent: 'managed_reviewer', inputs: { source: '$input.source' }, output: 'text.v1' }] },
  }
  const data2 = {
    ...data,
    orchestration: {
      capability: 'async_decision_v1', plan: managedPlan,
      grants: { managed_reviewer: { family: 'deepseek', read_only: true, isolated: true, meta: frozenMeta } },
    },
  }
  const startClient = { start: vi.fn(async () => ({ workflowId: 'wf', temporalRunId: 't', existed: false })), query: vi.fn(), signal: vi.fn() }
  const startSend = vi.fn(async (url: string) => new Response(JSON.stringify({ code: 0, data: url.endsWith('/roles') ? { roles: { managed_reviewer: { family: 'deepseek', read_only: true, isolated: true } } } : data2 }))) as any
  const envStart = { ...env, DSH_EXECUTION_BASE_URL: 'http://127.0.0.1:9999', DSH_EXECUTION_ROLES_URL: 'http://127.0.0.1:9999/execution/roles' }
  // Current catalog authorization is always checked before starting.
  const accepted = await planRequest({ action: 'start', runId: 'run' }, 'session', envStart, startClient as any, startSend) as any
  expect(accepted).toMatchObject({ status: 'accepted', run_id: 'run' })
  const started = startClient.start.mock.calls[0][0]
  expect(started.manifest.members[0].meta).toMatchObject(frozenMeta)
  expect(started.manifest.members[0].meta.managed_binding).toBeUndefined()

  // Authoritative roles endpoint changed authorization -> start rejects.
  const revokedSend = vi.fn(async (url: string) => {
    if (url.endsWith('/execution/roles')) return new Response(JSON.stringify({ code: 0, data: { roles: {} } }))
    return new Response(JSON.stringify({ code: 0, data: data2 }))
  }) as any
  await expect(planRequest({ action: 'start', runId: 'run' }, 'session', { ...envStart, DSH_PLUGIN_TOKEN: 'plugin-token' }, startClient as any, revokedSend)).rejects.toThrow(/disabled or revoked/)
  const changedSend = vi.fn(async (url: string) => {
    if (url.endsWith('/execution/roles')) return new Response(JSON.stringify({ code: 0, data: { roles: { managed_reviewer: { family: 'deepseek', read_only: false, isolated: true } } } }))
    return new Response(JSON.stringify({ code: 0, data: data2 }))
  }) as any
  await expect(planRequest({ action: 'start', runId: 'run' }, 'session', { ...envStart, DSH_PLUGIN_TOKEN: 'plugin-token' }, startClient as any, changedSend)).rejects.toThrow(/authorization changed/)

  // Incomplete managed identity is rejected before starting the workflow.
  const brokenData = {
    ...data,
    orchestration: {
      capability: 'async_decision_v1', plan: managedPlan,
      grants: { managed_reviewer: { family: 'deepseek', read_only: true, isolated: true, meta: { source: 'managed_agent', runtime_kind: 'managed_acp', agent_id: 'managed-reviewer' } } },
    },
  }
  const brokenSend = vi.fn(async (url: string) => new Response(JSON.stringify({ code: 0, data: url.endsWith('/roles') ? { roles: { managed_reviewer: { family: 'deepseek', read_only: true, isolated: true } } } : brokenData }))) as any
  await expect(planRequest({ action: 'start', runId: 'run' }, 'session', envStart, startClient as any, brokenSend)).rejects.toThrow(/managed role grant incomplete/)
})

test('stage job_id overrides default job capability_id while preserving custom capability ids', () => {
  const multiJobPlan = {
    ...plan,
    limits: { max_calls: 2, max_rework: 1, max_depth: 1 },
    pipeline: { pattern: 'combined_pipeline', stages: [
      { id: 'poc_plan', kind: 'member', agent: 'managed_reviewer', job_id: 'poc_plan', inputs: { source: '$input.source' }, output: 'text.v1' },
      { id: 'vuln_verify', kind: 'member', agent: 'managed_reviewer', job_id: 'vuln_verify', depends_on: ['poc_plan'], inputs: { source: '$input.source' }, output: 'text.v1' },
    ] },
    result: 'vuln_verify.output',
  }
  const compiled = compilePlan(multiJobPlan, {
    managed_reviewer: {
      family: 'deepseek', read_only: true, isolated: true,
      meta: { job_id: 'poc_plan', capability_id: 'poc_plan' },
    },
  })
  expect(compiled.manifest.members[0].meta).toMatchObject({ job_id: 'poc_plan', capability_id: 'poc_plan' })
  expect(compiled.manifest.members[1].meta).toMatchObject({ job_id: 'vuln_verify', capability_id: 'vuln_verify' })

  const custom = compilePlan({ ...plan, pipeline: { pattern: 'combined_pipeline', stages: [
    { id: 'work', kind: 'member', agent: 'managed_reviewer', job_id: 'review', inputs: { source: '$input.source' }, output: 'text.v1' },
  ] } }, {
    managed_reviewer: {
      family: 'deepseek', read_only: true, isolated: true,
      meta: { job_id: 'review', capability_id: 'cap.review' },
    },
  })
  expect(custom.manifest.members[0].meta).toMatchObject({ job_id: 'review', capability_id: 'cap.review' })
})

test('built-in expert manifest retains the dedicated backend and selected authorized job', () => {
  const builtinPlan = { ...plan, pipeline: { pattern: 'combined_pipeline', stages: [
    { id: 'work', kind: 'member', agent: 'vuln_verifier', job_id: 'vuln_verify', inputs: { source: '$input.source' }, output: 'text.v1' },
  ] } }
  const meta = { source: 'builtin_agent', runtime_kind: 'builtin_acp', agent_id: 'vuln-verifier', backend: 'vuln-verifier',
    job_id: 'poc_plan', job_names: { poc_plan: '生成 PoC 草案', vuln_verify: '静态审查 PoC' } }
  const compiled = compilePlan(builtinPlan, { vuln_verifier: { family: 'builtin', read_only: true, isolated: false, meta } })
  expect(compiled.manifest.members[0].meta).toMatchObject({ ...meta, job_id: 'vuln_verify' })
})

test('discover fails closed when roles endpoint is unavailable', async () => {
  const fallbackEnv = {
    DSH_EXECUTION_TENANT: 'tenant',
    DSH_EXECUTION_BASE_URL: 'http://127.0.0.1:9999',
    DSH_PLUGIN_TOKEN: 'plugin-token',
    DSH_PLAN_GRANTS: JSON.stringify(grants),
  }
  const send = vi.fn(async () => new Response('no', { status: 404 })) as any
  await expect(planRequest({ action: 'discover' }, 'session', fallbackEnv, client, send)).rejects.toThrow(/404/)
  const explicitEnv = { ...fallbackEnv, DSH_EXECUTION_ROLES_URL: 'http://127.0.0.1:9999/custom/roles' }
  await expect(planRequest({ action: 'discover' }, 'session', explicitEnv, client, send)).rejects.toThrow(/404/)
})

test('start forwards preseeded outputs and when overrides from the frozen snapshot only when present', async () => {
  const preseeded = {
    vuln_verify: {
      output: { verdict: 'confirmed' }, digest: 'a'.repeat(64), status: 'completed',
      source_call_id: 'call-old-v', source_run_id: 'run-old',
    },
  }
  const startClient = {
    start: vi.fn(async () => ({ workflowId: 'wf', temporalRunId: 't', existed: false })),
    query: vi.fn(), signal: vi.fn(),
  }
  const snapshot = {
    capability: 'async_decision_v1', plan, grants,
    preseeded_outputs: preseeded, override_when_stages: ['rule_gen'],
    resume_meta: { source_run_id: 'run-old', target_stage_id: 'rule_gen' },
  }
  const resumed = await planRequest({ action: 'start', runId: 'run' }, 'session', env, startClient as any, product({ orchestration: snapshot }))
  expect(resumed).toMatchObject({ status: 'accepted', run_id: 'run' })
  const startArg = startClient.start.mock.calls[0][0] as any
  expect(startArg.preseeded_outputs).toEqual(preseeded)
  expect(startArg.override_when_stages).toEqual(['rule_gen'])

  // Legacy snapshots without stage-2 keys keep the exact previous payload.
  const legacyClient = {
    start: vi.fn(async () => ({ workflowId: 'wf', temporalRunId: 't', existed: false })),
    query: vi.fn(), signal: vi.fn(),
  }
  await planRequest({ action: 'start', runId: 'run' }, 'session', env, legacyClient as any, product())
  const legacyArg = legacyClient.start.mock.calls[0][0] as any
  expect(legacyArg).not.toHaveProperty('preseeded_outputs')
  expect(legacyArg).not.toHaveProperty('override_when_stages')
})

const planningPlan = {
  api_version: 'dsh.plan/v1', id: 'hybrid_plan', version: 1, mode: 'hybrid',
  inputs: { scope: 'scope.v1' },
  limits: { max_calls: 4, max_rework: 0, max_depth: 2 },
  pipeline: {
    pattern: 'combined_pipeline',
    stages: [{
      id: 'slot', kind: 'planning_slot', inputs: { scope: '$input.scope' }, output: 'plan.v1',
      allowed_agents: ['a', 'b'],
      allowed_patterns: ['member', 'parallel_channels', 'team_of_reviewers', 'builder_verifier'],
      max_stages: 3, max_calls: 3,
    }],
  },
  result: 'slot.output',
}
const planningGrants = {
  a: { family: 'fa', read_only: true },
  b: { family: 'fb', read_only: true },
}

function planningSend(planOverride?: any, grantsOverride?: any) {
  const planValue = planOverride || planningPlan
  const grantsValue = grantsOverride || planningGrants
  const snapshot = {
    ...data, status: 'blocked', generation: 2,
    orchestration: { capability: 'async_decision_v1', plan: planValue, grants: grantsValue },
    decision: { gate_id: 'g', kind: 'planning', member_id: 'slot.plan' },
  }
  return vi.fn(async (url: string) => new Response(JSON.stringify({
    code: 0,
    data: url.endsWith('/roles') ? { roles: grantsValue } : snapshot,
  }))) as any
}

test('planning resume compiles structured subplan into frozen hash + manifest signal', async () => {
  const subplan = {
    stages: [
      { id: 'gather', pattern: 'parallel_channels', agents: ['a', 'b'], join: 'all', inputs: { scope: '$input.scope' }, output: 'info.v1' },
      { id: 'decide', kind: 'member', agent: 'a', depends_on: ['gather'], inputs: { info: 'gather.output' }, output: 'summary.v1' },
    ],
    result: 'decide.output',
  }
  const signal = vi.fn(async () => undefined)
  const submitClient = { ...client, signal }
  const out = await planRequest(
    { action: 'resume', runId: 'run', decisionId: 'dec-sub', expectedGeneration: 2, gateId: 'g', answer: JSON.stringify(subplan) },
    'session', env, submitClient as any, planningSend(),
  ) as any
  expect(out).toMatchObject({ status: 'submitted', run_id: 'run' })
  expect(signal).toHaveBeenCalledTimes(1)
  const control = signal.mock.calls[0][2] as any
  expect(control.subplan).toMatchObject({ result: 'decide.output' })
  expect(control.subplan.stages).toEqual(subplan.stages)
  expect(control.subplan.subplan_hash).toMatch(/^[a-f0-9]{64}$/)
  expect(control.subplan.manifest.members).toHaveLength(4)
  expect(control.subplan.manifest.members.map((m: any) => m.member_id).sort()).toEqual(['decide', 'gather', 'gather.a', 'gather.b'])

  // Explicit subplan field is accepted as well when answer is omitted.
  const signal2 = vi.fn(async () => undefined)
  const out2 = await planRequest(
    { action: 'resume', runId: 'run', decisionId: 'dec-sub-2', expectedGeneration: 2, gateId: 'g', subplan },
    'session', env, { ...client, signal: signal2 } as any, planningSend(),
  ) as any
  expect(out2).toMatchObject({ status: 'submitted' })
  expect((signal2.mock.calls[0][2] as any).subplan.subplan_hash).toBe(control.subplan.subplan_hash)
})

test('planning resume keeps legacy role array answer unchanged', async () => {
  const signal = vi.fn(async () => undefined)
  const out = await planRequest(
    { action: 'resume', runId: 'run', decisionId: 'dec-legacy-1', expectedGeneration: 2, gateId: 'g', answer: '["a"]' },
    'session', env, { ...client, signal } as any, planningSend(),
  ) as any
  expect(out).toMatchObject({ status: 'submitted' })
  const control = signal.mock.calls[0][2] as any
  expect(control.answer).toBe('["a"]')
  expect(control.subplan).toBeUndefined()
})

test('planning resume rejects subplans violating whitelist, budget, patterns, gate, nesting or stages', async () => {
  const attempt = (candidate: any, planOverride?: any, grantsOverride?: any) => {
    const signal = vi.fn(async () => undefined)
    return {
      signal,
      promise: planRequest(
        { action: 'resume', runId: 'run', decisionId: 'dec-bad', expectedGeneration: 2, gateId: 'g', answer: JSON.stringify(candidate) },
        'session', env, { ...client, signal } as any, planningSend(planOverride, grantsOverride),
      ),
    }
  }
  const memberSub = (agent: string) => ({
    stages: [{ id: 'work', kind: 'member', agent, inputs: { scope: '$input.scope' }, output: 'out.v1' }],
    result: 'work.output',
  })
  let call = attempt(memberSub('c'))
  await expect(call.promise).rejects.toThrow(/allowed_agents/)
  expect(call.signal).not.toHaveBeenCalled()

  call = attempt(memberSub('a'), planningPlan, { a: { family: 'fa', read_only: false, write_tier: 'safe_write' }, b: { family: 'fb', read_only: true } })
  await expect(call.promise).rejects.toThrow(/read_only/)
  expect(call.signal).not.toHaveBeenCalled()

  call = attempt({
    stages: [{ id: 'confirm', kind: 'gate', require: 'human', inputs: { scope: '$input.scope' }, output: 'approval.v1' }],
    result: 'confirm.output',
  })
  await expect(call.promise).rejects.toThrow(/gate/)
  expect(call.signal).not.toHaveBeenCalled()

  call = attempt({
    stages: [{ id: 'inner', kind: 'planning_slot', inputs: { scope: '$input.scope' }, output: 'plan.v1', allowed_agents: ['a'], allowed_patterns: ['member'], max_calls: 1 }],
    result: 'inner.output',
  })
  await expect(call.promise).rejects.toThrow(/planning_slot/)
  expect(call.signal).not.toHaveBeenCalled()

  call = attempt({
    stages: [
      { id: 'gather', pattern: 'parallel_channels', agents: ['a', 'b'], join: 'all', inputs: { scope: '$input.scope' }, output: 'info.v1' },
      { id: 'mid', kind: 'member', agent: 'a', depends_on: ['gather'], inputs: { info: 'gather.output' }, output: 'mid.v1' },
      { id: 'fin', kind: 'member', agent: 'b', depends_on: ['mid'], inputs: { mid: 'mid.output' }, output: 'fin.v1' },
    ],
    result: 'fin.output',
  })
  await expect(call.promise).rejects.toThrow(/max_calls/)
  expect(call.signal).not.toHaveBeenCalled()

  call = attempt({
    stages: [
      { id: 'one', kind: 'member', agent: 'a', inputs: { scope: '$input.scope' }, output: 'o.v1' },
      { id: 'two', kind: 'member', agent: 'a', depends_on: ['one'], inputs: { scope: '$input.scope' }, output: 'o.v1' },
      { id: 'three', kind: 'member', agent: 'b', depends_on: ['two'], inputs: { scope: '$input.scope' }, output: 'o.v1' },
      { id: 'four', kind: 'member', agent: 'b', depends_on: ['three'], inputs: { scope: '$input.scope' }, output: 'o.v1' },
    ],
    result: 'four.output',
  })
  await expect(call.promise).rejects.toThrow(/max_stages/)
  expect(call.signal).not.toHaveBeenCalled()

  const narrowPlan = JSON.parse(JSON.stringify(planningPlan))
  narrowPlan.pipeline.stages[0].allowed_patterns = ['member']
  call = attempt({
    stages: [{ id: 'gather', pattern: 'parallel_channels', agents: ['a', 'b'], join: 'all', inputs: { scope: '$input.scope' }, output: 'info.v1' }],
    result: 'gather.output',
  }, narrowPlan)
  await expect(call.promise).rejects.toThrow(/not allowed/)
  expect(call.signal).not.toHaveBeenCalled()
})

test('start rejects write_tier authorization changes between frozen and live roles', async () => {
  const tierPlan = {
    ...plan,
    pipeline: { pattern: 'combined_pipeline', stages: [
      { id: 'work', kind: 'member', agent: 'writer', inputs: { source: '$input.source' }, output: 'text.v1' },
    ] },
  }
  const frozenGrants = { writer: { family: 'alpha', read_only: false, write_tier: 'safe_write' } }
  const tierData = {
    ...data,
    orchestration: { capability: 'async_decision_v1', plan: tierPlan, grants: frozenGrants },
  }
  const startClient = { start: vi.fn(async () => ({ workflowId: 'wf', temporalRunId: 't', existed: false })), query: vi.fn(), signal: vi.fn() }
  const rolesSend = (liveGrants: any) => vi.fn(async (url: string) => new Response(JSON.stringify({
    code: 0, data: url.endsWith('/roles') ? { roles: liveGrants } : tierData,
  }))) as any
  await expect(planRequest({ action: 'start', runId: 'run' }, 'session', env, startClient as any, rolesSend({
    writer: { family: 'alpha', read_only: false, write_tier: 'high_risk_write' },
  }))).rejects.toThrow(/authorization changed/)
  const ok = await planRequest({ action: 'start', runId: 'run' }, 'session', env, startClient as any, rolesSend({
    writer: { family: 'alpha', read_only: false, write_tier: 'safe_write' },
  })) as any
  expect(ok).toMatchObject({ status: 'accepted' })
  const started = startClient.start.mock.calls[0][0] as any
  expect(started.manifest.members[0].meta.write_tier).toBe('safe_write')
  expect(started.manifest.members[0].meta.write_permission).toBeUndefined()
})

test('new chat plans reject retired patterns while frozen legacy snapshots still start', async () => {
  const legacyPlan = {
    ...plan,
    pipeline: {
      pattern: 'combined_pipeline',
      stages: [{
        id: 'work', pattern: 'best_of_n', agent: 'writer', count: 2, workspace: 'isolated',
        test_suite: 'offline_checks_v1', selection: 'highest_passing', on_tie: 'request_decision',
        inputs: { source: '$input.source' }, output: 'text.v1',
      }],
    },
  }
  const legacyGrants = { writer: { family: 'alpha', read_only: true, isolated: true } }
  const previewSend = vi.fn(async (url: string) => new Response(JSON.stringify({
    code: 0, data: url.endsWith('/roles') ? { roles: legacyGrants, catalog: [] } : data,
  }))) as any
  await expect(planRequest({ action: 'preview', plan: legacyPlan }, 'session', env, client, previewSend))
    .rejects.toThrow(/retired plan pattern best_of_n/)

  const startClient = { start: vi.fn(async () => ({ workflowId: 'wf', temporalRunId: 't', existed: false })), query: vi.fn(), signal: vi.fn() }
  const startSend = vi.fn(async (url: string) => new Response(JSON.stringify({
    code: 0,
    data: url.endsWith('/roles')
      ? { roles: { writer: { family: 'alpha', read_only: true, isolated: true } } }
      : { ...data, orchestration: { capability: 'async_decision_v1', plan: legacyPlan, grants: legacyGrants } },
  }))) as any
  const started = await planRequest({ action: 'start', runId: 'run' }, 'session', env, startClient as any, startSend) as any
  expect(started).toMatchObject({ status: 'accepted' })
  expect(startClient.start.mock.calls[0][0].manifest.members.map((m: any) => m.member_id)).toEqual(['work.candidate0', 'work.candidate1', 'work'])
})

test('start compiles selected job expert_review from frozen grant metadata only', async () => {
  const reviewMeta = { version: 1, mode: 'required', perspectives: ['applicability', 'counter-evidence'], max_tasks: 4, max_parallel: 2, max_requests: 8, timeout_ms: 1800000 }
  const reviewPlan = {
    ...plan,
    pipeline: { pattern: 'combined_pipeline', stages: [
      { id: 'work', kind: 'member', agent: 'reviewer', job_id: 'vuln_verify', inputs: { source: '$input.source' }, output: 'text.v1' },
    ] },
  }
  const frozenMeta = {
    source: 'managed_agent', runtime_kind: 'managed_acp', agent_id: 'reviewer', agent_version: 2, definition_hash: 'h',
    job_id: 'poc_plan', job_revision: 1, capability_id: 'poc_plan', schema_version: 1,
    expert_review_by_job: { poc_plan: { ...reviewMeta, mode: 'off' }, vuln_verify: reviewMeta },
  }
  const frozenGrants = { reviewer: { family: 'deepseek', read_only: true, isolated: true, meta: frozenMeta } }
  const startClient = { start: vi.fn(async () => ({ workflowId: 'wf', temporalRunId: 't', existed: false })), query: vi.fn(), signal: vi.fn() }
  const startSend = vi.fn(async (url: string) => new Response(JSON.stringify({
    code: 0,
    data: url.endsWith('/roles')
      ? { roles: { reviewer: { family: 'deepseek', read_only: true, isolated: true } } }
      : { ...data, orchestration: { capability: 'async_decision_v1', plan: reviewPlan, grants: frozenGrants } },
  }))) as any
  await planRequest({ action: 'start', runId: 'run' }, 'session', env, startClient as any, startSend)
  const member = startClient.start.mock.calls[0][0].manifest.members[0]
  expect(member.meta.expert_review).toEqual(reviewMeta)
  expect(member.meta).not.toHaveProperty('expert_review_by_job')
  expect(member.meta).toMatchObject({ job_id: 'vuln_verify', agent_id: 'reviewer' })
})

test('legacy frozen planning slot still accepts its frozen retired whitelist', async () => {
  const legacySlotPlan = {
    ...planningPlan,
    pipeline: { ...planningPlan.pipeline, stages: [{ ...planningPlan.pipeline.stages[0], allowed_patterns: ['member', 'builder_verifier'] }] },
  }
  const signal = vi.fn(async () => undefined)
  const subplan = {
    stages: [{
      id: 'bv', pattern: 'builder_verifier', builder: 'a', verifier: 'b',
      inputs: { scope: '$input.scope' }, verifier_inputs: { candidate: '$candidate', evidence: '$input.scope' },
      session: 'fresh', on_reject: 'request_decision', output: 'bv.v1',
    }],
    result: 'bv.output',
  }
  const out = await planRequest(
    { action: 'resume', runId: 'run', decisionId: 'dec-legacy-bv', expectedGeneration: 2, gateId: 'g', answer: JSON.stringify(subplan) },
    'session', env, { ...client, signal } as any,
    planningSend(legacySlotPlan, { ...planningGrants, b: { family: 'fb', read_only: true, isolated: true } }),
  ) as any
  expect(out).toMatchObject({ status: 'submitted' })
  expect((signal.mock.calls[0][2] as any).subplan.manifest.members.map((m: any) => m.member_id)).toContain('bv.build')
})
