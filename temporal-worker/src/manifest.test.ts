import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createHash } from 'node:crypto'
import { normalizeTemporalManifest, reworkClosure, stableWorkflowId } from './manifest.js'
import { sha256Hex } from './sha256.js'

test('stable workflow id is deterministic and tenant scoped', () => {
  const a = stableWorkflowId('tenant-a', 'run-1')
  assert.equal(a, stableWorkflowId('tenant-a', 'run-1'))
  assert.notEqual(a, stableWorkflowId('tenant-b', 'run-1'))
  assert.match(a, /^wf_[0-9a-f]{40}$/)
})

test('flat parallel group keeps siblings independent and downstream depends on both', () => {
  const manifest = normalizeTemporalManifest({
    members: [
      { member_id: 'intel', step_key: 'intel.risk', parallel_group: 'g1' },
      { member_id: 'edr', step_key: 'edr.plan', parallel_group: 'g1' },
      { member_id: 'report', step_key: 'report.write', depends_on: ['intel.risk', 'edr.plan'] },
    ],
  })
  assert.equal(manifest.groups.length, 2)
  const report = manifest.members.find(m => m.memberId === 'report')!
  assert.deepEqual(report.dependsOn, ['intel.risk', 'edr.plan'])
})

test('rework closure invalidates target and downstream only, preserving parallel sibling', () => {
  const manifest = normalizeTemporalManifest({
    steps: [
      { id: 's1', parallel: [{ role: 'intel', meta: { member_id: 'intel', step_key: 'intel.risk' } }, { role: 'defense', meta: { member_id: 'defense', step_key: 'defense.plan' } }] },
      { id: 's2', role: 'report', meta: { member_id: 'report', step_key: 'report.write' } },
    ],
  })
  const closure = reworkClosure(manifest, 'intel')
  assert.deepEqual(closure, ['intel', 'report'])
  assert.ok(!closure.includes('defense'))
})

test('invalid manifest dependencies are rejected before workflow start', () => {
  assert.throws(() => normalizeTemporalManifest({ members: [{ member_id: 'a', depends_on: ['missing'] }] }), /unknown member/)
})

test('pure sha256 matches node crypto for ascii and unicode (workflow sandbox safe)', () => {
  for (const value of ['', 'abc', 'tenant-a|run-1', '漏洞处置-中文-🎯']) {
    assert.equal(sha256Hex(value), createHash('sha256').update(value, 'utf8').digest('hex'))
  }
})
