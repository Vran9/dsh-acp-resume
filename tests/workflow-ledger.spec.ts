/**
 * Ledger-mode workflow context: standard envelope rendering, checkpoint
 * inputs/artifacts/decisions, and the context/call tools.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { AcpSessionPool, PoolSendResult } from '../src/pool.ts'
import { parseTeamConfig } from '../src/team-config.ts'
import { chatWorkflowCallTool, chatWorkflowContextTool, chatWorkflowResumeTool, chatWorkflowTool, type RoleSupport } from '../src/tools.ts'
import { runWorkflow, templateDigest, type WorkflowPool } from '../src/workflow-engine.ts'
import type { WorkflowCheckpoint } from '../src/workflow-checkpoint.ts'
import { WorkflowRuntime } from '../src/workflow-runtime.ts'
import { normalizeContextInputs } from '../src/workflow-context.ts'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

const LEDGER_TEAM = `
roles:
  - name: analyst
  - name: gate
  - name: closer
  - name: helper
templates:
  - name: ledger_flow
    description: ledger mode context
    steps:
      - id: analysis
        meta:
          step_key: intel.risk
          title: 情报分析
        parallel:
          - role: analyst
            prompt: "分析漏洞"
      - id: confirm
        meta:
          step_key: defense.verify
          title: 下发确认
        parallel:
          - role: gate
            prompt: "请确认下发"
        ask:
          policy: required
          options: ["确认下发", "取消"]
          about: "gate=delivery"
          key: "delivery:{workflow_id}"
      - id: closure
        meta:
          step_key: closure
          title: 闭环归档
        merge:
          mode: role
          role: closer
          prompt: "汇总闭环"
`

const parsed = parseTeamConfig(LEDGER_TEAM, '/ws').templates
const ledgerTemplate = parsed.find(t => t.name === 'ledger_flow')!

const CONTEXT = { ownerSessionId: 'session-a', workspaceDir: '/ws' }
const TOOL_CTX = { signal: new AbortController().signal, agent: { id: 'session-a' } } as unknown as ToolRunContext

function ledgerPool(outputs: Record<string, string>): { pool: AcpSessionPool; prompts: Map<string, string> } {
  const prompts = new Map<string, string>()
  const pool = {
    async sendByRole(role: string, message: string): Promise<PoolSendResult> {
      prompts.set(role, message)
      return {
        chatId: `chat-${role}`,
        remoteSessionId: 'r',
        output: outputs[role] ?? `${role}:ok`,
        stopReason: 'completed',
        freshSession: false,
        freshSessionReason: undefined,
        diagnostic: undefined,
      }
    },
    templateFor(name: string) {
      if (name !== ledgerTemplate.name) throw new Error(`unknown template ${name}`)
      return ledgerTemplate
    },
    trackWorkflow(_ownerSessionId: string, _name: string, _jobId?: string, options?: { readonly runId?: string }) {
      return { runId: options?.runId ?? 'run-1', observer: {}, finish() {} }
    },
  } as unknown as AcpSessionPool
  return { pool, prompts }
}

const rolesStub = { workspaceDirFor: () => '/ws' } as unknown as RoleSupport

function ledgerCheckpoint(overrides: Partial<WorkflowCheckpoint> = {}): WorkflowCheckpoint {
  return {
    v: 1,
    runId: 'run-1',
    ownerSessionId: 'session-a',
    workspaceDir: '/ws',
    template: 'ledger_flow',
    plan: { name: 'ledger_flow', digest: templateDigest(ledgerTemplate), template: ledgerTemplate },
    revision: 1,
    meta: { workflow_id: 'wf-1' },
    done: [{ id: 'analysis', results: { analyst: '{"summary":"风险高"}' } }],
    nextStepIndex: 2,
    nextStepId: 'closure',
    pendingAsk: {
      gateId: 'gate-1',
      runId: 'run-1',
      sourceStep: 'confirm',
      title: '下发确认',
      text: '确认下发？',
      options: ['确认下发', '取消'],
      recommend: 0,
      allowFreeText: false,
      about: 'gate=delivery',
      key: 'delivery:wf-1',
      createdAt: 1,
      meta: { workflow_id: 'wf-1', step_key: 'defense.verify', title: '下发确认', step_id: 'confirm' },
    },
    answers: {},
    inputs: [{ key: 'event', title: '本轮漏洞事件资料', format: 'json', data: { cve: 'CVE-2026-0001' } }],
    artifacts: [{
      stepId: 'analysis',
      stepKey: 'intel.risk',
      title: '情报分析',
      role: 'analyst',
      status: 'completed',
      format: 'json',
      data: { summary: '风险高' },
      completedAt: 1,
    }],
    decisions: [],
    startedAt: Date.now(),
    updatedAt: Date.now(),
    ...overrides,
  }
}

describe('ledger-mode workflow context', () => {
  it('uses the standard context template automatically and has no context_mode switch', () => {
    expect(() => parseTeamConfig('roles:\n  - name: a\ntemplates:\n  - name: t\n    context_mode: ledger\n    steps:\n      - id: s\n        parallel: [a]\n', '/ws'))
      .toThrow('unknown field context_mode')
  })

  it('renders inputs, upstream artifacts and ask workflow_id into the standard envelope', async () => {
    const { pool, prompts } = ledgerPool({
      analyst: '{"summary":"风险高"}',
      gate: '{"ok":true}',
    })
    let saved: WorkflowCheckpoint | undefined
    const result = await runWorkflow(pool as unknown as WorkflowPool, ledgerTemplate, CONTEXT, new AbortController().signal, {}, undefined, {
      runId: 'run-1',
      meta: { workflow_id: 'wf-1' },
      inputs: [{ key: 'event', title: '本轮漏洞事件资料', format: 'json', data: { cve: 'CVE-2026-0001' } }],
      onCheckpoint: checkpoint => { saved = checkpoint },
    })
    expect(result.status).toBe('suspended')
    expect(result.pendingAsk?.key).toBe('run-1:confirm')
    expect(result.context?.inputs).toEqual([{ key: 'event', title: '本轮漏洞事件资料', format: 'json' }])
    expect(result.context?.artifacts.map(a => a.stepKey)).toEqual(['intel.risk', 'defense.verify'])

    const analystPrompt = prompts.get('analyst') ?? ''
    expect(analystPrompt).toContain('[wf:wf-1:intel.risk]\n\n分析漏洞')
    expect(analystPrompt).toContain('【本轮上下文】')
    expect(analystPrompt).toContain('## 运行输入\n### 本轮漏洞事件资料')
    expect(analystPrompt).toContain('"cve": "CVE-2026-0001"')

    const gatePrompt = prompts.get('gate') ?? ''
    expect(gatePrompt).toContain('[wf:wf-1:defense.verify]\n\n请确认下发')
    expect(gatePrompt).toContain('## 上游产物\n### 情报分析（intel.risk / analyst）')
    expect(gatePrompt).toContain('"summary": "风险高"')
    expect(gatePrompt).not.toContain('Results of the previous step')
    // The template prompt with JSON braces is not placeholder-expanded in ledger mode.
    expect(gatePrompt).toContain('请确认下发')

    expect(saved?.inputs).toHaveLength(1)
    expect(saved?.artifacts).toHaveLength(2)
    expect(saved?.decisions).toEqual([])
  })

  it('accepts inputs on acp_workflow for ledger templates and returns a context summary', async () => {
    const { pool, prompts } = ledgerPool({
      analyst: '{"summary":"risk"}',
      gate: '{"ok":true}',
    })
    const tool = chatWorkflowTool(pool, rolesStub)
    const output = await tool.execute({
      template: 'ledger_flow',
    plan: { name: 'ledger_flow', digest: templateDigest(ledgerTemplate), template: ledgerTemplate },
    revision: 1,
      inputs: [{ key: 'event', title: '本轮漏洞事件资料', format: 'json', data: { cve: 'CVE-2026-0002' } }],
      meta: { workflow_id: 'wf-2' },
    }, TOOL_CTX) as { text: string }
    const result = JSON.parse(output.text) as {
      status: string
      pendingAsk?: { key?: string }
      context?: { inputs: { key: string }[]; artifacts: { stepKey: string }[] }
    }
    expect(result.status).toBe('suspended')
    expect(result.pendingAsk?.key).toBe('run-1:confirm')
    expect(result.context?.inputs.map(i => i.key)).toEqual(['event'])
    expect(prompts.get('analyst')).toContain('"cve": "CVE-2026-0002"')
  })

  it('records a structured decision on resume and exposes it to downstream steps', async () => {
    const { pool, prompts } = ledgerPool({
      closer: '{"closed":true}',
    })
    const runtime = new WorkflowRuntime(join(tempDir('ledger-rt-'), 'wf'))
    runtime.checkpoints.save(ledgerCheckpoint())
    const resume = chatWorkflowResumeTool(pool, rolesStub, undefined, undefined, runtime)
    const output = await resume.execute({
      runId: 'run-1',
      gateId: 'gate-1',
      action: 'approve',
      choice: '确认下发',
      cardId: 'card-1',
    }, TOOL_CTX) as { text: string }
    const result = JSON.parse(output.text) as {
      status: string
      context?: { decisions: { stepId: string; choice?: string; cardId?: string; action?: string }[]; artifacts: { stepKey: string }[] }
    }
    expect(result.status).toBe('completed')
    expect(result.context?.decisions).toEqual([
      expect.objectContaining({ stepId: 'confirm', choice: '确认下发', cardId: 'card-1', action: 'approve' }),
    ])
    expect(result.context?.artifacts.map(a => a.stepKey)).toEqual(['intel.risk', 'closure'])
    const closerPrompt = prompts.get('closer') ?? ''
    expect(closerPrompt).toContain('[wf:wf-1:closure]\n\n汇总闭环')
    expect(closerPrompt).toContain('## 人工决定\n### 下发确认（defense.verify）\n确认选择：确认下发')
  })

  it('reads context snapshots through acp_workflow_context with scope and step filters', async () => {
    const runtime = new WorkflowRuntime(join(tempDir('ledger-ctx-'), 'wf'))
    runtime.checkpoints.save(ledgerCheckpoint({
      decisions: [{ gateId: 'gate-1', stepId: 'confirm', stepKey: 'defense.verify', title: '下发确认', choice: '确认下发', action: 'approve', at: 2 }],
    }))
    const tool = chatWorkflowContextTool(runtime)
    const all = JSON.parse((await tool.execute({ runId: 'run-1' }, TOOL_CTX) as { text: string }).text) as {
      status: string
      context: { inputs: unknown[]; artifacts: { stepKey: string }[]; decisions: { stepId: string }[] }
    }
    expect(all.status).toBe('suspended')
    expect(all.context.inputs).toHaveLength(1)
    expect(all.context.artifacts.map(a => a.stepKey)).toEqual(['intel.risk'])
    expect(all.context.decisions.map(d => d.stepId)).toEqual(['confirm'])

    const scoped = JSON.parse((await tool.execute({ runId: 'run-1', scope: 'decisions' }, TOOL_CTX) as { text: string }).text) as {
      context: { inputs: unknown[]; artifacts: unknown[]; decisions: unknown[] }
    }
    expect(scoped.context.inputs).toEqual([])
    expect(scoped.context.artifacts).toEqual([])
    expect(scoped.context.decisions).toHaveLength(1)

    const filtered = JSON.parse((await tool.execute({ runId: 'run-1', scope: 'artifacts', stepId: 'missing' }, TOOL_CTX) as { text: string }).text) as {
      context: { artifacts: unknown[] }
    }
    expect(filtered.context.artifacts).toEqual([])
  })

  it('calls a role outside the template with an ad-hoc instruction and appends its artifact', async () => {
    const runtime = new WorkflowRuntime(join(tempDir('ledger-call-'), 'wf'))
    runtime.checkpoints.save(ledgerCheckpoint())
    const { pool, prompts } = ledgerPool({ helper: '{"finding":"extra"}' })
    const tool = chatWorkflowCallTool(pool, undefined, runtime)
    const output = await tool.execute({
      runId: 'run-1',
      role: 'helper',
      instruction: '补充核查暴露面',
      stepKey: 'extra.check',
      title: '临时补查',
    }, TOOL_CTX) as { text: string }
    const parsed = JSON.parse(output.text) as {
      role: string
      stepKey: string
      artifact: { stepId: string; stepKey: string; title: string; data: unknown }
      context: { artifacts: { stepKey: string }[] }
    }
    expect(parsed.role).toBe('helper')
    expect(parsed.stepKey).toBe('extra.check')
    expect(parsed.artifact).toMatchObject({
      stepKey: 'extra.check',
      title: '临时补查',
      data: { finding: 'extra' },
    })
    expect(parsed.context.artifacts.map(a => a.stepKey)).toEqual(['intel.risk', 'extra.check'])

    const helperPrompt = prompts.get('helper') ?? ''
    expect(helperPrompt).toContain('[wf:wf-1:extra.check]\n\n补充核查暴露面')
    expect(helperPrompt).toContain('## 运行输入')
    expect(helperPrompt).toContain('## 上游产物')
    expect(helperPrompt).toContain('情报分析（intel.risk / analyst）')

    const reloaded = runtime.checkpoints.load('run-1')
    expect(reloaded?.artifacts?.map(a => a.stepKey)).toEqual(['intel.risk', 'extra.check'])
  })
})


describe('context input data_file references', () => {
  it('loads a JSON pointer from an absolute context file without inline copying', () => {
    const dir = tempDir('ledger-input-')
    const file = join(dir, 'context.json')
    writeFileSync(file, JSON.stringify({ events: [{ detail: { cve: 'CVE-2026-0003', nested: { ok: true } } }] }))
    const inputs = normalizeContextInputs([
      { key: 'event', title: '本轮漏洞事件资料', format: 'json', data_file: file, json_pointer: '/events/0/detail' },
    ])
    expect(inputs).toHaveLength(1)
    expect(inputs[0].data).toEqual({ cve: 'CVE-2026-0003', nested: { ok: true } })
  })
})
