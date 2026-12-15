/**
 * Structured run context for the standard workflow template envelope. The
 * engine treats every context item as opaque data: callers seed `inputs`,
 * completed steps append `artifacts`, and human gates append `decisions`.
 * Rendering into the standard task envelope is generic and never interprets
 * business field names.
 *
 * @module dsh-acp-resume/workflow-context
 */

import { readFileSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import type { Step } from './team-config.js'
import type { StepResult } from './workflow-engine.js'

export interface ContextInput {
  readonly key: string
  readonly title: string
  readonly format: 'text' | 'json'
  readonly data: unknown
}

export interface ContextArtifact {
  readonly stepId: string
  readonly stepKey: string
  readonly title: string
  readonly role: string
  readonly status: 'completed' | 'failed'
  readonly format: 'text' | 'json'
  readonly data: unknown
  readonly completedAt: number
  /** Stable member/call identity used for idempotent selection and rework invalidation. */
  readonly callId?: string
  readonly attempt?: number
  readonly round?: number
  readonly dependsOn?: readonly string[]
  /** Historical artifacts are appended and kept; only valid ones enter the current prompt view. */
  readonly valid?: boolean
}

export interface ContextDecision {
  readonly kind?: 'human' | 'selection'
  readonly decisionId?: string
  readonly gateId?: string
  readonly stepId: string
  readonly selectedMemberIds?: readonly string[]
  readonly reason?: string
  readonly requestId?: string
  readonly stepKey?: string
  readonly title?: string
  readonly choice?: string
  readonly answer?: string
  readonly action?: string
  readonly cardId?: string
  readonly at: number
  readonly valid?: boolean
}

export interface ContextSummary {
  readonly inputs: readonly { readonly key: string; readonly title: string; readonly format: string }[]
  readonly artifacts: readonly {
    readonly stepId: string
    readonly stepKey: string
    readonly title: string
    readonly role: string
    readonly status: string
    readonly format: string
    readonly chars: number
  }[]
  readonly decisions: readonly ContextDecision[]
}

/** Parse JSON-looking model output; otherwise keep the raw text. */
export function parseContextData(text: string): { readonly format: 'text' | 'json'; readonly data: unknown } {
  const trimmed = text.trim()
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(trimmed)
      if (typeof parsed === 'object' && parsed !== null) return { format: 'json', data: parsed }
    } catch {
      /* fall through to raw text */
    }
  }
  return { format: 'text', data: text }
}

/** Render a context item's data for a model-facing prompt. */
export function renderContextData(data: unknown): string {
  if (typeof data === 'string') return data
  try {
    return JSON.stringify(data, undefined, 2) ?? String(data)
  } catch {
    return String(data)
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function cloneJson(value: unknown, at: string): unknown {
  try {
    const encoded = JSON.stringify(value)
    if (encoded === undefined) throw new Error('undefined')
    return JSON.parse(encoded) as unknown
  } catch {
    throw new Error(`${at} must be JSON-serializable`)
  }
}

function resolveJsonPointer(root: unknown, pointer: string, at: string): unknown {
  if (pointer === '') return root
  if (!pointer.startsWith('/')) throw new Error(`${at} must start with /`)
  let current: unknown = root
  for (const raw of pointer.slice(1).split('/')) {
    const segment = raw.replace(/~1/g, '/').replace(/~0/g, '~')
    if (Array.isArray(current)) {
      if (!/^(0|[1-9]\d*)$/.test(segment)) throw new Error(`${at} has invalid array index ${segment}`)
      current = current[Number(segment)]
    } else if (isRecord(current)) {
      if (!(segment in current)) throw new Error(`${at} cannot find ${segment}`)
      current = current[segment]
    } else {
      throw new Error(`${at} cannot descend into a non-container value`)
    }
    if (current === undefined) throw new Error(`${at} resolved to undefined`)
  }
  return current
}

/** Validate and normalize the run-start context inputs passed by the caller. */
export function normalizeContextInputs(raw: unknown): readonly ContextInput[] {
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw)) throw new Error('inputs must be an array of { key, title?, format?, data } or { key, title?, format?, data_file, json_pointer? }')
  const seen = new Set<string>()
  return raw.map((item, index): ContextInput => {
    const at = `inputs[${index}]`
    if (!isRecord(item)) throw new Error(`${at} must be an object`)
    const unknown = Object.keys(item).filter(key => !['key', 'title', 'format', 'data', 'data_file', 'json_pointer'].includes(key))
    if (unknown.length > 0) throw new Error(`${at} has unknown field${unknown.length > 1 ? 's' : ''} ${unknown.join(', ')}`)
    if (typeof item['key'] !== 'string' || item['key'].trim() === '') throw new Error(`${at}.key must be a non-empty string`)
    const key = item['key'].trim()
    if (seen.has(key)) throw new Error(`duplicate input key ${key}`)
    seen.add(key)
    if (item['title'] !== undefined && typeof item['title'] !== 'string') throw new Error(`${at}.title must be a string`)
    const title = typeof item['title'] === 'string' && item['title'].trim() !== '' ? item['title'].trim() : key
    const hasData = item['data'] !== undefined
    const hasFile = item['data_file'] !== undefined
    if (hasData && hasFile) throw new Error(`${at} must not set both data and data_file`)
    if (!hasData && !hasFile) throw new Error(`${at}.data or ${at}.data_file is required`)
    if (!hasFile && item['json_pointer'] !== undefined) throw new Error(`${at}.json_pointer requires data_file`)
    let data: unknown
    if (hasFile) {
      if (typeof item['data_file'] !== 'string' || item['data_file'].trim() === '') throw new Error(`${at}.data_file must be a non-empty string`)
      const file = item['data_file'].trim()
      if (!isAbsolute(file)) throw new Error(`${at}.data_file must be an absolute path: ${file}`)
      let parsed: unknown
      try {
        parsed = JSON.parse(readFileSync(file, 'utf8'))
      } catch (error) {
        throw new Error(`${at}.data_file cannot be read as JSON: ${(error as Error).message}`)
      }
      if (item['json_pointer'] !== undefined) {
        if (typeof item['json_pointer'] !== 'string') throw new Error(`${at}.json_pointer must be a string`)
        parsed = resolveJsonPointer(parsed, item['json_pointer'], `${at}.json_pointer`)
      }
      data = cloneJson(parsed, `${at}.data_file`)
    } else {
      data = cloneJson(item['data'], `${at}.data`)
    }
    let format: 'text' | 'json'
    if (item['format'] !== undefined) {
      if (item['format'] !== 'text' && item['format'] !== 'json') throw new Error(`${at}.format must be text or json`)
      format = item['format']
    } else {
      format = typeof data === 'string' ? 'text' : 'json'
    }
    return { key, title, format, data }
  })
}

/** Resolve the system workflow identifier used in the prompt header. */
export function workflowIdFor(runMeta: Readonly<Record<string, unknown>>, inputs: readonly ContextInput[], runId: string): string {
  const fromMeta = runMeta['workflow_id']
  if (typeof fromMeta === 'string' && fromMeta.trim() !== '') return fromMeta.trim()
  if (typeof fromMeta === 'number' && Number.isFinite(fromMeta)) return String(fromMeta)
  const input = inputs.find(item => item.key === 'workflow_id')
  if (input !== undefined) {
    const raw = input.data
    if (typeof raw === 'string' && raw.trim() !== '') return raw.trim()
    if (typeof raw === 'number' && Number.isFinite(raw)) return String(raw)
  }
  return runId
}

export function stepKeyFor(step: Step, refMeta?: Readonly<Record<string, unknown>>): string {
  const meta = { ...(step.meta ?? {}), ...(refMeta ?? {}) }
  const key = meta['step_key']
  return typeof key === 'string' && key.trim() !== '' ? key.trim() : step.id
}

/** Build context artifacts for one settled template step. */
export function artifactsForStep(step: Step, result: StepResult, completedAt: number): readonly ContextArtifact[] {
  if ('mode' in result && result.mode === 'skipped') return []
  if ('results' in result) {
    const out: ContextArtifact[] = []
    for (const [role, value] of Object.entries(result.results)) {
      const ref = 'parallel' in step ? step.parallel.find(member => member.role === role) : undefined
      const meta = { ...(step.meta ?? {}), ...(ref?.meta ?? {}) }
      const stepKey = stepKeyFor(step, ref?.meta)
      const rawTitle = meta['title']
      const title = typeof rawTitle === 'string' && rawTitle.trim() !== '' ? rawTitle.trim() : (step.title?.trim() || step.id)
      if (typeof value === 'string') {
        const parsed = parseContextData(value)
        out.push({ stepId: step.id, stepKey, title, role, status: 'completed', format: parsed.format, data: parsed.data, completedAt })
      } else {
        out.push({ stepId: step.id, stepKey, title, role, status: 'failed', format: 'text', data: value.error, completedAt })
      }
    }
    return out
  }
  if ('result' in result) {
    const role = 'merge' in step && step.merge.mode === 'role' ? step.merge.role : 'merge'
    const meta = step.meta ?? {}
    const stepKey = stepKeyFor(step)
    const rawTitle = meta['title']
    const title = typeof rawTitle === 'string' && rawTitle.trim() !== '' ? rawTitle.trim() : (step.title?.trim() || step.id)
    const parsed = parseContextData(result.result)
    return [{ stepId: step.id, stepKey, title, role, status: 'completed', format: parsed.format, data: parsed.data, completedAt }]
  }
  return []
}

function decisionLines(decision: ContextDecision, includeStepKey: boolean): string[] {
  const title = decision.title?.trim() || decision.stepId
  const suffix = includeStepKey && decision.stepKey !== undefined && decision.stepKey !== '' ? `（${decision.stepKey}）` : ''
  const lines = [`### ${title}${suffix}`]
  if (decision.choice !== undefined && decision.choice.trim() !== '') lines.push(`确认选择：${decision.choice.trim()}`)
  if (decision.answer !== undefined && decision.answer.trim() !== '' && decision.answer.trim() !== (decision.choice ?? '').trim()) {
    lines.push(`补充或回执：${decision.answer.trim()}`)
  }
  if (decision.action !== undefined && decision.action !== '' && decision.action !== 'approve') lines.push(`动作：${decision.action}`)
  return lines
}

export interface LedgerPromptOptions {
  readonly task: string
  readonly stepId: string
  readonly stepKey: string
  readonly workflowId: string
  readonly inputs: readonly ContextInput[]
  readonly artifacts: readonly ContextArtifact[]
  readonly decisions: readonly ContextDecision[]
  readonly reworkPrefix?: string
}

/** Compose the standard task envelope for a ledger-mode step/call. */
export function renderLedgerPrompt(options: LedgerPromptOptions): string {
  const parts: string[] = []
  parts.push(`${options.reworkPrefix ?? ''}[wf:${options.workflowId}:${options.stepKey}]`)
  if (options.task.trim() !== '') parts.push(options.task)

  const sections: string[] = []
  if (options.inputs.length > 0) {
    const lines = ['## 运行输入']
    for (const input of options.inputs) {
      lines.push(`### ${input.title}`, renderContextData(input.data))
    }
    sections.push(lines.join('\n'))
  }
  if (options.artifacts.length > 0) {
    const lines = ['## 上游产物']
    for (const artifact of options.artifacts.filter(item => item.valid !== false)) {
      const suffix = artifact.role !== '' ? ` / ${artifact.role}` : ''
      const failed = artifact.status === 'failed' ? '（执行失败）' : ''
      lines.push(`### ${artifact.title}（${artifact.stepKey}${suffix}）${failed}`, renderContextData(artifact.data))
    }
    sections.push(lines.join('\n'))
  }
  const validDecisions = options.decisions.filter(decision => decision.valid !== false)
  const selectionDecisions = validDecisions.filter(decision => decision.kind === 'selection')
  const humanDecisions = validDecisions.filter(decision => decision.kind !== 'selection')
  if (selectionDecisions.length > 0) {
    const lines = ['## 选做决定']
    for (const decision of selectionDecisions) {
      const picked = (decision.selectedMemberIds ?? []).join(', ') || '（未选择任何可选工作）'
      lines.push(`### ${decision.title?.trim() || decision.stepId}`, `已选成员：${picked}`, ...(decision.reason ? [`理由：${decision.reason}`] : []))
    }
    sections.push(lines.join('\n'))
  }
  const ownDecisions = humanDecisions.filter(decision => decision.stepId === options.stepId)
  const otherDecisions = humanDecisions.filter(decision => decision.stepId !== options.stepId)
  if (otherDecisions.length > 0) {
    const lines = ['## 人工决定']
    for (const decision of otherDecisions) lines.push(...decisionLines(decision, true))
    sections.push(lines.join('\n'))
  }
  if (ownDecisions.length > 0) {
    const lines = ['## 本步骤人工补充']
    for (const decision of ownDecisions) lines.push(...decisionLines(decision, false))
    sections.push(lines.join('\n'))
  }
  if (sections.length > 0) parts.push(`【本轮上下文】\n\n${sections.join('\n\n')}`)
  return parts.join('\n\n')
}

/** Compact, model-facing summary of the run context. */
export function summarizeContext(
  inputs: readonly ContextInput[],
  artifacts: readonly ContextArtifact[],
  decisions: readonly ContextDecision[],
): ContextSummary {
  return {
    inputs: inputs.map(input => ({ key: input.key, title: input.title, format: input.format })),
    artifacts: artifacts.filter(artifact => artifact.valid !== false).map(artifact => ({
      stepId: artifact.stepId,
      stepKey: artifact.stepKey,
      title: artifact.title,
      role: artifact.role,
      status: artifact.status,
      format: artifact.format,
      chars: renderContextData(artifact.data).length,
    })),
    decisions: decisions.filter(decision => decision.valid !== false),
  }
}
