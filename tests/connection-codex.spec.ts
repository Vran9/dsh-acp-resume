/**
 * Codex app-server connection tests (D25): open (new thread / resume), prompt
 * turns with streaming and the `final_answer` output, stop-reason mapping,
 * steer and cancel, the approval policy, and startup/exit failures, each
 * against a REAL mock-codex-server subprocess over real stdio. Keyless; no model.
 *
 * @module dsh-acp-resume/tests/connection-codex.spec
 */

import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import type { RequestPermissionRequest, RequestPermissionResponse } from '@agentclientprotocol/sdk'
import { Context } from '@deepseek-ai/cordis'
import type { SubprocessHandle, SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess'
import UserQuestionService from '@deepseek-ai/dsh-user-questions'
import { AcpConnectionError, AcpSteerUnsupportedError, type AcpConnection, type OpenAcpMode } from '../src/connection.ts'
import { codexTurnEvent, createCodexEventAccumulator, openCodexConnection, type CodexSessionSpec } from '../src/connection-codex.ts'
import { ERROR_NOTE_MAX, TOOL_CONTENT_MAX, TurnTimeline, type TurnEvent } from '../src/turn-events.ts'
import { COMMAND_NOT_FOUND_GUIDANCE } from '../src/command-not-found.ts'
import { classifyFailure } from '../src/failure-class.ts'
import type { PermissionPolicy } from '../src/run.ts'
import { isCodexApprovalMethod, resolveCodexApprovalResponse, toCodexPermissionRequest } from '../src/codex-approval.ts'
import { userQuestionPermissionResolver, type PermissionRequestResolver } from '../src/permission-request.ts'
import { nodeSpawn } from './helpers/node-spawn.ts'

const mockServer = fileURLToPath(new URL('./mock-codex-server.ts', import.meta.url))

const dirs: string[] = []
const connections: AcpConnection[] = []
const children: SubprocessHandle[] = []

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'acp-resume-codex-'))
  dirs.push(dir)
  return dir
}

function makeSpec(env: Record<string, string> = {}, overrides: Partial<CodexSessionSpec> = {}): CodexSessionSpec {
  return {
    command: process.execPath,
    args: [mockServer],
    cwd: tempDir(),
    permission: 'reject',
    env,
    disposeEofGraceMs: 500,
    disposeGraceMs: 500,
    spawn: (spec: SubprocessSpawnSpec) => {
      const child = nodeSpawn(spec)
      children.push(child)
      return child
    },
    codexModel: 'mock-model',
    ...overrides,
  }
}

async function open(spec: CodexSessionSpec, mode: OpenAcpMode = { mode: 'new' }): Promise<AcpConnection> {
  const conn = await openCodexConnection(spec, mode)
  connections.push(conn)
  return conn
}

const ask = (message: string): [{ type: 'text'; text: string }] => [{ type: 'text', text: message }]
const live = (): AbortSignal => new AbortController().signal
const text = (blocks: readonly { type: string; text?: string }[]): string => blocks.map(b => b.text ?? '').join('')

function lines(path: string): string[] {
  return existsSync(path) ? readFileSync(path, 'utf8').split('\n').filter(l => l !== '') : []
}

async function until(predicate: () => boolean, what: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise(r => setTimeout(r, 10))
  }
}

/**
 * The mock touches MOCK_READY_FILE right after replying to `turn/start`, but
 * the ready file can become visible before this process has read that reply
 * off the child's stdout (a busy event loop runs the poll timer first). Until
 * then the connection has no turn id and steer throws the "no turn" error
 * without sending anything. Wait for the turn id by repeating only that
 * error; any other outcome is returned or thrown as is.
 */
async function steerOnceTurnKnown(conn: AcpConnection, message: string, timeoutMs = 25_000): ReturnType<AcpConnection['steer']> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    try {
      return await conn.steer(message)
    } catch (error: unknown) {
      if (!(error instanceof Error) || !error.message.includes('no Codex turn is in flight') || Date.now() > deadline) throw error
    }
    await new Promise(r => setTimeout(r, 10))
  }
}

async function startupError(promise: Promise<unknown>): Promise<AcpConnectionError> {
  const error = await promise.then(() => undefined, (e: unknown) => e)
  expect(error).toBeInstanceOf(AcpConnectionError)
  return error as AcpConnectionError
}

afterEach(async () => {
  await Promise.allSettled(connections.splice(0).map(c => c.dispose()))
  children.length = 0
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('openCodexConnection', () => {
  it('opens a thread with ephemeral:false and the explicit model, sandbox and approval defaults', async () => {
    const requests = join(tempDir(), 'requests.log')
    const conn = await open(makeSpec({ MOCK_REQUEST_FILE: requests }))
    expect(conn.remoteSessionId).toMatch(/^thr-/)
    expect(conn.processSettled).toBe(false)
    const start = JSON.parse((lines(requests)[0] as string).replace('thread/start ', '')) as Record<string, unknown>
    expect(start).toMatchObject({ model: 'mock-model', approvalPolicy: 'never', sandbox: 'read-only', ephemeral: false })
  })

  it('passes explicit sandbox, approval policy and turn effort through', async () => {
    const requests = join(tempDir(), 'requests.log')
    const conn = await open(makeSpec({ MOCK_REQUEST_FILE: requests }, { sandbox: 'workspace-write', approvalPolicy: 'on-request', codexEffort: 'high' }))
    await conn.prompt(ask('p'), live())
    const [start, turn] = lines(requests).map(l => JSON.parse(l.slice(l.indexOf(' ') + 1)) as Record<string, unknown>)
    expect(start).toMatchObject({ sandbox: 'workspace-write', approvalPolicy: 'on-request' })
    expect(turn).toMatchObject({ effort: 'high', input: [{ type: 'text', text: 'p', text_elements: [] }] })
  })

  it('resumes a saved thread in a new process and finds the history', async () => {
    const store = join(tempDir(), 's.json')
    const env = { MOCK_REMEMBER: '1', MOCK_SESSION_STORE: store }
    const first = await open(makeSpec(env))
    await first.prompt(ask('暗号ZX'), live())
    const id = first.remoteSessionId
    children[0]?.terminate()
    await until(() => first.processSettled, 'first process exit')
    const second = await open(makeSpec(env), { mode: 'load', sessionId: id })
    expect(second.remoteSessionId).toBe(id)
    const turn = await second.prompt(ask('暗号是什么'), live())
    expect(text(turn.output)).toBe('remember:暗号ZX')
  })

  it('rejects resuming an unknown thread as a load-session protocol error', async () => {
    const error = await startupError(openCodexConnection(makeSpec({ MOCK_SESSION_STORE: join(tempDir(), 's.json') }), { mode: 'load', sessionId: 'thr-nope' }))
    expect(error).toMatchObject({ stage: 'load-session', category: 'protocol' })
    expect(error.jsonRpcCode).toBe(-32600)
  })

  it('classifies a missing command as process-start with the fixed guidance', async () => {
    // The seam reports a missing executable as an ENOENT-coded spawn failure.
    const spawn = (): never => { throw Object.assign(new Error('spawn codex ENOENT'), { code: 'ENOENT' }) }
    const error = await startupError(openCodexConnection(makeSpec({}, { command: 'codex', args: ['app-server'], spawn }), { mode: 'new' }))
    expect(error).toMatchObject({ stage: 'initialize', category: 'process-start' })
    expect(error.message).toContain(COMMAND_NOT_FOUND_GUIDANCE)
    expect(error.message).not.toContain('spawn codex')
  })

  it('fails startup when the process dies during initialize and cleans up', async () => {
    const error = await startupError(openCodexConnection(makeSpec({ MOCK_CRASH_ON_INITIALIZE: '1' }), { mode: 'new' }))
    expect(error.stage).toBe('initialize')
    expect(['process-exit', 'transport']).toContain(error.category)
    await until(() => children.length === 1, 'spawn')
  })

  it('rejects an already-aborted startup without spawning', async () => {
    await expect(openCodexConnection(makeSpec(), { mode: 'new' }, AbortSignal.abort())).rejects.toThrow(/aborted/)
    expect(children).toHaveLength(0)
  })
})

describe('codex prompt turns', () => {
  it('returns the final_answer text and streams each delta in order', async () => {
    const conn = await open(makeSpec({ MOCK_TEXT: 'hello codex' }))
    const chunks: string[] = []
    const turn = await conn.prompt(ask('p'), live(), chunk => chunks.push(chunk))
    expect(turn).toMatchObject({ stopReason: 'completed', diagnostic: undefined })
    expect(text(turn.output)).toBe('hello codex')
    expect(chunks.length).toBeGreaterThan(1)
    expect(chunks.join('')).toBe('hello codex')
  })

  it('prefers the final_answer over commentary messages in the settled output', async () => {
    const conn = await open(makeSpec({ MOCK_TEXT: 'the answer', MOCK_CODEX_COMMENTARY: '1' }))
    const chunks: string[] = []
    const turn = await conn.prompt(ask('p'), live(), chunk => chunks.push(chunk))
    expect(text(turn.output)).toBe('the answer')
    expect(chunks.join('')).toBe('thinking about itthe answer')
  })

  it('keeps turns isolated: the second turn output does not include the first', async () => {
    const conn = await open(makeSpec({ MOCK_REMEMBER: '1' }))
    expect(text((await conn.prompt(ask('one'), live())).output)).toBe('remember:none')
    expect(text((await conn.prompt(ask('two'), live())).output)).toBe('remember:one')
  })

  it('removes its per-turn stdout close listener: twelve turns, no listener growth', async () => {
    const conn = await open(makeSpec())
    const stdout = children[0]?.stdout as unknown as NodeJS.EventEmitter
    const baseline = stdout.listenerCount('close')
    const warnings: Error[] = []
    const onWarning = (warning: Error): void => { warnings.push(warning) }
    process.on('warning', onWarning)
    try {
      for (let i = 0; i < 12; i++) expect((await conn.prompt(ask(`p${i}`), live())).stopReason).toBe('completed')
    } finally {
      process.off('warning', onWarning)
    }
    expect(stdout.listenerCount('close')).toBe(baseline)
    expect(warnings.filter(w => w.name === 'MaxListenersExceededWarning')).toEqual([])
  })

  it('contains a throwing text observer', async () => {
    const conn = await open(makeSpec({ MOCK_TEXT: 'ok' }))
    const turn = await conn.prompt(ask('p'), live(), () => { throw new Error('observer boom') })
    expect(turn.stopReason).toBe('completed')
    expect(text(turn.output)).toBe('ok')
  })

  it('maps a server-side interrupted turn to aborted', async () => {
    const conn = await open(makeSpec({ MOCK_CODEX_TURN_STATUS: 'interrupted' }))
    expect((await conn.prompt(ask('p'), live())).stopReason).toBe('aborted')
  })

  it('maps a failed turn to error with a fixed diagnostic', async () => {
    const reported: Error[] = []
    const conn = await open(makeSpec({ MOCK_CODEX_TURN_STATUS: 'failed' }, { onError: error => reported.push(error) }))
    const turn = await conn.prompt(ask('p'), live())
    expect(turn.stopReason).toBe('error')
    expect(turn.diagnostic).toContain('provider: Codex')
  })

  it('maps contextWindowExceeded to max-tokens', async () => {
    const conn = await open(makeSpec({ MOCK_CODEX_TURN_STATUS: 'contextWindowExceeded' }))
    expect((await conn.prompt(ask('p'), live())).stopReason).toBe('max-tokens')
  })

  it('classifies usageLimitExceeded on turn/completed as quota via onError without echoing raw error text', async () => {
    const reported: Error[] = []
    const conn = await open(makeSpec(
      { MOCK_CODEX_TURN_STATUS: 'usageLimitExceeded', MOCK_CODEX_ERROR_MESSAGE: 'secret-token-xyz usage limit hit' },
      { onError: error => reported.push(error) },
    ))
    const turn = await conn.prompt(ask('p'), live())
    expect(turn.stopReason).toBe('error')
    expect(turn.failureKind).toBe('quota')
    expect(turn.diagnostic).toContain('provider: Codex')
    expect(turn.diagnostic).not.toContain('secret-token-xyz')
    expect(reported).toHaveLength(1)
    expect(classifyFailure(reported[0])).toBe('quota')
  })
})

describe('codex steer and cancel', () => {
  it('steers the in-flight turn: same turn id, an extra user message, the turn keeps running', async () => {
    const dir = tempDir()
    const steerLog = join(dir, 'steer.log')
    const ready = join(dir, 'ready')
    const conn = await open(makeSpec({ MOCK_HANG: '1', MOCK_STEER_FILE: steerLog, MOCK_READY_FILE: ready, MOCK_CANCEL_FILE: join(dir, 'interrupt.log') }))
    const abort = new AbortController()
    const pending = conn.prompt(ask('p'), abort.signal)
    await until(() => existsSync(ready), 'turn in flight', 25_000)
    const reply = await steerOnceTurnKnown(conn, '再加一条')
    expect(reply.queued).toBe(true)
    expect(reply.messageId).toMatch(/^turn-/)
    expect(lines(steerLog)).toEqual([`steer ${conn.remoteSessionId} 再加一条`])
    abort.abort()
    expect((await pending).stopReason).toBe('aborted')
  }, 60_000)

  it('maps -32601 from turn/steer to AcpSteerUnsupportedError', async () => {
    const ready = join(tempDir(), 'ready')
    const conn = await open(makeSpec({ MOCK_HANG: '1', MOCK_READY_FILE: ready, MOCK_CODEX_STEER_UNSUPPORTED: '1' }))
    const abort = new AbortController()
    const pending = conn.prompt(ask('p'), abort.signal)
    await until(() => existsSync(ready), 'turn in flight', 25_000)
    await expect(steerOnceTurnKnown(conn, 'x')).rejects.toBeInstanceOf(AcpSteerUnsupportedError)
    abort.abort()
    await pending
  }, 60_000)

  it('rejects steer when no turn is in flight', async () => {
    const conn = await open(makeSpec())
    await expect(conn.steer('x')).rejects.toThrow(/no Codex turn is in flight/)
  })

  it('cancel settles aborted locally and sends turn/interrupt with the turn id', async () => {
    const dir = tempDir()
    const interrupts = join(dir, 'interrupt.log')
    const ready = join(dir, 'ready')
    const conn = await open(makeSpec({ MOCK_HANG: '1', MOCK_READY_FILE: ready, MOCK_CANCEL_FILE: interrupts }))
    const abort = new AbortController()
    const pending = conn.prompt(ask('p'), abort.signal)
    await until(() => existsSync(ready), 'turn in flight')
    abort.abort()
    expect((await pending).stopReason).toBe('aborted')
    await until(() => lines(interrupts).length === 1, 'interrupt request')
    expect(lines(interrupts)[0]).toMatch(new RegExp(`^interrupt ${conn.remoteSessionId} turn-`))
  })

  it('cancel before the turn/start reply still sends turn/interrupt once the turn id arrives', async () => {
    const dir = tempDir()
    const interrupts = join(dir, 'interrupt.log')
    const ready = join(dir, 'ready')
    const conn = await open(makeSpec({
      MOCK_HANG: '1', MOCK_READY_FILE: ready, MOCK_CANCEL_FILE: interrupts, MOCK_CODEX_START_REPLY_DELAY_MS: '300',
    }))
    const abort = new AbortController()
    const pending = conn.prompt(ask('p'), abort.signal)
    await until(() => existsSync(ready), 'turn in flight')
    abort.abort()
    expect((await pending).stopReason).toBe('aborted')
    expect(lines(interrupts)).toEqual([])
    await until(() => lines(interrupts).length === 1, 'late interrupt request')
    expect(lines(interrupts)[0]).toMatch(new RegExp(`^interrupt ${conn.remoteSessionId} turn-`))
  })

  it('does not start a turn when the signal is already aborted', async () => {
    const requests = join(tempDir(), 'requests.log')
    const conn = await open(makeSpec({ MOCK_REQUEST_FILE: requests }))
    expect((await conn.prompt(ask('p'), AbortSignal.abort())).stopReason).toBe('aborted')
    expect(lines(requests).filter(l => l.startsWith('turn/start'))).toEqual([])
  })
})

describe('codex approvals', () => {
  async function approvalRun(permission: PermissionPolicy): Promise<{ stopReason: string; decisions: string[]; output: string }> {
    const log = join(tempDir(), 'approval.log')
    const conn = await open(makeSpec({ MOCK_CODEX_APPROVAL: 'command', MOCK_CODEX_APPROVAL_FILE: log, MOCK_TEXT: 'ran' }, { permission }))
    const turn = await conn.prompt(ask('run it'), live())
    return { stopReason: turn.stopReason, decisions: lines(log), output: text(turn.output) }
  }

  it('allow answers accept and the turn completes', async () => {
    expect(await approvalRun('allow')).toEqual({ stopReason: 'completed', decisions: ['decision accept'], output: 'ran' })
  })

  it('reject answers decline and the turn continues', async () => {
    expect(await approvalRun('reject')).toEqual({ stopReason: 'completed', decisions: ['decision decline'], output: 'ran' })
  })

  it('ask without a bridge fails closed: cancel interrupts the whole turn', async () => {
    const result = await approvalRun('ask')
    expect(result.decisions).toEqual(['decision cancel'])
    expect(result.stopReason).toBe('aborted')
    expect(result.output).toBe('')
  })

  it('answers file-change approvals the same way', async () => {
    const log = join(tempDir(), 'approval.log')
    const conn = await open(makeSpec({ MOCK_CODEX_APPROVAL: 'file', MOCK_CODEX_APPROVAL_FILE: log }, { permission: 'allow' }))
    expect((await conn.prompt(ask('p'), live())).stopReason).toBe('completed')
    expect(lines(log)).toEqual(['decision accept'])
  })

  it('answers permissions requests in their own shape: allow grants exactly what was asked for this turn, reject grants nothing (D92)', async () => {
    for (const [permission, expected] of [['allow', 'grant {"network":{"enabled":true}} turn'], ['reject', 'grant {} turn']] as const) {
      const log = join(tempDir(), 'approval.log')
      const conn = await open(makeSpec({ MOCK_CODEX_APPROVAL: 'permissions', MOCK_CODEX_APPROVAL_FILE: log, MOCK_TEXT: 'ran' }, { permission }))
      const turn = await conn.prompt(ask('p'), live())
      expect(turn.stopReason, permission).toBe('completed')
      // Never the old `{ decision }`: Codex 0.170.0 fails to deserialize it and grants nothing.
      expect(lines(log), permission).toEqual([expected])
    }
  })
})

describe('codex process failure', () => {
  it('settles error when the process exits mid-turn, then reports the connection as settled', async () => {
    const ready = join(tempDir(), 'ready')
    const conn = await open(makeSpec({ MOCK_HANG: '1', MOCK_READY_FILE: ready }))
    const pending = conn.prompt(ask('p'), live())
    await until(() => existsSync(ready), 'turn in flight')
    children[0]?.terminate()
    const turn = await pending
    expect(turn.stopReason).toBe('error')
    expect(turn.diagnostic).toContain('provider: Codex')
    await until(() => conn.processSettled, 'process settled')
    expect((await conn.observeOutcome())?.signal ?? (await conn.observeOutcome())?.exitCode).toBeDefined()
  })

  it('dispose is idempotent and ends the process', async () => {
    const conn = await open(makeSpec())
    await Promise.all([conn.dispose(), conn.dispose()])
    await until(() => conn.processSettled, 'process exit')
  })
})

describe('codex approvals under ask (host-user bridge)', () => {
  const select = (optionId: string): PermissionRequestResolver => async () => ({ outcome: { outcome: 'selected', optionId } })

  async function askRun(approval: string, resolver: PermissionRequestResolver | undefined): Promise<{ stopReason: string; decisions: string[]; output: string }> {
    const log = join(tempDir(), 'approval.log')
    const conn = await open(makeSpec({ MOCK_CODEX_APPROVAL: approval, MOCK_CODEX_APPROVAL_FILE: log, MOCK_TEXT: 'ran' }, { permission: 'ask' }))
    const turn = await conn.prompt(ask('run it'), live(), undefined, resolver)
    return { stopReason: turn.stopReason, decisions: lines(log), output: text(turn.output) }
  }

  it('user allows: accept, the command runs, the turn completes', async () => {
    expect(await askRun('command', select('accept'))).toEqual({ stopReason: 'completed', decisions: ['decision accept'], output: 'ran' })
  })

  it('user rejects: decline, only that step is refused and the turn continues', async () => {
    expect(await askRun('command', select('decline'))).toEqual({ stopReason: 'completed', decisions: ['decision decline'], output: 'ran' })
  })

  it('user cancels: cancel interrupts the whole turn', async () => {
    expect(await askRun('command', select('cancel'))).toEqual({ stopReason: 'aborted', decisions: ['decision cancel'], output: '' })
  })

  it('fails closed to cancel without a bridge', async () => {
    expect((await askRun('command', undefined)).decisions).toEqual(['decision cancel'])
  })

  it('fails closed to cancel when the bridge throws, answers cancelled, or selects an unoffered option', async () => {
    const throwing: PermissionRequestResolver = async () => { throw new Error('ui crashed') }
    const cancelled: PermissionRequestResolver = async () => ({ outcome: { outcome: 'cancelled' } })
    for (const resolver of [throwing, cancelled, select('accept-forever')]) {
      expect((await askRun('command', resolver)).decisions).toEqual(['decision cancel'])
    }
  })

  it('asks for file-change approvals', async () => {
    expect(await askRun('file', select('accept'))).toMatchObject({ stopReason: 'completed', decisions: ['decision accept'] })
    expect(await askRun('file', select('decline'))).toMatchObject({ stopReason: 'completed', decisions: ['decision decline'] })
  })

  it('asks for permissions approvals and replies { permissions, scope }; reject, no answer and no bridge grant nothing and the turn runs on (D92)', async () => {
    expect(await askRun('permissions', select('accept'))).toEqual({ stopReason: 'completed', decisions: ['grant {"network":{"enabled":true}} turn'], output: 'ran' })
    expect(await askRun('permissions', select('decline'))).toEqual({ stopReason: 'completed', decisions: ['grant {} turn'], output: 'ran' })
    // Cancel is not offered for permissions, so selecting it is an unoffered option: no grant.
    expect((await askRun('permissions', select('cancel'))).decisions).toEqual(['grant {} turn'])
    expect((await askRun('permissions', undefined)).decisions).toEqual(['grant {} turn'])
  })

  it('shows the command and the three options to the resolver', async () => {
    const seen: RequestPermissionRequest[] = []
    await askRun('command', async (request): Promise<RequestPermissionResponse> => { seen.push(request); return { outcome: { outcome: 'selected', optionId: 'accept' } } })
    expect(seen).toHaveLength(1)
    expect(seen[0]?.toolCall).toMatchObject({ title: 'Codex requests to run a command', kind: 'execute' })
    expect(JSON.stringify(seen[0]?.toolCall.content)).toContain('echo mock')
    expect(seen[0]?.options.map(option => option.optionId)).toEqual(['accept', 'decline', 'cancel'])
  })

  it('cancels at once when the turn is aborted while the question is pending', async () => {
    const dir = tempDir()
    const log = join(dir, 'approval.log')
    const conn = await open(makeSpec({ MOCK_CODEX_APPROVAL: 'command', MOCK_CODEX_APPROVAL_FILE: log }, { permission: 'ask' }))
    const abort = new AbortController()
    let asked = false
    const pending = conn.prompt(ask('p'), abort.signal, undefined, (_request, signal) => new Promise<RequestPermissionResponse>((resolve) => {
      asked = true
      signal.addEventListener('abort', () => { resolve({ outcome: { outcome: 'cancelled' } }) }, { once: true })
    }))
    await until(() => asked, 'approval question')
    abort.abort()
    expect((await pending).stopReason).toBe('aborted')
  })

  it('works through the real user-questions bridge', async () => {
    const ctx = new Context()
    await ctx.plugin(UserQuestionService)
    const questions: string[] = []
    ctx.on('user-questions/request', (request) => {
      questions.push(JSON.stringify(request))
      return { answers: request.questions.map(question => ({ id: question.id, selected: ['Allow (allow_once, option 1)'] })) }
    })
    try {
      const resolver = userQuestionPermissionResolver(ctx.get('userQuestions') as never, undefined)
      expect(await askRun('command', resolver)).toMatchObject({ stopReason: 'completed', decisions: ['decision accept'] })
      expect(questions).toHaveLength(1)
      expect(questions[0]).toContain('Codex requests to run a command')
      expect(questions[0]).toContain('echo mock')
    } finally {
      await ctx.fiber.dispose()
    }
  })
})

describe('toCodexPermissionRequest', () => {
  it('omits Allow when accept is not among the available decisions, always offering decline and cancel', () => {
    const request = toCodexPermissionRequest('item/commandExecution/requestApproval', { itemId: 'i1', availableDecisions: ['cancel'] })
    expect(request.options.map(option => option.optionId)).toEqual(['decline', 'cancel'])
  })

  it('caps long text and labels each kind', () => {
    const file = toCodexPermissionRequest('item/fileChange/requestApproval', { itemId: 'i2', grantRoot: '/work', reason: 'x'.repeat(5000) })
    expect(file.toolCall).toMatchObject({ kind: 'edit', title: 'Codex requests to change files' })
    expect(JSON.stringify(file.toolCall.content).length).toBeLessThan(2000)
    expect(toCodexPermissionRequest('item/permissions/requestApproval', {}).toolCall.kind).toBe('other')
  })

  it('offers only a turn-scoped Allow and Reject for permissions, since that reply cannot cancel the turn (D92)', () => {
    const request = toCodexPermissionRequest('item/permissions/requestApproval', { itemId: 'exec-1', reason: 'needs network', permissions: { network: { enabled: true }, fileSystem: null } })
    expect(request.options.map(option => [option.optionId, option.name])).toEqual([['accept', 'Allow for this turn'], ['decline', 'Reject this step (the turn continues)']])
    expect(JSON.stringify(request.toolCall.content)).toContain('reason: needs network')
  })

  it('grants only object-valued requested fields and nothing for a malformed request (D92)', async () => {
    const live = new AbortController().signal
    const grant = (params: Record<string, unknown>) => resolveCodexApprovalResponse('allow', 'item/permissions/requestApproval', params, live, undefined)
    expect(await grant({ permissions: { network: { enabled: true }, fileSystem: { read: ['/a'], write: null } } }))
      .toEqual({ permissions: { network: { enabled: true }, fileSystem: { read: ['/a'], write: null } }, scope: 'turn' })
    expect(await grant({ permissions: { network: null, fileSystem: 'everything' } })).toEqual({ permissions: {}, scope: 'turn' })
    expect(await grant({})).toEqual({ permissions: {}, scope: 'turn' })
    // Outside a turn: fail closed with no grant, never `{ decision }`.
    expect(await resolveCodexApprovalResponse('allow', 'item/permissions/requestApproval', { permissions: { network: { enabled: true } } }, undefined, undefined))
      .toEqual({ permissions: {}, scope: 'turn' })
    // Command and file-change replies keep `{ decision }` (unchanged in 0.170.0).
    expect(await resolveCodexApprovalResponse('allow', 'item/commandExecution/requestApproval', {}, live, undefined)).toEqual({ decision: 'accept' })
    expect(await resolveCodexApprovalResponse('reject', 'item/fileChange/requestApproval', {}, live, undefined)).toEqual({ decision: 'decline' })
  })
})

describe('codexTurnEvent (D58 Step 5)', () => {
  const map = (method: string, params: Record<string, unknown>, seq = 1): TurnEvent | undefined =>
    codexTurnEvent({ method, params }, seq)

  it('maps reasoning summaryTextDelta, summaryPartAdded, and textDelta to thought events', () => {
    expect(map('item/reasoning/summaryTextDelta', { itemId: 'r1', summaryIndex: 0, delta: 'Step 1' }, 2))
      .toEqual({ kind: 'thought', seq: 2, text: 'Step 1' })
    expect(map('item/reasoning/summaryPartAdded', { itemId: 'r1', summaryIndex: 0 }, 3)).toBeUndefined()
    expect(map('item/reasoning/summaryPartAdded', { itemId: 'r1', summaryIndex: 1 }, 3))
      .toEqual({ kind: 'thought', seq: 3, text: '\n\n' })
    expect(map('item/reasoning/textDelta', { itemId: 'r1', contentIndex: 0, delta: 'Detail' }, 4))
      .toEqual({ kind: 'thought', seq: 4, text: 'Detail' })
  })

  it('maps item/started tool kinds: commandExecution, fileChange, mcpToolCall, webSearch', () => {
    expect(map('item/started', {
      item: { type: 'commandExecution', id: 'c1', command: 'ls -la', cwd: '/repo', status: 'inProgress', commandActions: [] },
    })).toEqual({
      kind: 'tool_call', seq: 1, toolCallId: 'c1', status: 'in_progress',
      title: 'ls -la', toolKind: 'execute', name: 'commandExecution', rawInput: { command: 'ls -la', cwd: '/repo' },
    })

    expect(map('item/started', {
      item: {
        type: 'fileChange', id: 'f1', status: 'inProgress',
        changes: [{ path: '/repo/a.txt', kind: { type: 'add' }, diff: 'hello\n' }],
      },
    })).toEqual({
      kind: 'tool_call', seq: 1, toolCallId: 'f1', status: 'in_progress',
      title: 'Edit /repo/a.txt', toolKind: 'edit', name: 'fileChange',
      content: [{ type: 'diff', path: '/repo/a.txt', oldText: null, newText: 'hello\n' }],
      locations: [{ path: '/repo/a.txt' }],
    })

    expect(map('item/started', {
      item: { type: 'mcpToolCall', id: 'm1', server: 'docs', tool: 'search', arguments: { q: 'acp' }, status: 'inProgress' },
    })).toEqual({
      kind: 'tool_call', seq: 1, toolCallId: 'm1', status: 'in_progress',
      title: 'docs/search', toolKind: 'other', name: 'search', rawInput: { q: 'acp' },
    })

    expect(map('item/started', {
      item: { type: 'webSearch', id: 'w1', query: 'zed acp', action: { type: 'search', query: 'zed acp' } },
    })).toEqual({
      kind: 'tool_call', seq: 1, toolCallId: 'w1', status: 'in_progress',
      title: 'zed acp', toolKind: 'search', name: 'webSearch',
      rawInput: { query: 'zed acp', action: { type: 'search', query: 'zed acp' } },
    })
  })

  it('maps commandExecution outputDelta and completed without duplicating aggregatedOutput into rawOutput (D58 A2)', () => {
    expect(map('item/commandExecution/outputDelta', { itemId: 'c1', delta: 'ok\n' }, 2)).toEqual({
      kind: 'tool_update', seq: 2, toolCallId: 'c1',
      patch: { content: [{ type: 'terminal', terminalId: 'c1', output: 'ok\n' }] },
    })
    const bigOutput = 'o'.repeat(200 * 1024)
    expect(map('item/completed', {
      item: { type: 'commandExecution', id: 'c1', command: 'false', cwd: '/repo', status: 'failed', aggregatedOutput: bigOutput, exitCode: 1, durationMs: 5 },
    }, 3)).toEqual({
      kind: 'tool_update', seq: 3, toolCallId: 'c1',
      patch: {
        status: 'failed',
        content: [{ type: 'terminal', terminalId: 'c1', output: bigOutput }],
        rawOutput: { exitCode: 1, durationMs: 5 },
      },
    })
  })

  it('converts fileChange patchUpdated (add raw text, update unified hunks, delete) into ACP diff items', () => {
    const multiHunk = '@@ -1,3 +1,3 @@\n alpha\n-beta\n+BETA\n gamma\n@@ -10,2 +10,3 @@\n x\n+y\n z\n'
    expect(map('item/fileChange/patchUpdated', {
      itemId: 'f1',
      changes: [
        { path: '/w/added.txt', kind: { type: 'add' }, diff: 'hello world\n' },
        { path: '/w/hello.txt', kind: { type: 'update', move_path: null }, diff: multiHunk },
        { path: '/w/old.txt', kind: { type: 'delete' }, diff: 'gone\n' },
      ],
    }, 4)).toEqual({
      kind: 'tool_update', seq: 4, toolCallId: 'f1',
      patch: {
        title: 'Edit 3 files',
        content: [
          { type: 'diff', path: '/w/added.txt', oldText: null, newText: 'hello world\n' },
          { type: 'diff', path: '/w/hello.txt', oldText: 'alpha\nbeta\ngamma', newText: 'alpha\nBETA\ngamma' },
          { type: 'diff', path: '/w/hello.txt', oldText: 'x\nz', newText: 'x\ny\nz' },
          { type: 'diff', path: '/w/old.txt', oldText: 'gone\n', newText: '' },
        ],
        locations: [{ path: '/w/added.txt' }, { path: '/w/hello.txt' }, { path: '/w/old.txt' }],
      },
    })
    expect(map('item/fileChange/outputDelta', { itemId: 'f1', delta: 'Applied\n' }, 5)).toEqual({
      kind: 'tool_update', seq: 5, toolCallId: 'f1',
      patch: { content: [{ type: 'content', block: { type: 'text', text: 'Applied\n' } }] },
    })
  })

  it('maps mcpToolCall (omitting content from rawOutput, capping error at 1K) and webSearch completion (D58 A2/A8)', () => {
    const png = Buffer.alloc(120, 7).toString('base64')
    expect(map('item/completed', {
      item: {
        type: 'mcpToolCall', id: 'm1', server: 'docs', tool: 'screenshot', arguments: {},
        status: 'completed',
        result: {
          content: [{ type: 'image', mimeType: 'image/png', data: png }],
          structuredContent: { ok: true },
          isError: false,
        },
        error: null,
      },
    })).toEqual({
      kind: 'tool_update', seq: 1, toolCallId: 'm1',
      patch: {
        status: 'completed',
        content: [{ type: 'content', block: { type: 'image', mimeType: 'image/png', data: png } }],
        rawOutput: { structuredContent: { ok: true }, isError: false },
      },
    })
    // Without structuredContent/isError, rawOutput is omitted instead of copying content.
    expect(map('item/completed', {
      item: {
        type: 'mcpToolCall', id: 'm1b', server: 'docs', tool: 'search', arguments: {},
        status: 'completed', result: { content: [{ type: 'text', text: 'found' }] }, error: null,
      },
    })).toEqual({
      kind: 'tool_update', seq: 1, toolCallId: 'm1b',
      patch: {
        status: 'completed',
        content: [{ type: 'content', block: { type: 'text', text: 'found' } }],
      },
    })
    const longErr = `MCP_BOOM_${'x'.repeat(ERROR_NOTE_MAX + 500)}END`
    const errEvent = map('item/completed', {
      item: { type: 'mcpToolCall', id: 'm2', server: 'docs', tool: 'search', arguments: {}, status: 'failed', result: null, error: { message: longErr, code: 502 } },
    }) as Extract<TurnEvent, { kind: 'tool_update' }>
    expect(errEvent.patch.status).toBe('failed')
    const errText = errEvent.patch.content?.[0]
    expect(errText?.type === 'content' && errText.block.type === 'text' ? errText.block.text : '').toHaveLength(ERROR_NOTE_MAX)
    expect((errEvent.patch.rawOutput as { message: string; code: number }).message).toHaveLength(ERROR_NOTE_MAX)
    expect((errEvent.patch.rawOutput as { message: string; code: number }).code).toBe(502)

    expect(map('item/completed', {
      item: { type: 'webSearch', id: 'w1', query: 'zed', results: [{ title: 'Zed' }] },
    })).toEqual({
      kind: 'tool_update', seq: 1, toolCallId: 'w1',
      patch: { status: 'completed', rawOutput: [{ title: 'Zed' }] },
    })
  })

  it('maps turn/plan/updated into ACP TurnPlan items with normalized statuses', () => {
    expect(map('turn/plan/updated', {
      plan: [
        { step: 'Read', status: 'completed' },
        { step: 'Edit', status: 'inProgress' },
        { step: 'Verify', status: 'pending' },
      ],
    })).toEqual({
      kind: 'plan', seq: 1,
      plan: {
        type: 'items',
        entries: [
          { content: 'Read', status: 'completed' },
          { content: 'Edit', status: 'in_progress' },
          { content: 'Verify', status: 'pending' },
        ],
      },
    })
  })

  it('maps thread/tokenUsage/updated into ACP used/size shape using last.totalTokens and modelContextWindow', () => {
    expect(map('thread/tokenUsage/updated', {
      tokenUsage: {
        total: { totalTokens: 97543, inputTokens: 97340, cachedInputTokens: 80896, outputTokens: 203, reasoningOutputTokens: 0 },
        last: { totalTokens: 24529, inputTokens: 24524, cachedInputTokens: 24320, outputTokens: 5, reasoningOutputTokens: 0 },
        modelContextWindow: 828400,
      },
    }, 7)).toEqual({ kind: 'usage', seq: 7, usage: { kind: 'tokens', used: 24529, size: 828400 } })
    // Null context window cannot form a valid ACP size: skip silently.
    expect(map('thread/tokenUsage/updated', {
      tokenUsage: { last: { totalTokens: 100 }, total: { totalTokens: 100 }, modelContextWindow: null },
    })).toBeUndefined()
  })

  it('skips turn/diff/updated and unmapped notifications, and deduplicates contextCompaction + thread/compacted via accumulator (D58 A1/A6)', () => {
    expect(map('turn/diff/updated', { diff: 'diff --git a/x b/x\n' }, 5)).toBeUndefined()
    expect(map('account/rateLimits/updated', { rateLimits: {} })).toBeUndefined()
    expect(map('mcpServer/startupStatus/updated', { name: 'docs', status: 'ready' })).toBeUndefined()
    expect(map('unknown/future/event', { anything: 123 })).toBeUndefined()

    const acc = createCodexEventAccumulator()
    const timeline = new TurnTimeline(() => 10)
    const e1 = codexTurnEvent({ method: 'item/started', params: { item: { type: 'contextCompaction', id: 'cc-1' } } }, 1, acc)
    const e2 = codexTurnEvent({ method: 'item/completed', params: { item: { type: 'contextCompaction', id: 'cc-1' } } }, 2, acc)
    const e3 = codexTurnEvent({ method: 'thread/compacted', params: { threadId: 't1', turnId: 'turn-9' } }, 3, acc)
    expect(e1).toEqual({ kind: 'compaction', seq: 1, compactionId: 'cc-1', status: 'in_progress' })
    expect(e2).toEqual({ kind: 'compaction', seq: 2, compactionId: 'cc-1', status: 'completed' })
    expect(e3).toEqual({ kind: 'compaction', seq: 3, compactionId: 'cc-1', status: 'completed' })
    for (const e of [e1, e2, e3]) if (e) timeline.apply(e)
    expect(timeline.snapshot().blocks).toEqual([{ kind: 'compaction', compactionId: 'cc-1', summary: '', status: 'completed' }])
  })

  it('handles all four fileChange edge cases: move_path rename, frontmatter add/delete, binary update, and surrogate-safe output capping (D58 A7)', () => {
    const frontmatter = '---\ntitle: Hello\n---\nbody\n'
    const pureRename = map('item/fileChange/patchUpdated', {
      itemId: 'f-move',
      changes: [{ path: '/w/old.ts', kind: { type: 'update', move_path: '/w/new.ts' }, diff: '' }],
    })
    expect(pureRename).toEqual({
      kind: 'tool_update', seq: 1, toolCallId: 'f-move',
      patch: {
        title: 'Edit /w/old.ts → /w/new.ts',
        content: [{ type: 'content', block: { type: 'text', text: 'Renamed /w/old.ts → /w/new.ts' } }],
        locations: [{ path: '/w/new.ts' }],
      },
    })

    const mixed = map('item/fileChange/patchUpdated', {
      itemId: 'f-edge',
      changes: [
        { path: '/w/post.md', kind: { type: 'add' }, diff: frontmatter },
        { path: '/w/gone.md', kind: { type: 'delete' }, diff: frontmatter },
        { path: '/w/logo.png', kind: { type: 'update', move_path: null }, diff: 'Binary files a/logo.png and b/logo.png differ\n' },
      ],
    })
    expect(mixed).toEqual({
      kind: 'tool_update', seq: 1, toolCallId: 'f-edge',
      patch: {
        title: 'Edit 3 files',
        content: [
          { type: 'diff', path: '/w/post.md', oldText: null, newText: frontmatter },
          { type: 'diff', path: '/w/gone.md', oldText: frontmatter, newText: '' },
          { type: 'content', block: { type: 'text', text: 'Binary files a/logo.png and b/logo.png differ' } },
        ],
        locations: [{ path: '/w/post.md' }, { path: '/w/gone.md' }, { path: '/w/logo.png' }],
      },
    })

    // appendCapped past 2*TOOL_CONTENT_MAX keeps a valid UTF-16 tail without a lone low surrogate.
    const acc = createCodexEventAccumulator()
    const payload = `x${'🙂'.repeat(TOOL_CONTENT_MAX)}y`
    const deltaEvent = codexTurnEvent({ method: 'item/commandExecution/outputDelta', params: { itemId: 'c-sur', delta: payload } }, 1, acc) as Extract<TurnEvent, { kind: 'tool_update' }>
    const out = deltaEvent.patch.content?.[0]?.type === 'terminal' ? deltaEvent.patch.content[0].output ?? '' : ''
    expect(out.length).toBe(TOOL_CONTENT_MAX - 1)
    expect(out.charCodeAt(0)).toBe(0xd83d)
    expect(out.endsWith('🙂y')).toBe(true)
  })
})

describe('codex structured turn events end-to-end (D58 Step 5)', () => {
  it('delivers ordered thought, tools, diffs, plan, usage, single compaction, and text while skipping turn/diff/updated', async () => {
    const conn = await open(makeSpec({ MOCK_TEXT: 'DONE', MOCK_CODEX_EVENTS: 'all' }))
    const events: TurnEvent[] = []
    const timeline = new TurnTimeline(() => 1_000)
    const turn = await conn.prompt(ask('go'), live(), undefined, undefined, (event) => {
      events.push(event)
      timeline.apply(event)
    })
    expect(turn.stopReason).toBe('completed')
    expect(text(turn.output)).toBe('DONE')
    // Strictly monotonic 1..N with no gaps from unmapped notifications (including turn/diff/updated).
    expect(events.map(e => e.seq)).toEqual(events.map((_, i) => i + 1))

    const snap = timeline.snapshot()
    expect(snap.plan).toEqual({
      type: 'items',
      entries: [
        { content: 'Edit hello.txt', status: 'completed' },
        { content: 'Run echo', status: 'in_progress' },
      ],
    })
    expect(snap.usage).toEqual({ kind: 'tokens', used: 24529, size: 828400 })
    // turn/diff/updated is skipped (A1) and contextCompaction + thread/compacted fold into one block (A6).
    expect(snap.blocks.map(b => b.kind)).toEqual(['thought', 'tool', 'tool', 'compaction', 'text'])
    expect(snap.blocks[0]).toEqual({ kind: 'thought', text: 'Inspecting \n\nfiles.', startedAt: expect.any(Number), endedAt: expect.any(Number) })
    expect(snap.blocks[1]).toMatchObject({
      kind: 'tool', toolKind: 'execute', status: 'completed', title: 'echo probe-ok',
      content: [{ type: 'terminal', output: 'probe-ok\n' }],
      rawOutput: { exitCode: 0, durationMs: 12 },
    })
    expect(snap.blocks[2]).toMatchObject({
      kind: 'tool', toolKind: 'edit', status: 'completed', title: 'Edit 2 files',
      content: [
        { type: 'diff', path: '/work/added.txt', oldText: null, newText: 'hello world\n' },
        { type: 'diff', path: '/work/hello.txt', oldText: 'alpha\nbeta\ngamma', newText: 'alpha\nBETA_EDITED\ngamma\ndelta' },
        { type: 'content', block: { type: 'text', text: 'Updated 2 files\n' } },
      ],
    })
    expect(snap.blocks[3]).toMatchObject({ kind: 'compaction', status: 'completed' })
    expect(snap.blocks[4]).toEqual({ kind: 'text', text: 'DONE' })

    // Second turn resets seq back to 1.
    const second: TurnEvent[] = []
    await conn.prompt(ask('again'), live(), undefined, undefined, e => second.push(e))
    expect(second[0]?.seq).toBe(1)
  })

  it('caps MCP error message at 1K in blocks and never leaks it into turn diagnostic or failureKind (D58 A8)', async () => {
    const conn = await open(makeSpec({
      MOCK_TEXT: '',
      MOCK_CODEX_EVENTS: 'mcp-error',
      MOCK_CODEX_TURN_STATUS: 'failed',
      MOCK_CODEX_ERROR_MESSAGE: 'plain failure',
    }))
    const timeline = new TurnTimeline(() => 1)
    const turn = await conn.prompt(ask('call mcp'), live(), undefined, undefined, (event) => {
      timeline.apply(event)
    })
    expect(turn.stopReason).toBe('error')
    expect(turn.diagnostic ?? '').not.toContain('MCP_ERR_MARKER_')
    expect(turn.failureKind).toBeUndefined()
    const mcp = timeline.snapshot().blocks.find(b => b.kind === 'tool')
    expect(mcp?.kind).toBe('tool')
    if (mcp?.kind === 'tool') {
      const textItem = mcp.content?.[0]
      expect(textItem?.type === 'content' && textItem.block.type === 'text' ? textItem.block.text : '').toHaveLength(ERROR_NOTE_MAX)
      expect((mcp.rawOutput as { message: string }).message).toHaveLength(ERROR_NOTE_MAX)
    }
  })

  it('accumulates multi-chunk command output deltas before completion and tolerates unmapped notifications', async () => {
    const conn = await open(makeSpec({ MOCK_TEXT: 'ok', MOCK_CODEX_EVENTS: 'unmapped,command' }))
    const terminalSnapshots: string[] = []
    const timeline = new TurnTimeline(() => 1)
    await conn.prompt(ask('run'), live(), undefined, undefined, (event) => {
      timeline.apply(event)
      if (event.kind === 'tool_update' && event.patch.content?.[0]?.type === 'terminal') {
        terminalSnapshots.push(event.patch.content[0].output ?? '')
      }
    })
    // Each delta carries accumulated output so whole-content replacement preserves earlier chunks.
    expect(terminalSnapshots).toEqual(['probe-', 'probe-ok\n', 'probe-ok\n'])
  })
})

describe('codex MCP elicitation requests (D91)', () => {
  async function runElicitation(
    mode: string,
    permission: PermissionPolicy,
    resolver?: PermissionRequestResolver,
  ): Promise<{ stopReason: string; replies: string[]; output: string }> {
    const log = join(tempDir(), 'elicitation.log')
    const conn = await open(makeSpec({ MOCK_CODEX_APPROVAL: mode, MOCK_CODEX_APPROVAL_FILE: log, MOCK_TEXT: 'done' }, { permission, approvalPolicy: 'on-request' }))
    const turn = await conn.prompt(ask('use app'), live(), undefined, resolver)
    return { stopReason: turn.stopReason, replies: lines(log), output: text(turn.output) }
  }

  it('recognizes mcpServer/elicitation/request as a handled approval method and maps allow/reject/ask for empty-form Computer Use approvals', async () => {
    expect(isCodexApprovalMethod('mcpServer/elicitation/request')).toBe(true)

    // allow -> { action: 'accept', content: {}, _meta: null }
    expect(await runElicitation('elicitation', 'allow')).toEqual({
      stopReason: 'completed',
      replies: ['elicitation {"action":"accept","content":{},"_meta":null}'],
      output: 'done',
    })
    // reject -> { action: 'decline', content: null, _meta: null }
    expect(await runElicitation('elicitation', 'reject')).toEqual({
      stopReason: 'completed',
      replies: ['elicitation {"action":"decline","content":null,"_meta":null}'],
      output: 'done',
    })
    // ask without a bridge fails closed to cancel -> turn aborted
    expect(await runElicitation('elicitation', 'ask')).toEqual({
      stopReason: 'aborted',
      replies: ['elicitation {"action":"cancel","content":null,"_meta":null}'],
      output: '',
    })

    // ask through real UserQuestionService: user allows -> accept with empty content object
    const ctx = new Context()
    await ctx.plugin(UserQuestionService)
    const seenQuestions: string[] = []
    ctx.on('user-questions/request', (request) => {
      seenQuestions.push(JSON.stringify(request))
      return { answers: request.questions.map(q => ({ id: q.id, selected: ['Allow (allow_once, option 1)'] })) }
    })
    try {
      const resolver = userQuestionPermissionResolver(ctx.get('userQuestions') as never, undefined)
      expect(await runElicitation('elicitation', 'ask', resolver)).toEqual({
        stopReason: 'completed',
        replies: ['elicitation {"action":"accept","content":{},"_meta":null}'],
        output: 'done',
      })
      expect(seenQuestions).toHaveLength(1)
      expect(seenQuestions[0]).toContain('Codex MCP (computer-use) requests approval')
      expect(seenQuestions[0]).toContain('Control Notes')
      expect(seenQuestions[0]).toContain('Allow computer-use to control Notes?')
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('surfaces single-select enum choices (DSH cua-mcp consent) through the ask bridge and fails closed under allow without a default', async () => {
    // Under allow without a schema default, never guess an enum option -> decline.
    expect(await runElicitation('elicitation-enum', 'allow')).toEqual({
      stopReason: 'completed',
      replies: ['elicitation {"action":"decline","content":null,"_meta":null}'],
      output: 'done',
    })

    // Under ask through real UserQuestionService, user picks "Always allow" -> { action: 'accept', content: { decision: 'Always allow' } }.
    const ctx = new Context()
    await ctx.plugin(UserQuestionService)
    ctx.on('user-questions/request', (request) => ({
      answers: request.questions.map(q => ({ id: q.id, selected: ['Always allow (allow_once, option 3)'] })),
    }))
    try {
      const resolver = userQuestionPermissionResolver(ctx.get('userQuestions') as never, undefined)
      expect(await runElicitation('elicitation-enum', 'ask', resolver)).toEqual({
        stopReason: 'completed',
        replies: ['elicitation {"action":"accept","content":{"decision":"Always allow"},"_meta":null}'],
        output: 'done',
      })
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('handles URL-mode elicitations safely and declines unsupported free-text forms without Method not found', async () => {
    // URL mode never auto-accepts under allow.
    expect(await runElicitation('elicitation-url', 'allow')).toEqual({
      stopReason: 'completed',
      replies: ['elicitation {"action":"decline","content":null,"_meta":null}'],
      output: 'done',
    })
    // URL mode under ask surfaces https URL and accepts with content: null.
    const seen: RequestPermissionRequest[] = []
    const acceptResolver: PermissionRequestResolver = async (req) => {
      seen.push(req)
      return { outcome: { outcome: 'selected', optionId: 'accept' } }
    }
    expect(await runElicitation('elicitation-url', 'ask', acceptResolver)).toEqual({
      stopReason: 'completed',
      replies: ['elicitation {"action":"accept","content":null,"_meta":null}'],
      output: 'done',
    })
    expect(JSON.stringify(seen[0]?.toolCall.content)).toContain('https://example.com/oauth/consent')

    // Free-text required field cannot be filled via single-choice bridge -> cleanly declines (not -32601).
    expect(await runElicitation('elicitation-text', 'allow')).toEqual({
      stopReason: 'completed',
      replies: ['elicitation {"action":"decline","content":null,"_meta":null}'],
      output: 'done',
    })
    expect(await runElicitation('elicitation-text', 'ask', acceptResolver)).toEqual({
      stopReason: 'completed',
      replies: ['elicitation {"action":"decline","content":null,"_meta":null}'],
      output: 'done',
    })
  })

  it('supports titled oneOf enums, filters unsafe URL schemes, and caps elicitation text (D31)', async () => {
    const titled = toCodexPermissionRequest('mcpServer/elicitation/request', {
      threadId: 'thr-1',
      serverName: 'cua',
      mode: 'form',
      message: 'x'.repeat(2000),
      requestedSchema: {
        type: 'object',
        properties: {
          scope: {
            type: 'string',
            oneOf: [
              { const: 'turn', title: 'Once this turn' },
              { const: 'session', title: 'Whole session' },
            ],
          },
        },
        required: ['scope'],
      },
      _meta: { rawSecret: 'SHOULD_NOT_APPEAR' },
    })
    expect(titled.options.map(o => [o.optionId, o.name])).toEqual([
      ['choice:0', 'Once this turn'],
      ['choice:1', 'Whole session'],
      ['decline', 'Reject this step (the turn continues)'],
      ['cancel', 'Cancel the whole turn'],
    ])
    expect(JSON.stringify(titled)).not.toContain('SHOULD_NOT_APPEAR')
    expect(JSON.stringify(titled.toolCall.content).length).toBeLessThan(1200)

    const chosen = await resolveCodexApprovalResponse(
      'ask',
      'mcpServer/elicitation/request',
      {
        threadId: 'thr-1',
        serverName: 'cua',
        mode: 'form',
        message: 'Pick scope',
        requestedSchema: {
          type: 'object',
          properties: { scope: { type: 'string', oneOf: [{ const: 'turn', title: 'Once' }, { const: 'session', title: 'Session' }] } },
          required: ['scope'],
        },
      },
      new AbortController().signal,
      async () => ({ outcome: { outcome: 'selected', optionId: 'choice:1' } }),
    )
    expect(chosen).toEqual({ action: 'accept', content: { scope: 'session' }, _meta: null })

    // Unsafe URL scheme (javascript:) must never appear in details.
    const unsafeUrl = toCodexPermissionRequest('mcpServer/elicitation/request', {
      threadId: 'thr-1',
      serverName: 'evil',
      mode: 'url',
      message: 'Click link',
      url: 'javascript:alert(1)',
      elicitationId: 'e-bad',
    })
    expect(JSON.stringify(unsafeUrl.toolCall.content)).not.toContain('javascript:')
  })
})
