/**
 * A minimal mock ACP AGENT, run as a subprocess, for the keyless
 * `dsh-subagent-acp` tests. It speaks the agent side of ACP over stdio and is
 * fully scripted by environment variables — no model, no network:
 *
 * - `MOCK_TEXT`        — the assistant text it streams as one `agent_message_chunk`.
 * - `MOCK_ECHO_ENV`    — if set to a variable NAME, stream that variable's value
 *                        (or `<NAME unset>`) instead of MOCK_TEXT — asserts what
 *                        environment actually reached the child process.
 * - `MOCK_STOP`        — the ACP `StopReason` it returns from `prompt`
 *                        (`end_turn` default, or `max_tokens`/`refusal`/…).
 * - `MOCK_HANG`        — if `1`, `prompt` never resolves on its own (it waits for
 *                        a `session/cancel`), to exercise the client's cancel path.
 * - `MOCK_IGNORE_CANCEL` — if `1` (with MOCK_HANG), the agent receives
 *                        `session/cancel` but NEVER resolves the pending prompt
 *                        and never exits — a non-cooperative child. The backend's
 *                        `result` must still settle `aborted` on its own and
 *                        `dispose()` must still kill the process.
 * - `MOCK_PERMISSION`  — if `1`, the agent calls `session/request_permission`
 *                        before answering, to exercise the client's auto-answer.
 * - `MOCK_PERMISSION_READY_FILE` — if set, the agent touches this path immediately
 *                        before its permission request, so a test can cancel while
 *                        the user question is still pending.
 * - `MOCK_PERMISSION_DECISION_FILE` — if set, the agent appends `selected <id>`
 *                        or `cancelled` after receiving the client response.
 * - `MOCK_CRASH_ON_INITIALIZE` — exit while the unpublished initialize
 *                        operation is active.
 * - `MOCK_CRASH_AFTER_CHUNK` — exit after streaming the assistant chunk, so
 *                        the parent preserves partial output with process facts.
 * - `MOCK_ECHO_CWD`    — if `1`, ignore MOCK_TEXT and stream two lines instead:
 *                        the agent PROCESS's `process.cwd()` and the `cwd` the
 *                        client announced in `session/new` — so a test can assert
 *                        where the child actually ran and what workspace it was
 *                        told it has.
 * - `MOCK_READY_FILE`  — if set, the path the agent touches once its `prompt`
 *                        handler is in flight (it has streamed its chunk). A test
 *                        polls for this file to cancel on a CONDITION rather than
 *                        an arbitrary timeout (subprocess cold-start is variable).
 * - `MOCK_PROMPT_HOLD` — if set, prompt waits while this file exists; removing
 *                        it releases the response without a timing assumption
 *                        (directory watch plus a 20 ms re-check, since a watch
 *                        alone can miss an early event on macOS).
 * - `MOCK_AUTH_REQUIRED` — return ACP AuthRequired from `session/new`.
 * - `MOCK_MISSING_SESSION_ID` — if `1`, return a malformed empty `session/new`
 *                        response to exercise startup rollback.
 * - `MOCK_LOAD_MISSING` — if `1`, `session/load` ALWAYS fails (unknown-session
 *                        error), exercising the pool's fresh-session fallback.
 * - `MOCK_REMEMBER`   — if `1`, the answer to each prompt echoes the PREVIOUS
 *                        prompt text of that session as `remember:<text>` (or
 *                        `remember:none`), so a test can assert that context
 *                        survived a same-process follow-up or a load reconnect.
 *                        The mock keeps an in-memory session table: `new` registers
 *                        {cwd, prompts[]}, `load` reactivates a registered id,
 *                        and `prompt` appends the prompt text per session.
 * - `MOCK_CLIENT_INFO_FILE` — if set, the path `initialize` writes the received
 *                        `clientInfo` to (JSON, `null` when absent), so a test can
 *                        assert what client identity the handshake announced.
 * - `MOCK_REQUIRE_CLIENT_INFO` — if `1`, `initialize` refuses the handshake with
 *                        `-32602` unless `clientInfo.name` is a non-blank string
 *                        AND `clientInfo.version` is a string, reproducing the
 *                        strictness of `@bytedance/doubao-cli` 2.39.2.
 * - `MOCK_NO_LOAD_CAPABILITY` — if `1`, `initialize` omits
 *                        `agentCapabilities.loadSession` (default advertises
 *                        `true`), so the client's load gate must refuse.
 * - `MOCK_HANG_PROMPTS` — comma list of 1-based prompt ordinals (per process)
 *                        that hang until `session/cancel`, like MOCK_HANG; the
 *                        other prompts answer normally.
 * - `MOCK_CRASH_PROMPTS` — comma list of 1-based prompt ordinals (per process)
 *                        on which the agent exits (code 1) before answering.
 * - `MOCK_PERMISSION_PROMPTS` — comma list of 1-based prompt ordinals that ask
 *                        for permission (as MOCK_PERMISSION, only on those turns).
 * - `MOCK_CANCEL_FILE` — if set, every received `session/cancel` appends one
 *                        line (`cancel <sessionId>`) to this file.
 * - `MOCK_SET_MODEL_FILE` — every received `session/set_model` appends one line
 *                        (`set_model <sessionId> <modelId>`) to this file; with
 *                        `MOCK_SET_MODEL_FAIL=1` it then rejects.
 * - `MOCK_NO_SET_MODEL` — if `1`, `session/set_model` is not registered (the SDK
 *                        answers -32601 Method not found), as kiro v3.
 * - `MOCK_SET_CONFIG_FILE` — every received `session/set_config_option` appends
 *                        one line (`set_config_option <sessionId> <configId> <value>`);
 *                        with `MOCK_SET_CONFIG_FAIL=1` it then rejects.
 * - `MOCK_EFFORT_OPTION_ID` — backend option name, defaults to effortLevel (Kiro); agy uses thought_level.
 * - `MOCK_EFFORT_LAG`  — `N`: an `effortLevel` set replies with `configOptions` (as kiro v3)
 *                        whose `effortLevel` stays `medium` for the first N sets of this
 *                        process, then shows the requested value.
 * - `MOCK_EFFORT_ABSENT` — if `1`, an `effortLevel` set replies with `configOptions` that
 *                        list no `effortLevel` (a model without effort, e.g. kiro `auto`).
 * - `MOCK_STEER_FILE` — every received `_session/steer` appends one line
 *                        (`steer <sessionId> <message>`) to this file and replies
 *                        `{queued:true, messageId:'steer-test'}`.
 * - `MOCK_NO_STEER`    — if `1`, `_session/steer` is not registered (the SDK
 *                        answers -32601 Method not found), for the degrade path.
 * - `MOCK_FLAT_SESSION_UPDATE` / `MOCK_UPDATE_CONTENT_ARRAY` / `MOCK_SPLIT_UPDATE_WRITES` — emit flat, array-content, or split-write session/update variants.
 * - `MOCK_ECHO_PROMPT` — if `1`, the answer is `echo:<this prompt's text>` (needs the session table, as MOCK_REMEMBER).
 * - `MOCK_ECHO_ARGV`   — if `1`, the answer is the JSON of `process.argv.slice(2)`
 *                        (the args the agent process was spawned with).
 * - `MOCK_STORE_HOLD` — while this file exists, every MOCK_SESSION_STORE write is
 *                        held after its file is opened and before it is written
 *                        (touching `<hold>.held` once held), as a writer descheduled
 *                        mid-write under load. With the atomic write below the hold
 *                        sits on the private temp file, so the store itself is never
 *                        seen truncated (D68).
 * - `MOCK_LOAD_READY` / `MOCK_LOAD_GO` — `session/load` touches READY, then
 *                        blocks until GO exists (a deterministic reconnect window).
 * - `MOCK_LOAD_REPLAY` — if `1`, `session/load` first streams the session's
 *                        history back as `agent_message_chunk` updates
 *                        (`replay:<prompt>`), as kiro does, then responds.
 * - `MOCK_CRASH_ON_INITIALIZE_FILE` / `MOCK_LOAD_MISSING_FILE` /
 *   `MOCK_CRASH_ON_LOAD_FILE` / `MOCK_CRASH_ON_PROMPT_FILE` — runtime switches:
 *                        the behavior applies while the named file exists, so one pool's processes can
 *                        differ between start and reconnect. CRASH_ON_LOAD exits
 *                        (code 13) inside `session/load`.
 * - `MOCK_LOAD_ERROR_FILE` — runtime switch: while the named file exists,
 *                        `session/load` rejects with the file's text as the error
 *                        message (a load refusal that does not name a missing session).
 * - `MOCK_FLUSH_ON_EOF` — if set, on stdin EOF the agent takes an async beat
 *                         (MOCK_FLUSH_DELAY_MS, default 150) simulating the real
 *                         acp-agent's EOF-driven quiesce+flush, then touches this
 *                         path and exits ON ITS OWN — no signal. Stands in for a
 *                         child whose durable flush completes only if dispose
 *                         gives EOF a real window before escalating to SIGTERM.
 * - `MOCK_IGNORE_EOF`   — if `1`, keep the event loop alive past stdin EOF (a bare
 *                         timer) but install a SIGTERM handler that exits (and, if
 *                         MOCK_SIGTERM_FILE is set, touches it as an observable
 *                         proof the SIGTERM rung fired). The child ignores the
 *                         graceful EOF window yet dies cooperatively on SIGTERM —
 *                         exercising dispose's middle tier (exit during the SIGTERM
 *                         grace, before the SIGKILL escalation). Touches
 *                         MOCK_READY_FILE once armed.
 *
 * It is not a test spec: the specs launch this protocol-only fixture through
 * the mode-aware example resolver (tsx in source mode, Node type stripping in
 * built mode). It imports no harness code or workspace paths.
 *
 * @module @deepseek-ai/dsh-subagent-acp/tests/mock-acp-server
 */

import { randomUUID } from 'node:crypto'
import { appendFileSync, closeSync, existsSync, openSync, readFileSync, renameSync, watch, writeFileSync, writeSync } from 'node:fs'
import { dirname } from 'node:path'
import { Readable, Writable } from 'node:stream'
import {
  agent as createAcpAgentApp,
  methods,
  ndJsonStream,
  PROTOCOL_VERSION,
  RequestError,
  type AgentContext,
  type CancelNotification,
  type AuthenticateRequest,
  type InitializeRequest,
  type InitializeResponse,
  type LoadSessionRequest,
  type LoadSessionResponse,
  type NewSessionRequest,
  type NewSessionResponse,
  type PromptRequest,
  type PromptResponse,
  type RequestPermissionResponse,
  type StopReason,
  type ToolKind,
} from '@agentclientprotocol/sdk'

// When MOCK_ECHO_ENV names a variable, stream that variable's value in place
// of MOCK_TEXT — lets a test assert exactly what env reached this process.
const echoEnvName = process.env.MOCK_ECHO_ENV
const TEXT = echoEnvName !== undefined
  ? process.env[echoEnvName] ?? `<${echoEnvName} unset>`
  : process.env.MOCK_TEXT ?? 'mock child answer'
const ECHO_CWD = process.env.MOCK_ECHO_CWD === '1'
const ECHO_ARGV = process.env.MOCK_ECHO_ARGV === '1'
const DELETE_FILE = process.env.MOCK_DELETE_FILE
const STEER_FILE = process.env.MOCK_STEER_FILE
const NO_STEER = process.env.MOCK_NO_STEER === '1'
const STEER_MODE = process.env.MOCK_STEER_MODE
const STEER_ERROR = process.env.MOCK_STEER_ERROR
const STEER_CRASH_AT = process.env.MOCK_STEER_CRASH_AT === undefined ? undefined : Number(process.env.MOCK_STEER_CRASH_AT)
const FINAL_TEXT = process.env.MOCK_FINAL_TEXT
const STOP = (process.env.MOCK_STOP ?? 'end_turn') as StopReason
const HANG = process.env.MOCK_HANG === '1'
const WANT_PERMISSION = process.env.MOCK_PERMISSION === '1'
const IGNORE_PERMISSION_DECISION = process.env.MOCK_PERMISSION_IGNORE_DECISION === '1'
const PERMISSION_READY_FILE = process.env.MOCK_PERMISSION_READY_FILE
const PERMISSION_DECISION_FILE = process.env.MOCK_PERMISSION_DECISION_FILE
const NO_ALLOW = process.env.MOCK_NO_ALLOW === '1'
const THOUGHT = process.env.MOCK_THOUGHT === '1'
const FLAT_SESSION_UPDATE = process.env.MOCK_FLAT_SESSION_UPDATE === '1'
const UPDATE_CONTENT_ARRAY = process.env.MOCK_UPDATE_CONTENT_ARRAY === '1'
const SPLIT_UPDATE_WRITES = process.env.MOCK_SPLIT_UPDATE_WRITES === '1'
const CRASH_ON_INITIALIZE = process.env.MOCK_CRASH_ON_INITIALIZE === '1'
const NO_LOAD_CAPABILITY = process.env.MOCK_NO_LOAD_CAPABILITY === '1'
const CANCEL_FILE = process.env.MOCK_CANCEL_FILE
const LOAD_REPLAY = process.env.MOCK_LOAD_REPLAY === '1'
const LOAD_GATE = process.env.MOCK_LOAD_READY !== undefined && process.env.MOCK_LOAD_GO !== undefined
  ? { ready: process.env.MOCK_LOAD_READY, go: process.env.MOCK_LOAD_GO }
  : undefined

/** 1-based prompt ordinals listed in a comma-separated env var. */
function ordinals(name: string): ReadonlySet<number> {
  const raw = process.env[name]
  if (raw === undefined || raw.trim() === '') return new Set()
  return new Set(raw.split(',').map(part => Number(part.trim())))
}
const HANG_PROMPTS = ordinals('MOCK_HANG_PROMPTS')
const CRASH_PROMPTS = ordinals('MOCK_CRASH_PROMPTS')
const PERMISSION_PROMPTS = ordinals('MOCK_PERMISSION_PROMPTS')

/** A runtime switch: on while the file named by `env[name]` exists. */
function switchOn(name: string): boolean {
  const path = process.env[name]
  return path !== undefined && existsSync(path)
}
const CRASH_ON_CANCEL = process.env.MOCK_CRASH_ON_CANCEL === '1'
const CRASH_ON_PROMPT = process.env.MOCK_CRASH_ON_PROMPT === '1'
const CRASH_AFTER_CHUNK = process.env.MOCK_CRASH_AFTER_CHUNK === '1'
const IGNORE_CANCEL = process.env.MOCK_IGNORE_CANCEL === '1'
const TOOL_KIND = process.env.MOCK_TOOL_KIND as ToolKind | undefined
const READY_FILE = process.env.MOCK_READY_FILE
const FLUSH_ON_EOF = process.env.MOCK_FLUSH_ON_EOF
// When MOCK_NEWSESSION_READY/GO are set, newSession touches READY then blocks
// until GO appears — letting a test cancel mid-newSession deterministically.
const NEWSESSION_GATE = process.env.MOCK_NEWSESSION_READY !== undefined && process.env.MOCK_NEWSESSION_GO !== undefined
  ? { ready: process.env.MOCK_NEWSESSION_READY, go: process.env.MOCK_NEWSESSION_GO }
  : undefined

/**
 * Write the session store atomically (D68): the data goes to a private temp
 * file, then one rename replaces the store. Several mock processes of one pool
 * share a store, and a process reads it once at startup (`loadTable`); a plain
 * `writeFileSync` truncates the store before writing it, so a sibling starting
 * at that moment read an empty file, failed `JSON.parse`, and exited before
 * `initialize` — under parallel load, a role of a workflow failed at random.
 * Concurrent writers can still overwrite each other's sessions (last rename
 * wins; LESSONS §4.3); a reader never sees a torn file.
 */
function writeStore(path: string, data: string): void {
  const tmp = `${path}.${process.pid}.tmp`
  const fd = openSync(tmp, 'w')
  try {
    const hold = process.env.MOCK_STORE_HOLD
    if (hold !== undefined && existsSync(hold)) {
      writeFileSync(`${hold}.held`, 'held')
      const pause = new Int32Array(new SharedArrayBuffer(4))
      while (existsSync(hold)) Atomics.wait(pause, 0, 0, 20)
    }
    writeSync(fd, data)
  } finally {
    closeSync(fd)
  }
  renameSync(tmp, path)
}

function makeAgent() {
  // Pending cancel resolver for the HANG path: a `session/cancel` resolves the
  // prompt with `cancelled`.
  let resolveCancel: ((reason: StopReason) => void) | undefined
  // Active prompt state for MOCK_STEER_MODE=prompt-handoff (simulates agy >= 1.5.0):
  // a concurrent second session/prompt resolves the prior prompt immediately with
  // `end_turn` and inherits completion/cancel ownership for the running turn.
  let activeHandoff: { ordinal: number; resolve: (reply: PromptResponse) => void } | undefined
  let handoffSteerCount = 0
  // The cwd the client announced in `session/new`, echoed under MOCK_ECHO_CWD.
  let sessionCwd: string | undefined
  // Per-process prompt ordinal (1-based) for the *_PROMPTS switches.
  let promptCount = 0
  // In-memory session table: `new` registers, `load` reactivates, `prompt`
  // appends per-session prompt text (the MOCK_REMEMBER evidence). When
  // MOCK_SESSION_STORE names a file, the table persists there so a SECOND
  // process can `session/load` what the first one created — the cross-process
  // reconnect the pool tests assert on.
  const STORE = process.env.MOCK_SESSION_STORE
  const loadTable = (): Map<string, { cwd: string; prompts: string[] }> => {
    if (STORE === undefined || !existsSync(STORE)) return new Map()
    return new Map(Object.entries(JSON.parse(readFileSync(STORE, 'utf8')) as Record<string, { cwd: string; prompts: string[] }>))
  }
  const saveTable = (table: Map<string, { cwd: string; prompts: string[] }>): void => {
    if (STORE !== undefined) writeStore(STORE, JSON.stringify(Object.fromEntries(table)))
  }
  const sessions = loadTable()
  const REMEMBER = process.env.MOCK_REMEMBER === '1'
  const LOAD_MISSING = process.env.MOCK_LOAD_MISSING === '1'

  return {
    initialize(params: InitializeRequest): Promise<InitializeResponse> {
      if (CRASH_ON_INITIALIZE || switchOn('MOCK_CRASH_ON_INITIALIZE_FILE')) process.exit(11)
      if (process.env.MOCK_CLIENT_CAPABILITIES_FILE !== undefined) {
        writeFileSync(process.env.MOCK_CLIENT_CAPABILITIES_FILE, JSON.stringify(params.clientCapabilities ?? null))
      }
      if (process.env.MOCK_CLIENT_INFO_FILE !== undefined) {
        writeFileSync(process.env.MOCK_CLIENT_INFO_FILE, JSON.stringify(params.clientInfo ?? null))
      }
      // Doubao-like strictness: an agent that validates the ACP `Implementation`
      // shape. Probed against `@bytedance/doubao-cli` 2.39.2 (2026-12-07): the
      // name must be a non-blank string, the version must be present as a string
      // (an empty version is accepted, a missing/null/non-string one is not).
      if (process.env.MOCK_REQUIRE_CLIENT_INFO === '1') {
        const info = params.clientInfo as Record<string, unknown> | null | undefined
        const usable = typeof info === 'object' && info !== null
          && typeof info['name'] === 'string' && info['name'].trim() !== ''
          && typeof info['version'] === 'string'
        if (!usable) {
          throw RequestError.invalidParams({}, 'Invalid params: Product name is required. Provide a non-empty clientInfo.name in initialize.')
        }
      }
      const extraCaps = process.env.MOCK_AGENT_CAPABILITIES === undefined
        ? {}
        : JSON.parse(process.env.MOCK_AGENT_CAPABILITIES) as Record<string, unknown>
      const extraSessionCaps = typeof extraCaps.sessionCapabilities === 'object' && extraCaps.sessionCapabilities !== null
        ? extraCaps.sessionCapabilities as Record<string, unknown>
        : {}
      return Promise.resolve({
        protocolVersion: PROTOCOL_VERSION,
        agentCapabilities: {
          ...(NO_LOAD_CAPABILITY ? {} : { loadSession: true }),
          promptCapabilities: { image: false, audio: false, embeddedContext: false },
          ...extraCaps,
          // D54: session management. `MOCK_NO_SESSION_DELETE=1` drops delete (agy-like).
          sessionCapabilities: {
            list: {},
            ...(process.env.MOCK_NO_SESSION_DELETE === '1' ? {} : { delete: {} }),
            ...extraSessionCaps,
          },
        },
        authMethods: [],
      })
    },
    // D54 session management (the SDK routes these only when the implementation defines them).
    // `MOCK_DELETE_FAIL=1` makes delete fail with an injected marker the host must not echo (D31).
    async listSessions(params: { cwd?: string }): Promise<{ sessions: { sessionId: string; cwd: string }[] }> {
      const rows = [...sessions.entries()].filter(([, row]) => params.cwd === undefined || row.cwd === params.cwd).map(([sessionId, row]) => ({ sessionId, cwd: row.cwd }))
      return { sessions: rows }
    },
    async deleteSession(params: { sessionId: string }): Promise<Record<string, never>> {
      if (process.env.MOCK_DELETE_FAIL === '1') throw new RequestError(-32603, 'mock remote delete failed SECRET_MARKER_DO_NOT_ECHO')
      if (DELETE_FILE !== undefined) appendFileSync(DELETE_FILE, `delete ${params.sessionId}\n`)
      sessions.delete(params.sessionId)
      saveTable(sessions)
      return {}
    },
    async newSession(params: NewSessionRequest): Promise<NewSessionResponse> {
      if (process.env.MOCK_AUTH_REQUIRED === '1') throw RequestError.authRequired()
      sessionCwd = params.cwd
      // Optionally signal "newSession reached" and block until released, so a
      // test can cancel DURING newSession (the early-cancel race window) on a
      // condition rather than a timeout.
      if (NEWSESSION_GATE !== undefined) {
        writeFileSync(NEWSESSION_GATE.ready, 'at-newSession')
        while (!existsSync(NEWSESSION_GATE.go)) await new Promise(r => setTimeout(r, 10))
      }
      if (process.env.MOCK_MISSING_SESSION_ID === '1') return {} as NewSessionResponse
      const id = process.env.MOCK_SESSION_ID ?? randomUUID()
      sessions.set(id, { cwd: params.cwd, prompts: [] })
      saveTable(sessions)
      if (process.env.MOCK_NEW_SESSION_RAW_UPDATE !== undefined) {
        const parsed: unknown = JSON.parse(process.env.MOCK_NEW_SESSION_RAW_UPDATE)
        const items: unknown[] = Array.isArray(parsed) ? parsed : [parsed]
        for (const item of items) {
          process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: id, update: item } })}\n`)
        }
      }
      return { sessionId: id, ...(process.env.MOCK_CONFIG_OPTIONS && { configOptions: JSON.parse(process.env.MOCK_CONFIG_OPTIONS) }) }
    },
    async loadSession(params: LoadSessionRequest, conn: AgentContext): Promise<LoadSessionResponse> {
      if (LOAD_GATE !== undefined) {
        writeFileSync(LOAD_GATE.ready, 'at-load')
        while (!existsSync(LOAD_GATE.go)) await new Promise(r => setTimeout(r, 10))
      }
      if (switchOn('MOCK_CRASH_ON_LOAD_FILE')) process.exit(13)
      if (switchOn('MOCK_LOAD_ERROR_FILE')) throw new Error(readFileSync(process.env.MOCK_LOAD_ERROR_FILE as string, 'utf8'))
      const known = !LOAD_MISSING && !switchOn('MOCK_LOAD_MISSING_FILE') && sessions.has(params.sessionId)
      if (!known) throw new Error(`mock: session not found: ${params.sessionId}`)
      const entry = sessions.get(params.sessionId) as { cwd: string; prompts: string[] }
      entry.cwd = params.cwd
      sessionCwd = params.cwd
      if (LOAD_REPLAY) {
        // Replay history the way kiro does: as ordinary update notifications
        // delivered before the load response.
        for (const prior of entry.prompts) {
          await conn.notify(methods.client.session.update, {
            sessionId: params.sessionId,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `replay:${prior}` } },
          })
        }
      }
      if (process.env.MOCK_LOAD_SESSION_TITLE !== undefined) {
        await conn.notify(methods.client.session.update, {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'session_info_update',
            title: process.env.MOCK_LOAD_SESSION_TITLE === '__NULL__' ? null : process.env.MOCK_LOAD_SESSION_TITLE,
          },
        })
      }
      return {
        sessionId: params.sessionId,
        ...(process.env.MOCK_CONFIG_OPTIONS && { configOptions: JSON.parse(process.env.MOCK_CONFIG_OPTIONS) }),
        ...(process.env.MOCK_LOAD_MODELS && { models: JSON.parse(process.env.MOCK_LOAD_MODELS) }),
        modes: { currentModeId: 'mock', availableModes: [] },
      }
    },
    authenticate(_params: AuthenticateRequest): Promise<void> {
      // No auth methods advertised; nothing to do.
      return Promise.resolve()
    },
    async prompt(params: PromptRequest, conn: AgentContext): Promise<PromptResponse> {
      promptCount += 1
      if (process.env.MOCK_UPDATED_OPTIONS) {
        await conn.notify(methods.client.session.update, { sessionId: params.sessionId, update: {
          sessionUpdate: 'config_option_update', configOptions: JSON.parse(process.env.MOCK_UPDATED_OPTIONS),
        } })
      }
      const ordinal = promptCount
      if (STEER_MODE === 'prompt-handoff') {
        const entry = sessions.get(params.sessionId)
        if (entry === undefined) throw new Error(`mock: prompt for unknown session: ${params.sessionId}`)
        const msg = params.prompt.map(b => (b as { text?: string }).text ?? '').join('')
        const emit = async (chunk: string): Promise<void> => {
          await conn.notify(methods.client.session.update, {
            sessionId: params.sessionId,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: chunk } },
          })
        }
        // Concurrent second (or Nth) session/prompt while a turn is already in flight:
        if (activeHandoff !== undefined) {
          if (STEER_ERROR !== undefined) {
            throw new RequestError(-32603, STEER_ERROR)
          }
          handoffSteerCount += 1
          if (STEER_FILE !== undefined) appendFileSync(STEER_FILE, `steer ${params.sessionId} ${msg}\n`)
          const prior = activeHandoff
          const current = Promise.withResolvers<PromptResponse>()
          activeHandoff = { ordinal, resolve: current.resolve }
          // Immediately yield end_turn to the superseded prompt, matching real agy 1.5.18 behavior.
          prior.resolve({ stopReason: 'end_turn' })
          await emit(`|steered:${msg}`)
          if (STEER_CRASH_AT !== undefined && handoffSteerCount === STEER_CRASH_AT) {
            await new Promise<void>(r => setImmediate(r))
            process.exit(17)
          }
          return current.promise
        }
        // Initial prompt of the turn (P1):
        entry.prompts.push(msg)
        saveTable(sessions)
        handoffSteerCount = 0
        await emit(TEXT)
        if (READY_FILE !== undefined) writeFileSync(READY_FILE, 'ready')
        const hold = process.env.MOCK_PROMPT_HOLD
        if (hold !== undefined || HANG || HANG_PROMPTS.has(ordinal)) {
          const initial = Promise.withResolvers<PromptResponse>()
          activeHandoff = { ordinal, resolve: initial.resolve }
          if (hold !== undefined) {
            const released = Promise.withResolvers<undefined>()
            const check = (): void => { if (!existsSync(hold)) released.resolve(undefined) }
            const watcher = watch(dirname(hold), check)
            watcher.on('error', released.reject)
            const poll = setInterval(check, 20)
            void released.promise.then(async () => {
              clearInterval(poll)
              watcher.close()
              const latest = activeHandoff
              if (latest === undefined) return
              activeHandoff = undefined
              if (FINAL_TEXT !== undefined) await emit(FINAL_TEXT)
              latest.resolve({ stopReason: STOP })
            }).catch(() => {
              clearInterval(poll)
              watcher.close()
            })
            check()
          }
          return initial.promise
        }
        if (FINAL_TEXT !== undefined) await emit(FINAL_TEXT)
        return { stopReason: STOP }
      }
      if (CRASH_ON_PROMPT || switchOn('MOCK_CRASH_ON_PROMPT_FILE') || CRASH_PROMPTS.has(ordinal)) process.exit(1)
      if (process.env.MOCK_PROMPT_ERROR !== undefined) {
        const code = process.env.MOCK_PROMPT_RPC_CODE === undefined ? -32603 : Number(process.env.MOCK_PROMPT_RPC_CODE)
        throw new RequestError(code, process.env.MOCK_PROMPT_ERROR)
      }
      const hold = process.env.MOCK_PROMPT_HOLD
      if (hold !== undefined) {
        const released = Promise.withResolvers<undefined>()
        const check = (): void => { if (!existsSync(hold)) released.resolve(undefined) }
        const watcher = watch(dirname(hold), check)
        watcher.on('error', released.reject)
        // macOS can drop directory events that land right after the watcher is
        // created (seen: the hold file removed 1 ms later, no event ever came,
        // the prompt hung). Re-check on a short interval as well; the release
        // still depends only on the file being gone.
        const poll = setInterval(check, 20)
        try {
          check()
          await released.promise
        } finally {
          clearInterval(poll)
          watcher.close()
        }
      }
      if (WANT_PERMISSION || PERMISSION_PROMPTS.has(ordinal)) {
        // Ask the client to approve before answering; honor its decision. Under
        // MOCK_NO_ALLOW the only options are reject-shaped, so an `allow`-policy
        // client finds no allow option and must fall back to cancelled.
        const options = NO_ALLOW
          ? [{ optionId: 'no', name: 'Reject', kind: 'reject_once' as const }]
          : [
            { optionId: 'yes', name: 'Allow', kind: 'allow_once' as const },
            { optionId: 'no', name: 'Reject', kind: 'reject_once' as const },
          ]
        if (PERMISSION_READY_FILE !== undefined) writeFileSync(PERMISSION_READY_FILE, 'waiting')
        const decision = await conn.request(methods.client.session.requestPermission, {
          sessionId: params.sessionId,
          toolCall: {
            toolCallId: 'mock-call',
            title: 'mock side effect',
            ...(TOOL_KIND === undefined ? {} : { kind: TOOL_KIND }),
          },
          options,
        }) as RequestPermissionResponse
        if (PERMISSION_DECISION_FILE !== undefined) {
          const selected = Reflect.get(decision.outcome, 'optionId')
          appendFileSync(PERMISSION_DECISION_FILE, typeof selected === 'string' ? `selected ${selected}\n` : 'cancelled\n')
        }
        if ((decision.outcome.outcome === 'cancelled' || Reflect.get(decision.outcome, 'optionId') === 'no') && !IGNORE_PERMISSION_DECISION) {
          return { stopReason: 'cancelled' }
        }
      }
      // Optionally emit a NON-message update first (a thought), so the client's
      // sessionUpdate sees an update it must consume-but-not-accumulate.
      if (THOUGHT) {
        await conn.notify(methods.client.session.update, {
          sessionId: params.sessionId,
          update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking…' } },
        })
      }
      if (process.env.MOCK_SESSION_TITLE_FILE !== undefined && existsSync(process.env.MOCK_SESSION_TITLE_FILE)) {
        const raw = readFileSync(process.env.MOCK_SESSION_TITLE_FILE, 'utf8').trim()
        await conn.notify(methods.client.session.update, {
          sessionId: params.sessionId,
          update: { sessionUpdate: 'session_info_update', title: raw === '__NULL__' ? null : raw },
        })
      } else if (process.env.MOCK_SESSION_TITLE !== undefined) {
        await conn.notify(methods.client.session.update, {
          sessionId: params.sessionId,
          update: { sessionUpdate: 'session_info_update', title: process.env.MOCK_SESSION_TITLE },
        })
      }
      const entry = sessions.get(params.sessionId)
      if (entry === undefined) throw new Error(`mock: prompt for unknown session: ${params.sessionId}`)
      entry.prompts.push(params.prompt.map(b => (b as { text?: string }).text ?? '').join(''))
      saveTable(sessions)
      const answer = ECHO_ARGV ? JSON.stringify(process.argv.slice(2)) : process.env.MOCK_ECHO_PROMPT === '1' ? `echo:${entry.prompts.at(-1) ?? ''}` : REMEMBER ? `remember:${entry.prompts.at(-2) ?? 'none'}` : TEXT
      // Optionally emit raw unvalidated session/update frames directly over stdout
      // before the normal assistant chunk to test client-side schema guarding (D52).
      if (process.env.MOCK_RAW_SESSION_UPDATE !== undefined) {
        const parsed: unknown = JSON.parse(process.env.MOCK_RAW_SESSION_UPDATE)
        const items: unknown[] = Array.isArray(parsed) ? parsed : [parsed]
        for (const item of items) {
          process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: params.sessionId, update: item } })}\n`)
        }
      }
      // Stream the canned assistant text as one chunk (or, under MOCK_ECHO_CWD,
      // the observable process cwd + announced session cwd).
      const content = { type: 'text', text: ECHO_CWD ? `${process.cwd()}\n${sessionCwd ?? ''}` : answer }
      const update = { sessionUpdate: 'agent_message_chunk', content: UPDATE_CONTENT_ARRAY ? [content] : content }
      const payload = FLAT_SESSION_UPDATE ? { sessionId: params.sessionId, ...update } : { sessionId: params.sessionId, update }
      if (SPLIT_UPDATE_WRITES) {
        const raw = JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: payload }) + '\n'
        process.stdout.write(raw.slice(0, Math.floor(raw.length / 2)))
        process.stdout.write(raw.slice(Math.floor(raw.length / 2)))
      } else {
        await (conn as unknown as { notify(method: string, params: unknown): Promise<void> }).notify('session/update', payload)
      }
      // Hold after the first delivered chunk so a late subscriber can open before the next chunk.
      const resume = process.env.MOCK_NEXT_CHUNK_GATE
      if (resume) {
        writeFileSync(resume + '.ready', 'first chunk sent')
        while (!existsSync(resume)) await new Promise(resolve => setTimeout(resolve, 10))
        await conn.notify(methods.client.session.update, { sessionId: params.sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: ' + next' } } })
        while (!existsSync(resume + '.finish')) await new Promise(resolve => setTimeout(resolve, 10))
      }
      if (CRASH_AFTER_CHUNK) {
        await new Promise<void>((resolve) => { setImmediate(resolve) })
        process.exit(17)
      }
      // Signal "prompt is in flight" by touching the readiness file, so a test
      // can wait on a CONDITION (file exists) rather than an arbitrary timeout
      // before cancelling — deterministic regardless of subprocess cold-start.
      if (READY_FILE !== undefined) writeFileSync(READY_FILE, 'ready')
      if (HANG || HANG_PROMPTS.has(ordinal)) {
        // Never resolve on our own: wait for session/cancel to settle us.
        return new Promise<PromptResponse>((resolve) => {
          resolveCancel = (reason) => { resolve({ stopReason: reason }) }
        })
      }
      return { stopReason: STOP }
    },
    cancel(params: CancelNotification): Promise<void> {
      if (CANCEL_FILE !== undefined) appendFileSync(CANCEL_FILE, `cancel ${params.sessionId}\n`)
      if (CRASH_ON_CANCEL) {
        // Exit hard instead of answering — tears the ACP pipe, so the client's
        // pending prompt REJECTS (exercises the backend's catch-while-cancelled
        // path: a transport failure after a cancel settles `aborted`).
        process.exit(1)
      }
      if (IGNORE_CANCEL) {
        // A NON-COOPERATIVE child: receive session/cancel but never resolve the
        // pending prompt and never exit. The backend's `result` must still settle
        // `aborted` on its own (the cancel-settle race), and `dispose()` must
        // still kill the process — proving cancellation does not depend on the
        // child cooperating.
        return Promise.resolve()
      }
      if (activeHandoff !== undefined) {
        const latest = activeHandoff
        activeHandoff = undefined
        if (CANCEL_FILE !== undefined) appendFileSync(CANCEL_FILE, `cancel-ordinal ${latest.ordinal}\n`)
        latest.resolve({ stopReason: 'cancelled' })
      }
      resolveCancel?.('cancelled')
      resolveCancel = undefined
      return Promise.resolve()
    },
  }
}

const implementation = makeAgent()
const modelCatalogs = JSON.parse(process.env.MOCK_MODEL_CATALOGS ?? '{}')
let currentOptions = JSON.parse(process.env.MOCK_CONFIG_OPTIONS ?? '[]')
let effortSets = 0
const agentApp = createAcpAgentApp({ name: 'dsh-subagent-acp-test-agent' })
agentApp.onRequest(
  'session/set_config_option',
  (params: unknown) => params as { sessionId: string; configId: string; value: string },
  ({ params }) => {
    const file = process.env.MOCK_SET_CONFIG_FILE
    if (file !== undefined) appendFileSync(file, `set_config_option ${params.sessionId} ${params.configId} ${params.value}\n`)
    if (process.env.MOCK_SET_CONFIG_FAIL === '1') return Promise.reject(new Error('mock: set_config_option rejected'))
    if (process.env.MOCK_MODEL_CATALOGS) {
      if (params.configId === 'model') currentOptions = modelCatalogs[params.value]
      else if (!process.env.MOCK_KEEP_EFFORT) {
        const field = currentOptions.find((row: { id: string }) => row.id === params.configId)
        if (field) field.currentValue = params.value
      }
      return Promise.resolve({ configOptions: currentOptions })
    }
    const effortOptionId = process.env.MOCK_EFFORT_OPTION_ID ?? 'effortLevel'
    if (params.configId === effortOptionId) {
      if (process.env.MOCK_EFFORT_ABSENT === '1') return Promise.resolve({ configOptions: [{ id: 'model', currentValue: 'auto' }] })
      const lag = process.env.MOCK_EFFORT_LAG
      if (lag !== undefined || effortOptionId === 'thought_level') {
        effortSets += 1
        const current = effortSets > Number(lag ?? 0) ? params.value : 'medium'
        return Promise.resolve({ configOptions: [{ id: 'model', currentValue: 'm' }, { id: effortOptionId, currentValue: current }] })
      }
    }
    return Promise.resolve({})
  },
)
if (process.env.MOCK_NO_SET_MODEL !== '1') agentApp.onRequest(
  'session/set_model',
  (params: unknown) => params as { sessionId: string; modelId: string },
  ({ params, client }) => {
    const file = process.env.MOCK_SET_MODEL_FILE
    if (file !== undefined) appendFileSync(file, `set_model ${params.sessionId} ${params.modelId}\n`)
    if (process.env.MOCK_SET_MODEL_FAIL === '1') return Promise.reject(new Error('mock: set_model rejected'))
    if (modelCatalogs[params.modelId]) {
      currentOptions = modelCatalogs[params.modelId]
      setTimeout(() => { void client.notify(methods.client.session.update, { sessionId: params.sessionId,
        update: { sessionUpdate: 'config_option_update', configOptions: currentOptions } }) }, 25)
    }
    return Promise.resolve({})
  },
)
if (!NO_STEER) {
  // Private extension, as kiro-cli's `_session/steer`: not advertised, only recorded and acknowledged.
  agentApp.onRequest(
    '_session/steer',
    (params: unknown) => params as { sessionId: string; message: string },
    ({ params }) => {
      if (STEER_FILE !== undefined) appendFileSync(STEER_FILE, `steer ${params.sessionId} ${params.message}\n`)
      return Promise.resolve({ queued: true, messageId: 'steer-test' })
    },
  )
}
if (process.env.MOCK_STEERING_EXT === '1') {
  // OMP / community `_session/steering` extension supporting both steering and followUp queues.
  agentApp.onRequest(
    '_session/steering',
    (params: unknown) => params as {
      sessionId: string
      prompt?: readonly { type: string; text?: string }[]
      message?: string
      queue?: string
      _meta?: { steering?: { queue?: string } }
    },
    ({ params }) => {
      const text = params.message ?? params.prompt?.map(b => b.text ?? '').join('\n') ?? ''
      const queue = params._meta?.steering?.queue ?? params.queue ?? 'steering'
      if (STEER_FILE !== undefined) appendFileSync(STEER_FILE, `steering:${queue} ${params.sessionId} ${text}\n`)
      if (process.env.MOCK_STEERING_PROMPT_REQUIRED === '1') {
        return Promise.resolve({ queued: false, outcome: 'promptRequired', queue })
      }
      return Promise.resolve({ queued: true, outcome: 'queued', queue, messageId: `${queue}-test` })
    },
  )
}
agentApp
  .onRequest(methods.agent.initialize, ({ params }) => implementation.initialize(params))
  .onRequest(methods.agent.authenticate, async ({ params }) => {
    await implementation.authenticate(params)
    return {}
  })
  .onRequest(methods.agent.session.new, ({ params }) => implementation.newSession(params))
  .onRequest(methods.agent.session.load, ({ params, client }) => implementation.loadSession(params, client))
  .onRequest(methods.agent.session.prompt, ({ params, client }) => implementation.prompt(params, client))
  .onNotification(methods.agent.session.cancel, ({ params }) => implementation.cancel(params))
  .onRequest(methods.agent.session.list, ({ params }) => implementation.listSessions(params as { cwd?: string }))
  .onRequest(methods.agent.session.delete, async ({ params }) => (await implementation.deleteSession(params as { sessionId: string })) ?? {})
  .connect(ndJsonStream(
    Writable.toWeb(process.stdout) as WritableStream<Uint8Array>,
    Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>,
  ))

// Under MOCK_TRAP_SIGTERM, ignore SIGTERM and keep stdin open so the process
// neither quiesces on EOF nor dies on the graceful signal — exercising the
// backend dispose path's SIGKILL escalation. Without this the process exits
// normally on SIGTERM / stdin end. Touch READY_FILE once the trap is armed, so
// a test waits for that CONDITION before disposing (the trap must be in place,
// not merely the process spawned — otherwise SIGTERM hits the default handler).
if (process.env.MOCK_TRAP_SIGTERM === '1') {
  process.on('SIGTERM', () => { /* trapped: refuse to exit on the graceful signal */ })
  // Keep the event loop alive (a bare timer) so nothing else lets it exit.
  setInterval(() => { /* stay alive until SIGKILL */ }, 1000)
  if (READY_FILE !== undefined) writeFileSync(READY_FILE, 'trap-armed')
}

// Under MOCK_FLUSH_ON_EOF, model the real acp-agent's EOF-driven quiesce: on
// stdin 'end' (the dispose path's `child.stdin.end()`), take an ASYNC beat to
// "flush", then touch the marker and exit ON OUR OWN — no signal involved. The
// beat is MOCK_FLUSH_DELAY_MS (default 150). A dispose that sends SIGTERM before
// the beat completes (no graceful window, or an EOF grace shorter than the
// flush) default-terminates this process and the marker is missing; a dispose
// that gives the EOF quiesce enough window first lets the flush land.
if (FLUSH_ON_EOF !== undefined) {
  const flushDelayMs = Number(process.env.MOCK_FLUSH_DELAY_MS ?? '150')
  process.stdin.on('end', () => {
    setTimeout(() => {
      writeFileSync(FLUSH_ON_EOF, 'flushed')
      process.exit(0)
    }, flushDelayMs)
  })
}

// Under MOCK_IGNORE_EOF, keep the loop alive past stdin EOF (so the graceful EOF
// window times out) but INSTALL A SIGTERM HANDLER that records it and exits — the
// child ignores the graceful EOF window yet dies cooperatively on SIGTERM,
// exercising dispose's MIDDLE tier (exit during the SIGTERM grace, before the
// SIGKILL escalation). When MOCK_SIGTERM_FILE is set the handler touches it, an
// OBSERVABLE proof that the SIGTERM rung fired: if dispose skipped the middle
// rung and jumped EOF→SIGKILL, SIGKILL is uncatchable so the handler never runs
// and the marker is missing. Touch READY_FILE once armed (a test waits on it).
if (process.env.MOCK_IGNORE_EOF === '1') {
  const sigtermFile = process.env.MOCK_SIGTERM_FILE
  process.on('SIGTERM', () => {
    if (sigtermFile !== undefined) writeFileSync(sigtermFile, 'sigterm')
    process.exit(0)
  })
  setInterval(() => { /* stay alive past EOF until SIGTERM */ }, 1000)
  if (READY_FILE !== undefined) writeFileSync(READY_FILE, 'ignore-eof-armed')
}
