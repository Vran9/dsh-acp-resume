/**
 * T03 hardening: immutable plan, checkpoint locking/revision, ownership checks,
 * blocked-mandatory protection, idempotent resume requests, artifact history
 * invalidation, dynamic-call limits and bounded transient retry.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { AcpSessionPool, PoolSendResult } from '../src/pool.ts'
import { parseTeamConfig } from '../src/team-config.ts'
import { chatWorkflowCallTool, chatWorkflowContextTool, chatWorkflowResumeTool, type RoleSupport } from '../src/tools.ts'
import { runWorkflow, templateDigest, type WorkflowPool } from '../src/workflow-engine.ts'
import type { WorkflowCheckpoint } from '../src/workflow-checkpoint.ts'
import { WorkflowCheckpointStore } from '../src/workflow-checkpoint.ts'
import { WorkflowRuntime } from '../src/workflow-runtime.ts'

const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })
function tempDir(prefix: string): string { const dir = mkdtempSync(join(tmpdir(), prefix)); dirs.push(dir); return dir }

const TEAM = `
roles:
  - name: a
  - name: b
  - name: helper
templates:
  - name: flow
    steps:
      - id: s1
        parallel:
          - role: a
            meta: { step_key: s1.key, title: 第一步 }
        ask: required
      - id: s2
        parallel:
          - role: b
            meta: { step_key: s2.key, title: 第二步 }
        ask: required
`
const template = parseTeamConfig(TEAM, '/ws').templates[0]!
const roster = { workspaceDirFor: () => '/ws' } as unknown as RoleSupport
const OWNER_CTX = { signal: new AbortController().signal, agent: { id: 'session-a' } } as unknown as ToolRunContext
const OTHER_CTX = { signal: new AbortController().signal, agent: { id: 'session-b' } } as unknown as ToolRunContext

function result(output: string): PoolSendResult {
  return { chatId: 'c', remoteSessionId: 'r', output, stopReason: 'completed', freshSession: false, freshSessionReason: undefined, diagnostic: undefined }
}

function fakePool(outputs: Record<string, string[]> = {}, onCall?: (role: string) => void): AcpSessionPool & { calls: string[] } {
  const calls: string[] = []
  const counts: Record<string, number> = {}
  const pool = {
    calls,
    templateFor: () => template,
    trackWorkflow: () => ({ runId: 'run-h', observer: {}, finish() {} }),
    async sendByRole(role: string, _message: string): Promise<PoolSendResult> {
      calls.push(role)
      onCall?.(role)
      const idx = counts[role] ?? 0
      counts[role] = idx + 1
      return result(outputs[role]?.[idx] ?? `${role}:ok`)
    },
  }
  return pool as unknown as AcpSessionPool & { calls: string[] }
}

function cp(overrides: Partial<WorkflowCheckpoint> = {}): WorkflowCheckpoint {
  return {
    v: 2,
    runId: 'run-h',
    ownerSessionId: 'session-a',
    workspaceDir: '/ws',
    template: 'flow',
    plan: { name: 'flow', digest: templateDigest(template), template },
    revision: 1,
    meta: { workflow_id: 'wf-h' },
    done: [],
    nextStepIndex: 0,
    nextStepId: 's1',
    pendingAsk: { gateId: 'gate-1', runId: 'run-h', sourceStep: 's1', title: '确认', text: '继续？', options: ['继续', '终止'], recommend: 0, allowFreeText: false, createdAt: 1 },
    answers: {},
    inputs: [],
    artifacts: [],
    decisions: [],
    counters: { dynamicCalls: 0, decisions: 0, calls: 0, startedAt: Date.now() },
    startedAt: Date.now(),
    updatedAt: Date.now(),
    ...overrides,
  }
}

describe('T03 workflow hardening', () => {
  it('rejects missing/illegal actions and blocks approve on a blocked mandatory step', async () => {
    const runtime = new WorkflowRuntime(tempDir('hard-action-'))
    runtime.checkpoints.save(cp({ blocked: { stepId: 's1', reason: '缺少原始载荷' } }))
    const tool = chatWorkflowResumeTool(fakePool(), roster, undefined, undefined, runtime)
    await expect(tool.execute({ runId: 'run-h', gateId: 'gate-1' } as never, OWNER_CTX)).rejects.toThrow(/action/)
    await expect(tool.execute({ runId: 'run-h', gateId: 'gate-1', action: 'nonsense' } as never, OWNER_CTX)).rejects.toThrow(/action/)
    await expect(tool.execute({ runId: 'run-h', gateId: 'gate-1', action: 'approve' }, OWNER_CTX)).rejects.toThrow(/blocked work cannot be approved/)
  })

  it('rejects cross-session context reads, calls and resumes', async () => {
    const runtime = new WorkflowRuntime(tempDir('hard-owner-'))
    runtime.checkpoints.save(cp())
    const context = chatWorkflowContextTool(runtime)
    const call = chatWorkflowCallTool(fakePool(), undefined, runtime)
    const resume = chatWorkflowResumeTool(fakePool(), roster, undefined, undefined, runtime)
    await expect(context.execute({ runId: 'run-h' }, OTHER_CTX)).rejects.toThrow(/belongs to another session/)
    await expect(call.execute({ runId: 'run-h', role: 'helper', instruction: 'x' }, OTHER_CTX)).rejects.toThrow(/belongs to another session/)
    await expect(resume.execute({ runId: 'run-h', gateId: 'gate-1', action: 'approve' }, OTHER_CTX)).rejects.toThrow(/belongs to another session/)
  })

  it('persists revision monotonically and rejects a stale concurrent save', () => {
    const store = new WorkflowCheckpointStore(tempDir('hard-rev-'))
    const first = store.save(cp())
    expect(first.revision).toBe(1)
    expect(() => store.save(cp())).toThrow(/revision conflict/)
    const second = store.save(cp({ revision: 2 }))
    expect(second.revision).toBe(2)
  })

  it('fails explicitly when persisting a suspension checkpoint fails', async () => {
    const pool: WorkflowPool = {
      async sendByRole() { return result('{"ask":{"title":"确认","text":"继续？"}}') },
    }
    const res = await runWorkflow(pool, template, { ownerSessionId: 'session-a', workspaceDir: '/ws' }, new AbortController().signal, {}, undefined, {
      runId: 'run-save-fail',
      onCheckpoint: () => { throw new Error('disk full') },
    })
    expect(res.status).toBe('failed')
    expect(res.error).toContain('checkpoint save failed: disk full')
  })

  it('enforces dynamic-call limits and treats blocked temporary output as failure', async () => {
    const runtime = new WorkflowRuntime(tempDir('hard-call-'))
    runtime.checkpoints.save(cp({ counters: { dynamicCalls: 2, decisions: 0, calls: 0, startedAt: Date.now() } }))
    const pool = fakePool({ helper: ['{"finding":"ok"}'] })
    const tool = chatWorkflowCallTool(pool, undefined, runtime)
    const ok = await tool.execute({ runId: 'run-h', role: 'helper', instruction: '查', stepKey: 'extra' }, OWNER_CTX) as { text: string }
    expect(JSON.parse(ok.text).callId).toBe('call:extra:3')
    await expect(tool.execute({ runId: 'run-h', role: 'helper', instruction: '再查' }, OWNER_CTX)).rejects.toThrow(/dynamic call limit \(3\)/)
    expect(pool.calls).toEqual(['helper'])

    const runtime2 = new WorkflowRuntime(tempDir('hard-call-blocked-'))
    runtime2.checkpoints.save(cp({ runId: 'run-b' }))
    const blockedPool = fakePool({ helper: ['{"status":"blocked","reason":"只读权限不足"}'] })
    const tool2 = chatWorkflowCallTool(blockedPool, undefined, runtime2)
    await expect(tool2.execute({ runId: 'run-b', role: 'helper', instruction: '补查' }, OWNER_CTX)).rejects.toThrow(/status=blocked/)
    const after = runtime2.checkpoints.load('run-b')!
    expect(after.artifacts ?? []).toHaveLength(0)
    expect(runtime2.bus.snapshot({ runId: 'run-b', types: ['workflow.call.finished'] }).map(e => e.data['status'])).toEqual(['blocked'])
  })

  it('keeps temporary evidence and marks replaced results/decisions invalid on rework', async () => {
    const runtime = new WorkflowRuntime(tempDir('hard-rework-'))
    const existing = cp({
      nextStepIndex: 1,
      nextStepId: 's1',
      pendingAsk: { gateId: 'gate-1', runId: 'run-h', sourceStep: 's1', title: '确认', text: 'x', options: ['继续'], recommend: 0, allowFreeText: false, createdAt: 1 },
      artifacts: [
        { stepId: 's1', callId: 's1', stepKey: 's1.key', title: '第一步', role: 'a', status: 'completed', format: 'json', data: { v: 1 }, completedAt: 1, valid: true },
        { stepId: 'call:extra:1', callId: 'call:extra:1', stepKey: 'extra', title: '临时补查', role: 'helper', status: 'completed', format: 'json', data: { extra: true }, completedAt: 2, valid: true },
        { stepId: 's2', callId: 's2', stepKey: 's2.key', title: '第二步', role: 'b', status: 'completed', format: 'json', data: { v: 1 }, completedAt: 3, valid: true },
      ],
      decisions: [
        { gateId: 'g-old', stepId: 's1', action: 'approve', valid: true, at: 1 },
        { gateId: 'g-external', stepId: 'manual-note', choice: '人工补充', valid: true, at: 2 },
        { gateId: 'g-s2', stepId: 's2', action: 'approve', valid: true, at: 3 },
      ],
    })
    runtime.checkpoints.save(existing)
    const pool = fakePool({ a: ['{"v":2}'], b: ['{"v":2}'] })
    const tool = chatWorkflowResumeTool(pool, roster, undefined, undefined, runtime)
    await tool.execute({ runId: 'run-h', gateId: 'gate-1', action: 'rework', targetStep: 's1', text: '证据不足' }, OWNER_CTX)
    const after = runtime.checkpoints.load('run-h')
    expect(after).toBeDefined()
    const history = after!.artifacts ?? []
    expect(history.find(a => a.stepId === 'call:extra:1')?.valid).toBe(true)
    expect(history.filter(a => a.stepKey === 's1.key' && a.valid === false)).toHaveLength(1)
    expect(history.filter(a => a.stepKey === 's2.key' && a.valid === false)).toHaveLength(1)
    expect(history.some(a => a.stepKey === 's1.key' && a.valid === true && a.round === 2)).toBe(true)
    const validDecisions = (after!.decisions ?? []).filter(d => d.valid !== false)
    expect(validDecisions.some(d => d.stepId === 'manual-note')).toBe(true)
    expect(validDecisions.some(d => d.stepId === 's2')).toBe(false)
  })

  it('replays a completed resume request idempotently without sending again', async () => {
    const runtime = new WorkflowRuntime(tempDir('hard-replay-'))
    runtime.checkpoints.save(cp())
    const pool = fakePool({ a: ['{"ok":true}'], b: ['{"ask":{"title":"确认2","text":"继续？"}}'] })
    const tool = chatWorkflowResumeTool(pool, roster, undefined, undefined, runtime)
    const args = { runId: 'run-h', gateId: 'gate-1', action: 'approve', requestId: 'req-1' }
    const first = await tool.execute(args, OWNER_CTX) as { text: string }
    const callsAfterFirst = pool.calls.length
    const second = await tool.execute(args, OWNER_CTX) as { text: string }
    expect(second.text).toBe(first.text)
    expect(pool.calls.length).toBe(callsAfterFirst)
  })

  it('retries bounded transient send failures and fails hard errors immediately', async () => {
    let transientCalls = 0
    const transientPool: WorkflowPool = {
      async sendByRole() {
        transientCalls += 1
        if (transientCalls < 3) return { chatId: 'c', remoteSessionId: 'r', output: '', stopReason: 'error', diagnostic: 'backend busy (503)' }
        return result('done')
      },
    }
    const tpl = parseTeamConfig('roles:\n  - name: a\ntemplates:\n  - name: t\n    steps:\n      - id: s\n        parallel: [a]\n', '/ws').templates[0]!
    const ok = await runWorkflow(transientPool, tpl, { ownerSessionId: 's', workspaceDir: '/ws' }, new AbortController().signal)
    expect(ok.status).toBe('completed')
    expect(transientCalls).toBe(3)

    let hardCalls = 0
    const hardPool: WorkflowPool = {
      async sendByRole() {
        hardCalls += 1
        return { chatId: 'c', remoteSessionId: 'r', output: '', stopReason: 'error', diagnostic: 'invalid schema' }
      },
    }
    const bad = await runWorkflow(hardPool, tpl, { ownerSessionId: 's', workspaceDir: '/ws' }, new AbortController().signal)
    expect(bad.status).toBe('failed')
    expect(hardCalls).toBe(1)
  })

  it('fails missing plan snapshots explicitly', async () => {
    const pool: WorkflowPool = { async sendByRole() { return result('x') } }
    const res = await runWorkflow(pool, template, { ownerSessionId: 'session-a', workspaceDir: '/ws' }, new AbortController().signal, {}, undefined, {
      runId: 'run-missing-plan',
      checkpoint: { ...cp(), plan: undefined, revision: 1 },
    })
    expect(res.status).toBe('failed')
    expect(res.error).toContain('missing its immutable plan snapshot')
  })
})
