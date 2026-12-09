/**
 * Codex approval policy (D25 / D91 / D92). Codex asks before running a command,
 * applying a file change, widening permissions, or handling an MCP server
 * elicitation. Each has its own reply shape (Codex 0.170.0 `generate-ts`):
 * `item/commandExecution|fileChange/requestApproval` take `{ decision }`;
 * `item/permissions/requestApproval` takes `{ permissions, scope }`
 * (`PermissionsRequestApprovalResponse`: the granted subset of the requested
 * profile, `scope: 'turn' | 'session'`) — a `{ decision }` reply fails
 * Codex's deserialization (`missing field \`permissions\``) and grants
 * nothing; `mcpServer/elicitation/request` takes `{ action, content, _meta }`.
 *
 * This module maps the automatic policies (`allow` → `accept`, `reject` → `decline`)
 * and the `ask` bridge: the request becomes an ACP-shaped permission request
 * so the existing `userQuestionPermissionResolver` asks the host user and
 * nothing is duplicated; the selected option id maps back to the Codex reply.
 * For `mcpServer/elicitation/request`:
 * - Empty-form confirmations (e.g. Codex built-in Computer Use / MCP tool call
 *   approvals) map to `{ action: 'accept', content: {}, _meta: null }`.
 * - Single-select enum forms (e.g. DSH `cua-mcp` consent with `decision: enum[...]`)
 *   surface every enum option through the single-choice bridge and return
 *   `{ action: 'accept', content: { [field]: selectedValue }, _meta: null }`;
 *   under `allow` without a schema default they fail closed as `decline` rather
 *   than guessing an arbitrary label.
 * - Single boolean confirmations and forms whose required fields all have
 *   schema defaults are supported; arbitrary free-text/multi-field forms that
 *   a single-choice bridge cannot fill fail closed as `decline`.
 * - URL-mode elicitations never auto-accept under `allow` (`decline`); under
 *   `ask` they show only safe `http:`/`https:` URLs.
 * For `item/permissions/requestApproval` an accept grants exactly the requested
 * `network` / `fileSystem` for this turn only; everything else grants nothing
 * (`{ permissions: {}, scope: 'turn' }`, the reply DSH's own `subagent-codex`
 * sends). The reply has no way to cancel the turn, so the ask bridge offers
 * only Allow and Reject for it.
 * Everything else (no bridge, an aborted turn, an invalid or cancelled answer,
 * a resolver failure) fails closed as `cancel` (for permissions: no grant).
 *
 * @module dsh-acp-resume/codex-approval
 */

import type { RequestPermissionRequest } from '@agentclientprotocol/sdk'
import { cancelledPermissionResponse, type PermissionPolicy, type PermissionRequestResolver } from './permission-request.js'

/** The reply values this adapter ever sends back. */
export type CodexDecision = 'accept' | 'decline' | 'cancel'

/** Wire result for `mcpServer/elicitation/request` (`McpServerElicitationRequestResponse`). */
export interface CodexElicitationResponse {
  readonly action: CodexDecision
  readonly content: Record<string, unknown> | null
  readonly _meta: null
}

/** The profile a permissions grant may carry: the requested fields, copied as Codex sent them. */
export interface CodexGrantedPermissions {
  readonly network?: Record<string, unknown>
  readonly fileSystem?: Record<string, unknown>
}

/** Wire result for `item/permissions/requestApproval` (`PermissionsRequestApprovalResponse`, D92). */
export interface CodexPermissionsResponse {
  readonly permissions: CodexGrantedPermissions
  readonly scope: 'turn'
}

/** Wire result returned to Codex app-server for any handled approval server request. */
export type CodexServerRequestResponse =
  | { readonly decision: CodexDecision }
  | CodexElicitationResponse
  | CodexPermissionsResponse

const APPROVAL_METHOD = /^(?:item\/(commandExecution|fileChange|permissions)\/requestApproval|mcpServer\/(elicitation)\/request)$/

/** Maximum enum choices surfaced through the single-choice ask bridge. */
const MAX_ENUM_CHOICES = 20

/** Whether `method` is one of the handled Codex approval/elicitation server requests. */
export function isCodexApprovalMethod(method: string): boolean {
  return APPROVAL_METHOD.test(method)
}

/** Whether `method` is `item/permissions/requestApproval`. */
export function isCodexPermissionsMethod(method: string): boolean {
  return APPROVAL_METHOD.exec(method)?.[1] === 'permissions'
}

/**
 * The grant for an accepted permissions request: the requested `network` and
 * `fileSystem` entries that are objects, nothing else (D92). A malformed
 * request grants nothing.
 */
function requestedGrant(params: Record<string, unknown>): CodexGrantedPermissions {
  const requested = asRecord(params['permissions'])
  const network = asRecord(requested?.['network'])
  const fileSystem = asRecord(requested?.['fileSystem'])
  return { ...(network === undefined ? {} : { network }), ...(fileSystem === undefined ? {} : { fileSystem }) }
}

/** Whether `method` is `mcpServer/elicitation/request` (checked through {@link APPROVAL_METHOD}). */
export function isCodexElicitationMethod(method: string): boolean {
  return APPROVAL_METHOD.exec(method)?.[2] === 'elicitation'
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function text(value: unknown, max = 1_000): string | undefined {
  if (typeof value !== 'string' || value === '') return undefined
  const chars = Array.from(value)
  return chars.length <= max ? value : `${chars.slice(0, max).join('')}…`
}

function safeHttpUrl(value: unknown): string | undefined {
  const raw = text(value, 500)
  if (raw === undefined) return undefined
  try {
    const parsed = new URL(raw)
    return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? raw : undefined
  } catch {
    return undefined
  }
}

interface EnumChoice {
  readonly value: string
  readonly label: string
}

/** Extract single-select string enum options from any of the three MCP 2025-11-25 enum schema variants. */
function extractEnumChoices(schema: Record<string, unknown>): readonly EnumChoice[] | undefined {
  if (schema['type'] !== 'string') return undefined
  const oneOf = schema['oneOf']
  if (Array.isArray(oneOf) && oneOf.length > 0 && oneOf.length <= MAX_ENUM_CHOICES) {
    const choices: EnumChoice[] = []
    for (const item of oneOf) {
      const rec = asRecord(item)
      const value = rec?.['const']
      const title = rec?.['title']
      if (typeof value !== 'string' || value === '') return undefined
      choices.push({ value, label: typeof title === 'string' && title !== '' ? title : value })
    }
    return choices
  }
  const values = schema['enum']
  if (Array.isArray(values) && values.length > 0 && values.length <= MAX_ENUM_CHOICES) {
    const names = Array.isArray(schema['enumNames']) ? schema['enumNames'] : undefined
    const choices: EnumChoice[] = []
    for (let i = 0; i < values.length; i += 1) {
      const value = values[i]
      if (typeof value !== 'string' || value === '') return undefined
      const rawName = names?.[i]
      choices.push({ value, label: typeof rawName === 'string' && rawName !== '' ? rawName : value })
    }
    return choices
  }
  return undefined
}

/** Valid schema `default` value for a single primitive field, or undefined when absent/invalid. */
function extractSchemaDefault(schema: Record<string, unknown>): unknown {
  if (!Object.prototype.hasOwnProperty.call(schema, 'default')) return undefined
  const def = schema['default']
  if (def === undefined || def === null) return undefined
  const choices = extractEnumChoices(schema)
  if (choices !== undefined) {
    return typeof def === 'string' && choices.some(c => c.value === def) ? def : undefined
  }
  switch (schema['type']) {
    case 'boolean': return typeof def === 'boolean' ? def : undefined
    case 'string': return typeof def === 'string' ? def : undefined
    case 'number': return typeof def === 'number' && Number.isFinite(def) ? def : undefined
    case 'integer': return typeof def === 'number' && Number.isInteger(def) ? def : undefined
    case 'array': return Array.isArray(def) && def.every(v => typeof v === 'string') ? def : undefined
    default: return undefined
  }
}

interface ElicitationPlan {
  readonly mode: 'form' | 'url' | 'unsupported'
  /** Safe URL for `mode: 'url'`. */
  readonly url?: string
  /** Content returned when `allow` auto-accepts; undefined means `allow` must fail closed as `decline`. */
  readonly autoAcceptContent: Record<string, unknown> | null | undefined
  /** Whether the single-choice `ask` bridge can offer an accepting choice. */
  readonly interactiveSupported: boolean
  /** Static `content` returned when `ask` picks the generic `accept` option. */
  readonly acceptContent: Record<string, unknown> | null
  /** For single-select enum forms: the property key and offered choices. */
  readonly choiceField?: string
  readonly choices?: readonly EnumChoice[]
}

function analyzeElicitation(params: Record<string, unknown>): ElicitationPlan {
  const rawMode = text(params['mode'], 40) ?? 'form'
  if (rawMode === 'url') {
    const url = safeHttpUrl(params['url'])
    return {
      mode: 'url',
      ...(url === undefined ? {} : { url }),
      // Automated `allow` cannot open an external authorization URL for the user.
      autoAcceptContent: undefined,
      interactiveSupported: true,
      acceptContent: null,
    }
  }
  if (rawMode !== 'form' && rawMode !== 'openai/form' && rawMode !== 'openaiForm') {
    return { mode: 'unsupported', autoAcceptContent: undefined, interactiveSupported: false, acceptContent: null }
  }
  const schema = asRecord(params['requestedSchema'])
  const properties = asRecord(schema?.['properties']) ?? {}
  const propKeys = Object.keys(properties)
  const required = Array.isArray(schema?.['required'])
    ? schema['required'].filter((key): key is string => typeof key === 'string' && key !== '')
    : []

  // Case 1: Empty confirmation form (e.g. Codex built-in MCP / Computer Use approval).
  if (propKeys.length === 0 && required.length === 0) {
    return { mode: 'form', autoAcceptContent: {}, interactiveSupported: true, acceptContent: {} }
  }

  // Case 2: Single-select enum field (e.g. DSH `cua-mcp` `{ decision: { type: 'string', enum: [...] } }`).
  const singleKey = required.length === 1 ? required[0] : (required.length === 0 && propKeys.length === 1 ? propKeys[0] : undefined)
  if (singleKey !== undefined) {
    const fieldSchema = asRecord(properties[singleKey])
    if (fieldSchema !== undefined) {
      const choices = extractEnumChoices(fieldSchema)
      if (choices !== undefined) {
        const def = extractSchemaDefault(fieldSchema)
        const autoAcceptContent = def !== undefined
          ? { [singleKey]: def }
          : required.length === 0 ? {} : undefined
        return {
          mode: 'form',
          autoAcceptContent,
          interactiveSupported: true,
          acceptContent: {},
          choiceField: singleKey,
          choices,
        }
      }
      if (fieldSchema['type'] === 'boolean') {
        const def = extractSchemaDefault(fieldSchema)
        const autoAcceptContent = typeof def === 'boolean'
          ? { [singleKey]: def }
          : required.length === 0 ? {} : undefined
        return {
          mode: 'form',
          autoAcceptContent,
          interactiveSupported: true,
          acceptContent: { [singleKey]: true },
        }
      }
    }
  }

  // Case 3: No required fields, or every required field carries a valid schema default.
  const defaults: Record<string, unknown> = {}
  let allRequiredSatisfied = true
  for (const key of required) {
    const fieldSchema = asRecord(properties[key])
    const def = fieldSchema === undefined ? undefined : extractSchemaDefault(fieldSchema)
    if (def === undefined) {
      allRequiredSatisfied = false
      break
    }
    defaults[key] = def
  }
  if (allRequiredSatisfied) {
    return { mode: 'form', autoAcceptContent: defaults, interactiveSupported: true, acceptContent: defaults }
  }

  // Case 4: Required free-text/number/multi-field form without defaults — cannot fill via single-choice bridge.
  return { mode: 'form', autoAcceptContent: undefined, interactiveSupported: false, acceptContent: null }
}

/** Offered decisions: `availableDecisions` filters `accept`; `decline` and `cancel` are always offered. */
function acceptOffered(params: Record<string, unknown>): boolean {
  const available = params['availableDecisions']
  return !Array.isArray(available) || available.includes('accept')
}

function toElicitationPermissionRequest(params: Record<string, unknown>, plan: ElicitationPlan): RequestPermissionRequest {
  const serverName = text(params['serverName'], 120)
  const meta = asRecord(params['_meta'])
  const toolTitle = text(meta?.['tool_title'], 200) ?? text(meta?.['tool_name'], 200)
  const message = text(params['message'], 1_000)
  const idPart = text(params['elicitationId'], 120) ?? text(params['turnId'], 120) ?? serverName ?? 'request'
  const title = plan.mode === 'url'
    ? (serverName === undefined ? 'Codex MCP server requests authorization' : `Codex MCP (${serverName}) requests authorization`)
    : (serverName === undefined ? 'Codex MCP server requests approval' : `Codex MCP (${serverName}) requests approval`)
  const details = [
    toolTitle === undefined ? undefined : `tool: ${toolTitle}`,
    message,
    plan.url === undefined ? undefined : `url: ${plan.url}`,
    plan.interactiveSupported ? undefined : 'This MCP form requires structured input not supported by single-choice approval.',
  ].filter((value): value is string => value !== undefined)

  const allowOptions: RequestPermissionRequest['options'] = !plan.interactiveSupported
    ? []
    : plan.choices !== undefined
      ? plan.choices.map((choice, index) => ({
          optionId: `choice:${index}`,
          name: text(choice.label, 200) ?? choice.value,
          kind: 'allow_once' as const,
        }))
      : [{ optionId: 'accept', name: plan.mode === 'url' ? 'Allow (authorization completed)' : 'Allow', kind: 'allow_once' as const }]

  return {
    sessionId: text(params['threadId'], 200) ?? 'codex',
    toolCall: {
      toolCallId: `codex-elicitation-${idPart}`,
      title,
      ...(serverName === undefined ? {} : { name: serverName }),
      kind: 'other',
      content: details.map(detail => ({ type: 'content', content: { type: 'text', text: detail } })),
    },
    options: [
      ...allowOptions,
      { optionId: 'decline', name: 'Reject this step (the turn continues)', kind: 'reject_once' as const },
      { optionId: 'cancel', name: 'Cancel the whole turn', kind: 'reject_once' as const },
    ],
  }
}

/** Translate one Codex approval or MCP elicitation request into an ACP-shaped permission request. */
export function toCodexPermissionRequest(method: string, params: Record<string, unknown>): RequestPermissionRequest {
  if (isCodexElicitationMethod(method)) {
    return toElicitationPermissionRequest(params, analyzeElicitation(params))
  }
  const kind = APPROVAL_METHOD.exec(method)?.[1] ?? 'permissions'
  const itemId = text(params['itemId'], 200) ?? 'item'
  const title = kind === 'commandExecution'
    ? 'Codex requests to run a command'
    : kind === 'fileChange' ? 'Codex requests to change files' : 'Codex requests additional permissions'
  const details = [
    kind === 'commandExecution' ? text(params['command']) : undefined,
    kind === 'commandExecution' && text(params['cwd']) !== undefined ? `cwd: ${text(params['cwd'])}` : undefined,
    kind === 'fileChange' && text(params['grantRoot']) !== undefined ? `grant root: ${text(params['grantRoot'])}` : undefined,
    text(params['reason']) === undefined ? undefined : `reason: ${text(params['reason'])}`,
  ].filter((value): value is string => value !== undefined)
  return {
    sessionId: text(params['threadId'], 200) ?? 'codex',
    toolCall: {
      toolCallId: `codex-${itemId}`,
      title,
      kind: kind === 'commandExecution' ? 'execute' : kind === 'fileChange' ? 'edit' : 'other',
      content: details.map(detail => ({ type: 'content', content: { type: 'text', text: detail } })),
    },
    options: [
      ...(acceptOffered(params) ? [{ optionId: 'accept', name: kind === 'permissions' ? 'Allow for this turn' : 'Allow', kind: 'allow_once' as const }] : []),
      { optionId: 'decline', name: 'Reject this step (the turn continues)', kind: 'reject_once' as const },
      // A permissions reply cannot cancel the turn (D92), so it is not offered there.
      ...(kind === 'permissions' ? [] : [{ optionId: 'cancel', name: 'Cancel the whole turn', kind: 'reject_once' as const }]),
    ],
  }
}

async function resolveCodexElicitation(
  policy: PermissionPolicy,
  params: Record<string, unknown>,
  signal: AbortSignal | undefined,
  resolver: PermissionRequestResolver | undefined,
): Promise<CodexElicitationResponse> {
  if (signal === undefined || signal.aborted) return { action: 'cancel', content: null, _meta: null }
  if (policy === 'reject') return { action: 'decline', content: null, _meta: null }
  const plan = analyzeElicitation(params)
  if (policy === 'allow') {
    return plan.autoAcceptContent !== undefined
      ? { action: 'accept', content: plan.autoAcceptContent, _meta: null }
      : { action: 'decline', content: null, _meta: null }
  }
  if (resolver === undefined) return { action: 'cancel', content: null, _meta: null }
  if (!plan.interactiveSupported) return { action: 'decline', content: null, _meta: null }

  const request = toElicitationPermissionRequest(params, plan)
  let response
  try {
    response = await resolver(request, signal)
  } catch {
    response = cancelledPermissionResponse()
  }
  const optionId: unknown = Reflect.get(response.outcome, 'optionId')
  const offered = typeof optionId === 'string' && request.options.some(option => option.optionId === optionId)
  if (!offered) return { action: 'cancel', content: null, _meta: null }
  if (optionId === 'decline') return { action: 'decline', content: null, _meta: null }
  if (optionId === 'accept') return { action: 'accept', content: plan.acceptContent, _meta: null }
  if (plan.choiceField !== undefined && plan.choices !== undefined && optionId.startsWith('choice:')) {
    const idx = Number(optionId.slice('choice:'.length))
    const chosen = Number.isInteger(idx) ? plan.choices[idx] : undefined
    if (chosen !== undefined) {
      return { action: 'accept', content: { [plan.choiceField]: chosen.value }, _meta: null }
    }
  }
  return { action: 'cancel', content: null, _meta: null }
}

/**
 * Decide one approval request and return the exact JSON-RPC `result` expected
 * by Codex app-server: `{ decision }` for command and file-change approvals,
 * `{ permissions, scope }` for `item/permissions/requestApproval` (D92), or
 * `{ action, content, _meta }` for `mcpServer/elicitation/request`.
 */
export async function resolveCodexApprovalResponse(
  policy: PermissionPolicy,
  method: string,
  params: Record<string, unknown>,
  signal: AbortSignal | undefined,
  resolver: PermissionRequestResolver | undefined,
): Promise<CodexServerRequestResponse> {
  if (isCodexElicitationMethod(method)) {
    return resolveCodexElicitation(policy, params, signal, resolver)
  }
  const decision = await resolveCodexApproval(policy, method, params, signal, resolver)
  if (isCodexPermissionsMethod(method)) {
    return { permissions: decision === 'accept' ? requestedGrant(params) : {}, scope: 'turn' }
  }
  return { decision }
}

/**
 * Decide one approval request (`item/<kind>/requestApproval` or elicitation decision).
 * @param policy - the backend's `permission` setting.
 * @param method - the Codex server-request method.
 * @param params - the request params.
 * @param signal - the in-flight turn's signal; absent means the request arrived outside a turn.
 * @param resolver - the host-user bridge for `ask`.
 */
export async function resolveCodexApproval(
  policy: PermissionPolicy,
  method: string,
  params: Record<string, unknown>,
  signal: AbortSignal | undefined,
  resolver: PermissionRequestResolver | undefined,
): Promise<CodexDecision> {
  if (isCodexElicitationMethod(method)) {
    return (await resolveCodexElicitation(policy, params, signal, resolver)).action
  }
  if (signal === undefined || signal.aborted) return 'cancel'
  if (policy === 'allow') return 'accept'
  if (policy === 'reject') return 'decline'
  if (resolver === undefined) return 'cancel'
  const request = toCodexPermissionRequest(method, params)
  let response
  try {
    response = await resolver(request, signal)
  } catch {
    response = cancelledPermissionResponse()
  }
  const optionId: unknown = Reflect.get(response.outcome, 'optionId')
  // Only an exact offered option is honored.
  const offered = request.options.some(option => option.optionId === optionId)
  return offered && (optionId === 'accept' || optionId === 'decline') ? optionId : 'cancel'
}
