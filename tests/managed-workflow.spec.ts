import { describe, expect, it } from 'vitest'
import type { PoolSendHooks, PoolSendResult } from '../src/pool.ts'
import { parseTeamConfig } from '../src/team-config.ts'
import { managedTaskMeta, runWorkflow, type WorkflowPool } from '../src/workflow-engine.ts'
import type { ContextArtifact, ContextInput } from '../src/workflow-context.ts'

const TEAM = `
roles:
  - name: intel-analyst
  - name: gz-power-analyst
templates:
  - name: flow
    steps:
      - id: intel
        parallel:
          - role: intel-analyst
            meta: { step_key: intel.risk, title: 情报研判 }
      - id: industry
        parallel:
          - role: gz-power-analyst
            meta:
              step_key: industry-review
              title: 行业研判
              agent_id: gz-power-analyst
              agent_version: 1
              definition_hash: "${'a'.repeat(64)}"
              job_id: industry-review
              job_revision: 1
              capability_id: industry.assess
              schema_version: 1
              input_schema:
                type: object
                required: [system, intel_summary]
                properties:
                  system: { type: string }
                  intel_summary: { type: string }
              input_bindings:
                - { target_field: system, source_type: event, json_pointer: /business_system }
                - { target_field: intel_summary, source_type: artifact, source_member_id: intel, json_pointer: /summary }
`
const template = parseTeamConfig(TEAM, '/ws').templates[0]!

function fakePool(captured: { role: string; hooks?: PoolSendHooks }[]): WorkflowPool {
  return {
    async sendByRole(role: string, _message: string, _ctx, _signal, hooks): Promise<PoolSendResult> {
      captured.push({ role, ...(hooks === undefined ? {} : { hooks }) })
      return {
        chatId: `chat-${role}`, remoteSessionId: 'r',
        output: JSON.stringify(role === 'intel-analyst' ? { summary: '出现异常访问' } : { risk_level: 'medium' }),
        stopReason: 'completed', freshSession: false, freshSessionReason: undefined, diagnostic: undefined,
      }
    },
  } as unknown as WorkflowPool
}

describe('managed workflow Task assembly', () => {
  it('assembles Task input from event and committed upstream artifact and forwards it as prompt _meta', async () => {
    const captured: { role: string; hooks?: PoolSendHooks }[] = []
    const inputs: ContextInput[] = [{ key: 'event', title: '原始事件', format: 'json', data: { business_system: '生产管理系统' } }]
    const result = await runWorkflow(fakePool(captured), template, { ownerSessionId: 'o', workspaceDir: '/ws' }, new AbortController().signal, {}, undefined, {
      runId: 'run-managed',
      inputs,
      meta: { workflow_id: 'wf-managed' },
    })
    expect(result.status).toBe('completed')
    const industry = captured.find(c => c.role === 'gz-power-analyst')
    const meta = industry?.hooks?.turnMeta as any
    expect(meta.structured_result_v1.task).toMatchObject({
      protocol_version: '1.0', run_id: 'run-managed', call_id: 'run-managed:industry:gz-power-analyst', attempt: 1,
      agent_id: 'gz-power-analyst', agent_version: 1, job_id: 'industry-review', job_revision: 1,
      capability_id: 'industry.assess', schema_version: 1,
      input: { system: '生产管理系统', intel_summary: '出现异常访问' },
    })
    // Legacy dedicated expert gets no structured task meta.
    const intel = captured.find(c => c.role === 'intel-analyst')
    expect(intel?.hooks?.turnMeta).toBeUndefined()
  })

  it('rejects a missing required managed input before dispatch and never calls the role', async () => {
    const captured: { role: string; hooks?: PoolSendHooks }[] = []
    const noIntel = parseTeamConfig(`version: 1
roles:
  - name: gz-power-analyst
templates:
  - name: one
    steps:
      - id: industry
        parallel:
          - role: gz-power-analyst
            meta:
              step_key: industry-review
              agent_id: gz-power-analyst
              agent_version: 1
              definition_hash: "${'a'.repeat(64)}"
              job_id: industry-review
              job_revision: 1
              capability_id: industry.assess
              schema_version: 1
              input_schema:
                type: object
                required: [system, intel_summary]
              input_bindings:
                - { target_field: system, source_type: event, json_pointer: /business_system }
`, '/ws').templates[0]!
    const result = await runWorkflow(fakePool(captured), noIntel, { ownerSessionId: 'o', workspaceDir: '/ws' }, new AbortController().signal, {}, undefined, {
      runId: 'run-missing',
      inputs: [{ key: 'event', title: '事件', format: 'json', data: { business_system: '生产管理系统' } }],
    })
    expect(result.status).toBe('failed')
    expect(captured).toEqual([])
    expect(JSON.stringify(result)).toContain('intel_summary')
  })

  it('resolves artifacts from structured result envelopes and human decisions', () => {
    const meta = {
      agent_id: 'gz-power-analyst', agent_version: 2, definition_hash: 'h', capability_id: 'c', schema_version: 1,
      job_id: 'j', job_revision: 1,
      input_bindings: [
        { target_field: 'a', source_type: 'artifact', source_node_id: 'intel', json_pointer: '/output/conclusion' },
        { target_field: 'b', source_type: 'human_decision', json_pointer: '/reason' },
        { target_field: 'c', source_type: 'constant', default_value: '固定值' },
      ],
    }
    const artifacts: ContextArtifact[] = [{
      stepId: 'intel', stepKey: 'intel.risk', title: '情报', role: 'intel-analyst', status: 'completed', format: 'json',
      data: { result: { output: { conclusion: '业务系统存在风险' } } }, completedAt: 1, valid: true,
    }]
    const out = managedTaskMeta(meta, 'gz-power-analyst', 's2', {
      workflowId: 'w', inputs: [], artifacts, decisions: [{ stepId: 's1', reason: '人工确认', at: 2 }],
    }, 'r1') as any
    expect(out.structured_result_v1.task.input).toEqual({ a: '业务系统存在风险', b: '人工确认', c: '固定值' })
    expect(out.structured_result_v1.task.agent_version).toBe(2)
  })
})
