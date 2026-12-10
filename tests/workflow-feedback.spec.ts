/**
 * Worker feedback protocol, checkpoint nextStepId anchor, and maxRework guard.
 * Workers report facts (`status: "blocked" | "needs_input" | "failed"` + `reason`)
 * without naming workflow step ids; the calling agent inspects the paused state
 * and decides whether to rework an earlier step, ask the user, or reject.
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { AcpSessionPool, PoolSendResult } from '../src/pool.ts'
import { parseTeamConfig, type Template } from '../src/team-config.ts'
import { resumeWorkflowFromCheckpoint } from '../src/tools.ts'
import type { WorkflowBlocked, WorkflowCheckpoint } from '../src/workflow-checkpoint.ts'
import { runWorkflow, type WorkflowPool } from '../src/workflow-engine.ts'
import { WorkflowRuntime } from '../src/workflow-runtime.ts'

const TEAM = `
roles:
  - name: analyst
  - name: generator
  - name: verifier
templates:
  - name: pipeline
    maxRework: 1
    params: [target]
    steps:
      - id: analyze
        parallel: [analyst]
        prompt: "analyze {target}"
      - id: generate
        merge:
          mode: role
          role: generator
          prompt: "generate for {target}"
      - id: verify
        parallel: [verifier]
        prompt: "verify"
`

function templateOf(yaml: string, name: string): Template {
  const found = parseTeamConfig(yaml, '/workspace').templates.find(t => t.name === name)
  if (!found) throw new Error(`missing template ${name}`)
  return found
}

function makePool(reply: (role: string, prompt: string, callIndex: number) => string): WorkflowPool & { sent: Array<{ role: string; prompt: string }> } {
  const sent: Array<{ role: string; prompt: string }> = []
  return {
    sent,
    async sendByRole(role, prompt): Promise<PoolSendResult> {
      const idx = sent.length
      sent.push({ role, prompt })
      return {
        chatId: `chat-${role}`,
        turnSeq: idx + 1,
        stopReason: 'completed',
        output: reply(role, prompt, idx),
      }
    },
  }
}

const CONTEXT = { ownerSessionId: 'sess-1', workspaceDir: '/workspace' }
const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('workflow worker feedback protocol', () => {
  it('stops immediately with status=blocked and saves checkpoint when worker reports blocked', async () => {
    const tpl = templateOf(TEAM, 'pipeline')
    const pool = makePool((role) => {
      if (role === 'analyst') return JSON.stringify({ summary: 'intel ready' })
      if (role === 'generator') {
        return JSON.stringify({
          status: 'blocked',
          reason: '目标设备不支持正则回溯特性，未产出可下发规则。',
          result: [{ version: '2.0', type: 'TAR', rules: [] }],
        })
      }
      return 'should not run'
    })

    let saved: WorkflowCheckpoint | undefined
    let observedBlocked: WorkflowBlocked | undefined
    const result = await runWorkflow(pool, tpl, { target: 'cve-1' }, CONTEXT, new AbortController().signal, {
      blocked: (b) => { observedBlocked = b },
    }, undefined, {
      runId: 'run-blocked-1',
      onCheckpoint: (cp) => { saved = cp },
    })

    expect(result.status).toBe('blocked')
    expect(result.blocked).toEqual({
      stepId: 'generate',
      role: 'generator',
      reason: '目标设备不支持正则回溯特性，未产出可下发规则。',
    })
    expect(observedBlocked).toEqual(result.blocked)
    expect(result.pendingAsk?.sourceStep).toBe('generate')
    expect(result.pendingAsk?.gateId).toBeTruthy()
    expect(pool.sent.map(s => s.role)).toEqual(['analyst', 'generator'])
    expect(saved?.blocked).toEqual(result.blocked)
    expect(saved?.nextStepIndex).toBe(2)
    expect(saved?.nextStepId).toBe('verify')
  })

  it('ignores non-control domain status strings such as blocked_by_upstream or draft', async () => {
    const tpl = templateOf(TEAM, 'pipeline')
    const pool = makePool((role) => {
      if (role === 'analyst') return JSON.stringify({ status: 'ok' })
      if (role === 'generator') return JSON.stringify({ status: 'blocked_by_upstream', rules: [] })
      return JSON.stringify({ status: 'completed', ok: true })
    })

    const result = await runWorkflow(pool, tpl, { target: 'cve-2' }, CONTEXT, new AbortController().signal)
    expect(result.status).toBe('completed')
    expect(pool.sent.map(s => s.role)).toEqual(['analyst', 'generator', 'verifier'])
  })

  it('suspends immediately when worker reports status=needs_input even on ask:never step', async () => {
    const tpl = templateOf(TEAM, 'pipeline')
    const pool = makePool((role) => {
      if (role === 'analyst') return JSON.stringify({ ok: true })
      return JSON.stringify({
        status: 'needs_input',
        ask: { title: '需要补充请求样本', text: '缺少原始 HTTP 攻击载荷，请补充后继续。' },
      })
    })

    const result = await runWorkflow(pool, tpl, { target: 'cve-3' }, CONTEXT, new AbortController().signal, {}, undefined, {
      runId: 'run-input-1',
    })
    expect(result.status).toBe('suspended')
    expect(result.pendingAsk?.title).toBe('需要补充请求样本')
    expect(pool.sent.map(s => s.role)).toEqual(['analyst', 'generator'])
  })

  it('fails the workflow cleanly when worker reports status=failed', async () => {
    const tpl = templateOf(TEAM, 'pipeline')
    const pool = makePool((role) => {
      if (role === 'analyst') return JSON.stringify({ status: 'failed', reason: '情报源不可用' })
      return 'should not run'
    })

    const result = await runWorkflow(pool, tpl, { target: 'cve-4' }, CONTEXT, new AbortController().signal)
    expect(result.status).toBe('failed')
    expect(result.error).toContain('情报源不可用')
    expect(pool.sent.map(s => s.role)).toEqual(['analyst'])
  })

  it('uses nextStepId anchor when an earlier step is inserted before resume', async () => {
    const original = templateOf(TEAM, 'pipeline')
    const pool = makePool((role) => {
      if (role === 'analyst') return 'intel'
      if (role === 'generator') return JSON.stringify({ status: 'blocked', reason: 'need review' })
      return 'verified'
    })
    let saved: WorkflowCheckpoint | undefined
    await runWorkflow(pool, original, { target: 'cve-5' }, CONTEXT, new AbortController().signal, {}, undefined, {
      runId: 'run-anchor-1',
      onCheckpoint: (cp) => { saved = cp },
    })
    expect(saved?.nextStepId).toBe('verify')

    const updatedYaml = `
roles:
  - name: analyst
  - name: generator
  - name: verifier
templates:
  - name: pipeline
    params: [target]
    steps:
      - id: precheck
        parallel: [analyst]
      - id: analyze
        parallel: [analyst]
      - id: generate
        merge:
          mode: role
          role: generator
      - id: verify
        parallel: [verifier]
`
    const updated = templateOf(updatedYaml, 'pipeline')
    const resumedPool = makePool(() => 'verified-after-insert')
    const resumed = await runWorkflow(resumedPool, updated, { target: 'cve-5' }, CONTEXT, new AbortController().signal, {}, undefined, {
      runId: 'run-anchor-1',
      checkpoint: saved,
    })
    expect(resumed.status).toBe('completed')
    expect(resumedPool.sent.map(s => s.role)).toEqual(['verifier'])
  })

  it('enforces maxRework cap when coordinator reworks the same step repeatedly', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'acp-feedback-'))
    tempDirs.push(dir)
    const runtime = new WorkflowRuntime(dir)
    const tpl = templateOf(TEAM, 'pipeline')
    let generateCalls = 0
    const pool = makePool((role) => {
      if (role === 'analyst') return 'intel'
      if (role === 'generator') {
        generateCalls += 1
        return JSON.stringify({ status: 'blocked', reason: `attempt ${generateCalls} still empty` })
      }
      return 'done'
    })
    const fakePool = Object.assign(pool, {
      templateFor: () => tpl,
      trackWorkflow: () => ({
        runId: 'run-rework-cap',
        observer: {},
        finish: () => {},
      }),
    }) as unknown as AcpSessionPool

    let saved: WorkflowCheckpoint | undefined
    const first = await runWorkflow(fakePool, tpl, { target: 'cve-6' }, CONTEXT, new AbortController().signal, {}, undefined, {
      runId: 'run-rework-cap',
      onCheckpoint: (cp) => {
        saved = cp
        runtime.checkpoints.save(cp)
      },
    })
    expect(first.status).toBe('blocked')
    expect(saved).toBeDefined()

    // First rework succeeds (attempt 1 <= maxRework 1) and hits blocked again
    const second = await resumeWorkflowFromCheckpoint(
      fakePool,
      runtime,
      saved!,
      'rework',
      '',
      '补充攻击特征后重新生成',
      undefined,
      undefined,
      'generate',
    )
    expect(second.status).toBe('blocked')

    const secondCp = runtime.checkpoints.load('run-rework-cap')
    expect(secondCp?.attempts?.['generate']).toBe(1)

    // Second rework exceeds maxRework=1 and must throw a clear cap error
    await expect(
      resumeWorkflowFromCheckpoint(
        fakePool,
        runtime,
        secondCp!,
        'rework',
        '',
        '再次返工',
        undefined,
        undefined,
        'generate',
      ),
    ).rejects.toThrow(/maxRework limit \(1\)/)
  })

  it('resets target role sessions on freshSession=true and automatically from attempt 2 onward', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'acp-fresh-'))
    tempDirs.push(dir)
    const runtime = new WorkflowRuntime(dir)
    const tpl = templateOf(TEAM.replace('maxRework: 1', 'maxRework: 3'), 'pipeline')
    const released: Array<{ role: string; owner: string; purge: boolean }> = []
    let genCalls = 0
    const pool = makePool((role) => {
      if (role === 'analyst') return 'intel'
      if (role === 'generator') {
        genCalls += 1
        if (genCalls <= 2) return JSON.stringify({ status: 'blocked', reason: `still blocked #${genCalls}` })
        return JSON.stringify({ ok: true })
      }
      return 'verified'
    })
    const fakePool = Object.assign(pool, {
      templateFor: () => tpl,
      trackWorkflow: () => ({ runId: 'run-fresh', observer: {}, finish: () => {} }),
      async releaseRole(role: string, owner: string, purge: boolean) {
        released.push({ role, owner, purge })
        return `released-${role}`
      },
    }) as unknown as AcpSessionPool

    let saved: WorkflowCheckpoint | undefined
    await runWorkflow(fakePool, tpl, { target: 'cve-7' }, CONTEXT, new AbortController().signal, {}, undefined, {
      runId: 'run-fresh',
      onCheckpoint: (cp) => {
        saved = cp
        runtime.checkpoints.save(cp)
      },
    })

    // Attempt 1 without freshSession keeps the warm role session
    await resumeWorkflowFromCheckpoint(fakePool, runtime, saved!, 'rework', '', '第一次返工', undefined, undefined, 'generate')
    expect(released).toEqual([])

    // Attempt 2 automatically purges the polluted role session before re-running
    const cp2 = runtime.checkpoints.load('run-fresh')!
    const final = await resumeWorkflowFromCheckpoint(fakePool, runtime, cp2, 'rework', '', '第二次返工', undefined, undefined, 'generate')
    expect(final.status).toBe('completed')
    expect(released).toEqual([{ role: 'generator', owner: 'sess-1', purge: true }])
  })
})
