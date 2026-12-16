import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { parseTeamConfig } from '../src/team-config.ts'
import {
  compileTemporalManifest,
  createTemporalBridge,
  resolveTemporalRunMeta,
  stableTemporalWorkflowId,
  type TemporalClientLike,
  type TemporalControlSignal,
  type TemporalWorkflowInput,
  type TemporalWorkflowStatus,
} from '../src/temporal-bridge.ts'
import { chatWorkflowResumeTool, chatWorkflowTool } from '../src/tools.ts'
import type { AcpSessionPool } from '../src/pool.ts'

const TEAM = `
roles:
  - name: reviewerA
  - name: reviewerB
  - name: merger
templates:
  - name: dual_review
    description: two independent reviews, then a merge
    steps:
      - id: independent
        parallel:
          - role: reviewerA
            meta: { step_key: "intel.risk", member_id: "intel" }
          - role: reviewerB
            meta: { step_key: "asset.expose", member_id: "exposure" }
        prompt: "review target on dimensions"
      - id: merge
        merge: { mode: role, role: merger, prompt: "merge reviews" }
        meta: { step_key: "report.write" }
`

describe('V3 temporal bridge', () => {
  it('compiles template steps into member-scoped manifests with downstream dependencies', () => {
    const template = parseTeamConfig(TEAM, '/ws').templates[0]!
    const manifest = compileTemporalManifest(template, { reviewerA: { managed_binding: { agent_id: 'a' } } })
    expect(manifest.members.map(member => member.member_id)).toEqual(['intel', 'exposure', 'merge'])
    expect(manifest.members[0]!.depends_on).toEqual([])
    expect(manifest.members[1]!.depends_on).toEqual([])
    expect(manifest.members[2]!.depends_on).toEqual(['intel', 'exposure'])
    expect(manifest.members[0]!.meta).toMatchObject({ step_key: 'intel.risk', managed_binding: { agent_id: 'a' } })
    expect(manifest.members[2]!.prompt).toBe('merge reviews')
  })

  it('resolves frozen temporal run identity from AutoLoop context and keeps legacy runs local', () => {
    const dir = mkdtempSync(join(tmpdir(), 'temporal-bridge-ctx-'))
    try {
      const file = join(dir, 'context.json')
      writeFileSync(file, JSON.stringify({
        workflow_context: {
          run_id: 'event:vuln-1', trace_id: 'trace-1', engine: 'temporal', report_version: 2,
          snapshot: { input: { vuln_uuid: 'vuln-1' }, artifacts: [], limits: { max_total_calls: 8 } },
        },
      }))
      const meta = resolveTemporalRunMeta(undefined, { AGENT_AUTOLOOP_CONTEXT: file } as NodeJS.ProcessEnv)
      expect(meta).toMatchObject({ runId: 'event:vuln-1', traceId: 'trace-1', tenant: 'default', limits: { maxTotalCalls: 8 } })
      expect(meta?.input).toEqual({ vuln_uuid: 'vuln-1' })

      writeFileSync(file, JSON.stringify({ workflow_context: { run_id: 'run-legacy', engine: 'legacy', report_version: 2 } }))
      expect(resolveTemporalRunMeta(undefined, { AGENT_AUTOLOOP_CONTEXT: file } as NodeJS.ProcessEnv)).toBeUndefined()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('starts a workflow, maps blocked wait as result, and signals resume with expected generation', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'temporal-bridge-run-'))
    const contextFile = join(dir, 'context.json')
    writeFileSync(contextFile, JSON.stringify({
      workflow_context: {
        run_id: 'event:vuln-9', trace_id: 'trace-9', engine: 'temporal', report_version: 2,
        snapshot: { input: { vuln_uuid: 'vuln-9' } },
      },
    }))
    const startedInputs: TemporalWorkflowInput[] = []
    const signals: Array<{ tenant: string; runId: string; control: TemporalControlSignal }> = []
    let signaled = false
    const client: TemporalClientLike = {
      async start(input) {
        startedInputs.push(input)
        return { workflowId: stableTemporalWorkflowId(input.tenant, input.runId), temporalRunId: 'trun-1', existed: false }
      },
      async query(_tenant, runId): Promise<TemporalWorkflowStatus> {
        if (signaled) {
          return {
            runId, status: 'completed', generation: 1,
            outcomes: { intel: { status: 'completed', summary: 'done' }, exposure: { status: 'completed', summary: 'done' }, merge: { status: 'completed', summary: 'merged' } },
          }
        }
        return {
          runId, status: 'blocked', generation: 1,
          blocked: { memberId: 'exposure', stepKey: 'asset.expose', role: 'reviewerB', reason: 'need decision', resumeStatus: 'needs_input' },
          outcomes: { intel: { status: 'completed', summary: 'done' }, exposure: { status: 'needs_input', reason: 'need decision' } },
        }
      },
      async signal(tenant, runId, control) {
        signals.push({ tenant, runId, control })
        signaled = true
      },
    }
    const bridge = createTemporalBridge({ client, pollIntervalMs: 10, waitTimeoutMs: 5000, env: { AGENT_AUTOLOOP_CONTEXT: contextFile, DSH_TEMPORAL_TENANT: 'default' } as NodeJS.ProcessEnv })
    try {
      const template = parseTeamConfig(TEAM, '/ws').templates[0]!
      const blocked = await bridge.start({ template })
      expect(blocked.status).toBe('blocked')
      expect(blocked.runId).toBe('event:vuln-9')
      expect(blocked.blocked).toMatchObject({ stepId: 'asset.expose', role: 'reviewerB', reason: 'need decision' })
      expect(startedInputs).toHaveLength(1)
      expect(startedInputs[0]!.runId).toBe('event:vuln-9')
      expect(startedInputs[0]!.manifest.members.map(member => member.member_id)).toEqual(['intel', 'exposure', 'merge'])
      expect(startedInputs[0]!.input).toEqual({ vuln_uuid: 'vuln-9' })

      const completed = await bridge.resume({ runId: 'event:vuln-9', action: 'approve', text: '允许继续', requestId: 'req-1', expectedGeneration: 1 })
      expect(completed.status).toBe('completed')
      expect(signals).toHaveLength(1)
      expect(signals[0]).toMatchObject({
        tenant: 'default', runId: 'event:vuln-9',
        control: { decisionId: 'req-1', action: 'resume', expectedGeneration: 1, targetMemberId: 'exposure', answer: '允许继续' },
      })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })


  it('detects temporal engine from AD I06 context when model meta only has workflow_id', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'temporal-bridge-ad-fallback-'))
    let fetchCalls = 0
    const fakeFetch = (async (url: string) => {
      fetchCalls += 1
      expect(String(url)).toContain('/api/v1/ad-dispatch/execution/runs/run-fallback/context')
      return new Response(JSON.stringify({
        code: 0,
        data: {
          run_id: 'run-fallback', trace_id: 'trace-fallback', engine: 'temporal', report_version: 2,
          input: { vuln_uuid: 'vuln-fallback' }, artifacts: [], limits: { max_total_calls: 9 },
        },
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }) as unknown as typeof fetch
    const started: TemporalWorkflowInput[] = []
    const client: TemporalClientLike = {
      async start(input) { started.push(input); return { workflowId: 'wf-x', temporalRunId: 'tr-x', existed: false } },
      async query(_tenant, runId) { return { runId, status: 'completed', generation: 1, outcomes: {} } },
      async signal() {},
    }
    const env = { AD_DISPATCH_BASE_URL: 'http://ad.local', DSH_TEMPORAL_TENANT: 'default' } as NodeJS.ProcessEnv
    const bridge = createTemporalBridge({ client, env, fetch: fakeFetch, pollIntervalMs: 10, waitTimeoutMs: 5000 })
    try {
      const meta = { workflow_id: 'run-fallback', vuln_uuid: 'vuln-fallback' }
      expect(await bridge.appliesTo(meta)).toBe(true)
      expect(fetchCalls).toBe(1)
      const template = parseTeamConfig(TEAM, '/ws').templates[0]!
      const result = await bridge.start({ template, meta })
      expect(result.status).toBe('completed')
      expect(started).toHaveLength(1)
      expect(started[0]).toMatchObject({ runId: 'run-fallback', traceId: 'trace-fallback', input: { vuln_uuid: 'vuln-fallback' }, limits: { maxTotalCalls: 9 } })
      expect(fetchCalls).toBeGreaterThanOrEqual(2)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('supports a different business execution backend via generic DSH_EXECUTION_* configuration', async () => {
    const template = parseTeamConfig(TEAM, '/ws').templates[0]!
    let fetchCalls = 0
    const fakeFetch = (async (url: string, init?: RequestInit) => {
      fetchCalls += 1
      expect(String(url)).toBe('http://backend.local/custom/api/runs/run-custom/context')
      const headers = new Headers(init?.headers)
      expect(headers.get('x-api-key')).toBe('secret')
      expect(headers.get('x-tenant')).toBe('tenant-x')
      expect(headers.get('x-backend-subject')).toBe('svc-dsh')
      return new Response(JSON.stringify({
        run_id: 'run-custom', trace_id: 'trace-custom', engine: 'temporal', report_version: 2,
        input: { business_order_id: 'order-9' }, artifacts: [],
        limits: { maxRework: 2, maxTotalCalls: 7 },
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }) as unknown as typeof fetch
    const started: TemporalWorkflowInput[] = []
    const client: TemporalClientLike = {
      async start(input) { started.push(input); return { workflowId: 'wf-custom', temporalRunId: 'tr-custom', existed: false } },
      async query(_tenant, runId) { return { runId, status: 'completed', generation: 1, outcomes: {} } },
      async signal() {},
    }
    const env = {
      DSH_EXECUTION_BASE_URL: 'http://backend.local',
      DSH_EXECUTION_CONTEXT_PATH_TEMPLATE: '/custom/api/runs/{run_id}/context',
      DSH_EXECUTION_TENANT: 'tenant-x',
      DSH_EXECUTION_TOKEN: 'secret',
      DSH_EXECUTION_TOKEN_HEADER: 'X-Api-Key',
      DSH_EXECUTION_TENANT_HEADER: 'X-Tenant',
      DSH_EXECUTION_SUBJECT: 'svc-dsh',
      DSH_EXECUTION_SUBJECT_HEADER: 'X-Backend-Subject',
      DSH_EXECUTION_ENGINE: 'temporal',
    } as NodeJS.ProcessEnv
    const bridge = createTemporalBridge({ client, env, fetch: fakeFetch, pollIntervalMs: 10, waitTimeoutMs: 5000 })
    const meta = { run_id: 'run-custom' }
    expect(await bridge.appliesTo(meta)).toBe(true)
    const result = await bridge.start({ template, meta })
    expect(result.status).toBe('completed')
    expect(fetchCalls).toBe(1)
    expect(started[0]).toMatchObject({
      tenant: 'tenant-x', runId: 'run-custom', traceId: 'trace-custom',
      input: { business_order_id: 'order-9' },
      limits: { maxRework: 2, maxTotalCalls: 7 },
    })
  })

  it('workflow tools route to Temporal bridge instead of legacy runWorkflow', async () => {
    const template = parseTeamConfig(TEAM, '/ws').templates[0]!
    const root = mkdtempSync(join(tmpdir(), 'temporal-tools-'))
    try {
      const starts: unknown[] = []
      const resumes: unknown[] = []
      const bridge = {
        appliesTo: () => true,
        async start(request: unknown) {
          starts.push(request)
          return {
            template: 'dual_review', status: 'blocked' as const, runId: 'event:vuln-tools', steps: [],
            blocked: { stepId: 'asset.expose', role: 'reviewerB', reason: 'need decision' },
          }
        },
        async resume(args: unknown) {
          resumes.push(args)
          return { template: 'dual_review', status: 'completed' as const, runId: 'event:vuln-tools', steps: [{ id: 'merge', result: 'ok' }] }
        },
      }
      const pool = { templateFor: () => template } as unknown as AcpSessionPool
      const roles = { workspaceDirFor: () => root }
      const startTool = chatWorkflowTool(pool, roles, undefined, undefined, undefined, bridge)
      const exec = { signal: new AbortController().signal, agent: { id: 'session-a' } } as unknown as ToolRunContext
      const started = await startTool.execute({ template: 'dual_review' }, exec) as { text: string }
      expect(starts).toHaveLength(1)
      expect(JSON.parse(started.text)).toMatchObject({ status: 'blocked', runId: 'event:vuln-tools', blocked: { stepId: 'asset.expose' } })

      const resumeTool = chatWorkflowResumeTool(pool, roles, undefined, undefined, undefined, bridge)
      const resumed = await resumeTool.execute({ runId: 'event:vuln-tools', action: 'approve', text: '继续', requestId: 'req-2', expectedGeneration: 1 }, exec) as { text: string }
      expect(resumes).toHaveLength(1)
      expect(JSON.parse(resumed.text)).toMatchObject({ status: 'completed', runId: 'event:vuln-tools' })
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
