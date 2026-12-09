/**
 * A minimal mock Codex `app-server`, run as a subprocess, for the D25 tests.
 * It speaks the agent side of Codex's private JSON-RPC protocol (newline-delimited
 * over stdio; no ACP SDK) and is scripted by environment variables, no model, no network.
 * Methods: `initialize`, `thread/start`, `thread/resume`, `turn/start`, `turn/steer`,
 * `turn/interrupt`, `model/list`. Notification order per turn: `turn/started`,
 * `item/started` (userMessage), [approval request], `item/agentMessage/delta`
 * (two chunks), `item/completed` (agentMessage, phase `final_answer`), `turn/completed`.
 *
 * - `MOCK_TEXT`          — the answer text (default `mock codex answer`), streamed as two deltas.
 * - `MOCK_REMEMBER`      — if `1`, the answer is `remember:<previous prompt of this thread>` (or `remember:none`).
 * - `MOCK_SESSION_STORE` — file persisting the thread table, so a second process can `thread/resume`.
 *                          Written only for threads started with `ephemeral:false`.
 * - `MOCK_LOAD_MISSING`  — if `1`, `thread/resume` always fails (unknown thread), for the fresh-session fallback.
 * - `MOCK_CODEX_DELAY_MS` — wait this long after `item/started` before answering (cut short by an interrupt).
 * - `MOCK_HANG`          — if `1`, never answer on its own; only `turn/interrupt` ends the turn.
 * - `MOCK_READY_FILE`    — touched when the turn is in flight (after `item/started`).
 * - `MOCK_CODEX_TURN_STATUS` — terminal status: `completed` (default) | `interrupted` | `failed` |
 *                          `contextWindowExceeded` | `usageLimitExceeded` (a failed turn carrying that `codexErrorInfo`).
 * - `MOCK_CODEX_ERROR_MESSAGE` — error message attached to a failed `turn/completed` (default `mock failure`).
 * - `MOCK_CODEX_COMMENTARY` — if `1`, first stream a `commentary`-phase message (not the final answer).
 * - `MOCK_CODEX_APPROVAL` — `command` | `file` | `permissions`: before the answer, send the matching
 *                          `item/<kind>/requestApproval` request and apply the decision. `accept` runs on;
 *                          `decline` runs on with the item declined; `cancel` ends the turn `interrupted`.
 *                          `permissions` follows Codex 0.170.0 (D92): the request carries the requested
 *                          profile (`permissions: { network: { enabled: true }, fileSystem: null }`), the
 *                          reply must be `{ permissions, scope }`, a reply without `permissions` is a
 *                          deserialization error that grants nothing, and the turn runs on either way.
 * - `MOCK_CODEX_APPROVAL_FILE` — every received approval decision is appended as `decision <value>`;
 *                          a permissions reply as `grant <permissions JSON> <scope>` or
 *                          `error failed to deserialize PermissionsRequestApprovalResponse: missing field \`permissions\``.
 * - `MOCK_CODEX_START_REPLY_DELAY_MS` — delay the `turn/start` reply this long (the turn itself starts at once).
 * - `MOCK_CODEX_STEER_UNSUPPORTED` — if `1`, `turn/steer` answers -32601 Method not found.
 * - `MOCK_STEER_FILE`    — every accepted `turn/steer` appends `steer <threadId> <text>`.
 * - `MOCK_CANCEL_FILE`   — every `turn/interrupt` appends `interrupt <threadId> <turnId>`.
 * - `MOCK_REQUEST_FILE`  — every `thread/*` and `turn/start` request appends its JSON params (one line).
 * - `MOCK_CRASH_ON_INITIALIZE` — exit(1) on `initialize`.
 * - `MOCK_CODEX_PROTOCOL_FILE` — append every incoming protocol message, including notifications.
 * - Readiness (D31): `MOCK_CODEX_SIGNED_OUT=1`, `MOCK_CODEX_CONFIG_MODEL`, JSON
 *   `MOCK_CODEX_MODEL_PAGES` keyed by cursor (first page at `''`), `MOCK_CODEX_MODEL_HANG=1`.
 * - `account/read` / `account/rateLimits/read` (D28): `MOCK_CODEX_PLAN` (default `prolite`),
 *   `MOCK_CODEX_PRIMARY_PERCENT` (12, 300-min window) / `MOCK_CODEX_SECONDARY_PERCENT` (83, 10080-min window),
 *   `MOCK_CODEX_RATE_LIMITS_FAIL=1` fails the rate-limit read; both reads are logged to `MOCK_REQUEST_FILE`.
 * - `MOCK_CODEX_EVENTS` — comma-separated list of structured Codex turn notifications to emit before the answer
 *   (`reasoning`, `command`, `file`, `plan`, `usage`, `compaction`, `diff`, `unmapped`, or `all`, D58 Step 5).
 *
 * @module dsh-acp-resume/tests/mock-codex-server
 */

import { randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

type Json = Record<string, unknown>
interface ThreadRecord { cwd: string; prompts: string[] }

const env = process.env
const STORE = env['MOCK_SESSION_STORE']
const log = (file: string | undefined, line: string): void => { if (file !== undefined) appendFileSync(file, `${line}\n`) }

const threads = new Map<string, ThreadRecord>()
const loadStore = (): void => {
  if (STORE === undefined || !existsSync(STORE)) return
  for (const [id, record] of Object.entries(JSON.parse(readFileSync(STORE, 'utf8')) as Record<string, ThreadRecord>)) threads.set(id, record)
}
/** Temp file + rename (D68): a sibling process reading the store never sees it truncated mid-write. */
const saveStore = (): void => {
  if (STORE === undefined) return
  const tmp = `${STORE}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify(Object.fromEntries(threads)))
  renameSync(tmp, STORE)
}

const send = (message: Json): void => { process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`) }
const reply = (id: unknown, result: unknown): void => send({ id, result })
const fail = (id: unknown, code: number, message: string): void => send({ id, error: { code, message } })
const notify = (method: string, params: Json): void => send({ method, params })

// Server → client requests (approvals) and their pending replies.
let serverRequestSeq = 0
const serverPending = new Map<string, (message: Json) => void>()
const askClient = (method: string, params: Json): Promise<Json> => new Promise((resolve) => {
  const id = `srv-${++serverRequestSeq}`
  serverPending.set(id, resolve)
  send({ id, method, params })
})

interface ActiveTurn { threadId: string; turnId: string; interrupted: boolean; wake: () => void }
let active: ActiveTurn | undefined
let itemSeq = 0

/** Wait `ms` (or forever when undefined), ended early by an interrupt. */
const interruptibleWait = (turn: ActiveTurn, ms: number | undefined): Promise<void> => new Promise((resolve) => {
  const timer = ms === undefined ? undefined : setTimeout(resolve, ms)
  turn.wake = () => { if (timer !== undefined) clearTimeout(timer); resolve() }
  if (turn.interrupted) turn.wake()
})

const userMessage = (turn: ActiveTurn, text: string): void => {
  const item = { type: 'userMessage', id: `item-${++itemSeq}`, content: [{ type: 'text', text, text_elements: [] }] }
  notify('item/started', { threadId: turn.threadId, turnId: turn.turnId, item })
  notify('item/completed', { threadId: turn.threadId, turnId: turn.turnId, item })
}

const finishTurn = (turn: ActiveTurn, status: string, errorInfo?: string): void => {
  const failed = status === 'failed' || errorInfo !== undefined
  notify('turn/completed', {
    threadId: turn.threadId,
    turn: {
      id: turn.turnId,
      status: failed ? 'failed' : status,
      ...(failed ? { error: { message: env['MOCK_CODEX_ERROR_MESSAGE'] ?? 'mock failure', codexErrorInfo: errorInfo ?? 'other' } } : {}),
    },
  })
  if (active === turn) active = undefined
}

const streamMessage = (turn: ActiveTurn, text: string, phase: string): void => {
  const itemId = `item-${++itemSeq}`
  notify('item/started', { threadId: turn.threadId, turnId: turn.turnId, item: { type: 'agentMessage', id: itemId, text: '', phase } })
  const mid = Math.ceil(text.length / 2)
  for (const delta of [text.slice(0, mid), text.slice(mid)]) {
    if (delta !== '') notify('item/agentMessage/delta', { threadId: turn.threadId, turnId: turn.turnId, itemId, delta })
  }
  notify('item/completed', { threadId: turn.threadId, turnId: turn.turnId, item: { type: 'agentMessage', id: itemId, text, phase } })
}

const APPROVAL_METHODS: Record<string, string> = {
  command: 'item/commandExecution/requestApproval',
  file: 'item/fileChange/requestApproval',
  permissions: 'item/permissions/requestApproval',
}

const ELICITATION_MODES = new Set(['elicitation', 'elicitation-enum', 'elicitation-url', 'elicitation-text'])

const runTurn = async (turn: ActiveTurn, prompt: string, record: ThreadRecord): Promise<void> => {
  notify('turn/started', { threadId: turn.threadId, turn: { id: turn.turnId, status: 'inProgress' } })
  userMessage(turn, prompt)
  if (env['MOCK_READY_FILE'] !== undefined) writeFileSync(env['MOCK_READY_FILE'], 'ready')
  const delay = env['MOCK_CODEX_DELAY_MS']
  if (env['MOCK_HANG'] === '1') await interruptibleWait(turn, undefined)
  else if (delay !== undefined) await interruptibleWait(turn, Number(delay))
  if (turn.interrupted) return finishTurn(turn, 'interrupted')

  const approval = env['MOCK_CODEX_APPROVAL']
  const approvalMethod = approval === undefined ? undefined : APPROVAL_METHODS[approval]
  if (approval === 'permissions') {
    // Codex 0.170.0 `PermissionsRequestApprovalParams` / `PermissionsRequestApprovalResponse` (D92, real wire capture).
    const answer = await askClient('item/permissions/requestApproval', {
      threadId: turn.threadId,
      turnId: turn.turnId,
      itemId: `exec-${++itemSeq}`,
      environmentId: 'local',
      startedAtMs: Date.now(),
      cwd: record.cwd,
      reason: 'mock needs network',
      permissions: { network: { enabled: true }, fileSystem: null },
    })
    const result = (answer['result'] ?? {}) as Json
    const permissions = result['permissions']
    const scope = result['scope']
    if (typeof permissions !== 'object' || permissions === null || Array.isArray(permissions)) {
      log(env['MOCK_CODEX_APPROVAL_FILE'], 'error failed to deserialize PermissionsRequestApprovalResponse: missing field `permissions`')
    } else if (scope !== 'turn' && scope !== 'session') {
      log(env['MOCK_CODEX_APPROVAL_FILE'], 'error failed to deserialize PermissionsRequestApprovalResponse: missing field `scope`')
    } else {
      log(env['MOCK_CODEX_APPROVAL_FILE'], `grant ${JSON.stringify(permissions)} ${scope}`)
    }
  } else if (approvalMethod !== undefined) {
    const itemId = `item-${++itemSeq}`
    const answer = await askClient(approvalMethod, {
      threadId: turn.threadId,
      turnId: turn.turnId,
      itemId,
      availableDecisions: ['accept', 'acceptWithExecpolicyAmendment', 'cancel'],
      ...(approval === 'command' ? { command: 'echo mock' } : {}),
    })
    const result = (answer['result'] ?? {}) as Json
    const decision = typeof result['decision'] === 'string' ? result['decision'] : 'none'
    log(env['MOCK_CODEX_APPROVAL_FILE'], `decision ${decision}`)
    if (decision === 'cancel' || decision === 'none') return finishTurn(turn, 'interrupted')
  } else if (approval !== undefined && ELICITATION_MODES.has(approval)) {
    const params: Json = approval === 'elicitation'
      ? {
          threadId: turn.threadId,
          turnId: turn.turnId,
          serverName: 'computer-use',
          mode: 'form',
          message: 'Allow computer-use to control Notes?',
          requestedSchema: { type: 'object', properties: {} },
          _meta: { codex_approval_kind: 'mcp_tool_call', tool_title: 'Control Notes' },
        }
      : approval === 'elicitation-enum'
        ? {
            threadId: turn.threadId,
            turnId: turn.turnId,
            serverName: 'dsh_cua',
            mode: 'form',
            message: 'Allow computer use to control Notes?',
            requestedSchema: {
              type: 'object',
              properties: { decision: { type: 'string', title: 'Decision', enum: ['Allow for this session', 'Deny', 'Always allow'] } },
              required: ['decision'],
            },
            _meta: null,
          }
        : approval === 'elicitation-url'
          ? {
              threadId: turn.threadId,
              turnId: turn.turnId,
              serverName: 'oauth-mcp',
              mode: 'url',
              message: 'Complete sign-in in your browser.',
              url: 'https://example.com/oauth/consent',
              elicitationId: 'elicit-url-1',
              _meta: null,
            }
          : {
              threadId: turn.threadId,
              turnId: turn.turnId,
              serverName: 'custom-mcp',
              mode: 'form',
              message: 'Enter your API token',
              requestedSchema: {
                type: 'object',
                properties: { apiKey: { type: 'string', title: 'API Key' } },
                required: ['apiKey'],
              },
              _meta: null,
            }
    const answer = await askClient('mcpServer/elicitation/request', params)
    if (answer['error'] !== undefined) {
      log(env['MOCK_CODEX_APPROVAL_FILE'], `error ${JSON.stringify(answer['error'])}`)
      return finishTurn(turn, 'interrupted')
    }
    const result = (answer['result'] ?? {}) as Json
    log(env['MOCK_CODEX_APPROVAL_FILE'], `elicitation ${JSON.stringify(result)}`)
    const action = typeof result['action'] === 'string' ? result['action'] : 'none'
    if (action === 'cancel' || action === 'none') return finishTurn(turn, 'interrupted')
  }
  if (turn.interrupted) return finishTurn(turn, 'interrupted')

  const events = new Set((env['MOCK_CODEX_EVENTS'] ?? '').split(',').map(s => s.trim()).filter(Boolean))
  const want = (name: string): boolean => events.has('all') || events.has(name)
  if (want('unmapped')) {
    notify('account/rateLimits/updated', { threadId: turn.threadId, turnId: turn.turnId, rateLimits: { limitId: 'codex' } })
    notify('mcpServer/startupStatus/updated', { threadId: turn.threadId, turnId: turn.turnId, name: 'docs', status: 'ready' })
  }
  if (want('reasoning')) {
    const id = `item-${++itemSeq}`
    notify('item/reasoning/summaryPartAdded', { threadId: turn.threadId, turnId: turn.turnId, itemId: id, summaryIndex: 0 })
    notify('item/reasoning/summaryTextDelta', { threadId: turn.threadId, turnId: turn.turnId, itemId: id, summaryIndex: 0, delta: 'Inspecting ' })
    notify('item/reasoning/summaryPartAdded', { threadId: turn.threadId, turnId: turn.turnId, itemId: id, summaryIndex: 1 })
    notify('item/reasoning/textDelta', { threadId: turn.threadId, turnId: turn.turnId, itemId: id, contentIndex: 0, delta: 'files.' })
  }
  if (want('plan')) {
    notify('turn/plan/updated', {
      threadId: turn.threadId,
      turnId: turn.turnId,
      explanation: 'Two steps',
      plan: [
        { step: 'Edit hello.txt', status: 'completed' },
        { step: 'Run echo', status: 'inProgress' },
      ],
    })
  }
  if (want('command')) {
    const id = `cmd-${++itemSeq}`
    const base = { type: 'commandExecution', id, command: 'echo probe-ok', cwd: '/work', commandActions: [] }
    notify('item/started', { threadId: turn.threadId, turnId: turn.turnId, item: { ...base, status: 'inProgress', aggregatedOutput: null, exitCode: null, durationMs: null } })
    notify('item/commandExecution/outputDelta', { threadId: turn.threadId, turnId: turn.turnId, itemId: id, delta: 'probe-' })
    notify('item/commandExecution/outputDelta', { threadId: turn.threadId, turnId: turn.turnId, itemId: id, delta: 'ok\n' })
    notify('item/completed', { threadId: turn.threadId, turnId: turn.turnId, item: { ...base, status: 'completed', aggregatedOutput: 'probe-ok\n', exitCode: 0, durationMs: 12 } })
  }
  if (want('file')) {
    const id = `fc-${++itemSeq}`
    const changes = [
      { path: '/work/added.txt', kind: { type: 'add' }, diff: 'hello world\n' },
      { path: '/work/hello.txt', kind: { type: 'update', move_path: null }, diff: '@@ -1,3 +1,4 @@\n alpha\n-beta\n+BETA_EDITED\n gamma\n+delta\n' },
    ]
    notify('item/started', { threadId: turn.threadId, turnId: turn.turnId, item: { type: 'fileChange', id, changes: [], status: 'inProgress' } })
    notify('item/fileChange/patchUpdated', { threadId: turn.threadId, turnId: turn.turnId, itemId: id, changes })
    notify('item/fileChange/outputDelta', { threadId: turn.threadId, turnId: turn.turnId, itemId: id, delta: 'Updated 2 files\n' })
    notify('item/completed', { threadId: turn.threadId, turnId: turn.turnId, item: { type: 'fileChange', id, changes, status: 'completed' } })
  }
  if (want('usage')) {
    notify('thread/tokenUsage/updated', {
      threadId: turn.threadId,
      turnId: turn.turnId,
      tokenUsage: {
        total: { totalTokens: 97543, inputTokens: 97340, cachedInputTokens: 80896, cacheWriteInputTokens: 0, outputTokens: 203, reasoningOutputTokens: 0 },
        last: { totalTokens: 24529, inputTokens: 24524, cachedInputTokens: 24320, cacheWriteInputTokens: 0, outputTokens: 5, reasoningOutputTokens: 0 },
        modelContextWindow: 828400,
      },
    })
  }
  if (want('compaction')) {
    const id = `cc-${++itemSeq}`
    notify('item/started', { threadId: turn.threadId, turnId: turn.turnId, item: { type: 'contextCompaction', id } })
    notify('item/completed', { threadId: turn.threadId, turnId: turn.turnId, item: { type: 'contextCompaction', id } })
    notify('thread/compacted', { threadId: turn.threadId, turnId: turn.turnId })
  }
  if (events.has('mcp-error')) {
    const id = `mcp-${++itemSeq}`
    const marker = `MCP_ERR_MARKER_${'e'.repeat(1500)}`
    notify('item/started', { threadId: turn.threadId, turnId: turn.turnId, item: { type: 'mcpToolCall', id, server: 'docs', tool: 'lookup', arguments: {}, status: 'inProgress' } })
    notify('item/completed', { threadId: turn.threadId, turnId: turn.turnId, item: { type: 'mcpToolCall', id, server: 'docs', tool: 'lookup', arguments: {}, status: 'failed', result: null, error: { message: marker, code: 500 } } })
  }
  if (want('diff')) {
    const turnDiff = 'diff --git a/hello.txt b/hello.txt\n--- a/hello.txt\n+++ b/hello.txt\n@@ -1,3 +1,4 @@\n alpha\n-beta\n+BETA_EDITED\n gamma\n+delta\n'
    notify('turn/diff/updated', { threadId: turn.threadId, turnId: turn.turnId, diff: turnDiff })
    notify('turn/diff/updated', { threadId: turn.threadId, turnId: turn.turnId, diff: turnDiff })
  }

  const previous = record.prompts.at(-2)
  const text = env['MOCK_REMEMBER'] === '1' ? `remember:${previous ?? 'none'}` : (env['MOCK_TEXT'] ?? 'mock codex answer')
  if (env['MOCK_CODEX_COMMENTARY'] === '1') streamMessage(turn, 'thinking about it', 'commentary')
  streamMessage(turn, text, 'final_answer')
  const status = env['MOCK_CODEX_TURN_STATUS'] ?? 'completed'
  if (status === 'contextWindowExceeded' || status === 'usageLimitExceeded') finishTurn(turn, 'failed', status)
  else finishTurn(turn, status)
}

const inputText = (params: Json): string => {
  const input = Array.isArray(params['input']) ? params['input'] as Json[] : []
  return input.map(part => (typeof part['text'] === 'string' ? part['text'] : '')).join('\n')
}

const handle = (id: unknown, method: string, params: Json): void => {
  switch (method) {
    case 'initialize':
      if (env['MOCK_CRASH_ON_INITIALIZE'] === '1') process.exit(1)
      if (env['MOCK_CODEX_INITIALIZE_ERROR'] !== undefined) {
        process.stderr.write(`${env['MOCK_CODEX_INITIALIZE_ERROR']}\n`)
        return fail(id, -32603, env['MOCK_CODEX_INITIALIZE_ERROR'])
      }
      return reply(id, { userAgent: 'mock-codex/0.0.0' })
    case 'account/read':
      log(env['MOCK_REQUEST_FILE'], `account/read ${JSON.stringify(params)}`)
      if (env['MOCK_CODEX_ACCOUNT_REPLY'] !== undefined) return reply(id, JSON.parse(env['MOCK_CODEX_ACCOUNT_REPLY']))
      if (env['MOCK_CODEX_SIGNED_OUT'] === '1') return reply(id, { account: null, requiresOpenaiAuth: true })
      return reply(id, { account: { type: 'chatgpt', email: null, planType: env['MOCK_CODEX_PLAN'] ?? 'prolite', workspaceName: null }, userId: null, requiresOpenaiAuth: true })
    case 'config/read':
      if (env['MOCK_CODEX_CONFIG_ERROR'] !== undefined) {
        process.stderr.write(`${env['MOCK_CODEX_CONFIG_ERROR']}\n`)
        return fail(id, -32603, env['MOCK_CODEX_CONFIG_ERROR'])
      }
      return reply(id, { config: { model: env['MOCK_CODEX_CONFIG_MODEL'] ?? null, model_reasoning_effort: env['MOCK_CODEX_CONFIG_EFFORT'] ?? null }, origins: {} })
    case 'account/rateLimits/read':
      log(env['MOCK_REQUEST_FILE'], `account/rateLimits/read ${JSON.stringify(params)}`)
      if (env['MOCK_CODEX_RATE_LIMITS_FAIL'] === '1') return fail(id, -32603, 'usage backend unavailable')
      return reply(id, {
        ordinaryUsageAllowed: true,
        rateLimits: {
          limitId: 'codex', limitName: null, normalModelSlug: null,
          primary: { usedPercent: Number(env['MOCK_CODEX_PRIMARY_PERCENT'] ?? '12'), windowDurationMins: 300, resetsAt: 1_800_000_300 },
          secondary: { usedPercent: Number(env['MOCK_CODEX_SECONDARY_PERCENT'] ?? '83'), windowDurationMins: 10080, resetsAt: 1_800_600_000 },
          credits: null, individualLimit: null, spendControlReached: null, planType: 'prolite', rateLimitReachedType: null,
        },
        rateLimitsByLimitId: null, rateLimitResetCredits: null, accountId: null, rateLimitUpsell: null,
      })
    case 'model/list': {
      if (env['MOCK_CODEX_MODEL_HANG'] === '1') return
      const pages = env['MOCK_CODEX_MODEL_PAGES']
      if (pages !== undefined) {
        const page = (JSON.parse(pages) as Record<string, unknown>)[String(params['cursor'] ?? '')]
        return page === undefined ? fail(id, -32602, 'Unknown mock cursor') : reply(id, page)
      }
      const data = [{ id: 'mock-model', model: 'mock-model', hidden: false, isDefault: true }]
      if (params['includeHidden'] === true) data.push({ id: 'mock-model-hidden', model: 'mock-model-hidden', hidden: true, isDefault: false })
      const delay = Number(env['MOCK_CODEX_MODEL_DELAY_MS'])
      if (delay > 0) {
        setTimeout(() => reply(id, { data, nextCursor: null }), delay)
        return
      }
      return reply(id, { data, nextCursor: null })
    }
    case 'thread/start': {
      log(env['MOCK_REQUEST_FILE'], `thread/start ${JSON.stringify(params)}`)
      const threadId = `thr-${randomUUID()}`
      const persist = params['ephemeral'] === false
      if (persist) loadStore()
      threads.set(threadId, { cwd: String(params['cwd'] ?? ''), prompts: [] })
      if (persist) saveStore()
      return reply(id, { thread: { id: threadId, path: persist ? `/mock/threads/${threadId}.jsonl` : null } })
    }
    case 'thread/resume': {
      log(env['MOCK_REQUEST_FILE'], `thread/resume ${JSON.stringify(params)}`)
      loadStore()
      const threadId = String(params['threadId'] ?? '')
      if (env['MOCK_LOAD_MISSING'] === '1' || !threads.has(threadId)) return fail(id, -32600, `no rollout found for thread id ${threadId}`)
      return reply(id, { thread: { id: threadId, turns: threads.get(threadId)?.prompts.map((_, index) => ({ id: `old-${index}` })) ?? [] } })
    }
    case 'turn/start': {
      log(env['MOCK_REQUEST_FILE'], `turn/start ${JSON.stringify(params)}`)
      const threadId = String(params['threadId'] ?? '')
      const record = threads.get(threadId)
      if (record === undefined) return fail(id, -32600, `thread not found: ${threadId}`)
      if (active !== undefined) return fail(id, -32600, 'a turn is already in progress')
      const prompt = inputText(params)
      record.prompts.push(prompt)
      saveStore()
      const turn: ActiveTurn = { threadId, turnId: `turn-${randomUUID()}`, interrupted: false, wake: () => {} }
      active = turn
      const replyDelay = env['MOCK_CODEX_START_REPLY_DELAY_MS']
      const startReply = (): void => { reply(id, { turn: { id: turn.turnId, status: 'inProgress' } }) }
      if (replyDelay === undefined) startReply()
      else setTimeout(startReply, Number(replyDelay))
      void runTurn(turn, prompt, record)
      return
    }
    case 'turn/steer': {
      if (env['MOCK_CODEX_STEER_UNSUPPORTED'] === '1') return fail(id, -32601, 'Method not found')
      if (active === undefined || params['expectedTurnId'] !== active.turnId) return fail(id, -32600, 'expectedTurnId does not match the active turn')
      const text = inputText(params)
      log(env['MOCK_STEER_FILE'], `steer ${active.threadId} ${text}`)
      userMessage(active, text)
      return reply(id, { turnId: active.turnId })
    }
    case 'turn/interrupt': {
      log(env['MOCK_CANCEL_FILE'], `interrupt ${String(params['threadId'])} ${String(params['turnId'])}`)
      reply(id, {})
      if (active !== undefined && active.turnId === params['turnId']) {
        active.interrupted = true
        active.wake()
      }
      return
    }
    default:
      return fail(id, -32601, 'Method not found')
  }
}

const lines = createInterface({ input: process.stdin })
lines.on('line', (line) => {
  let message: Json
  try { message = JSON.parse(line) as Json } catch { return }
  log(env['MOCK_CODEX_PROTOCOL_FILE'], line)
  const method = message['method']
  const id = message['id']
  if (typeof method === 'string') {
    if (id !== undefined && id !== null) handle(id, method, (message['params'] ?? {}) as Json)
    return
  }
  // A reply to one of our server requests.
  if (typeof id === 'string') {
    const resolve = serverPending.get(id)
    serverPending.delete(id)
    resolve?.(message)
  }
})
lines.on('close', () => { process.exit(0) })
