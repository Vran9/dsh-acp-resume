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

test('plan schema accepts omitted inputs on a member stage', () => {
  const plan = {
    api_version: 'dsh.plan/v1', id: 'contract_bad', version: 1, mode: 'fixed',
    inputs: { scope: 'scope.v1' },
    limits: { max_calls: 1, max_rework: 0, max_depth: 1 },
    pipeline: { pattern: 'combined_pipeline', stages: [{ id: 'step', kind: 'member', agent: 'writer', output: 'out.v1' }] },
    result: 'step.output',
  }
  let failed = false
  try { compilePlan(plan, grants) } catch { failed = true }
  expect(failed).toBe(false)
})
