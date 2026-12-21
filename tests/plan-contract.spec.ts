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
  const compiled = compilePlan(plan, {
    builder: { family: 'fb', read_only: true },
    verifier: { family: 'fv', read_only: true, isolated: true },
  })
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
