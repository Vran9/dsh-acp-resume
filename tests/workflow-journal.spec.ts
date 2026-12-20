import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { PoolSendResult } from '../src/pool.ts'
import { parseTeamConfig } from '../src/team-config.ts'
import { runWorkflow, type WorkflowPool } from '../src/workflow-engine.ts'
import type { WorkflowCheckpoint } from '../src/workflow-checkpoint.ts'
import { WorkflowCheckpointStore } from '../src/workflow-checkpoint.ts'
import { WorkflowJournal } from '../src/workflow-journal.ts'

const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) { try { rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ } } })
function tempDir(prefix: string): string { const dir = mkdtempSync(join(tmpdir(), prefix)); dirs.push(dir); return dir }

const template = parseTeamConfig(`
roles:
  - name: a
  - name: b
templates:
  - name: flow
    steps:
      - id: s1
        parallel:
          - role: a
            meta: { step_key: s1.key, title: 第一步 }
      - id: s2
        parallel:
          - role: b
            meta: { step_key: s2.key, title: 第二步 }
`, '/ws').templates[0]!

function fakePool(calls: string[]): WorkflowPool {
  return {
    async sendByRole(role: string, _message: string): Promise<PoolSendResult> {
      calls.push(role)
      return { chatId: `chat-${role}`, remoteSessionId: 'r', output: JSON.stringify({ role, ok: true }), stopReason: 'completed', freshSession: false, freshSessionReason: undefined, diagnostic: undefined }
    },
  } as unknown as WorkflowPool
}

describe('workflow durable journal (A16/A17/A18/A19)', () => {
  it('persists pre-dispatch intent; an intent write failure prevents any dispatch', async () => {
    const dir = tempDir('journal-intent-')
    const journal = new WorkflowJournal(dir)
    const path = journal.writeIntent({ runId: 'run-1', stepId: 's1', attempt: 1, stepIndex: 0, startedAt: 1, deadlineAt: 2 })
    expect(journal.readIntent('run-1', 's1', 1)).toMatchObject({ stepId: 's1', attempt: 1 })
    expect(path).toContain('intents')
    const calls: string[] = []
    const result = await runWorkflow(fakePool(calls), template, { ownerSessionId: 'o', workspaceDir: '/ws' }, new AbortController().signal, {}, undefined, {
      runId: 'run-intent-fail',
      onStepIntent: () => { throw new Error('disk full') },
    })
    expect(result.status).toBe('failed')
    expect(result.error).toContain('step intent save failed')
    expect(calls).toEqual([])
  })

  it('commits each completed step before notifying and resumes from the committed checkpoint without re-running done steps', async () => {
    const dir = tempDir('journal-step-')
    const store = new WorkflowCheckpointStore(dir)
    const journal = new WorkflowJournal(dir)
    const calls: string[] = []
    const observers: string[] = []
    const checkpoints: WorkflowCheckpoint[] = []
    const result = await runWorkflow(fakePool(calls), template, { ownerSessionId: 'o', workspaceDir: '/ws' }, new AbortController().signal, {
      stepEnd: (id) => { observers.push(`end:${id}`) },
    }, undefined, {
      runId: 'run-step',
      onStepIntent: intent => { journal.writeIntent(intent) },
      onCheckpoint: cp => {
        checkpoints.push(cp)
        store.save(cp)
        expect(observers).toEqual([]) // commit persisted before downstream notification
      },
    })
    expect(result.status).toBe('completed')
    expect(calls).toEqual(['a', 'b'])
    expect(observers).toEqual(['end:s1', 'end:s2'])
    // One intermediate checkpoint after s1: done=[s1], next=s2, revision 1
    expect(checkpoints).toHaveLength(1)
    expect(checkpoints[0]).toMatchObject({ revision: 1, nextStepIndex: 1, nextStepId: 's2' })
    expect(checkpoints[0]!.done.map(d => d.id)).toEqual(['s1'])
    expect(journal.readIntent('run-step', 's1', 1)).toBeTruthy()
    expect(journal.readIntent('run-step', 's2', 1)).toBeTruthy()
    const saved = store.load('run-step')!
    // Resume from committed checkpoint: step s1 must not run again.
    const resumeCalls: string[] = []
    const resumed = await runWorkflow(fakePool(resumeCalls), template, { ownerSessionId: 'o', workspaceDir: '/ws' }, new AbortController().signal, {}, undefined, {
      runId: 'run-step',
      checkpoint: saved,
    })
    expect(resumed.status).toBe('completed')
    expect(resumeCalls).toEqual(['b'])
  })

  it('commits parallel members idempotently and replays pending events under the same event id', () => {
    const journal = new WorkflowJournal(tempDir('journal-commit-'))
    const lock = journal.acquireLock('run-1', 'owner-a', 1000, 100)
    expect(lock.acquired).toBe(true)
    if (!lock.acquired) return
    const base = { runId: 'run-1', ownerToken: lock.ownerToken, generation: lock.generation, expectedRevision: 0, status: 'completed' as const, nextStepIndex: 1, now: 1000 }
    const first = journal.commitStep({
      ...base, stepId: 's1', callId: 's1:a', resultDigest: 'da',
      artifacts: [{ artifactId: 'art-a', stepId: 's1', callId: 's1:a', attempt: 1, digest: 'da' }],
      events: [{ eventId: 'evt-1', type: 'step.completed', payload: { step: 's1' } }],
    })
    expect(first.ok).toBe(true)
    // Stale revision / duplicate call rejected, no re-run implied.
    expect(journal.commitStep({ ...base, stepId: 's1', callId: 's1:a', resultDigest: 'da' })).toMatchObject({ ok: false, reason: 'duplicate_call' })
    expect(journal.commitStep({ ...base, stepId: 's1', callId: 's1:b', resultDigest: 'db' })).toMatchObject({ ok: false, reason: 'revision_conflict' })
    const second = journal.commitStep({
      ...base, expectedRevision: 1, callId: 's1:b', resultDigest: 'db',
      events: [{ eventId: 'evt-1', type: 'step.completed', payload: { step: 's2' } }, { eventId: 'evt-2', type: 'step.completed', payload: { step: 's2' } }],
    })
    expect(second.ok).toBe(true)
    expect(journal.pendingEvents('run-1').map(e => e.eventId)).toEqual(['evt-1', 'evt-2'])
    const failed = journal.deliverPendingEvents('run-1', () => { throw new Error('sink offline') }, 1100)
    expect(failed.failed).toEqual(['evt-1', 'evt-2'])
    expect(journal.pendingEvents('run-1').map(e => e.deliveries)).toEqual([1, 1])
    const sent: string[] = []
    const delivered = journal.deliverPendingEvents('run-1', e => sent.push(e.eventId), 1200)
    expect(delivered.delivered).toEqual(['evt-1', 'evt-2'])
    expect(sent).toEqual(['evt-1', 'evt-2'])
    expect(journal.pendingEvents('run-1')).toEqual([])
    // Same-event emit after delivery does not create a duplicate.
    journal.emitEvent('run-1', 'evt-1', 'step.completed', {}, 1300)
    expect(journal.load('run-1')!.events.filter(e => e.eventId === 'evt-1')).toHaveLength(1)
  })

  it('fences ownership by generation and lease; restart takeover rejects old holder commits', () => {
    const journal = new WorkflowJournal(tempDir('journal-lock-'))
    const first = journal.acquireLock('run-lock', 'owner-a', 1000, 50)
    expect(first.acquired).toBe(true)
    if (!first.acquired) return
    const held = journal.acquireLock('run-lock', 'owner-b', 1020, 50)
    expect(held).toEqual({ acquired: false, reason: 'held', generation: 1, ownerToken: 'owner-a' })
    const taken = journal.acquireLock('run-lock', 'owner-b', 2000, 50)
    expect(taken.acquired).toBe(true)
    if (!taken.acquired) return
    expect(taken.generation).toBe(2)
    const staleCommit = journal.commitStep({
      runId: 'run-lock', ownerToken: first.ownerToken, generation: first.generation, expectedRevision: 0,
      stepId: 's1', callId: 'call-old', status: 'completed', resultDigest: 'd', nextStepIndex: 1, now: 2000,
    })
    expect(staleCommit).toEqual({ ok: false, reason: 'generation_mismatch' })
    const freshCommit = journal.commitStep({
      runId: 'run-lock', ownerToken: taken.ownerToken, generation: taken.generation, expectedRevision: 0,
      stepId: 's1', callId: 'call-new', status: 'completed', resultDigest: 'd', nextStepIndex: 1, now: 2000,
    })
    expect(freshCommit.ok).toBe(true)
    expect(journal.listUnfinished().map(r => r.runId)).toContain('run-lock')
    journal.finishRun('run-lock', taken.ownerToken, taken.generation, 2100)
    expect(journal.listUnfinished().map(r => r.runId)).not.toContain('run-lock')
  })

  it('rework invalidates target and downstream artifacts while preserving history', () => {
    const journal = new WorkflowJournal(tempDir('journal-rework-'))
    const lock = journal.acquireLock('run-rw', 'owner', 1000, 1000)
    if (!lock.acquired) throw new Error('lock')
    journal.commitStep({
      runId: 'run-rw', ownerToken: lock.ownerToken, generation: lock.generation, expectedRevision: 0,
      stepId: 's1', callId: 'c1', status: 'completed', resultDigest: 'd1', nextStepIndex: 1, now: 1000,
      artifacts: [{ artifactId: 'art-1', stepId: 's1', callId: 'c1', attempt: 1, digest: 'd1' }],
    })
    journal.commitStep({
      runId: 'run-rw', ownerToken: lock.ownerToken, generation: lock.generation, expectedRevision: 1,
      stepId: 's2', callId: 'c2', status: 'completed', resultDigest: 'd2', nextStepIndex: 2, now: 1001,
      artifacts: [{ artifactId: 'art-2', stepId: 's2', callId: 'c2', attempt: 1, digest: 'd2' }],
    })
    const after = journal.beginRework('run-rw', lock.ownerToken, lock.generation, 's1', ['s2'], '结论与证据矛盾', 1002)
    expect(after.artifacts.map(a => [a.artifactId, a.valid])).toEqual([['art-1', false], ['art-2', false]])
    expect(after.artifacts[0]!.invalidatedBy).toBe('rework:1')
    expect(journal.effectiveArtifacts('run-rw')).toEqual([])
    expect(after.events.map(e => e.eventId)).toContain('rework:s1:1')
  })

  it('consumes an approval gate at most once, rejecting expired or digest-mismatched answers', () => {
    const journal = new WorkflowJournal(tempDir('journal-gate-'))
    const gate = journal.registerGate({ gateId: 'gate-1', runId: 'run-1', objectDigest: 'obj-a', round: 1, expiresAt: 2000 })
    expect(journal.registerGate(gate)).toEqual(gate)
    expect(() => journal.registerGate({ ...gate, objectDigest: 'obj-b' })).toThrow(/different object/)
    expect(journal.consumeGate('gate-1', 'obj-b', 'approve', 1000)).toEqual({ accepted: false, reason: 'digest_mismatch' })
    expect(journal.consumeGate('gate-1', 'obj-a', 'approve', 3000)).toEqual({ accepted: false, reason: 'expired' })
    const first = journal.consumeGate('gate-1', 'obj-a', 'approve', 1000)
    expect(first.accepted).toBe(true)
    expect(journal.consumeGate('gate-1', 'obj-a', 'approve', 1001)).toEqual({ accepted: false, reason: 'already_consumed' })
    expect(journal.consumeGate('missing', 'obj-a', 'approve', 1000)).toEqual({ accepted: false, reason: 'not_found' })
  })

  it('records a business action intent once per operation key and keeps unknown outcomes pending verification', () => {
    const journal = new WorkflowJournal(tempDir('journal-action-'))
    const begun = journal.beginAction('deliver:vuln-1:sha:round-1', 'payload-a', 1000)
    expect(begun.reuse).toBe(false)
    expect(journal.beginAction('deliver:vuln-1:sha:round-1', 'payload-a', 1001).reuse).toBe(true)
    expect(() => journal.beginAction('deliver:vuln-1:sha:round-1', 'payload-b', 1002)).toThrow(/different payload/)
    const unknown = journal.recordActionReceipt('deliver:vuln-1:sha:round-1', 'unknown', { error: 'timeout' }, 1003)
    expect(unknown.status).toBe('unknown')
    expect(unknown.attempts).toBe(1)
    // Caller must verify, not resend: the intent still reports reuse.
    expect(journal.beginAction('deliver:vuln-1:sha:round-1', 'payload-a', 1004).reuse).toBe(true)
    const confirmed = journal.recordActionReceipt('deliver:vuln-1:sha:round-1', 'confirmed', { sid: 's-1' }, 1005, false)
    expect(confirmed.status).toBe('confirmed')
    expect(confirmed.attempts).toBe(1)
    expect(confirmed.receipts).toHaveLength(2)
  })
})
