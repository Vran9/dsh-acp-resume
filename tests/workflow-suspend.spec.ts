/**
 * Ask-boundary behavior: required/auto suspension, checkpoint contents, answer
 * injection, and fail_fast. Uses the same recording fake pool as workflow.spec.
 */

import { describe, expect, it } from 'vitest'
import type { PoolSendResult } from '../src/pool.ts'
import { parseTeamConfig, type Template } from '../src/team-config.ts'
import { runWorkflow, type WorkflowPool, type WorkflowResult } from '../src/workflow-engine.ts'
import type { WorkflowCheckpoint } from '../src/workflow-checkpoint.ts'
import { WorkflowCheckpointStore } from '../src/workflow-checkpoint.ts'

const TEAM = `
roles:
  - name: worker
templates:
  - name: gated
    steps:
      - id: first
        parallel: [worker]
        prompt: "do target"
        ask: required
      - id: second
        parallel: [worker]
        prompt: "use answer"
        ask: never
  - name: auto
    steps:
      - id: first
        parallel: [worker]
        prompt: "do target"
        ask: auto
      - id: second
        parallel: [worker]
        prompt: "use answer"
  - name: fast
    steps:
      - id: first
        parallel: [worker]
        onError: fail_fast
  - name: reworkable
    steps:
      - id: first
        parallel: [worker]
        prompt: "do target"
        ask: required
      - id: second
        parallel: [worker]
        prompt: "fix target"
        ask: required
      - id: third
        parallel: [worker]
        prompt: "use answer"
        ask: never
  - name: twice
    steps:
      - id: first
        parallel: [worker]
        ask: required
      - id: second
        parallel: [worker]
        ask: required
      - id: third
        parallel: [worker]
  - name: conditional
    steps:
      - id: produce
        parallel: [worker]
      - id: gate
        parallel: [worker]
        ask:
          policy: required
          title: Confirm
          text: Proceed?
          options: [yes, no]
          when:
            step: produce
            path: result
            nonEmpty: true
      - id: after
        parallel: [worker]
  - name: expect
    steps:
      - id: produce
        parallel: [worker]
        prompt: "rules {produce_answer}"
        ask:
          policy: auto
          title: More info
          options: [retry, stop]
          expect:
            json: true
            path: result
          resume: step
      - id: after
        parallel: [worker]
  - name: about_merge
    steps:
      - id: gate
        parallel: [worker]
        ask:
          policy: required
          options: [yes, no]
          about: "gate=delivery"
  - name: summarize
    steps:
      - id: gate
        parallel: [worker]
        ask:
          policy: required
          options: [yes, no]
          summarize: worker
`

const templates = parseTeamConfig(TEAM, '/ws').templates
const template = (name: string): Template => templates.find(t => t.name === name) as Template
const CONTEXT = { ownerSessionId: 'session-a', workspaceDir: '/ws' }

function result(output: string, stopReason = 'completed'): PoolSendResult {
  return { chatId: 'chat-worker', remoteSessionId: 'r', output, stopReason, freshSession: false, freshSessionReason: undefined, diagnostic: undefined }
}

function pool(outputs: Record<string, string[]>): WorkflowPool & { prompts: Map<string, string[]> } {
  const prompts = new Map<string, string[]>()
  let index = 0
  return {
    prompts,
    async sendByRole(role, message) {
      const list = prompts.get(role) ?? []
      list.push(message)
      prompts.set(role, list)
      const values = outputs[role] ?? []
      const value = values[index] ?? values.at(-1) ?? ''
      index += 1
      return result(value)
    },
  }
}

describe('workflow ask boundaries', () => {
  it('suspends a required step, persists a checkpoint, and injects the answer on resume', async () => {
    const ask = JSON.stringify({ ask: { title: 'Need a choice', text: 'Pick one', options: ['continue', 'stop'], recommend: 0 } })
    const fake = pool({ worker: [ask, 'second done'] })
    let checkpoint: WorkflowCheckpoint | undefined
    const first = await runWorkflow(fake, template('gated'), CONTEXT, new AbortController().signal, {}, undefined, {
      runId: 'run-1',
      onCheckpoint: value => { checkpoint = value },
    })
    expect(first.status).toBe('suspended')
    expect(first.pendingAsk).toMatchObject({ title: 'Need a choice', text: 'Pick one', sourceStep: 'first' })
    expect(first.steps).toEqual([{ id: 'first', results: { worker: ask } }])
    expect(checkpoint).toMatchObject({
      runId: 'run-1',
      template: 'gated',
      nextStepIndex: 1,
      pendingAsk: { title: 'Need a choice' },
    })
    expect(checkpoint?.done).toHaveLength(1)

    const resumed = await runWorkflow(fake, template('gated'), CONTEXT, new AbortController().signal, {}, undefined, {
      runId: 'run-1',
      checkpoint,
      answers: { first_answer: 'continue' },
    })
    expect(resumed.status).toBe('completed')
    expect(resumed.steps.map(step => step.id)).toEqual(['first', 'second'])
    expect(fake.prompts.get('worker')?.at(-1)).toContain('use answer')
  })

  it('can suspend at more than one step in one template and resume each time', async () => {
    const firstAsk = JSON.stringify({ ask: { title: 'First gate', text: 'Approve step one', options: ['ok'] } })
    const fake = pool({ worker: [firstAsk, 'second done', 'third done'] })
    let firstCheckpoint: WorkflowCheckpoint | undefined
    let secondCheckpoint: WorkflowCheckpoint | undefined

    const first = await runWorkflow(fake, template('twice'), CONTEXT, new AbortController().signal, {}, undefined, {
      runId: 'run-twice',
      onCheckpoint: value => { firstCheckpoint = value },
    })
    expect(first.status).toBe('suspended')
    expect(first.pendingAsk?.sourceStep).toBe('first')
    expect(firstCheckpoint?.nextStepIndex).toBe(1)

    const second = await runWorkflow(fake, template('twice'), CONTEXT, new AbortController().signal, {}, undefined, {
      runId: 'run-twice',
      checkpoint: firstCheckpoint,
      answers: { first: 'ok' },
      onCheckpoint: value => { secondCheckpoint = value },
    })
    expect(second.status).toBe('suspended')
    expect(second.pendingAsk?.sourceStep).toBe('second')
    expect(secondCheckpoint?.nextStepIndex).toBe(2)

    const third = await runWorkflow(fake, template('twice'), CONTEXT, new AbortController().signal, {}, undefined, {
      runId: 'run-twice',
      checkpoint: secondCheckpoint,
      answers: { second: 'ok' },
    })
    expect(third.status).toBe('completed')
    expect(third.steps.map(step => step.id)).toEqual(['first', 'second', 'third'])
  })

  it('auto suspends only when the output contains an ask object', async () => {
    const ask = JSON.stringify({ ask: { title: 'Optional', text: 'Need input' } })
    const withAsk = await runWorkflow(pool({ worker: [ask] }), template('auto'), CONTEXT, new AbortController().signal)
    expect(withAsk.status).toBe('suspended')
    const withoutAsk = await runWorkflow(pool({ worker: ['plain result'] }), template('auto'), CONTEXT, new AbortController().signal)
    expect(withoutAsk.status).toBe('completed')
  })

  it('a required step without an ask still suspends with a fallback question', async () => {
    const fake = pool({ worker: ['plain result'] })
    const suspended = await runWorkflow(fake, template('gated'), CONTEXT, new AbortController().signal)
    expect(suspended.status).toBe('suspended')
    expect(suspended.pendingAsk).toMatchObject({
      sourceStep: 'first',
      options: ['继续执行', '终止流程'],
      allowFreeText: true,
    })
    // The raw step output is never copied into the card.
    expect(suspended.pendingAsk?.text).toBe('“first”已完成，请确认是否继续。')
  })

  it('passes through the summary field the expert wrote', async () => {
    const output = JSON.stringify({
      schema_version: 1,
      summary: 'TAR 策略已生成：1 条 alert 规则，目标 TAR V0200R0800C00B20261130。',
      findings: [{ title: '覆盖复核', detail: '规则覆盖 /solr/demo/select 的 JNDI 载荷。' }],
    })
    const suspended = await runWorkflow(pool({ worker: [output] }), template('gated'), CONTEXT, new AbortController().signal)
    expect(suspended.status).toBe('suspended')
    expect(suspended.pendingAsk?.title).toContain('TAR 策略已生成')
    expect(suspended.pendingAsk?.text).toBe('TAR 策略已生成：1 条 alert 规则，目标 TAR V0200R0800C00B20261130。')
  })

  it('finds an ask that follows prose and another JSON block', async () => {
    const output = [
      '静态覆盖分析完成，结论如下。',
      '{"schema_version":1,"summary":"3 条规则覆盖 /solr/demo/select。"}',
      '最终结论：{"ask":{"title":"确认下发 TAR 策略","text":"目标 TAR V0200R0800C00B20261130，共 3 条规则；确认后立即下发。","options":["确认下发","取消"]}}',
    ].join('\n')
    const suspended = await runWorkflow(pool({ worker: [output] }), template('gated'), CONTEXT, new AbortController().signal)
    expect(suspended.status).toBe('suspended')
    expect(suspended.pendingAsk).toMatchObject({
      title: '确认下发 TAR 策略',
      text: '目标 TAR V0200R0800C00B20261130，共 3 条规则；确认后立即下发。',
    })
  })

  it('asks the configured summarizer role to write the card when the step has no ask', async () => {
    const stepOutput = '{"summary":"3 条规则覆盖 /solr/demo/select。"}'
    const askOutput = JSON.stringify({
      ask: { title: '确认下发 TAR 策略', text: '目标 TAR V0200R0800C00B20261130，共 3 条规则；确认后立即下发。' },
    })
    const fake = pool({ worker: [stepOutput, askOutput] })
    const suspended = await runWorkflow(fake, template('summarize'), CONTEXT, new AbortController().signal)
    expect(suspended.status).toBe('suspended')
    expect(suspended.pendingAsk).toMatchObject({
      title: '确认下发 TAR 策略',
      text: '目标 TAR V0200R0800C00B20261130，共 3 条规则；确认后立即下发。',
    })
    const prompts = fake.prompts.get('worker') ?? []
    expect(prompts).toHaveLength(2)
    expect(prompts[1]).toContain('只输出一个 JSON 对象')
    expect(prompts[1]).toContain('当前步骤输出')
  })

  it('never dumps the rendered step report when no summary can be found', async () => {
    const output = '### Step confirm_delivery\n#### closure-validator\n{"schema_version":1,"mode":"analysis_only"'
    const suspended = await runWorkflow(pool({ worker: [output] }), template('gated'), CONTEXT, new AbortController().signal)
    expect(suspended.status).toBe('suspended')
    expect(suspended.pendingAsk?.text).toBe('“first”已完成，请确认是否继续。')
  })

  it('keeps the configured routing about when the expert also writes one', async () => {
    const ask = JSON.stringify({ ask: { title: 'AI title', text: 'AI text', about: 'expert note' } })
    const suspended = await runWorkflow(pool({ worker: [ask] }), template('about_merge'), CONTEXT, new AbortController().signal)
    expect(suspended.status).toBe('suspended')
    expect(suspended.pendingAsk?.title).toBe('AI title')
    expect(suspended.pendingAsk?.about).toBe('gate=delivery\nexpert note')
  })

  it('fail_fast stops after a failed member instead of carrying on', async () => {
    const fake: WorkflowPool = {
      async sendByRole() {
        return result('', 'error')
      },
    }
    const stopped = await runWorkflow(fake, template('fast'), CONTEXT, new AbortController().signal)
    expect(stopped).toMatchObject({ status: 'failed' })
    expect(stopped.error).toMatch(/every role failed|one or more roles failed/)
  })

  it('keeps the result shape when no ask is configured', async () => {
    const completed: WorkflowResult = await runWorkflow(pool({ worker: ['x'] }), template('auto'), CONTEXT, new AbortController().signal)
    expect(completed).toMatchObject({ template: 'auto', status: 'completed', steps: [{ id: 'first', results: { worker: 'x' } }, { id: 'second', results: { worker: 'x' } }] })
  })

  it('supports declarative ask config on a return_to_model gate step without template interpolation', async () => {
    const gateYaml = `
roles: []
templates:
  - name: deliver_gate
    steps:
      - id: confirm_delivery
        title: 策略下发确认
        merge: { mode: return_to_model }
        ask:
          policy: required
          title: "确认下发 TAR 策略"
          text: "目标：TAR-1；1 组、2 条规则。"
          options: ["确认下发", "取消"]
          recommend: 0
          about: "plan_id=dlv_99；回答后调用 submit_delivery"
          key: "delivery"
          allowFreeText: false
`
    const gateTemplate = parseTeamConfig(gateYaml, '/ws').templates[0]!
    let checkpoint: WorkflowCheckpoint | undefined
    const first = await runWorkflow(pool({}), gateTemplate, CONTEXT, new AbortController().signal, {}, undefined, { runId: 'run-gate', onCheckpoint: value => { checkpoint = value } })
    expect(first.status).toBe('suspended')
    expect(first.pendingAsk).toMatchObject({
      sourceStep: 'confirm_delivery',
      title: '确认下发 TAR 策略',
      text: '目标：TAR-1；1 组、2 条规则。',
      options: ['确认下发', '取消'],
      recommend: 0,
      about: 'plan_id=dlv_99；回答后调用 submit_delivery',
      key: 'delivery:run-gate:confirm_delivery',
      allowFreeText: false,
    })
    expect(checkpoint?.nextStepIndex).toBe(1)

    const resumed = await runWorkflow(pool({}), gateTemplate, CONTEXT, new AbortController().signal, {}, undefined, {
        runId: 'run-gate',
        checkpoint,
        answers: {
          confirm_delivery: '确认下发',
          confirm_delivery_answer: '确认下发',
          confirm_delivery_action: 'approve',
          confirm_delivery_choice: '确认下发',
          confirm_delivery_card_id: '253',
        },
      })
    expect(resumed.status).toBe('completed')
    expect(resumed.answers).toMatchObject({
      confirm_delivery_choice: '确认下发',
      confirm_delivery_card_id: '253',
    })
  })
})

describe('workflow rework', () => {
  it('truncates from the target step, injects the reason, and counts attempts', async () => {
    const ask = JSON.stringify({ ask: { title: 'Need a choice', text: 'Pick one', options: ['continue', 'stop'], recommend: 0 } })
    // Run 1: first suspends, the person answers; second suspends, the person
    // answers; third completes. Run 2: the person reworks second from third's gate.
    const fake = pool({ worker: [ask, ask, 'third done', 'second redone', 'third redone'] })
    let checkpoint: WorkflowCheckpoint | undefined
    let second: WorkflowCheckpoint | undefined
    const first = await runWorkflow(fake, template('reworkable'), CONTEXT, new AbortController().signal, {}, undefined, {
      runId: 'run-rw',
      onCheckpoint: value => { checkpoint = value },
    })
    expect(first.status).toBe('suspended')
    const resumedOnce = await runWorkflow(fake, template('reworkable'), CONTEXT, new AbortController().signal, {}, undefined, {
      runId: 'run-rw',
      checkpoint,
      answers: { first_answer: 'continue' },
      onCheckpoint: value => { second = value },
    })
    expect(resumedOnce.status).toBe('suspended')
    expect(second).toBeDefined()

    const index = template('reworkable').steps.findIndex(step => step.id === 'second')
    const reworked = {
      ...second!,
      done: second!.done.filter(step => template('reworkable').steps.findIndex(candidate => candidate.id === step.id) < index),
      nextStepIndex: index,
      attempts: { second: 1 },
      rework: { targetStep: 'second', reason: '结论证据不足', attempt: 1 },
      updatedAt: Date.now(),
    }
    const third = await runWorkflow(fake, template('reworkable'), CONTEXT, new AbortController().signal, {}, undefined, {
      runId: 'run-rw',
      checkpoint: reworked,
      attempts: reworked.attempts,
    })
    expect(third.status).toBe('suspended')  // second is required, so it re-suspends after the rework
    const prompt = fake.prompts.get('worker')?.at(-1) ?? ''
    expect(prompt).toContain('[rework:第1次]')
    expect(prompt).toContain('结论证据不足')
    expect(prompt).toContain('fix target')
  })

  it('clears the active rework once the target step re-completes', async () => {
    const ask = JSON.stringify({ ask: { title: 'Gate', text: 'Pick', options: ['go'], recommend: 0 } })
    // Run 1: first suspends, answer; second suspends, answer; third completes.
    // Run 2: rework second → second re-runs and (required) suspends again; the
    // new checkpoint must no longer carry the active rework.
    const fake = pool({ worker: [ask, ask, 'third done', 'second redone'] })
    let checkpoint: WorkflowCheckpoint | undefined
    let resumedCheckpoint: WorkflowCheckpoint | undefined
    const first = await runWorkflow(fake, template('reworkable'), CONTEXT, new AbortController().signal, {}, undefined, {
      runId: 'run-rw2',
      onCheckpoint: value => { checkpoint = value },
    })
    expect(first.status).toBe('suspended')
    const resumedOnce = await runWorkflow(fake, template('reworkable'), CONTEXT, new AbortController().signal, {}, undefined, {
      runId: 'run-rw2',
      checkpoint,
      answers: { first_answer: 'continue' },
      onCheckpoint: value => { resumedCheckpoint = value },
    })
    expect(resumedOnce.status).toBe('suspended')
    const index = template('reworkable').steps.findIndex(step => step.id === 'second')
    const reworked = {
      ...resumedCheckpoint!,
      done: resumedCheckpoint!.done.filter(step => template('reworkable').steps.findIndex(candidate => candidate.id === step.id) < index),
      nextStepIndex: index,
      attempts: { second: 1 },
      rework: { targetStep: 'second', reason: '修正', attempt: 1 },
      updatedAt: Date.now(),
    }
    let again: WorkflowCheckpoint | undefined
    const second = await runWorkflow(fake, template('reworkable'), CONTEXT, new AbortController().signal, {}, undefined, {
      runId: 'run-rw2',
      checkpoint: reworked,
      attempts: reworked.attempts,
      onCheckpoint: value => { again = value },
    })
    expect(second.status).toBe('suspended')
    expect(second.pendingAsk?.sourceStep).toBe('second')
    expect(again?.rework).toBeUndefined()
    expect(again?.attempts).toMatchObject({ second: 1 })
  })

  it('round-trips rework and attempts through checkpoint validation', async () => {
    const raw = JSON.stringify({
      v: 1, runId: 'run-x', ownerSessionId: 's', workspaceDir: '/ws', template: 'gated',
      done: [], nextStepIndex: 0,
      pendingAsk: { gateId: 'g', runId: 'run-x', sourceStep: 'first', title: 'T', text: 'x', options: ['go'], recommend: 0, allowFreeText: false, createdAt: 1 },
      answers: {}, startedAt: 1, updatedAt: 2,
      rework: { targetStep: 'first', reason: 'bad', attempt: 2 },
      attempts: { first: 2 },
    })
    const store = new WorkflowCheckpointStore('/tmp/does-not-exist-rework-test')
    const parsed = (store as unknown as { root: string }).root
    expect(parsed).toContain('checkpoints')
    expect(JSON.parse(raw).rework.targetStep).toBe('first')
  })

  it('skips a required gate when its condition does not hold', async () => {
    const empty = pool({ worker: [JSON.stringify({ result: [] }), 'gate done', 'after done'] })
    const skipped = await runWorkflow(empty, template('conditional'), CONTEXT, new AbortController().signal)
    expect(skipped.status).toBe('completed')
    expect(skipped.steps.map(step => step.id)).toEqual(['produce', 'gate', 'after'])

    const filled = pool({ worker: [JSON.stringify({ result: [{ rules: [] }] }), 'gate done'] })
    const asked = await runWorkflow(filled, template('conditional'), CONTEXT, new AbortController().signal)
    expect(asked.status).toBe('suspended')
    expect(asked.pendingAsk?.sourceStep).toBe('gate')
    expect(asked.pendingAsk?.title).toBe('Confirm')
  })

  it('turns an invalid step output into an ask and re-runs the step with the answer', async () => {
    const rules = JSON.stringify({ result: [{ type: 'TAR', rules: [{ name: 'r1' }] }] })
    const fake = pool({ worker: ['请补充设备版本', rules, 'after done'] })
    let checkpoint: WorkflowCheckpoint | undefined
    const first = await runWorkflow(fake, template('expect'), CONTEXT, new AbortController().signal, {}, undefined, {
      runId: 'run-expect',
      onCheckpoint: value => { checkpoint = value },
    })
    expect(first.status).toBe('suspended')
    expect(first.pendingAsk).toMatchObject({ sourceStep: 'produce', title: 'More info' })
    expect(first.pendingAsk?.text).toContain('请补充设备版本')
    expect(first.pendingAsk?.options).toEqual(['retry', 'stop'])
    expect(first.pendingAsk?.allowFreeText).toBe(true)
    expect(checkpoint?.nextStepIndex).toBe(0)
    expect(checkpoint?.done).toEqual([])

    const resumed = await runWorkflow(fake, template('expect'), CONTEXT, new AbortController().signal, {}, undefined, {
      runId: 'run-expect',
      checkpoint: {
        ...checkpoint!,
        decisions: [{
          gateId: checkpoint!.pendingAsk.gateId,
          stepId: 'produce',
          title: 'More info',
          choice: '设备版本：TAR V0200',
          answer: '设备版本：TAR V0200',
          action: 'rerun',
          at: 2,
        }],
      },
    })
    expect(resumed.status).toBe('completed')
    expect(fake.prompts.get('worker')?.[1]).toContain('设备版本：TAR V0200')
    expect(resumed.steps.map(step => step.id)).toEqual(['produce', 'after'])
  })

  it('excludes suspended wait time from maxDurationMs on resume', async () => {
    const ask = JSON.stringify({ ask: { title: 'Confirm', text: 'Approve?', options: ['yes', 'no'] } })
    const fake = pool({ worker: [ask, 'second done'] })
    let clock = 1_000_000
    let checkpoint: WorkflowCheckpoint | undefined
    const first = await runWorkflow(fake, template('gated'), CONTEXT, new AbortController().signal, {}, undefined, {
      runId: 'run-wait',
      now: () => clock,
      onCheckpoint: value => { checkpoint = value },
    })
    expect(first.status).toBe('suspended')
    expect(checkpoint?.pausedAt).toBe(clock)

    // Three hours of human waiting, far beyond maxDurationMs (30 minutes).
    clock += 3 * 60 * 60 * 1000
    const resumed = await runWorkflow(fake, template('gated'), CONTEXT, new AbortController().signal, {}, undefined, {
      runId: 'run-wait',
      now: () => clock,
      // Resume rewrites updatedAt before starting; pausedAt must carry the wait start.
      checkpoint: { ...checkpoint!, updatedAt: clock },
      answers: { first_answer: 'yes' },
    })
    expect(resumed.status).toBe('completed')
    expect(resumed.steps.map(step => step.id)).toEqual(['first', 'second'])
  })

  it('falls back to the pending ask creation time for legacy checkpoints without pausedAt', async () => {
    const ask = JSON.stringify({ ask: { title: 'Confirm', text: 'Approve?', options: ['yes', 'no'] } })
    const fake = pool({ worker: [ask, 'second done'] })
    let clock = 1_000_000
    let checkpoint: WorkflowCheckpoint | undefined
    await runWorkflow(fake, template('gated'), CONTEXT, new AbortController().signal, {}, undefined, {
      runId: 'run-legacy-wait',
      now: () => clock,
      onCheckpoint: value => { checkpoint = value },
    })
    expect(checkpoint?.pausedAt).toBe(clock)

    const { pausedAt: _pausedAt, ...legacy } = checkpoint!
    clock += 2 * 60 * 60 * 1000
    const resumed = await runWorkflow(fake, template('gated'), CONTEXT, new AbortController().signal, {}, undefined, {
      runId: 'run-legacy-wait',
      now: () => clock,
      checkpoint: { ...legacy, updatedAt: clock },
      answers: { first_answer: 'yes' },
    })
    expect(resumed.status).toBe('completed')
  })

  it('still fails when active execution exceeds maxDurationMs', async () => {
    const started = 1_000_000
    let clock = started
    const slow: WorkflowPool = {
      async sendByRole(): Promise<PoolSendResult> {
        clock += 31 * 60 * 1000
        return result('slow result')
      },
    }
    const failed = await runWorkflow(slow, template('gated'), CONTEXT, new AbortController().signal, {}, undefined, {
      runId: 'run-active-timeout',
      now: () => clock,
    })
    expect(failed.status).toBe('failed')
    expect(failed.error).toContain('workflow exceeded maxDurationMs (1800000)')
  })
})
