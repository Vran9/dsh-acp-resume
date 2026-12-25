import { test, expect } from 'vitest'
import { compilePlan } from '../src/plan.js'

const grants = { writer: { family: 'alpha', read_only: true, isolated: true } }

test('member stage accepts task constant and step contract overrides', () => {
  const plan = {
    api_version: 'dsh.plan/v1', id: 'contract_demo', version: 1, mode: 'fixed',
    inputs: { scope: 'scope.v1' },
    limits: { max_calls: 1, max_rework: 0, max_depth: 1 },
    pipeline: {
      pattern: 'combined_pipeline',
      stages: [{
        id: 'step', kind: 'member', agent: 'writer', output: 'out.v1',
        task: '请根据上下文给出结论',
        output_schema: { type: 'object', properties: { summary: { type: 'string' } }, required: ['summary'], additionalProperties: false },
        input_schema: { type: 'object', properties: { task: { type: 'string' } }, required: ['task'] },
      }],
    },
    result: 'step.output',
  }
  const compiled = compilePlan(plan, grants)
  expect(compiled.manifest.members).toHaveLength(1)
  const meta = compiled.manifest.members[0].meta as Record<string, any>
  expect(meta.bindings.task).toBe('$literal.请根据上下文给出结论')
  expect(meta.output_schema).toMatchObject({ type: 'object', required: ['summary'] })
  expect(meta.input_schema).toMatchObject({ type: 'object', required: ['task'] })
  expect(meta.output_type).toBe('out.v1')
})

test('member stage without inputs or task is rejected to match Go ValidatePlan', () => {
  const plan = {
    api_version: 'dsh.plan/v1', id: 'contract_bad', version: 1, mode: 'fixed',
    inputs: { scope: 'scope.v1' },
    limits: { max_calls: 1, max_rework: 0, max_depth: 1 },
    pipeline: { pattern: 'combined_pipeline', stages: [{ id: 'step', kind: 'member', agent: 'writer', output: 'out.v1' }] },
    result: 'step.output',
  }
  expect(() => compilePlan(plan, grants)).toThrow(/inputs or task/)
})

test('compiled member meta carries when and allow_skipped_deps', () => {
  const plan = {
    api_version: 'dsh.plan/v1', id: 'skip_contract', version: 1, mode: 'fixed',
    inputs: { scope: 'scope.v1' },
    limits: { max_calls: 3, max_rework: 0, max_depth: 1 },
    pipeline: {
      pattern: 'combined_pipeline',
      stages: [
        {
          id: 'verify', kind: 'member', agent: 'writer', inputs: { scope: '$input.scope' }, output: 'verify.v1',
          output_schema: {
            type: 'object', additionalProperties: false, required: ['verdict'],
            properties: { verdict: { type: 'string' } },
          },
        },
        {
          id: 'decision', kind: 'member', agent: 'writer', depends_on: ['verify'],
          when: { ref: 'verify.output.verdict', op: 'eq', value: 'confirmed' },
          inputs: { scope: '$input.scope', verdict: 'verify.output.verdict' }, output: 'decision.v1',
        },
        {
          id: 'closure', kind: 'member', agent: 'writer', depends_on: ['verify', 'decision'],
          allow_skipped_deps: ['decision'],
          inputs: { scope: '$input.scope', verdict: 'verify.output.verdict' }, output: 'closure.v1',
        },
      ],
    },
    result: 'closure.output',
  }
  const compiled = compilePlan(plan, grants)
  const byId = Object.fromEntries(compiled.manifest.members.map((member) => [member.member_id, member]))
  expect(byId.decision.meta.when).toEqual({ ref: 'verify.output.verdict', op: 'eq', value: 'confirmed' })
  expect(byId.closure.meta.allow_skipped_deps).toEqual(['decision'])
  expect(byId.closure.meta.when).toBeUndefined()
  expect(byId.closure.meta.bindings.verdict).toBe('verify.output.verdict')
})

test('builder_verifier compiles max_local_retries into build and verify meta', () => {
  const plan = {
    api_version: 'dsh.plan/v1', id: 'bv_contract', version: 1, mode: 'fixed',
    inputs: { scope: 'scope.v1' },
    limits: { max_calls: 6, max_rework: 0, max_depth: 1 },
    pipeline: {
      pattern: 'combined_pipeline',
      stages: [{
        id: 'bv', pattern: 'builder_verifier', builder: 'builder', verifier: 'verifier',
        inputs: { scope: '$input.scope' },
        verifier_inputs: { candidate: '$candidate', evidence: '$input.scope' },
        session: 'fresh', on_reject: 'request_decision', max_local_retries: 2, output: 'out.v1',
      }],
    },
    result: 'bv.output',
  }
  const legacyGrants = {
    builder: { family: 'fb', read_only: true },
    verifier: { family: 'fv', read_only: true, isolated: true },
  }
  expect(() => compilePlan(plan, legacyGrants)).toThrow(/retired plan pattern builder_verifier/)
  const compiled = compilePlan(plan, legacyGrants, { legacy: true })
  const byId = Object.fromEntries(compiled.manifest.members.map((member) => [member.member_id, member]))
  expect(byId['bv.build'].meta.max_local_retries).toBe(2)
  expect(byId.bv.meta.max_local_retries).toBe(2)
  expect(byId.bv.meta.fresh).toBe(true)
  expect(compiled.calls).toBe(6)
})

test('parallel channels compile optional_agents into channel and collect meta', () => {
  const plan = {
    api_version: 'dsh.plan/v1', id: 'optional_contract', version: 1, mode: 'fixed',
    inputs: { scope: 'scope.v1' },
    limits: { max_calls: 3, max_rework: 0, max_depth: 1 },
    pipeline: {
      pattern: 'combined_pipeline',
      stages: [{
        id: 'fan', pattern: 'parallel_channels', agents: ['a', 'b', 'c'], optional_agents: ['c'],
        inputs: { scope: '$input.scope' }, join: 'all', output: 'out.v1',
      }],
    },
    result: 'fan.output',
  }
  const compiled = compilePlan(plan, {
    a: { family: 'fa', read_only: true },
    b: { family: 'fb', read_only: true },
    c: { family: 'fc', read_only: true },
  })
  const byId = Object.fromEntries(compiled.manifest.members.map((member) => [member.member_id, member]))
  expect(byId['fan.c'].meta.optional_channel).toBe(true)
  expect(byId['fan.a'].meta.optional_channel).toBeUndefined()
  expect(byId['fan.b'].meta.optional_channel).toBeUndefined()
  expect(byId.fan.meta.optional_members).toEqual(['c'])
})

test('stage 3 write_tier and approval_scope compile into member meta', () => {
  const plan = {
    api_version: 'dsh.plan/v1', id: 'tier_contract', version: 1, mode: 'fixed',
    inputs: { scope: 'scope.v1', rules: 'evidence.v1', device: 'evidence.v1' },
    limits: { max_calls: 1, max_rework: 0, max_depth: 1 },
    pipeline: {
      pattern: 'combined_pipeline',
      stages: [
        {
          id: 'confirm', kind: 'gate', require: 'human', output: 'approval.v1',
          inputs: { scope: '$input.scope', rules: '$input.rules' }, approval_scope: ['rules'],
        },
        {
          id: 'deliver', kind: 'member', agent: 'writer', depends_on: ['confirm'], output: 'delivery.v1',
          inputs: { rules: '$input.rules', approval: 'confirm.output', device: '$input.device' },
        },
      ],
    },
    result: 'deliver.output',
  }
  const grants: any = { writer: { family: 'beta', read_only: false, write_tier: 'high_risk_write' } }
  const compiled = compilePlan(plan, grants)
  const deliver = compiled.manifest.members.find((m) => m.member_id === 'deliver')!
  const meta = deliver.meta as Record<string, any>
  expect(meta.write_tier).toBe('high_risk_write')
  expect(meta.write_permission).toBe(true)
  expect(meta.approval_scope).toEqual(['rules'])
  expect(meta.bindings.device).toBe('$input.device')

  // Tampered locked key is rejected.
  const bad = JSON.parse(JSON.stringify(plan))
  bad.pipeline.stages[1].inputs.rules = '$literal.override'
  expect(() => compilePlan(bad, grants)).toThrow(/unbound approval/)

  // safe_write member runs without a gate and never gets write_permission.
  const safePlan = {
    api_version: 'dsh.plan/v1', id: 'safe_contract', version: 1, mode: 'dynamic',
    inputs: { scope: 'scope.v1' },
    limits: { max_calls: 1, max_rework: 0, max_depth: 1 },
    pipeline: {
      pattern: 'combined_pipeline',
      stages: [{ id: 'work', kind: 'member', agent: 'writer', inputs: { scope: '$input.scope' }, output: 'out.v1' }],
    },
    result: 'work.output',
  }
  const safeCompiled = compilePlan(safePlan, { writer: { family: 'beta', read_only: false, write_tier: 'safe_write' } })
  const safeMeta = safeCompiled.manifest.members[0].meta as Record<string, any>
  expect(safeMeta.write_tier).toBe('safe_write')
  expect(safeMeta.write_permission).toBeUndefined()

  // safe_write is forbidden in read-only isolation patterns.
  expect(() => compilePlan({
    api_version: 'dsh.plan/v1', id: 'safe_parallel', version: 1, mode: 'fixed',
    inputs: { scope: 'scope.v1' },
    limits: { max_calls: 2, max_rework: 0, max_depth: 1 },
    pipeline: {
      pattern: 'combined_pipeline',
      stages: [{ id: 'fan', pattern: 'parallel_channels', agents: ['writer', 'reader'], join: 'all', inputs: { scope: '$input.scope' }, output: 'out.v1' }],
    },
    result: 'fan.output',
  }, {
    writer: { family: 'beta', read_only: false, write_tier: 'safe_write' },
    reader: { family: 'alpha', read_only: true },
  })).toThrow(/read-only|safe_write/)

  expect(() => compilePlan(safePlan, { writer: { family: 'beta', read_only: true, write_tier: 'safe_write' } })).toThrow(/冲突/)
  expect(() => compilePlan(safePlan, { writer: { family: 'beta', read_only: true, write_tier: 'admin_write' } })).toThrow(/write_tier/)
})

test('stage 3 artifacts and planning_slot metadata compile into member meta', () => {
  const plan = {
    api_version: 'dsh.plan/v1', id: 'artifact_contract', version: 1, mode: 'fixed',
    inputs: { scope: 'scope.v1' },
    limits: { max_calls: 2, max_rework: 0, max_depth: 1 },
    pipeline: {
      pattern: 'combined_pipeline',
      stages: [
        { id: 'raw_log', kind: 'member', agent: 'a', inputs: { scope: '$input.scope' }, output: 'log.v1', store_as_artifact: true },
        {
          id: 'summary', kind: 'member', agent: 'b', depends_on: ['raw_log'],
          inputs: { scope: '$input.scope', log: 'raw_log.output' }, output: 'out.v1', readable_artifacts: ['raw_log'],
        },
      ],
    },
    result: 'summary.output',
  }
  const compiled = compilePlan(plan, {
    a: { family: 'fa', read_only: true },
    b: { family: 'fb', read_only: true },
  })
  const byId = Object.fromEntries(compiled.manifest.members.map((m) => [m.member_id, m]))
  expect(byId.raw_log.meta.store_as_artifact).toBe(true)
  expect(byId.summary.meta.readable_artifacts).toEqual(['raw_log'])
  expect((byId.raw_log.meta as any).write_tier).toBe('read_only')

  const reserved = JSON.parse(JSON.stringify(plan))
  reserved.pipeline.stages[1].readable_artifacts = ['prototype']
  expect(() => compilePlan(reserved, {
    a: { family: 'fa', read_only: true },
    b: { family: 'fb', read_only: true },
  })).toThrow(/保留/)

  const slotPlan = {
    api_version: 'dsh.plan/v1', id: 'slot_meta', version: 1, mode: 'hybrid',
    inputs: { scope: 'scope.v1' },
    limits: { max_calls: 2, max_rework: 0, max_depth: 2 },
    pipeline: {
      pattern: 'combined_pipeline',
      stages: [{
        id: 'slot', kind: 'planning_slot', inputs: { scope: '$input.scope' }, output: 'plan.v1',
        allowed_agents: ['a', 'b'],
        allowed_patterns: ['member', 'parallel_channels'],
        max_stages: 5, max_calls: 2,
      }],
    },
    result: 'slot.output',
  }
  const slotCompiled = compilePlan(slotPlan, {
    a: { family: 'fa', read_only: true },
    b: { family: 'fb', read_only: true },
  })
  const planMember = slotCompiled.manifest.members.find((m) => m.member_id === 'slot.plan')!
  const slotMeta = planMember.meta as Record<string, any>
  expect(slotMeta.allowed).toEqual(['a', 'b'])
  expect(slotMeta.allowed_patterns).toEqual(['member', 'parallel_channels'])
  expect(slotMeta.max_stages).toBe(5)
  expect(slotMeta.max_calls).toBe(2)
  expect(slotMeta.output_type).toBe('plan.v1')
})

test('compileSubplan enforces whitelist, read-only, budget, pattern and single-exit rules', async () => {
  const { compileSubplan } = await import('../src/plan.js')
  const grants: any = {
    a: { family: 'fa', read_only: true },
    b: { family: 'fb', read_only: true },
    writer: { family: 'fw', read_only: false, write_tier: 'safe_write' },
  }
  const limits = {
    allowedAgents: ['a', 'b'],
    allowedPatterns: ['member', 'parallel_channels'],
    maxStages: 2,
    maxCalls: 2,
    parentMaxCalls: 3,
    parentInputs: { scope: 'scope.v1' },
  }
  const valid = compileSubplan({
    stages: [
      { id: 'gather', pattern: 'parallel_channels', agents: ['a', 'b'], join: 'all', inputs: { scope: '$input.scope' }, output: 'info.v1' },
    ],
    result: 'gather.output',
  }, grants, limits)
  expect(valid.calls).toBe(2)
  expect(valid.hash).toMatch(/^[a-f0-9]{64}$/)
  expect(valid.manifest.members.map((m) => m.member_id).sort()).toEqual(['gather', 'gather.a', 'gather.b'])

  const memberSub = (agent: string) => ({
    stages: [{ id: 'work', kind: 'member', agent, inputs: { scope: '$input.scope' }, output: 'out.v1' }],
    result: 'work.output',
  })
  expect(() => compileSubplan(memberSub('c'), grants, limits)).toThrow(/allowed_agents/)
  expect(() => compileSubplan(memberSub('writer'), grants, { ...limits, allowedAgents: ['a', 'b', 'writer'] })).toThrow(/read_only/)
  expect(() => compileSubplan({
    stages: [{ id: 'work', kind: 'gate', require: 'human', inputs: { scope: '$input.scope' }, output: 'approval.v1' }],
    result: 'work.output',
  }, grants, limits)).toThrow(/gate/)
  expect(() => compileSubplan({
    stages: [{ id: 'slot', kind: 'planning_slot', inputs: { scope: '$input.scope' }, output: 'plan.v1', allowed_agents: ['a'], allowed_patterns: ['member'], max_calls: 1 }],
    result: 'slot.output',
  }, grants, limits)).toThrow(/planning_slot/)
  expect(() => compileSubplan({
    stages: [
      { id: 'one', kind: 'member', agent: 'a', inputs: { scope: '$input.scope' }, output: 'out.v1' },
      { id: 'two', kind: 'member', agent: 'a', depends_on: ['one'], inputs: { scope: '$input.scope' }, output: 'out.v1' },
      { id: 'three', kind: 'member', agent: 'a', depends_on: ['two'], inputs: { scope: '$input.scope' }, output: 'out.v1' },
    ],
    result: 'three.output',
  }, grants, limits)).toThrow(/max_stages/)
  expect(() => compileSubplan({
    stages: [{
      id: 'bv', pattern: 'builder_verifier', builder: 'a', verifier: 'b',
      inputs: { scope: '$input.scope' }, verifier_inputs: { candidate: '$candidate', evidence: '$input.scope' },
      session: 'fresh', on_reject: 'request_decision', output: 'bv.v1',
    }],
    result: 'bv.output',
  }, grants, limits)).toThrow(/not allowed/)
  expect(() => compileSubplan({
    stages: [
      { id: 'a1', pattern: 'parallel_channels', agents: ['a', 'b'], join: 'all', inputs: { scope: '$input.scope' }, output: 'info.v1' },
      { id: 'a2', kind: 'member', agent: 'a', depends_on: ['a1'], inputs: { info: 'a1.output' }, output: 'out.v1' },
    ],
    result: 'a2.output',
  }, grants, { ...limits, maxCalls: 2 })).toThrow(/max_calls/)
})

test('planHash stays byte-compatible with pre-v3 grants for read_only and high_risk_write while distinguishing safe_write', async () => {
  const { digest } = await import('../src/plan.js')
  const roPlan = {
    api_version: 'dsh.plan/v1', id: 'legacy_hash_ro', version: 1, mode: 'fixed',
    inputs: { scope: 'scope.v1' },
    limits: { max_calls: 1, max_rework: 0, max_depth: 1 },
    pipeline: {
      pattern: 'combined_pipeline',
      stages: [{ id: 'work', kind: 'member', agent: 'a', inputs: { scope: '$input.scope' }, output: 'out.v1' }],
    },
    result: 'work.output',
  }
  const legacyRoHash = digest({
    compiler: '1',
    plan: roPlan,
    grants: { a: { family: 'fa', read_only: true, isolated: false } },
  })
  expect(compilePlan(roPlan, { a: { family: 'fa', read_only: true } }).planHash).toBe(legacyRoHash)
  expect(compilePlan(roPlan, { a: { family: 'fa', read_only: true, write_tier: 'read_only' } }).planHash).toBe(legacyRoHash)

  const hrPlan = {
    api_version: 'dsh.plan/v1', id: 'legacy_hash_hr', version: 1, mode: 'fixed',
    inputs: { scope: 'scope.v1' },
    limits: { max_calls: 1, max_rework: 0, max_depth: 1 },
    pipeline: {
      pattern: 'combined_pipeline',
      stages: [
        { id: 'confirm', kind: 'gate', require: 'human', inputs: { scope: '$input.scope' }, output: 'approval.v1' },
        { id: 'act', kind: 'member', agent: 'w', depends_on: ['confirm'], inputs: { scope: '$input.scope', approval: 'confirm.output' }, output: 'out.v1' },
      ],
    },
    result: 'act.output',
  }
  const legacyHrHash = digest({
    compiler: '1',
    plan: hrPlan,
    grants: { w: { family: 'fw', read_only: false, isolated: false } },
  })
  expect(compilePlan(hrPlan, { w: { family: 'fw', read_only: false } }).planHash).toBe(legacyHrHash)
  expect(compilePlan(hrPlan, { w: { family: 'fw', read_only: false, write_tier: 'high_risk_write' } }).planHash).toBe(legacyHrHash)
  expect(compilePlan(hrPlan, { w: { family: 'fw', read_only: false, write_tier: 'safe_write' } }).planHash).not.toBe(legacyHrHash)
})

test('new plans reject retired patterns and slot whitelist entries while frozen snapshots still replay', () => {
  const memberPlan = {
    api_version: 'dsh.plan/v1', id: 'retire_probe', version: 1, mode: 'fixed',
    inputs: { scope: 'scope.v1' },
    limits: { max_calls: 4, max_rework: 0, max_depth: 1 },
    pipeline: {
      pattern: 'combined_pipeline',
      stages: [{ id: 'work', kind: 'member', agent: 'a', inputs: { scope: '$input.scope' }, output: 'out.v1' }],
    },
    result: 'work.output',
  }
  const readOnly = { a: { family: 'fa', read_only: true, isolated: true }, b: { family: 'fb', read_only: true, isolated: true }, c: { family: 'fc', read_only: true, isolated: true } }
  const withStage = (stage: any, extra: Record<string, unknown> = {}) => ({
    ...memberPlan, ...extra, limits: { ...memberPlan.limits, max_calls: 8 },
    pipeline: { pattern: 'combined_pipeline', stages: [stage] }, result: `${stage.id}.output`,
  })
  const retiredPlans = [
    withStage({ id: 'work', pattern: 'team_of_reviewers', agents: ['a', 'b'], join: 'all', inputs: { scope: '$input.scope' }, output: 'out.v1' }),
    withStage({ id: 'work', pattern: 'best_of_n', agent: 'a', count: 2, workspace: 'isolated', test_suite: 'offline_checks_v1', selection: 'highest_passing', on_tie: 'request_decision', inputs: { scope: '$input.scope' }, output: 'out.v1' }),
    withStage({ id: 'work', pattern: 'council_of_models', agents: ['a', 'b', 'c'], distinct_families: true, anonymous: true, allow_self_review: false, rounds: 1, inputs: { scope: '$input.scope' }, output: 'out.v1' }, { mode: 'dynamic' }),
    withStage({ id: 'work', pattern: 'builder_verifier', builder: 'a', verifier: 'b', inputs: { scope: '$input.scope' }, verifier_inputs: { candidate: '$candidate', evidence: '$input.scope' }, session: 'fresh', on_reject: 'request_decision', output: 'out.v1' }),
  ]
  for (const plan of retiredPlans) {
    expect(() => compilePlan(plan, readOnly)).toThrow(/retired plan pattern/)
    const legacy = compilePlan(plan, readOnly, { legacy: true })
    expect(legacy.calls).toBeGreaterThan(0)
  }
  const slotPlan = (allowed_patterns: string[]) => ({
    api_version: 'dsh.plan/v1', id: 'slot_retire', version: 1, mode: 'hybrid',
    inputs: { scope: 'scope.v1' },
    limits: { max_calls: 2, max_rework: 0, max_depth: 2 },
    pipeline: {
      pattern: 'combined_pipeline',
      stages: [{ id: 'slot', kind: 'planning_slot', inputs: { scope: '$input.scope' }, output: 'plan.v1', allowed_agents: ['a', 'b'], allowed_patterns, max_calls: 2 }],
    },
    result: 'slot.output',
  })
  expect(() => compilePlan(slotPlan(['member', 'team_of_reviewers']), readOnly)).toThrow()
  expect(compilePlan(slotPlan(['member', 'parallel_channels']), readOnly).calls).toBe(2)
  // A frozen legacy slot still accepts its old whitelist.
  expect(compilePlan(slotPlan(['member', 'builder_verifier']), readOnly, { legacy: true }).calls).toBe(2)
})

test('expert_review_by_job compiles only the selected job into member meta and strips the mapping', () => {
  const review = (mode: string, max_tasks = 4) => ({
    version: 1, mode, perspectives: ['applicability', 'counter-evidence'],
    max_tasks, max_parallel: 2, max_requests: 8, timeout_ms: 1800000,
  })
  const base = {
    api_version: 'dsh.plan/v1', id: 'review_meta', version: 1, mode: 'fixed',
    inputs: { scope: 'scope.v1' },
    limits: { max_calls: 3, max_rework: 0, max_depth: 1 },
    pipeline: {
      pattern: 'combined_pipeline',
      stages: [
        { id: 'poc_plan', kind: 'member', agent: 'reviewer', job_id: 'poc_plan', inputs: { scope: '$input.scope' }, output: 'out.v1' },
        { id: 'vuln_verify', kind: 'member', agent: 'reviewer', job_id: 'vuln_verify', depends_on: ['poc_plan'], inputs: { scope: '$input.scope' }, output: 'out.v1' },
        { id: 'default_job', kind: 'member', agent: 'reviewer', depends_on: ['vuln_verify'], inputs: { scope: '$input.scope' }, output: 'out.v1' },
      ],
    },
    result: 'default_job.output',
  }
  const meta = {
    source: 'managed_agent', runtime_kind: 'managed_acp', agent_id: 'reviewer', agent_version: 2, definition_hash: 'h',
    job_id: 'poc_plan', job_revision: 1, capability_id: 'poc_plan', schema_version: 1,
    display_name: '复核专家',
    expert_review_by_job: { poc_plan: review('off'), vuln_verify: review('required'), other_job: review('auto') },
  }
  const compiled = compilePlan(base, {
    reviewer: { family: 'deepseek', read_only: true, isolated: true, meta },
  })
  const byId = Object.fromEntries(compiled.manifest.members.map((member) => [member.member_id, member]))
  expect(byId.poc_plan.meta.expert_review).toEqual(review('off'))
  expect(byId.vuln_verify.meta.expert_review).toEqual(review('required'))
  expect(byId.default_job.meta.expert_review).toEqual(review('off'))
  for (const member of compiled.manifest.members) {
    expect(member.meta).not.toHaveProperty('expert_review_by_job')
    expect(member.meta.display_name).toBe('复核专家')
    expect(JSON.stringify(member.meta)).not.toContain('other_job')
  }
})

test('expert_review metadata is ignored when absent, fails closed when malformed, and cannot be set by plan input', () => {
  const plan = {
    api_version: 'dsh.plan/v1', id: 'review_meta_edge', version: 1, mode: 'fixed',
    inputs: { scope: 'scope.v1' },
    limits: { max_calls: 1, max_rework: 0, max_depth: 1 },
    pipeline: { pattern: 'combined_pipeline', stages: [{ id: 'work', kind: 'member', agent: 'reviewer', job_id: 'vuln_verify', inputs: { scope: '$input.scope' }, output: 'out.v1' }] },
    result: 'work.output',
  }
  const oldMeta = { job_id: 'vuln_verify', display_name: '旧专家' }
  const legacy = compilePlan(plan, { reviewer: { family: 'deepseek', read_only: true, meta: oldMeta } })
  expect(legacy.manifest.members[0].meta).toMatchObject(oldMeta)
  expect(legacy.manifest.members[0].meta).not.toHaveProperty('expert_review')

  const noEntry = compilePlan(plan, {
    reviewer: { family: 'deepseek', read_only: true, meta: { ...oldMeta, expert_review_by_job: { poc_plan: { version: 1 } } } },
  })
  expect(noEntry.manifest.members[0].meta).not.toHaveProperty('expert_review')
  expect(noEntry.manifest.members[0].meta).not.toHaveProperty('expert_review_by_job')

  const bad = compilePlan
  expect(() => bad(plan, { reviewer: { family: 'deepseek', read_only: true, meta: { expert_review_by_job: [] } } })).toThrow(/expert_review_by_job/)
  expect(() => bad(plan, { reviewer: { family: 'deepseek', read_only: true, meta: { expert_review_by_job: { vuln_verify: { version: 2 } } } } })).toThrow(/expert_review_by_job/)
  expect(() => bad({ ...plan, pipeline: { ...plan.pipeline, stages: [{ ...plan.pipeline.stages[0], expert_review: { mode: 'required' } }] } }, {
    reviewer: { family: 'deepseek', read_only: true },
  })).toThrow(/invalid plan/)
})
