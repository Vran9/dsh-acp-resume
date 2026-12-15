/**
 * T10 optional-work selection: mixed required+optional parallel nodes pause
 * with pauseKind=selection and no human card, select once atomically, and run
 * the selected optional members together with mandatory members from the same
 * snapshot. Optional-only empty selection records a skip reason without fake
 * member success.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { AcpSessionPool, PoolSendResult } from '../src/pool.ts'
import { parseTeamConfig } from '../src/team-config.ts'
import { chatWorkflowResumeTool, type RoleSupport } from '../src/tools.ts'
import { runWorkflow, type WorkflowPool } from '../src/workflow-engine.ts'
import { WorkflowRuntime } from '../src/workflow-runtime.ts'

const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })
function tempDir(prefix: string): string { const dir = mkdtempSync(join(tmpdir(), prefix)); dirs.push(dir); return dir }

const TEAM = `
roles:
  - name: intel
  - name: asset
  - name: duty
  - name: planner
templates:
  - name: mixed
    steps:
      - id: analyze
        parallel:
          - role: intel
            meta: { step_key: intel.risk, title: 情报分析, member_id: m_intel, selection: required }
          - role: asset
            meta: { step_key: asset.expose, title: 暴露面排查, member_id: m_asset, selection: required }
          - role: duty
            meta: { step_key: duty.check, title: 责任部门核对, member_id: m_duty, selection: optional, applicability: 仅当归属不清时使用 }
        ask: never
      - id: plan
        parallel: [{ role: planner, meta: { step_key: plan, title: 方案生成, member_id: m_plan } }]
  - name: optional_only
    steps:
      - id: extra
        parallel:
          - role: duty
            meta: { step_key: duty.check, title: 可选补查, member_id: m_only, selection: optional }
      - id: plan
        parallel: [{ role: planner, meta: { step_key: plan, title: 方案生成, member_id: m_plan } }]
  - name: plain
    steps:
      - id: analyze
        parallel: [{ role: intel, meta: { step_key: intel.risk, title: 情报分析, member_id: m_intel } }]
`
const templates = parseTeamConfig(TEAM, '/ws').templates
const tpl = (name: string) => templates.find(t => t.name === name)!
const CONTEXT = { ownerSessionId: 'session-a', workspaceDir: '/ws' }
const OWNER_CTX = { signal: new AbortController().signal, agent: { id: 'session-a' } } as unknown as ToolRunContext
const roster = { workspaceDirFor: () => '/ws' } as unknown as RoleSupport

function result(output: string): PoolSendResult {
  return { chatId: 'c', remoteSessionId: 'r', output, stopReason: 'completed', freshSession: false, freshSessionReason: undefined, diagnostic: undefined }
}

function pool(outputs: Record<string, string> = {}): AcpSessionPool & { calls: Array<{ role: string; prompt: string }> } {
  const calls: Array<{ role: string; prompt: string }> = []
  const p = {
    calls,
    templateFor: () => tpl('mixed'),
    trackWorkflow: () => ({ runId: 'run-sel', observer: {}, finish() {} }),
    async sendByRole(role: string, prompt: string): Promise<PoolSendResult> {
      calls.push({ role, prompt })
      return result(outputs[role] ?? `{"role":"${role}"}`)
    },
  }
  return p as unknown as AcpSessionPool & { calls: Array<{ role: string; prompt: string }> }
}

describe('T10 optional-work selection', () => {
  it('suspends mixed parallel nodes for selection without sending work or a human card', async () => {
    const p = pool()
    let saved
    const first = await runWorkflow(p as unknown as WorkflowPool, tpl('mixed'), CONTEXT, new AbortController().signal, {}, undefined, {
      runId: 'run-sel', meta: { workflow_id: 'wf-1' }, inputs: [{ key: 'event', title: '事件', format: 'json', data: { cve: 'CVE-1' } }],
      onCheckpoint: cp => { saved = cp },
    })
    expect(first.status).toBe('suspended')
    expect(first.pauseKind).toBe('selection')
    expect(first.pendingAsk).toBeUndefined()
    expect(p.calls).toEqual([])
    expect(first.selection?.candidates.map(c => `${c.memberId}:${c.required}`)).toEqual(['m_intel:true', 'm_asset:true', 'm_duty:false'])
    expect(first.selection?.candidates.find(c => c.memberId === 'm_duty')?.applicability).toContain('归属不清')
    expect(saved?.boundary?.kind).toBe('selection')
    expect(saved?.pendingSelection?.decisionId).toBe(first.selection?.decisionId)
  })

  it('selects once, rejects illegal/duplicate/empty-without-reason selection, then runs required+selected together on the same snapshot', async () => {
    const runtime = new WorkflowRuntime(tempDir('sel-rt-'))
    const p = pool()
    const first = await runWorkflow(p as unknown as WorkflowPool, tpl('mixed'), CONTEXT, new AbortController().signal, {}, undefined, {
      runId: 'run-sel', meta: { workflow_id: 'wf-1' },
      inputs: [{ key: 'event', title: '事件', format: 'json', data: { cve: 'CVE-1' } }],
      onCheckpoint: cp => { runtime.checkpoints.save(cp) },
    })
    const decisionId = first.selection!.decisionId
    const tool = chatWorkflowResumeTool(p, roster, undefined, undefined, runtime)
    await expect(tool.execute({ runId: 'run-sel', decisionId, action: 'select', selectedMemberIds: ['ghost'] }, OWNER_CTX)).rejects.toThrow(/invalid selection candidate/)
    await expect(tool.execute({ runId: 'run-sel', decisionId, action: 'select', selectedMemberIds: ['m_duty', 'm_duty'] }, OWNER_CTX)).rejects.toThrow(/duplicate selection candidate/)
    await expect(tool.execute({ runId: 'run-sel', decisionId, action: 'select', selectedMemberIds: [] }, OWNER_CTX)).rejects.toThrow(/requires a reason/)
    // Required-only selection is legal only with a reason for skipping optional? Here selecting only required has reason.
    await expect(tool.execute({ runId: 'run-sel', decisionId: 'wrong', action: 'select', selectedMemberIds: ['m_duty'], reason: 'ok' }, OWNER_CTX)).rejects.toThrow(/different selection boundary/)

    const out = await tool.execute({ runId: 'run-sel', decisionId, action: 'select', selectedMemberIds: ['m_duty'], reason: '需要核对责任部门', requestId: 'sel-1' }, OWNER_CTX) as { text: string }
    const resultObj = JSON.parse(out.text) as { status: string; steps: Array<{ id: string; results?: Record<string, string> }> }
    expect(resultObj.status).toBe('completed')
    expect(p.calls.map(c => c.role)).toEqual(['intel', 'asset', 'duty', 'planner'])
    // All three parallel members received the same starting snapshot.
    const prompts = p.calls.slice(0, 3).map(c => c.prompt)
    for (const prompt of prompts) {
      expect(prompt).toContain('CVE-1')
      expect(prompt).not.toContain('### 情报分析')
    }
    expect(resultObj.steps[0]?.results && Object.keys(resultObj.steps[0].results).sort()).toEqual(['asset', 'duty', 'intel'])
    // Selection recorded once and visible to downstream as a public decision.
    const cp = runtime.checkpoints.load('run-sel')
    expect(cp).toBeUndefined() // completed workflows drop active checkpoint
    expect(p.calls.find(c => c.role === 'planner')?.prompt).toContain('## 选做决定')
  })

  it('runs required members when a mixed node selects no optional member', async () => {
    const runtime = new WorkflowRuntime(tempDir('sel-required-only-'))
    const p = pool()
    const first = await runWorkflow(p as unknown as WorkflowPool, tpl('mixed'), CONTEXT, new AbortController().signal, {}, undefined, {
      runId: 'run-req-only', meta: { workflow_id: 'wf-req' },
      inputs: [{ key: 'event', title: '事件', format: 'json', data: { cve: 'CVE-1' } }],
      onCheckpoint: cp => { runtime.checkpoints.save(cp) },
    })
    const tool = chatWorkflowResumeTool(p, roster, undefined, undefined, runtime)
    const out = await tool.execute({ runId: 'run-req-only', decisionId: first.selection!.decisionId, action: 'select', selectedMemberIds: ['m_intel', 'm_asset'], reason: '无需责任部门补查' }, OWNER_CTX) as { text: string }
    const resultObj = JSON.parse(out.text) as { status: string; steps: Array<{ results?: Record<string, string> }> }
    expect(resultObj.status).toBe('completed')
    expect(p.calls.map(c => c.role)).toEqual(['intel', 'asset', 'planner'])
    expect(resultObj.steps[0]?.results && Object.keys(resultObj.steps[0].results).sort()).toEqual(['asset', 'intel'])
  })

  it('skips optional-only work with empty selection and records the reason instead of faking success', async () => {
    const runtime = new WorkflowRuntime(tempDir('sel-skip-'))
    const p = pool()
    const first = await runWorkflow(p as unknown as WorkflowPool, tpl('optional_only'), CONTEXT, new AbortController().signal, {}, undefined, {
      runId: 'run-skip', meta: { workflow_id: 'wf-opt' }, onCheckpoint: cp => { runtime.checkpoints.save(cp) },
    })
    expect(first.pauseKind).toBe('selection')
    const tool = chatWorkflowResumeTool(p, roster, undefined, undefined, runtime)
    const out = await tool.execute({ runId: 'run-skip', decisionId: first.selection!.decisionId, action: 'select', selectedMemberIds: [], reason: '归属清楚，无需补查' }, OWNER_CTX) as { text: string }
    const resultObj = JSON.parse(out.text) as { status: string; steps: Array<{ id: string; mode?: string; reason?: string }> }
    expect(resultObj.status).toBe('completed')
    expect(p.calls.map(c => c.role)).toEqual(['planner'])
    expect(resultObj.steps[0]).toEqual({ id: 'extra', mode: 'skipped', reason: '归属清楚，无需补查' })
  })

  it('adds no selection suspension when a template has no optional members', async () => {
    const p = pool()
    const res = await runWorkflow(p as unknown as WorkflowPool, tpl('plain'), CONTEXT, new AbortController().signal)
    expect(res.status).toBe('completed')
    expect(res.selection).toBeUndefined()
    expect(p.calls.map(c => c.role)).toEqual(['intel'])
  })
})
