import { existsSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test, expect, vi } from 'vitest'
import { compilePlan } from '../src/plan.js'
import { planSchema } from '../src/plan-schema.js'
import { planRequest } from '../src/async-plan.js'

const here = dirname(fileURLToPath(import.meta.url))
const adRoot = process.env.AD_DISPATCH_DIR || resolve(here, '../../ad-dispatch')
const schemaFile = resolve(adRoot, 'internal/domain/execution/plan.schema.json')
const goldenFile = resolve(adRoot, 'internal/domain/execution/testdata/plan_golden_cases.json')

function readShared(path: string) {
  if (!existsSync(path)) throw new Error(`shared contract file missing: ${path} (set AD_DISPATCH_DIR to the ad-dispatch checkout)`)
  return readFileSync(path, 'utf8')
}

test('plan-schema.ts matches the canonical ad-dispatch plan.schema.json', () => {
  const canonical = JSON.parse(readShared(schemaFile))
  expect(planSchema).toEqual(canonical)
  // The TS copy is generated from the canonical schema; keep serialization identical.
  const tsFile = resolve(here, '../src/plan-schema.ts')
  expect(readFileSync(tsFile, 'utf8')).toBe(
    '// Generated from dsh.plan/v1 JSON Schema.\nexport const planSchema = ' + JSON.stringify(canonical, null, 2) + '\n',
  )
})

test('shared golden cases agree with Go ValidatePlan accept/reject decisions', () => {
  const doc = JSON.parse(readShared(goldenFile)) as {
    cases: { name: string; expect: 'accept' | 'reject'; plan: any; grants: any }[]
  }
  expect(doc.cases.length).toBeGreaterThan(0)
  for (const c of doc.cases) {
    if (c.expect === 'accept') {
      let error: unknown
      try {
        // Shared golden cases cover the historical ValidatePlan contract;
        // new-plan admission is checked separately below.
        compilePlan(c.plan, c.grants, { legacy: true })
      } catch (e) {
        error = e
      }
      expect(error, `case ${c.name} should be accepted`).toBeUndefined()
    } else {
      expect(() => compilePlan(c.plan, c.grants, { legacy: true }), `case ${c.name} should be rejected`).toThrow()
    }
  }
})

const basePlan = (kind: 'parallel_channels' | 'team_of_reviewers') => ({
  api_version: 'dsh.plan/v1', id: 'catalog_demo', version: 1, mode: 'fixed',
  inputs: { scope: 'scope.v1' },
  limits: { max_calls: 2, max_rework: 0, max_depth: 1 },
  pipeline: {
    pattern: 'combined_pipeline',
    stages: [{
      id: 'fan', pattern: kind, agents: ['a', 'b'], inputs: { scope: '$input.scope' }, join: 'all', output: 'out.v1',
    }],
  },
  result: 'fan.output',
})

const grants = {
  a: { family: 'fa', read_only: true, isolated: false },
  b: { family: 'fb', read_only: true, isolated: false },
}

function catalogServer(catalog: any[]) {
  const env = {
    DSH_EXECUTION_TENANT: 'tenant',
    DSH_EXECUTION_BASE_URL: 'http://127.0.0.1:9999',
    DSH_PLUGIN_TOKEN: 'plugin-token-123456789012',
  }
  const send = vi.fn(async (url: string) => {
    if (url.endsWith('/api/v1/ad-dispatch/execution/roles')) {
      return new Response(JSON.stringify({ code: 0, data: { roles: grants, catalog, catalog_revision: 'rev-1' } }))
    }
    throw new Error('unexpected url ' + url)
  }) as any
  const client = { start: vi.fn(), query: vi.fn(), signal: vi.fn() } as any
  return { env, send, client }
}

function catalogItem(role: string, jobs: string[], available = true) {
  return {
    role, agent_id: role, name: role, available, unavailable_reasons: available ? [] : ['offline'],
    jobs: jobs.map((job_id) => ({ job_id, job_revision: 1, name: job_id, required_inputs: [], outputs: [], read_only: true })),
  }
}

for (const kind of ['parallel_channels'] as const) {
  test(`${kind} validates catalog availability for every agent`, async () => {
    const plan = basePlan(kind)
    // Missing role in catalog.
    let s = catalogServer([catalogItem('a', ['work'])])
    await expect(planRequest({ action: 'preview', plan }, 'session', s.env, s.client, s.send)).rejects.toThrow(/role missing from catalog: b/)
    // Unavailable role.
    s = catalogServer([catalogItem('a', ['work']), catalogItem('b', ['work'], false)])
    await expect(planRequest({ action: 'preview', plan }, 'session', s.env, s.client, s.send)).rejects.toThrow(/role unavailable: b/)
  })

  test(`${kind} validates job_id authorization for every agent`, async () => {
    const plan = basePlan(kind)
    const withJob = {
      ...plan,
      pipeline: {
        ...plan.pipeline,
        stages: [{ ...plan.pipeline.stages[0], job_id: 'review' }],
      },
    }
    // job_id not authorized for role b.
    let s = catalogServer([catalogItem('a', ['review']), catalogItem('b', ['work'])])
    await expect(planRequest({ action: 'preview', plan: withJob }, 'session', s.env, s.client, s.send)).rejects.toThrow(/job not authorized for role b: review/)
    // job_id authorized for both roles passes catalog selection.
    s = catalogServer([catalogItem('a', ['review']), catalogItem('b', ['review'])])
    const preview = await planRequest({ action: 'preview', plan: withJob }, 'session', s.env, s.client, s.send) as any
    expect(preview.calls).toBe(2)
    expect(preview.catalog_revision).toBe('rev-1')
  })
}

test('retired team_of_reviewers is rejected for new chat plans before catalog lookup', async () => {
  const plan = basePlan('team_of_reviewers')
  const s = catalogServer([catalogItem('a', ['work']), catalogItem('b', ['work'])])
  await expect(planRequest({ action: 'preview', plan }, 'session', s.env, s.client, s.send)).rejects.toThrow(/retired plan pattern team_of_reviewers/)
})
