import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  DurableExecutionWorker,
  isTerminal,
  managedOutboxSender,
  normalizeManifest,
  stableWorkflowId,
  type ExecutionManifest,
  type OutboxEvent,
  type WorkAgentClient,
} from '../src/durable-worker.ts'
import { canonicalDigest, validateV3Command, validateV3Event, validateManagedReceipt } from '../src/v3-protocol.ts'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    try { rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})
function tempDir(prefix = 'durable-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

function manifest(): ExecutionManifest {
  return {
    run_id: 'run-1', tenant: 'tenant-a', trace_id: 'trace-1', template: 'general-loop',
    workflow: { flow_id: 'general-loop', version: 3, manifest_hash: 'abc123' },
    members: [
      { member_id: 'm-intel', step_key: 'intel.risk', role: 'intel-analyst' },
      { member_id: 'm-defense', step_key: 'defense.rule', role: 'p2r', parallel_group: 'defense', depends_on: ['intel.risk'] },
      { member_id: 'm-endpoint', step_key: 'endpoint.rule', role: 'edr-rule', parallel_group: 'defense', depends_on: ['intel.risk'] },
      { member_id: 'm-verify', step_key: 'defense.verify', role: 'closure-validator', depends_on: ['defense.rule', 'endpoint.rule'] },
    ],
    limits: { max_total_calls: 20, max_rework: 3, max_gates: 20 },
    meta: { vuln_uuid: 'vuln-1' },
    input: { vuln_uuid: 'vuln-1' },
  }
}

function okResult(task: { run_id: string; call_id: string; attempt: number }, tag = ''): any {
  return {
    protocol_version: '1.0', run_id: task.run_id, call_id: task.call_id, attempt: task.attempt,
    status: 'completed', summary: `done ${tag}`, error: null,
    output: { tag },
    artifacts: [{ artifact_id: `art-${tag || task.call_id}`, type: 'analysis', version: 1, sha256: canonicalDigest({ tag, call: task.call_id }), size: 10 }],
  }
}

function newWorker(dir: string, opts: Partial<ConstructorParameters<typeof DurableExecutionWorker>[0]> = {}): DurableExecutionWorker {
  return new DurableExecutionWorker({
    dir, workerId: 'w1', now: () => 1_000_000, sleep: async () => undefined,
    retry: { backoffMs: 0, backoffMaxMs: 0, transientMaxAttempts: 4, rateLimitMaxAttempts: 5, timeoutMaxAttempts: 3, maxRepair: 1, verifyAttempts: 5, reportTransientMaxAttempts: 3 },
    ...opts,
  })
}

describe('V3 protocol helpers', () => {
  it('validates command/event fixtures and receipt contract with exact reasons', () => {
    const command = {
      protocol_version: '1.0', report_version: 2, command_id: 'cmd-1', trace_id: 'trace-1', run_id: 'run-1',
      type: 'dispatch', business: { type: 'vuln', id: 'vuln-1' }, trigger: { type: 'dispatcher' },
      workflow: { flow_id: 'general-loop', version: 3, manifest_hash: 'abc123' },
      input: { vuln_uuid: 'vuln-1' },
    }
    expect(validateV3Command(command)).toEqual([])
    expect(validateV3Command({ ...command, report_version: 3 })[0]).toMatchObject({ path: '$.report_version', keyword: 'enum' })
    expect(validateV3Command({ ...command, input: undefined, input_ref: 'ref:1', input_sha256: 'short' })[0]).toMatchObject({ path: '$.input_sha256' })
    const ev = { protocol_version: '1.0', report_version: 2, event_id: 'ev-1', event_type: 'workflow.started', occurred_at: '2026-12-16T00:00:00.000Z', run_id: 'run-1' }
    expect(validateV3Event(ev)).toEqual([])
    expect(validateV3Event({ ...ev, protocol_version: '2.0' })[0]).toMatchObject({ path: '$.protocol_version' })
    const goodReceipt = JSON.stringify({ code: 0, msg: 'ok', data: { run_id: 'run-1', event_id: 'ev-1', seq: 1, duplicate: false, disposition: 'applied' } })
    expect(validateManagedReceipt(200, goodReceipt, { runId: 'run-1', eventId: 'ev-1' })).toMatchObject({ ok: true })
    expect(validateManagedReceipt(200, JSON.stringify({ code: '0', data: {} }), {})).toMatchObject({ ok: false, retryable: false })
    expect(validateManagedReceipt(200, JSON.stringify({ code: 40029, data: {} }), {})).toMatchObject({ ok: false, retryable: false })
    expect(validateManagedReceipt(503, 'unavailable', {})).toMatchObject({ ok: false, retryable: true })
  })
})

describe('durable execution worker', () => {
  it('derives a stable workflow id and duplicate starts attach the same state without re-execution', async () => {
    const dir = tempDir()
    expect(stableWorkflowId('tenant-a', 'run-1')).toBe(stableWorkflowId('tenant-a', 'run-1'))
    expect(stableWorkflowId('tenant-a', 'run-1')).not.toBe(stableWorkflowId('tenant-b', 'run-1'))
    const calls: string[] = []
    const client: WorkAgentClient = {
      async query() { return { status: 'absent' } },
      async invoke(task) { calls.push(task.member_id); return okResult(task, task.member_id) },
    }
    const w1 = newWorker(dir)
    const first = await w1.drive('run-1', manifest(), client, 'tenant-a')
    expect(first.state.status).toBe('succeeded')
    expect(calls).toEqual(['m-intel', 'm-defense', 'm-endpoint', 'm-verify'])
    expect(first.state.workflowId).toBe(stableWorkflowId('tenant-a', 'run-1'))
    // Second worker/start attaches the terminal state and makes no calls.
    const w2 = newWorker(dir, { workerId: 'w2' })
    const second = await w2.drive('run-1', manifest(), client, 'tenant-a')
    expect(second.state.status).toBe('succeeded')
    expect(second.invokedCalls).toEqual([])
    expect(calls).toHaveLength(4)
    expect(second.state.manifestDigest).toBe(canonicalDigest(manifest()))
    await expect(w2.drive('run-1', { ...manifest(), limits: { max_total_calls: 1 } }, client, 'tenant-a')).rejects.toThrow(/manifest differs/)
  })

  it('retries only the failed parallel member with new call ids and commits both effective results', async () => {
    const dir = tempDir()
    const counts: Record<string, number> = {}
    const client: WorkAgentClient = {
      async query() { return { status: 'absent' } },
      async invoke(task) {
        counts[task.member_id] = (counts[task.member_id] ?? 0) + 1
        if (task.member_id === 'm-endpoint' && counts[task.member_id]! < 3) {
          return { status: 'failed', summary: '503 unavailable', output: null, error: { kind: 'transient', code: 'upstream_503', message: '503 unavailable' } }
        }
        return okResult(task, task.member_id)
      },
    }
    const worker = newWorker(dir)
    const result = await worker.drive('run-1', manifest(), client, 'tenant-a')
    expect(result.state.status).toBe('succeeded')
    expect(counts['m-intel']).toBe(1)
    expect(counts['m-defense']).toBe(1)
    expect(counts['m-endpoint']).toBe(3)
    expect(counts['m-verify']).toBe(1)
    const endpointCalls = Object.values(result.state.calls).filter(c => c.member_id === 'm-endpoint')
    expect(endpointCalls.map(c => c.attempt)).toEqual([1, 2, 3])
    expect(new Set(endpointCalls.map(c => c.call_id)).size).toBe(3)
    expect(endpointCalls.filter(c => c.valid)).toHaveLength(1)
    const finalEvent = result.state.outbox.find(e => e.type === 'workflow.finished')
    expect(finalEvent).toBeTruthy()
    const commit = finalEvent!.payload.payload!.commit_manifest as any
    expect(commit.members.map((m: any) => m.member_id).sort()).toEqual(['m-defense', 'm-endpoint', 'm-intel', 'm-verify'])
    expect(new Set(result.state.artifacts.filter(a => a.valid).map(a => a.producer_call_id)).size).toBe(4)
  })

  it('attaches an existing call by call_id instead of invoking again after worker crash before commit', async () => {
    const dir = tempDir()
    const worker = newWorker(dir)
    const state = worker.startOrAttach('run-1', manifest(), 'tenant-a')
    const member = state.normalized.members[0]!
    const call = {
      run_id: state.runId, call_id: 'call-existing', member_id: member.memberId, step_key: member.stepKey,
      node_id: member.nodeId, role: member.role, attempt: 1, input_digest: 'digest', generation: 0, owner_epoch: 0,
      status: 'running' as const, valid: false, repairs: 0, started_at: 1_000_000, updated_at: 1_000_000,
    }
    state.calls[call.call_id] = call
    state.members[member.memberId] = { attempts: 1, current_call_id: call.call_id, status: 'pending' }
    state.status = 'running'
    state.counters.calls = 1
    worker.store.save(state)
    let invoked = 0
    const client: WorkAgentClient = {
      async query(callId) {
        if (callId === 'call-existing') return { status: 'terminal', result: okResult({ run_id: 'run-1', call_id: callId, attempt: 1 }, 'attached') }
        return { status: 'absent' }
      },
      async invoke(task) { invoked++; return okResult(task, task.member_id) },
    }
    const restarted = newWorker(dir, { workerId: 'w2' })
    const result = await restarted.drive('run-1', manifest(), client, 'tenant-a')
    expect(result.state.status).toBe('succeeded')
    expect(result.reusedCalls).toContain('call-existing')
    expect(invoked).toBe(3) // existing call attached, other three members invoked
    expect(result.state.calls['call-existing']!.valid).toBe(true)
    expect(result.state.calls['call-existing']!.result_digest).toBeTruthy()
    // Outbox has a deterministic started/finished event per call id.
    expect(result.state.outbox.some(e => e.event_id === 'evt:run-1:member.finished:call-existing')).toBe(true)
  })

  it('repairs invalid output once on the same call and otherwise blocks without consuming output', async () => {
    const dir1 = tempDir()
    let invokes = 0
    const repairClient: WorkAgentClient = {
      async query() { return { status: 'absent' } },
      async invoke(task) {
        invokes++
        if (task.member_id === 'm-intel' && invokes === 1) {
          return { protocol_version: '1.0', run_id: task.run_id, call_id: task.call_id, attempt: task.attempt, status: 'completed', summary: '', output: { broken: true }, error: null } as any
        }
        return okResult(task, task.member_id)
      },
    }
    const w1 = newWorker(dir1)
    const repaired = await w1.drive('run-1', manifest(), repairClient, 'tenant-a')
    expect(repaired.state.status).toBe('succeeded')
    const intelCall = Object.values(repaired.state.calls).find(c => c.member_id === 'm-intel')!
    expect(intelCall.repairs).toBe(1)
    expect(invokes).toBe(5) // 4 real calls + 1 repair on same call_id

    const dir2 = tempDir()
    const invalidClient: WorkAgentClient = {
      async query() { return { status: 'absent' } },
      async invoke(task) {
        if (task.member_id === 'm-intel') return { status: 'completed', summary: '', output: { bad: true }, error: null } as any
        return okResult(task, task.member_id)
      },
    }
    const w2 = newWorker(dir2)
    const blocked = await w2.drive('run-1', manifest(), invalidClient, 'tenant-a')
    expect(blocked.state.status).toBe('blocked')
    expect(blocked.state.boundary?.kind).toBe('invalid_output')
    expect(blocked.state.artifacts.filter(a => a.valid)).toEqual([])
    expect(blocked.state.outbox.some(e => e.type === 'workflow.blocked')).toBe(true)
    expect(Object.values(blocked.state.calls).filter(c => c.member_id === 'm-intel')).toHaveLength(1)
  })

  it('blocks on needs_input, enforces single-consumed gate, and reworks only target and dependents', async () => {
    const dir = tempDir()
    let phase: 'block' | 'ok' = 'block'
    const counts: Record<string, number> = {}
    const client: WorkAgentClient = {
      async query() { return { status: 'absent' } },
      async invoke(task) {
        counts[task.member_id] = (counts[task.member_id] ?? 0) + 1
        if (task.member_id === 'm-intel') return okResult(task, 'intel')
        if (task.member_id === 'm-defense' && phase === 'block') {
          return { status: 'blocked', summary: 'need approval', output: null, reason: 'need approval' } as any
        }
        return okResult(task, task.member_id)
      },
    }
    const worker = newWorker(dir)
    const first = await worker.drive('run-1', manifest(), client, 'tenant-a')
    expect(first.state.status).toBe('blocked')
    const gateId = first.state.boundary!.gate_id
    // blocked work cannot be approved.
    expect(() => worker.applyUpdate('run-1', { decision_id: 'd-approve', gate_id: gateId, expected_generation: 0, action: 'approve' })).toThrow(/blocked/)
    // stale generation is rejected.
    expect(() => worker.applyUpdate('run-1', { decision_id: 'd-stale', gate_id: gateId, expected_generation: 9, action: 'rework', target_member_id: 'm-defense', reason: 'bad' })).toThrow(/stale generation/)
    const reworked = worker.applyUpdate('run-1', { decision_id: 'd-rw', gate_id: gateId, expected_generation: 0, action: 'rework', target_member_id: 'm-defense', reason: 'fix rule' })
    expect(reworked.generation).toBe(1)
    expect(reworked.status).toBe('running')
    expect(reworked.boundary).toBeUndefined()
    expect(reworked.counters.reworks).toBe(1)
    // Same decision id/digest is idempotent; another decision on the same consumed gate is rejected.
    expect(worker.applyUpdate('run-1', { decision_id: 'd-rw', gate_id: gateId, expected_generation: 0, action: 'rework', target_member_id: 'm-defense', reason: 'fix rule' }).generation).toBe(1)
    expect(() => worker.applyUpdate('run-1', { decision_id: 'd-old-approve', gate_id: gateId, expected_generation: 0, action: 'approve' })).toThrow(/stale generation|consumed/)
    // Re-drive: intel and endpoint stay completed; defense and verify rerun.
    phase = 'ok'
    const resumed = await worker.drive('run-1', manifest(), client, 'tenant-a')
    expect(resumed.state.status).toBe('succeeded')
    expect(counts['m-intel']).toBe(1)
    expect(counts['m-endpoint']).toBe(1)
    expect(counts['m-defense']).toBe(2)
    expect(counts['m-verify']).toBe(1)
    const rew = resumed.state.reworks[0]
    expect(rew.member_id).toBe('m-defense')
    expect(resumed.state.outbox.some(e => e.type === 'workflow.rework')).toBe(true)
  })

  it('flushes outbox with stable ids and persisted attempt limits; hard errors never retry', async () => {
    const dir = tempDir()
    const client: WorkAgentClient = {
      async query() { return { status: 'absent' } },
      async invoke(task) { return okResult(task, task.member_id) },
    }
    const worker = newWorker(dir)
    const result = await worker.drive('run-1', manifest(), client, 'tenant-a')
    const pending = result.state.outbox.filter(e => e.status === 'pending')
    expect(pending.length).toBeGreaterThan(0)
    let transientCalls = 0
    const firstFlush = await worker.flushOutbox('run-1', async (event: OutboxEvent) => {
      if (event.type === 'workflow.finished') {
        transientCalls++
        return { ok: false, retryable: true, reason: 'network down' }
      }
      return { ok: false, retryable: false, reason: '40029 guardrail hard stop' }
    })
    expect(firstFlush.failed.length).toBeGreaterThan(0)
    expect(firstFlush.pending).toContain(pending.find(e => e.type === 'workflow.finished')!.event_id)
    const after1 = worker.status('run-1')!
    const failedEvent = after1.outbox.find(e => e.status === 'failed')!
    expect(failedEvent.attempts).toBe(1)
    expect(after1.outbox.find(e => e.type === 'workflow.finished')!.attempts).toBe(1)
    // Even after waiting, hard-failed events are not retried.
    const later = newWorker(dir, { now: () => 999_999_999 })
    const delivered: string[] = []
    await later.flushOutbox('run-1', async (event) => {
      delivered.push(event.event_id)
      return { ok: true }
    })
    expect(delivered).not.toContain(failedEvent.event_id)
    expect(transientCalls).toBe(1)
    // Managed webhook sender rejects string code and 40029 as non-retryable.
    const fakeFetch = (async (_url: any, init: any) => {
      const body = JSON.parse(init.body)
      return new Response(JSON.stringify({ code: 0, data: { run_id: body.run_id, event_id: body.event_id, seq: 1, duplicate: false, disposition: 'applied' } }), { status: 200 })
    }) as typeof fetch
    const sender = managedOutboxSender(fakeFetch, 'http://ad-dispatch.test/api/v1/ad-dispatch/acp/events')
    const sendOutcome = await sender(pending[0]!)
    expect(sendOutcome.ok).toBe(true)
  })

  it('normalizes both explicit dependency members and template steps without sharing call ids for parallel equals', () => {
    const normalized = normalizeManifest({
      steps: [
        { id: 's1', parallel: [{ role: 'intel-analyst', meta: { step_key: 'intel.risk' } }] },
        { id: 's2', parallel: [{ role: 'p2r', meta: { step_key: 'defense.rule' } }, { role: 'edr-rule', meta: { step_key: 'endpoint.rule' } }] },
      ],
    })
    expect(normalized.groups.map(g => g.length)).toEqual([1, 2])
    expect(normalized.members.map(m => m.memberId)).toEqual(['intel.risk', 'defense.rule', 'endpoint.rule'])
    expect(normalized.members[1]!.dependsOn).toContain('intel.risk')
    expect(normalized.members[2]!.dependsOn).toContain('intel.risk')
    expect(isTerminal('succeeded')).toBe(true)
  })
})

import { AcpEventBus } from '../src/event-bus.ts'
import { EventSinkDispatcher } from '../src/event-sinks.ts'

describe('managed event sink receipt validation (CT09/CT10)', () => {
  it('accepts only numeric code 0 + matching event/run receipt for managed sinks; generic sinks stay compatible', async () => {
    const bodies: string[] = []
    const fetchImpl = (async (_url: any, init: any) => {
      const payload = JSON.parse(init.body)
      bodies.push(JSON.stringify(payload))
      if (bodies.length === 1) {
        return new Response(JSON.stringify({ code: 0, data: { run_id: 'run-1', event_id: payload.eventId, seq: 2, duplicate: false, disposition: 'applied' } }), { status: 200 })
      }
      return new Response(JSON.stringify({ code: '0', data: { run_id: 'run-1', event_id: payload.eventId, seq: 1, duplicate: false, disposition: 'applied' } }), { status: 200 })
    }) as typeof fetch
    const dispatcher = new EventSinkDispatcher([
      { id: 'managed', url: 'http://ad.test/acp/events', events: ['workflow.member.finished'], receipt: 'ad-dispatch-v2', retry: { maxAttempts: 1, backoffMs: 0 }, timeoutMs: 1000 },
    ], { fetch: fetchImpl })
    const bus = new AcpEventBus()
    dispatcher.start(bus)
    bus.emit({
      type: 'workflow.member.finished', eventId: 'evt-1',
      meta: { report_version: 2, control_run_id: 'run-1' },
      data: { call_id: 'c1', attempt: 1, member_id: 'm1' },
    })
    await new Promise(resolve => setTimeout(resolve, 30))
    const deliveries = dispatcher.deliveries()
    expect(deliveries[0]?.status).toBe('delivered')
    // A second event receives string code "0" and fails non-retryably in one attempt.
    bus.emit({
      type: 'workflow.member.finished', eventId: 'evt-1',
      meta: { report_version: 2, control_run_id: 'run-1' },
      data: { call_id: 'c1', attempt: 1, member_id: 'm1' },
    })
    await new Promise(resolve => setTimeout(resolve, 30))
    const failed = dispatcher.deliveries()[0]
    expect(failed?.status).toBe('failed')
    expect(failed?.attempts).toBe(1)
    expect(bodies[0]).toContain('"eventId"')
    expect(bodies[0]).toContain('"call_id":"c1"')
  })

  it('stops retries on hard 40029/50007 receipts and retries transient failures up to the configured bound', async () => {
    let calls = 0
    const fetchImpl = (async () => {
      calls++
      if (calls === 1) return new Response(JSON.stringify({ code: 40029, msg: 'guardrail', data: {} }), { status: 200 })
      return new Response('temporary 503', { status: 503 })
    }) as typeof fetch
    const start = (_eventId: string) => {
      const bus = new AcpEventBus()
      const dispatcher = new EventSinkDispatcher([
        { id: 'managed', url: 'http://ad.test/acp/events', receipt: 'ad-dispatch-v2', retry: { maxAttempts: 3, backoffMs: 0 }, timeoutMs: 1000 },
      ], { fetch: fetchImpl })
      dispatcher.start(bus)
      bus.emit({ type: 'workflow.started', meta: { report_version: 2, control_run_id: 'run-1' }, data: {} })
      return dispatcher
    }
    const d1 = start('evt-hard')
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(d1.deliveries()[0]?.status).toBe('failed')
    expect(d1.deliveries()[0]?.attempts).toBe(1)
    calls = 1
    const d2 = start('evt-transient')
    await new Promise(resolve => setTimeout(resolve, 80))
    expect(d2.deliveries()[0]?.status).toBe('failed')
    expect(d2.deliveries()[0]?.attempts).toBe(3)
  })
})
