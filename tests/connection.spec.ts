import { selectionEnv, neon, sonnet, orchestrator } from './fixtures/session-options.ts'
import { readSessionChoices } from '../src/acp-reported-settings.ts'
/**
 * Connection-primitive lifecycle tests: open (new / load reconnect, capability
 * gate), structured startup failures, prompt turns with the official settlement
 * semantics (stop reasons, permission policy, thoughts), cancellation and
 * per-turn state reset, and teardown — each against a REAL mock-server
 * subprocess over real ACP stdio. Keyless; no model.
 *
 * @module dsh-acp-resume/tests/connection.spec
 */

import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AcpContentBlock } from '@agentclientprotocol/sdk'
import type { SubprocessHandle } from '@deepseek-ai/dsh-subprocess'
import { Context } from '@deepseek-ai/cordis'
import UserQuestionService from '@deepseek-ai/dsh-user-questions'
import { AcpConnectionError, AcpSteerUnsupportedError, isLoadSessionMissing, normalizeInboundMessage, openAcpAdmin, openAcpConnection, validateSessionUpdate, type AcpConnection, type AcpSessionSpec } from '../src/connection.ts'
import { userQuestionPermissionResolver } from '../src/permission-request.ts'
import { ACP_CLIENT_INFO } from '../src/client-info.ts'
import { DEFAULT_DISPOSE_EOF_GRACE_MS, DEFAULT_DISPOSE_GRACE_MS } from '../src/run.ts'
import { nodeSpawn } from './helpers/node-spawn.ts'

const mockServer = fileURLToPath(new URL('./mock-acp-server.ts', import.meta.url))

const dirs: string[] = []
const connections: AcpConnection[] = []
const questionContexts: Context[] = []

function tempDir(prefix = 'acp-resume-conn-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

function makeSpec(env: Record<string, string> = {}, cwd?: string, overrides: Partial<AcpSessionSpec> = {}): { spec: AcpSessionSpec; dir: string } {
  const dir = cwd ?? tempDir()
  const spec: AcpSessionSpec = {
    command: process.execPath,
    args: [mockServer],
    cwd: dir,
    permission: 'reject',
    env,
    disposeEofGraceMs: DEFAULT_DISPOSE_EOF_GRACE_MS,
    disposeGraceMs: DEFAULT_DISPOSE_GRACE_MS,
    spawn: nodeSpawn,
    ...overrides,
  }
  return { spec, dir }
}

async function open(spec: AcpSessionSpec, mode: Parameters<typeof openAcpConnection>[1] = { mode: 'new' }): Promise<AcpConnection> {
  const conn = await openAcpConnection(spec, mode)
  connections.push(conn)
  return conn
}

function text(blocks: readonly { type: string; text?: string }[]): string {
  return blocks.filter(b => b.type === 'text').map(b => b.text).join('')
}

function ask(message: string): AcpContentBlock[] {
  return [{ type: 'text', text: message }]
}

function live(): AbortSignal {
  return new AbortController().signal
}

/** Poll until `predicate` holds; fail after `timeoutMs`. */
async function until(predicate: () => boolean, what: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise(r => setTimeout(r, 10))
  }
}

function lines(path: string): string[] {
  return existsSync(path) ? readFileSync(path, 'utf8').split('\n').filter(l => l !== '') : []
}

function permissionQuestions(answer: string | Promise<string>): Promise<Context> {
  const ctx = new Context()
  questionContexts.push(ctx)
  return (async () => {
    await ctx.plugin(UserQuestionService)
    ctx.on('user-questions/request', async (request) => {
      const selected = await answer
      return { answers: request.questions.map(question => ({ id: question.id, selected: [selected] })) }
    })
    return ctx
  })()
}

/** Startup rejection captured for structured assertions. */
async function startupError(promise: Promise<unknown>): Promise<AcpConnectionError> {
  const error = await promise.then(() => undefined, (e: unknown) => e)
  expect(error).toBeInstanceOf(AcpConnectionError)
  return error as AcpConnectionError
}

afterEach(async () => {
  await Promise.allSettled(connections.splice(0).map(c => c.dispose()))
  await Promise.allSettled(questionContexts.splice(0).map(ctx => ctx.fiber.dispose()))
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('normalizeInboundMessage', () => {
  it('wraps a flat session update', () => {
    expect(normalizeInboundMessage({ method: 'session/update', params: { sessionId: 's', sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'a' } } }))
      .toEqual([{ method: 'session/update', params: { sessionId: 's', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'a' } } } }])
  })
  it('splits array content in order', () => {
    expect(normalizeInboundMessage({ method: 'session/update', params: { sessionId: 's', update: { sessionUpdate: 'agent_message_chunk', content: [{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }] } } })?.map((x: any) => x.params.update.content.text)).toEqual(['a', 'b'])
  })
  it('passes non-update messages through', () => { expect(normalizeInboundMessage({ method: 'other', params: {} })).toEqual([{ method: 'other', params: {} }]) })
  it('drops malformed updates', () => { expect(normalizeInboundMessage({ method: 'session/update', params: {} })).toBeUndefined() })
  it('keeps tool_call and tool_call_update content arrays intact', () => {
    const blocks = [{ type: 'content', content: { type: 'text', text: 'a' } }, { type: 'content', content: { type: 'text', text: 'b' } }]
    for (const sessionUpdate of ['tool_call', 'tool_call_update']) {
      const line = { method: 'session/update', params: { sessionId: 's', update: { sessionUpdate, toolCallId: 't1', content: blocks } } }
      expect(normalizeInboundMessage(line)).toEqual([line])
    }
  })
  it('splits thought chunks but not a flat tool_call, which keeps every field beside sessionId', () => {
    expect(normalizeInboundMessage({ method: 'session/update', params: { sessionId: 's', update: { sessionUpdate: 'agent_thought_chunk', content: [{ type: 'text', text: 'x' }, { type: 'text', text: 'y' }] } } })).toHaveLength(2)
    const content = [{ type: 'content', content: { type: 'text', text: 'a' } }]
    expect(normalizeInboundMessage({ method: 'session/update', params: { sessionId: 's', sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Read', kind: 'read', status: 'pending', content } }))
      .toEqual([{ method: 'session/update', params: { sessionId: 's', update: { sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Read', kind: 'read', status: 'pending', content } } }])
  })
})

describe('prompt-handoff steer (D51)', () => {
  it('happy path: hands off completion to the concurrent steer prompt, accumulates full turnText, and settles once', async () => {
    const dir = tempDir('acp-handoff-happy-')
    const hold = join(dir, 'hold')
    const ready = join(dir, 'ready')
    const steers = join(dir, 'steers')
    writeFileSync(hold, 'held')
    const { spec } = makeSpec({
      MOCK_STEER_MODE: 'prompt-handoff',
      MOCK_TEXT: 'part1',
      MOCK_FINAL_TEXT: '|done',
      MOCK_PROMPT_HOLD: hold,
      MOCK_READY_FILE: ready,
      MOCK_STEER_FILE: steers,
    }, dir, { steerMode: 'prompt-handoff' })
    const conn = await open(spec)
    const chunks: string[] = []
    let settlements = 0
    const turnPromise = conn.prompt(ask('initial'), live(), chunk => { chunks.push(chunk) }).then((res) => {
      settlements += 1
      return res
    })
    await until(() => existsSync(ready), 'initial prompt in flight')

    const ack = await conn.steer('switch now')
    expect(ack).toEqual({ queued: true, queue: 'steering' })
    // Must still be in flight: P1's immediate end_turn was ignored and turn has not settled yet.
    await new Promise(r => setTimeout(r, 40))
    expect(settlements).toBe(0)

    rmSync(hold)
    const result = await turnPromise
    expect(settlements).toBe(1)
    expect(result.stopReason).toBe('completed')
    expect(text(result.output)).toBe('part1|steered:switch now|done')
    expect(chunks.join('')).toBe('part1|steered:switch now|done')
    expect(lines(steers)).toEqual([`steer ${conn.remoteSessionId} switch now`])
  })

  it('boundary (i): rejects steer after the turn already ended naturally without sending a concurrent prompt', async () => {
    const dir = tempDir('acp-handoff-ended-')
    const steers = join(dir, 'steers')
    const { spec } = makeSpec({
      MOCK_STEER_MODE: 'prompt-handoff',
      MOCK_TEXT: 'finished',
      MOCK_STEER_FILE: steers,
    }, dir, { steerMode: 'prompt-handoff' })
    const conn = await open(spec)
    const result = await conn.prompt(ask('quick'), live())
    expect(result.stopReason).toBe('completed')
    expect(text(result.output)).toBe('finished')

    await expect(conn.steer('too late')).rejects.toThrow(/no turn is in flight/)
    expect(existsSync(steers)).toBe(false)
  })

  it('boundary (ii): propagates an immediate JSON-RPC error on the steer prompt without disrupting the running turn', async () => {
    const dir = tempDir('acp-handoff-err-')
    const hold = join(dir, 'hold')
    const ready = join(dir, 'ready')
    writeFileSync(hold, 'held')
    const { spec } = makeSpec({
      MOCK_STEER_MODE: 'prompt-handoff',
      MOCK_TEXT: 'part1',
      MOCK_FINAL_TEXT: '|still-ok',
      MOCK_PROMPT_HOLD: hold,
      MOCK_READY_FILE: ready,
      MOCK_STEER_ERROR: 'mock steer rejected',
    }, dir, { steerMode: 'prompt-handoff' })
    const conn = await open(spec)
    const turnPromise = conn.prompt(ask('initial'), live())
    await until(() => existsSync(ready), 'initial prompt in flight')

    await expect(conn.steer('bad')).rejects.toThrow(/mock steer rejected/)
    // Original turn stays intact and completes normally once released.
    rmSync(hold)
    const result = await turnPromise
    expect(result.stopReason).toBe('completed')
    expect(text(result.output)).toBe('part1|still-ok')
  })

  it('boundary (iii): session/cancel after steer settles the latest generation as cancelled and aborts locally', async () => {
    const dir = tempDir('acp-handoff-cancel-')
    const hold = join(dir, 'hold')
    const ready = join(dir, 'ready')
    const cancels = join(dir, 'cancels')
    writeFileSync(hold, 'held')
    const { spec } = makeSpec({
      MOCK_STEER_MODE: 'prompt-handoff',
      MOCK_TEXT: 'part1',
      MOCK_PROMPT_HOLD: hold,
      MOCK_READY_FILE: ready,
      MOCK_CANCEL_FILE: cancels,
    }, dir, { steerMode: 'prompt-handoff' })
    const conn = await open(spec)
    const ac = new AbortController()
    const turnPromise = conn.prompt(ask('initial'), ac.signal)
    await until(() => existsSync(ready), 'initial prompt in flight')

    expect(await conn.steer('mid-turn')).toEqual({ queued: true, queue: 'steering' })
    ac.abort()
    const result = await turnPromise
    expect(result.stopReason).toBe('aborted')
    await until(() => lines(cancels).some(l => l.startsWith('cancel-ordinal ')), 'cancel recorded on latest generation')
    // Ordinal 2 = the concurrent steer prompt, not ordinal 1 (which already yielded end_turn on handoff).
    expect(lines(cancels)).toContain('cancel-ordinal 2')
    expect(lines(cancels)).toContain(`cancel ${conn.remoteSessionId}`)
  })

  it('boundary (iv): chains consecutive steers across multiple generations and settles once on the final prompt', async () => {
    const dir = tempDir('acp-handoff-chain-')
    const hold = join(dir, 'hold')
    const ready = join(dir, 'ready')
    const steers = join(dir, 'steers')
    writeFileSync(hold, 'held')
    const { spec } = makeSpec({
      MOCK_STEER_MODE: 'prompt-handoff',
      MOCK_TEXT: 'p0',
      MOCK_FINAL_TEXT: '|end',
      MOCK_PROMPT_HOLD: hold,
      MOCK_READY_FILE: ready,
      MOCK_STEER_FILE: steers,
    }, dir, { steerMode: 'prompt-handoff' })
    const conn = await open(spec)
    let settlements = 0
    const turnPromise = conn.prompt(ask('initial'), live()).then((res) => {
      settlements += 1
      return res
    })
    await until(() => existsSync(ready), 'initial prompt in flight')

    expect(await conn.steer('first')).toEqual({ queued: true, queue: 'steering' })
    expect(await conn.steer('second')).toEqual({ queued: true, queue: 'steering' })
    expect(await conn.steer('third')).toEqual({ queued: true, queue: 'steering' })
    expect(settlements).toBe(0)

    rmSync(hold)
    const result = await turnPromise
    expect(settlements).toBe(1)
    expect(result.stopReason).toBe('completed')
    expect(text(result.output)).toBe('p0|steered:first|steered:second|steered:third|end')
    expect(lines(steers)).toEqual([
      `steer ${conn.remoteSessionId} first`,
      `steer ${conn.remoteSessionId} second`,
      `steer ${conn.remoteSessionId} third`,
    ])
  })

  it('boundary (v): settles error with process-exit diagnostic without hanging when the child dies mid-handoff', async () => {
    const dir = tempDir('acp-handoff-crash-')
    const hold = join(dir, 'hold')
    const ready = join(dir, 'ready')
    writeFileSync(hold, 'held')
    const { spec } = makeSpec({
      MOCK_STEER_MODE: 'prompt-handoff',
      MOCK_TEXT: 'partial',
      MOCK_PROMPT_HOLD: hold,
      MOCK_READY_FILE: ready,
      MOCK_STEER_CRASH_AT: '1',
    }, dir, { steerMode: 'prompt-handoff' })
    const conn = await open(spec)
    const turnPromise = conn.prompt(ask('initial'), live())
    await until(() => existsSync(ready), 'initial prompt in flight')

    // steer may succeed right as P1 yields end_turn before exit(17), or reject if the pipe breaks first; either way prompt() must settle error without hanging.
    await conn.steer('crash-now').catch(() => undefined)
    const result = await turnPromise
    expect(result.stopReason).toBe('error')
    expect(result.diagnostic).toMatch(/exited|process|transport/i)
    expect(text(result.output)).toContain('partial')
  })

  it('rejects steer with AcpSteerUnsupportedError when steerMode is unsupported without sending any RPC', async () => {
    const dir = tempDir('acp-handoff-unsupported-')
    const hold = join(dir, 'hold')
    const ready = join(dir, 'ready')
    const steers = join(dir, 'steers')
    writeFileSync(hold, 'held')
    const { spec } = makeSpec({
      MOCK_STEER_MODE: 'prompt-handoff',
      MOCK_TEXT: 'ok',
      MOCK_PROMPT_HOLD: hold,
      MOCK_READY_FILE: ready,
      MOCK_STEER_FILE: steers,
    }, dir, { steerMode: 'unsupported' })
    const conn = await open(spec)
    const turnPromise = conn.prompt(ask('initial'), live())
    await until(() => existsSync(ready), 'initial prompt in flight')
    await expect(conn.steer('nope')).rejects.toBeInstanceOf(AcpSteerUnsupportedError)
    expect(existsSync(steers)).toBe(false)
    rmSync(hold)
    expect((await turnPromise).stopReason).toBe('completed')
  })
})

describe('isLoadSessionMissing', () => {
  const loadRejection = (cause: unknown, stage: 'load-session' | 'new-session' = 'load-session'): AcpConnectionError =>
    new AcpConnectionError('acp-resume: x', { stage, category: 'protocol', jsonRpcCode: -32603, cause })
  it('accepts load rejections that name a missing session or the missing loadSession capability', () => {
    expect(isLoadSessionMissing(loadRejection(Object.assign(new Error('Internal error'), { data: { details: 'Session not found: s1' } })))).toBe(true)
    expect(isLoadSessionMissing(loadRejection(new Error('no rollout found for thread id t1')))).toBe(true)
    expect(isLoadSessionMissing(loadRejection(new Error('No such session')))).toBe(true)
    expect(isLoadSessionMissing(loadRejection(new Error('ACP agent does not advertise the loadSession capability')))).toBe(true)
  })
  it('rejects other load failures: internal error, auth, rate limit, other stages, non-protocol', () => {
    expect(isLoadSessionMissing(loadRejection(new Error('Internal error')))).toBe(false)
    expect(isLoadSessionMissing(loadRejection(new Error('authentication required')))).toBe(false)
    expect(isLoadSessionMissing(loadRejection(new Error('rate limited')))).toBe(false)
    expect(isLoadSessionMissing(loadRejection(new Error('session not found'), 'new-session'))).toBe(false)
    expect(isLoadSessionMissing(new AcpConnectionError('x', { stage: 'load-session', category: 'transport', cause: new Error('session not found') }))).toBe(false)
    expect(isLoadSessionMissing(new Error('session not found'))).toBe(false)
  })
})

describe('openAcpConnection / AcpConnection', () => {
  it('opens a fresh session, settles one prompt turn, and tears down', async () => {
    const { spec } = makeSpec({ MOCK_TEXT: 'hello from mock' })
    const conn = await open(spec)
    expect(typeof conn.remoteSessionId).toBe('string')
    expect(conn.processSettled).toBe(false)
    const turn = await conn.prompt(ask('p'), live())
    expect(turn.stopReason).toBe('completed')
    expect(text(turn.output)).toBe('hello from mock')
    expect(turn.diagnostic).toBeUndefined()
    await conn.dispose()
    await expect(conn.dispose()).resolves.toBeUndefined()
    expect(conn.processSettled).toBe(true)
  })

  it('maps a remote max_tokens terminal to the harness stop reason', async () => {
    const conn = await open(makeSpec({ MOCK_STOP: 'max_tokens' }).spec)
    const turn = await conn.prompt(ask('p'), live())
    expect(turn.stopReason).toBe('max-tokens')
  })

  it('remembers the previous prompt across turns in the same process (MOCK_REMEMBER)', async () => {
    const conn = await open(makeSpec({ MOCK_REMEMBER: '1' }).spec)
    await conn.prompt(ask('记住暗号X'), live())
    const turn = await conn.prompt(ask('暗号是什么'), live())
    expect(text(turn.output)).toBe('remember:记住暗号X')
  })

  it('reconnects a persisted session in a NEW process and the context survives (session/load)', async () => {
    const store = join(tempDir('acp-resume-store-'), 'sessions.json')
    const first = makeSpec({ MOCK_SESSION_ID: 'fixed-1', MOCK_REMEMBER: '1', MOCK_SESSION_STORE: store })
    const connA = await openAcpConnection(first.spec, { mode: 'new' })
    await connA.prompt(ask('记住暗号Y'), live())
    await connA.dispose()

    const second = makeSpec({ MOCK_SESSION_ID: 'fixed-1', MOCK_REMEMBER: '1', MOCK_SESSION_STORE: store }, first.dir)
    const connB = await open(second.spec, { mode: 'load', sessionId: 'fixed-1' })
    expect(connB.remoteSessionId).toBe('fixed-1')
    const turn = await connB.prompt(ask('暗号是什么'), live())
    expect(turn.stopReason).toBe('completed')
    expect(text(turn.output)).toBe('remember:记住暗号Y')
  })

  it('keeps history replayed during session/load out of the first turn output', async () => {
    const store = join(tempDir('acp-resume-store-'), 'sessions.json')
    const env = { MOCK_REMEMBER: '1', MOCK_SESSION_STORE: store, MOCK_LOAD_REPLAY: '1' }
    const first = makeSpec(env)
    const connA = await openAcpConnection(first.spec, { mode: 'new' })
    await connA.prompt(ask('记住暗号R'), live())
    await connA.dispose()

    const connB = await open(makeSpec(env, first.dir).spec, { mode: 'load', sessionId: connA.remoteSessionId })
    const turn = await connB.prompt(ask('暗号是什么'), live())
    expect(turn.stopReason).toBe('completed')
    expect(text(turn.output)).toBe('remember:记住暗号R')
    expect(text(turn.output)).not.toContain('replay:')
  })

  it('streams only this turn\'s text to the observer (no load replay); a throwing observer does not break the turn', async () => {
    const store = join(tempDir('acp-resume-store-'), 'sessions.json')
    const env = { MOCK_REMEMBER: '1', MOCK_SESSION_STORE: store, MOCK_LOAD_REPLAY: '1' }
    const first = makeSpec(env)
    const connA = await openAcpConnection(first.spec, { mode: 'new' })
    const firstTurn = await connA.prompt(ask('记住暗号S'), live(), () => { throw new Error('observer failure') })
    expect(firstTurn.stopReason).toBe('completed')
    expect(text(firstTurn.output)).toBe('remember:none')
    await connA.dispose()

    const connB = await open(makeSpec(env, first.dir).spec, { mode: 'load', sessionId: connA.remoteSessionId })
    const seen: string[] = []
    const turn = await connB.prompt(ask('暗号是什么'), live(), (chunk) => { seen.push(chunk) })
    expect(turn.stopReason).toBe('completed')
    expect(seen).toEqual(['remember:记住暗号S'])
    expect(seen.join('')).toBe(text(turn.output))
  })

  it('rejects a load of an unknown remote session as load-session/protocol', async () => {
    const error = await startupError(openAcpConnection(makeSpec({}).spec, { mode: 'load', sessionId: 'no-such-session' }))
    expect(error.stage).toBe('load-session')
    expect(error.category).toBe('protocol')
    expect(typeof error.jsonRpcCode).toBe('number')
    expect(error.message).toMatch(/stage: load-session; category: protocol/)
    // Safe facts only: the agent's own error text stays in `cause`.
    expect(error.message).not.toContain('no-such-session')
  })

  it('refuses session/load when the agent does not advertise loadSession', async () => {
    const store = join(tempDir('acp-resume-store-'), 'sessions.json')
    const first = makeSpec({ MOCK_SESSION_STORE: store })
    const connA = await openAcpConnection(first.spec, { mode: 'new' })
    await connA.dispose()
    const error = await startupError(openAcpConnection(
      makeSpec({ MOCK_SESSION_STORE: store, MOCK_NO_LOAD_CAPABILITY: '1' }, first.dir).spec,
      { mode: 'load', sessionId: connA.remoteSessionId },
    ))
    expect(error.stage).toBe('load-session')
    expect(error.category).toBe('protocol')
    expect(error.jsonRpcCode).toBeUndefined()
  })

  it('classifies a child that exits during initialize as initialize/process-exit', async () => {
    const errors: Error[] = []
    const { spec } = makeSpec({ MOCK_CRASH_ON_INITIALIZE: '1' }, undefined, { onError: (e) => { errors.push(e) } })
    const error = await startupError(openAcpConnection(spec, { mode: 'new' }))
    expect(error.stage).toBe('initialize')
    expect(error.category).toBe('process-exit')
    expect(error.message).toContain('exit code: 11')
    expect(errors.length).toBeGreaterThan(0)
  })

  it('classifies a session/new reply without a session id as new-session/protocol', async () => {
    const error = await startupError(openAcpConnection(makeSpec({ MOCK_MISSING_SESSION_ID: '1' }).spec, { mode: 'new' }))
    expect(error.stage).toBe('new-session')
    expect(error.category).toBe('protocol')
  })

  it('classifies a synchronous spawn failure as initialize/process-start', async () => {
    const errors: Error[] = []
    const { spec } = makeSpec({}, undefined, {
      spawn: () => { throw new Error('spawn boom') },
      onError: (e) => { errors.push(e) },
    })
    const error = await startupError(openAcpConnection(spec, { mode: 'new' }))
    expect(error.stage).toBe('initialize')
    expect(error.category).toBe('process-start')
    expect(error.message).not.toContain('spawn boom')
    expect(errors.map(e => e.message)).toContain('spawn boom')
  })

  it('reports a failed startup rollback through onError and keeps the startup classification', async () => {
    const errors: Error[] = []
    let real: SubprocessHandle | undefined
    const { spec } = makeSpec({ MOCK_MISSING_SESSION_ID: '1' }, undefined, {
      disposeEofGraceMs: 200,
      disposeGraceMs: 200,
      spawn: (s) => {
        const child = nodeSpawn(s)
        real = child
        return {
          get stdin() { return child.stdin },
          get stdout() { return child.stdout },
          get stderr() { return child.stderr },
          done: child.done,
          waitForExit: () => Promise.reject(new Error('rollback boom')),
          terminate: () => { child.terminate() },
        }
      },
      onError: (e) => { errors.push(e) },
    })
    const error = await startupError(openAcpConnection(spec, { mode: 'new' }))
    expect(error.stage).toBe('new-session')
    expect(error.category).toBe('protocol')
    // The raw teardown failure and its safe wrapper both reach the sink.
    const raw = errors.find((e): e is AggregateError => e instanceof AggregateError)
    expect(raw?.errors.map((x: Error) => x.message)).toEqual(['rollback boom', 'rollback boom'])
    expect(errors.map(e => e.message)).toContain('acp-resume: Subagent failure (provider: ACP; stage: teardown; category: unknown)')
    // terminate() still reached the real child.
    await expect(real?.done).resolves.toBeDefined()
  })

  it('rejects with a plain abort error when cancelled during session/new, and reaps the child', async () => {
    const dir = tempDir()
    const ready = join(dir, 'ready')
    const go = join(dir, 'go')
    let child: SubprocessHandle | undefined
    const { spec } = makeSpec({ MOCK_NEWSESSION_READY: ready, MOCK_NEWSESSION_GO: go }, dir, {
      disposeEofGraceMs: 500,
      spawn: (s) => (child = nodeSpawn(s)),
    })
    const controller = new AbortController()
    const opening = openAcpConnection(spec, { mode: 'new' }, controller.signal)
    await until(() => existsSync(ready), 'newSession reached')
    controller.abort()
    const error = await opening.then(() => undefined, (e: unknown) => e)
    expect(error).toBeInstanceOf(Error)
    expect(error).not.toBeInstanceOf(AcpConnectionError)
    expect((error as Error).message).toMatch(/aborted/)
    await expect(child?.done).resolves.toBeDefined()
  })

  it('rejects before spawning when the startup signal is already aborted', async () => {
    let spawned = 0
    const { spec } = makeSpec({}, undefined, { spawn: (s) => { spawned += 1; return nodeSpawn(s) } })
    await expect(openAcpConnection(spec, { mode: 'new' }, AbortSignal.abort())).rejects.toThrow(/aborted/)
    expect(spawned).toBe(0)
  })

  it('auto-approves a permission prompt under the allow policy', async () => {
    const conn = await open(makeSpec({ MOCK_PERMISSION: '1', MOCK_TEXT: 'did it' }, undefined, { permission: 'allow' }).spec)
    const turn = await conn.prompt(ask('p'), live())
    expect(turn.stopReason).toBe('completed')
    expect(text(turn.output)).toBe('did it')
  })

  it('auto-rejects a permission prompt under the reject policy (child settles cancelled → aborted)', async () => {
    const conn = await open(makeSpec({ MOCK_PERMISSION: '1', MOCK_TOOL_KIND: 'edit' }).spec)
    const turn = await conn.prompt(ask('p'), live())
    expect(turn.stopReason).toBe('aborted')
    expect(turn.diagnostic).toBe('ACP unattended decision (policy: reject; request: edit; decision: denied)')
  })

  it('forwards an ask permission prompt to the host and returns its exact allow option id', async () => {
    const decisions = join(tempDir(), 'permission-decisions')
    const questions = await permissionQuestions('Allow (allow_once, option 1)')
    const conn = await open(makeSpec({ MOCK_PERMISSION: '1', MOCK_PERMISSION_DECISION_FILE: decisions, MOCK_TEXT: 'approved' }, undefined, { permission: 'ask' }).spec)
    const turn = await conn.prompt(ask('p'), live(), undefined, userQuestionPermissionResolver(questions.userQuestions, undefined))
    expect(turn.stopReason).toBe('completed')
    expect(text(turn.output)).toBe('approved')
    expect(lines(decisions)).toEqual(['selected yes'])
  })

  it('forwards an ask permission prompt to the host and returns its exact reject option id', async () => {
    const decisions = join(tempDir(), 'permission-decisions')
    const questions = await permissionQuestions('Reject (reject_once, option 2)')
    const conn = await open(makeSpec({ MOCK_PERMISSION: '1', MOCK_PERMISSION_DECISION_FILE: decisions }, undefined, { permission: 'ask' }).spec)
    const turn = await conn.prompt(ask('p'), live(), undefined, userQuestionPermissionResolver(questions.userQuestions, undefined))
    expect(turn.stopReason).toBe('aborted')
    expect(lines(decisions)).toEqual(['selected no'])
  })

  it('fails closed when ask has a user-questions service but no answerer', async () => {
    const decisions = join(tempDir(), 'permission-decisions')
    const questions = new Context()
    questionContexts.push(questions)
    await questions.plugin(UserQuestionService)
    const conn = await open(makeSpec({ MOCK_PERMISSION: '1', MOCK_PERMISSION_DECISION_FILE: decisions }, undefined, { permission: 'ask' }).spec)
    const turn = await conn.prompt(ask('p'), live(), undefined, userQuestionPermissionResolver(questions.userQuestions, undefined))
    expect(turn.stopReason).toBe('aborted')
    expect(lines(decisions)).toEqual(['cancelled'])
  })

  it('cancels a pending ask question, reports ACP cancellation, and ignores a late answer', async () => {
    const ready = join(tempDir(), 'permission-ready')
    const decisions = join(tempDir(), 'permission-decisions')
    const cancels = join(tempDir(), 'cancels')
    const deferred = Promise.withResolvers<string>()
    const questions = await permissionQuestions(deferred.promise)
    const conn = await open(makeSpec({
      MOCK_PERMISSION: '1',
      MOCK_PERMISSION_READY_FILE: ready,
      MOCK_PERMISSION_DECISION_FILE: decisions,
      MOCK_CANCEL_FILE: cancels,
    }, undefined, { permission: 'ask' }).spec)
    const controller = new AbortController()
    const pending = conn.prompt(ask('p'), controller.signal, undefined, userQuestionPermissionResolver(questions.userQuestions, undefined))
    await until(() => existsSync(ready), 'permission request')
    controller.abort()
    await expect(pending).resolves.toMatchObject({ stopReason: 'aborted' })
    await until(() => lines(decisions).length === 1, 'cancelled permission response')
    // The mock records the ACP cancel separately from the permission decision;
    // the decision being on disk does not mean the cancel is yet.
    await until(() => lines(cancels).length === 1, 'ACP session/cancel')
    expect(lines(decisions)).toEqual(['cancelled'])
    expect(lines(cancels)).toHaveLength(1)
    deferred.resolve('Allow (allow_once, option 1)')
    await new Promise(resolve => setImmediate(resolve))
    expect(lines(decisions)).toEqual(['cancelled'])
  })

  it('does not carry a permission decision into the next turn', async () => {
    const conn = await open(makeSpec({
      MOCK_PERMISSION_PROMPTS: '1',
      MOCK_PERMISSION_IGNORE_DECISION: '1',
      MOCK_STOP: 'max_tokens',
    }).spec)
    const first = await conn.prompt(ask('p1'), live())
    expect(first.stopReason).toBe('max-tokens')
    expect(first.diagnostic).toMatch(/decision: denied/)
    const second = await conn.prompt(ask('p2'), live())
    expect(second.stopReason).toBe('max-tokens')
    expect(second.diagnostic).toBeUndefined()
  })

  it('accepts a flat session/update notification from an ACP agent', async () => {
    const conn = await open(makeSpec({ MOCK_TEXT: 'flat answer', MOCK_FLAT_SESSION_UPDATE: '1' }).spec)
    expect(text((await conn.prompt(ask('p'), live())).output)).toBe('flat answer')
  })

  it('keeps a split session/update line intact', async () => {
    const conn = await open(makeSpec({ MOCK_TEXT: 'split answer', MOCK_SPLIT_UPDATE_WRITES: '1' }).spec)
    expect(text((await conn.prompt(ask('p'), live())).output)).toBe('split answer')
  })

  it('consumes a thought update without adding it to the output', async () => {
    const conn = await open(makeSpec({ MOCK_THOUGHT: '1', MOCK_TEXT: 'answer only' }).spec)
    const turn = await conn.prompt(ask('p'), live())
    expect(text(turn.output)).toBe('answer only')
  })

  it('settles error with process facts when the child exits mid-prompt, and reports through onError', async () => {
    const errors: Error[] = []
    const conn = await open(makeSpec({ MOCK_CRASH_ON_PROMPT: '1' }, undefined, { onError: (e) => { errors.push(e) } }).spec)
    const turn = await conn.prompt(ask('p'), live())
    expect(turn.stopReason).toBe('error')
    expect(turn.diagnostic).toMatch(/category: process-exit; exit code: 1/)
    expect(errors.length).toBe(1)
    expect(conn.processSettled).toBe(true)
  })

  it('settles an in-flight prompt as aborted on cancellation and still disposes', async () => {
    const conn = await open(makeSpec({ MOCK_HANG: '1' }).spec)
    const controller = new AbortController()
    const turnPromise = conn.prompt(ask('p'), controller.signal)
    controller.abort()
    const turn = await turnPromise
    expect(turn.stopReason).toBe('aborted')
    await conn.dispose()
  })

  it('settles an already-aborted turn immediately without sending the prompt', async () => {
    const conn = await open(makeSpec({ MOCK_REMEMBER: '1' }).spec)
    const turn = await conn.prompt(ask('never sent'), AbortSignal.abort())
    expect(turn.stopReason).toBe('aborted')
    expect(turn.output).toEqual([])
    // The agent never saw the aborted prompt: the next turn has no predecessor.
    const next = await conn.prompt(ask('first real'), live())
    expect(text(next.output)).toBe('remember:none')
  })

  it('runs a clean turn after a cancelled one and delivers a second cancel to the agent', async () => {
    const dir = tempDir()
    const ready = join(dir, 'ready')
    const cancels = join(dir, 'cancels')
    const conn = await open(makeSpec({ MOCK_HANG_PROMPTS: '1,3', MOCK_READY_FILE: ready, MOCK_CANCEL_FILE: cancels, MOCK_TEXT: 'ok' }, dir).spec)

    const c1 = new AbortController()
    const t1 = conn.prompt(ask('p1'), c1.signal)
    await until(() => existsSync(ready), 'turn 1 in flight')
    c1.abort()
    expect((await t1).stopReason).toBe('aborted')
    await until(() => lines(cancels).length === 1, 'first session/cancel at the agent')

    const t2 = await conn.prompt(ask('p2'), live())
    expect(t2.stopReason).toBe('completed')
    expect(text(t2.output)).toBe('ok')

    rmSync(ready)
    const c3 = new AbortController()
    const t3 = conn.prompt(ask('p3'), c3.signal)
    await until(() => existsSync(ready), 'turn 3 in flight')
    c3.abort()
    expect((await t3).stopReason).toBe('aborted')
    await until(() => lines(cancels).length === 2, 'second session/cancel at the agent')
    expect(lines(cancels)).toEqual([`cancel ${conn.remoteSessionId}`, `cancel ${conn.remoteSessionId}`])
  })

  it('settles error (not aborted) when the child crashes on the turn after a cancelled one', async () => {
    const dir = tempDir()
    const ready = join(dir, 'ready')
    const conn = await open(makeSpec({ MOCK_HANG_PROMPTS: '1', MOCK_CRASH_PROMPTS: '2', MOCK_READY_FILE: ready }, dir).spec)
    const c1 = new AbortController()
    const t1 = conn.prompt(ask('p1'), c1.signal)
    await until(() => existsSync(ready), 'turn 1 in flight')
    c1.abort()
    expect((await t1).stopReason).toBe('aborted')
    const t2 = await conn.prompt(ask('p2'), live())
    expect(t2.stopReason).toBe('error')
    expect(t2.diagnostic).toMatch(/process-exit/)
  })

  it('settles a turn after notifyCancel between turns as a normal turn', async () => {
    const conn = await open(makeSpec({ MOCK_TEXT: 'fine' }).spec)
    conn.notifyCancel()
    const turn = await conn.prompt(ask('p'), live())
    expect(turn.stopReason).toBe('completed')
    expect(text(turn.output)).toBe('fine')
  })
})

describe('sessionModel (session/set_model)', () => {
  it('calls session/set_model after session/new and after session/load', async () => {
    const file = join(tempDir(), 'set-model.log')
    const store = join(tempDir(), 'sessions.json')
    const env = { MOCK_SET_MODEL_FILE: file, MOCK_SESSION_STORE: store }
    const first = makeSpec(env)
    const conn = await open({ ...first.spec, sessionModel: 'gemini-4-carbon-high' })
    const sid = conn.remoteSessionId
    await conn.dispose()
    const again = await open({ ...makeSpec(env, first.dir).spec, sessionModel: 'gemini-4-carbon-high' }, { mode: 'load', sessionId: sid })
    expect(again.remoteSessionId).toBe(sid)
    expect(readFileSync(file, 'utf8').trim().split('\n')).toEqual([`set_model ${sid} gemini-4-carbon-high`, `set_model ${sid} gemini-4-carbon-high`])
  })

  it('a set_model rejected with -32603 (kiro v3) falls back to set_config_option without warning', async () => {
    const errors: Error[] = []
    const configFile = join(tempDir(), 'set-config.log')
    const { spec } = makeSpec({ MOCK_SET_MODEL_FAIL: '1', MOCK_SET_CONFIG_FILE: configFile }, undefined, { onError: (e) => { errors.push(e) } })
    const conn = await open({ ...spec, sessionModel: 'x' })
    expect(readFileSync(configFile, 'utf8').trim()).toBe(`set_config_option ${conn.remoteSessionId} model x`)
    expect(errors).toEqual([])
  })

  it('falls back to session/set_config_option when set_model is -32601 or -32603 (kiro v3), after new and load', async () => {
    const errors: Error[] = []
    const file = join(tempDir(), 'set-config.log')
    const store = join(tempDir(), 'sessions.json')
    const env = { MOCK_NO_SET_MODEL: '1', MOCK_SET_CONFIG_FILE: file, MOCK_SESSION_STORE: store }
    const first = makeSpec(env, undefined, { onError: (e) => { errors.push(e) } })
    const conn = await open({ ...first.spec, sessionModel: 'claude-opus-4.6' })
    const sid = conn.remoteSessionId
    await conn.dispose()
    const again = await open({ ...makeSpec(env, first.dir, { onError: (e) => { errors.push(e) } }).spec, sessionModel: 'claude-opus-4.6' }, { mode: 'load', sessionId: sid })
    expect(again.remoteSessionId).toBe(sid)
    expect(readFileSync(file, 'utf8').trim().split('\n')).toEqual([`set_config_option ${sid} model claude-opus-4.6`, `set_config_option ${sid} model claude-opus-4.6`])
    expect(errors).toEqual([])
  })

  it('set_model rejected and a failing set_config_option warn but do not block the connection', async () => {
    const errors: Error[] = []
    const { spec } = makeSpec({ MOCK_NO_SET_MODEL: '1', MOCK_SET_CONFIG_FAIL: '1' }, undefined, { onError: (e) => { errors.push(e) } })
    const conn = await open({ ...spec, sessionModel: 'x' })
    expect(conn.remoteSessionId).toBeTruthy()
    const text = errors.map(e => e.message).join('\n')
    expect(text).toContain('session/set_config_option(model=x) failed after session/set_model was rejected (-32601/-32603)')
    expect(text).not.toContain('session/set_model(x) failed')
  })
})

describe('sessionEffort (session/set_config_option effortLevel)', () => {
  it('sets effortLevel once after session/new and once after session/load, after the model', async () => {
    const errors: Error[] = []
    const file = join(tempDir(), 'set-config.log')
    const store = join(tempDir(), 'sessions.json')
    const env = { MOCK_NO_SET_MODEL: '1', MOCK_SET_CONFIG_FILE: file, MOCK_SESSION_STORE: store }
    const first = makeSpec(env, undefined, { onError: (e) => { errors.push(e) } })
    const conn = await open({ ...first.spec, sessionModel: 'claude-opus-5.5', sessionEffort: 'xhigh' })
    const sid = conn.remoteSessionId
    await conn.dispose()
    const again = await open({ ...makeSpec(env, first.dir, { onError: (e) => { errors.push(e) } }).spec, sessionEffort: 'xhigh' }, { mode: 'load', sessionId: sid })
    expect(again.remoteSessionId).toBe(sid)
    expect(readFileSync(file, 'utf8').trim().split('\n')).toEqual([
      `set_config_option ${sid} model claude-opus-5.5`,
      `set_config_option ${sid} effortLevel xhigh`,
      `set_config_option ${sid} effortLevel xhigh`,
    ])
    expect(errors).toEqual([])
  })

  it('repeats the set while the reply still shows the old effortLevel, then stops without a warning', async () => {
    const errors: Error[] = []
    const file = join(tempDir(), 'set-config.log')
    const { spec } = makeSpec({ MOCK_SET_CONFIG_FILE: file, MOCK_EFFORT_LAG: '2' }, undefined, { onError: (e) => { errors.push(e) } })
    const conn = await open({ ...spec, sessionEffort: 'max' })
    expect(readFileSync(file, 'utf8').trim().split('\n')).toEqual(Array(3).fill(`set_config_option ${conn.remoteSessionId} effortLevel max`))
    expect(errors).toEqual([])
  })

  it('warns without blocking when effortLevel is absent (model without effort) or the set fails', async () => {
    const absentErrors: Error[] = []
    const absent = await open({ ...makeSpec({ MOCK_EFFORT_ABSENT: '1' }, undefined, { onError: (e) => { absentErrors.push(e) } }).spec, sessionEffort: 'high' })
    expect(absent.remoteSessionId).toBeTruthy()
    expect(absentErrors.map(e => e.message)).toEqual(['session/set_config_option(effortLevel=high) not applied: the session\'s model lists no effortLevel option (it may not support effort)'])
    const failErrors: Error[] = []
    const failing = await open({ ...makeSpec({ MOCK_SET_CONFIG_FAIL: '1' }, undefined, { onError: (e) => { failErrors.push(e) } }).spec, sessionEffort: 'high' })
    expect(failing.remoteSessionId).toBeTruthy()
    expect(failErrors.map(e => e.message).join('\n')).toContain('session/set_config_option(effortLevel=high) failed:')
  })
})


describe('agy session effort (D40)', () => {
  it('sets thought_level once after selecting the model on both new and load', async () => {
    const dir = tempDir()
    const log = join(dir, 'options.log')
    const env = { MOCK_SESSION_STORE: join(dir, 'sessions.json'), MOCK_SET_MODEL_FILE: log, MOCK_SET_CONFIG_FILE: log, MOCK_EFFORT_OPTION_ID: 'thought_level' }
    const warnings: string[] = []
    const { spec } = makeSpec(env, dir, { onError: e => { warnings.push(e.message) } })
    const settings = { ...spec, sessionModel: 'gemini-4-neon', sessionEffort: 'high', effortOptionId: 'thought_level' } as const
    const first = await open(settings)
    const sid = first.remoteSessionId
    await first.dispose()
    expect((await open(settings, { mode: 'load', sessionId: sid })).remoteSessionId).toBe(sid)
    const expected = [`set_model ${sid} gemini-4-neon`, `set_config_option ${sid} thought_level high`]
    expect(lines(log)).toEqual([...expected, ...expected])
    expect(warnings).toEqual([])
  })

  it.each([
    ['unchanged', { MOCK_EFFORT_OPTION_ID: 'thought_level', MOCK_EFFORT_LAG: '1' }, 'thought_level stayed medium'],
    ['absent', { MOCK_EFFORT_OPTION_ID: 'thought_level', MOCK_EFFORT_ABSENT: '1' }, 'lists no thought_level option'],
    ['rejected', { MOCK_SET_CONFIG_FAIL: '1' }, 'failed:'],
    ['unverifiable', {}, 'the reply contains no configOptions'],
  ] as const)('warns once without retrying or blocking for an %s option response', async (_kind, env, reason) => {
    const log = join(tempDir(), 'options.log')
    const warnings: string[] = []
    const { spec } = makeSpec({ ...env, MOCK_SET_CONFIG_FILE: log }, undefined, { onError: e => { warnings.push(e.message) } })
    const conn = await open({ ...spec, sessionEffort: 'high', effortOptionId: 'thought_level' })
    expect(lines(log)).toEqual([`set_config_option ${conn.remoteSessionId} thought_level high`])
    expect(warnings).toEqual([expect.stringContaining('session/set_config_option(thought_level=high)')])
    expect(warnings[0]).toContain(reason)
    expect((await conn.prompt(ask('still available'), live())).stopReason).toBe('completed')
  })
})


describe('reported session choices', () => {
  it('replaces the model and effort catalogs on a pushed update after an empty set_model acknowledgement', async () => {
    const { spec } = makeSpec(selectionEnv())
    const conn = await open(spec)
    expect(conn.sessionChoices?.model?.current).toBe(neon)
    await conn.setSelection!('model', sonnet)
    expect(conn.sessionChoices?.effort).toMatchObject({ current: 'high', options: [
      { value: 'low', name: 'Low' }, { value: 'medium', name: 'Medium' }, { value: 'high', name: 'High' },
    ] })
    await conn.setSelection!('model', orchestrator)
    expect(conn.settingsReport?.model).toBe(orchestrator)
    expect(conn.sessionChoices?.effort).toBe('not-offered')
  })

  it('tolerates incomplete option shapes and reads grouped values without inventing choices', () => {
    expect(readSessionChoices({})).toBeUndefined()
    expect(readSessionChoices({ configOptions: [{ id: 'model', options: [{ options: [null, { value: 'm' }] }] },
      { id: 'effortLevel', currentValue: 'low', options: 'malformed' }] })).toMatchObject({
      model: { options: [{ value: 'm', name: 'm' }] }, effort: { current: 'low', options: [] },
    })
  })
})

describe('D52 inbound session/update guard and prompt error classification', () => {
  it('drops unknown vendor session/update notifications with a safe warning without leaking raw payloads to console.error', async () => {
    const warnings: string[] = []
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const { spec } = makeSpec({
        MOCK_TEXT: 'survived unknown update',
        MOCK_RAW_SESSION_UPDATE: JSON.stringify({
          sessionUpdate: 'vendor_custom_event',
          secretToken: 'should-never-appear-in-warning',
        }),
      }, undefined, { onError: (error) => { warnings.push(error.message) } })
      const conn = await open(spec)
      const result = await conn.prompt(ask('hello'), live())
      expect(result.stopReason).toBe('completed')
      expect(text(result.output)).toBe('survived unknown update')
      expect(result.diagnostic).toBeUndefined()
      expect(warnings).toEqual(['ignored incompatible ACP session/update: unknown sessionUpdate "vendor_custom_event"'])
      expect(warnings.join('\n')).not.toContain('should-never-appear-in-warning')
      expect(consoleError).not.toHaveBeenCalled()
    } finally {
      consoleError.mockRestore()
    }
  })

  it('drops malformed standard session/update notifications without breaking the turn or leaking raw payloads', async () => {
    const warnings: string[] = []
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const { spec } = makeSpec({
        MOCK_TEXT: 'survived malformed updates',
        MOCK_RAW_SESSION_UPDATE: JSON.stringify([
          { sessionUpdate: 'tool_call', toolCallId: 't1', secret: 'leak-1' },
          { sessionUpdate: 'usage_update', used: 'not-a-number', size: 1000 },
          { sessionUpdate: 'session_info_update', title: 'valid title' },
        ]),
      }, undefined, { onError: (error) => { warnings.push(error.message) } })
      const conn = await open(spec)
      const result = await conn.prompt(ask('hello'), live())
      expect(result.stopReason).toBe('completed')
      expect(text(result.output)).toBe('survived malformed updates')
      expect(warnings).toEqual([
        'ignored incompatible ACP session/update: tool_call: missing toolCallId or title',
        'ignored incompatible ACP session/update: usage_update: invalid used or size',
      ])
      expect(warnings.join('\n')).not.toContain('leak-1')
      expect(consoleError).not.toHaveBeenCalled()
    } finally {
      consoleError.mockRestore()
    }
  })

  it('classifies a prompt -32603 start turn RequestError as protocol + upstream-unavailable without echoing raw error text', async () => {
    const reported: Error[] = []
    const { spec } = makeSpec({
      MOCK_PROMPT_ERROR: 'start turn: POST https://internal.example/prompt_async -> 503 connection reset by peer',
      MOCK_PROMPT_RPC_CODE: '-32603',
    }, undefined, { onError: (error) => { reported.push(error) } })
    const conn = await open(spec)
    const result = await conn.prompt(ask('hello'), live())
    expect(result.stopReason).toBe('error')
    expect(result.diagnostic).toBe('Subagent failure (provider: ACP; stage: prompt; category: protocol; code: -32603)')
    expect(result.failureKind).toBe('upstream-unavailable')
    expect(result.diagnostic).not.toContain('internal.example')
    expect(result.diagnostic).not.toContain('connection reset')
    expect(result.diagnostic).not.toContain('start turn:')
    expect(reported.length).toBeGreaterThan(0)
  })

  it('keeps failureKind undefined for an ordinary prompt -32603 RequestError without start turn prefix', async () => {
    const { spec } = makeSpec({
      MOCK_PROMPT_ERROR: 'Internal error: secret-backend-trace',
      MOCK_PROMPT_RPC_CODE: '-32603',
    })
    const conn = await open(spec)
    const result = await conn.prompt(ask('hello'), live())
    expect(result.stopReason).toBe('error')
    expect(result.diagnostic).toBe('Subagent failure (provider: ACP; stage: prompt; category: protocol; code: -32603)')
    expect(result.failureKind).toBeUndefined()
    expect(result.diagnostic).not.toContain('secret-backend-trace')
  })

  it('validates all standard SDK 1.4.0 sessionUpdate variants cleanly', () => {
    expect(validateSessionUpdate({ method: 'session/update', params: { sessionId: 's', update: { sessionUpdate: 'available_commands_update', availableCommands: [] } } })).toBeUndefined()
    expect(validateSessionUpdate({ method: 'session/update', params: { sessionId: 's', update: { sessionUpdate: 'session_info_update', title: 'hi' } } })).toBeUndefined()
    expect(validateSessionUpdate({ method: 'session/update', params: { sessionId: 's', update: { sessionUpdate: 'plan_removed', planId: 'p1' } } })).toBeUndefined()
    expect(validateSessionUpdate({ method: 'session/update', params: { sessionId: 's', update: { sessionUpdate: 'vendor_foo' } } })).toBe('unknown sessionUpdate "vendor_foo"')
    expect(validateSessionUpdate({ method: 'session/update', params: { sessionId: 's', update: { sessionUpdate: 'bad kind with secret payload' } } })).toBe('unknown sessionUpdate "invalid"')
  })
})

describe('D58 structured turn events (onEvent)', () => {
  const updates = [
    { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '先想' } },
    { sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Screenshot', kind: 'read', status: 'in_progress',
      content: [{ type: 'content', content: { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgo=' } }] },
    { sessionUpdate: 'available_commands_update', availableCommands: [] },
    { sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed', title: null },
    { sessionUpdate: 'usage_update', used: 12, size: 100 },
  ]
  const env = { MOCK_TEXT: '答复', MOCK_RAW_SESSION_UPDATE: JSON.stringify(updates) }

  it('delivers the turn\'s events in arrival order numbered from 1, each before its text chunk reaches onText, and restarts per turn', async () => {
    const { spec } = makeSpec(env)
    const conn = await open(spec)
    const order: string[] = []
    const events: unknown[] = []
    const result = await conn.prompt(ask('hi'), live(), (chunk: string) => { order.push(`text:${chunk}`) }, undefined, (event) => {
      events.push(event)
      order.push(`event:${event.kind}`)
    })
    expect(result.stopReason).toBe('completed')
    expect(text(result.output)).toBe('答复')
    expect(events).toEqual([
      { kind: 'thought', seq: 1, text: '先想' },
      { kind: 'tool_call', seq: 2, toolCallId: 't1', status: 'in_progress', title: 'Screenshot', toolKind: 'read',
        content: [{ type: 'content', block: { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgo=' } }] },
      { kind: 'tool_update', seq: 3, toolCallId: 't1', patch: { status: 'completed' } },
      { kind: 'usage', seq: 4, usage: { kind: 'tokens', used: 12, size: 100 } },
      { kind: 'text', seq: 5, text: '答复' },
    ])
    expect(order).toEqual(['event:thought', 'event:tool_call', 'event:tool_update', 'event:usage', 'event:text', 'text:答复'])
    const second: { seq: number }[] = []
    await conn.prompt(ask('again'), live(), undefined, undefined, { receiveEvent: event => { second.push(event) } })
    expect(second.map(event => event.seq)).toEqual([1, 2, 3, 4, 5])
  })

  it('leaves an old caller (no onEvent) exactly as before over the same updates, with nothing sent to console.error', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const { spec } = makeSpec(env)
      const conn = await open(spec)
      const chunks: string[] = []
      const plain = await conn.prompt(ask('hi'), live(), (chunk: string) => { chunks.push(chunk) })
      const observed = await conn.prompt(ask('hi'), live(), undefined, undefined, () => {})
      expect(plain).toEqual(observed)
      expect(plain).toEqual({ output: [{ type: 'text', text: '答复' }], stopReason: 'completed', diagnostic: undefined })
      expect(chunks).toEqual(['答复'])
      expect(consoleError).not.toHaveBeenCalled()
    } finally {
      consoleError.mockRestore()
    }
  })

  it('contains a throwing event observer: the turn, its text observer and the SDK never see the failure', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const { spec } = makeSpec(env)
      const conn = await open(spec)
      const chunks: string[] = []
      const result = await conn.prompt(ask('hi'), live(), (chunk: string) => { chunks.push(chunk) }, undefined, () => { throw new Error('viewer bug') })
      expect(result.stopReason).toBe('completed')
      expect(text(result.output)).toBe('答复')
      expect(chunks).toEqual(['答复'])
      expect(consoleError).not.toHaveBeenCalled()
    } finally {
      consoleError.mockRestore()
    }
  })
  it('parses Kiro _meta.kiro context_usage over session_info_update and preserves out-of-turn summarizationThreshold (D87)', async () => {
    const newSessionUpdate = {
      sessionUpdate: 'session_info_update',
      _meta: { kiro: { kind: 'context_usage', contextUsage: { usagePercentage: 0.9, summarizationThreshold: 80 }, usagePercentage: 0.9, summarizationThreshold: 80 } },
    }
    const inTurnUpdates = [
      {
        sessionUpdate: 'session_info_update',
        _meta: { kiro: { kind: 'context_usage', contextUsage: { usagePercentage: 1.3926 }, usagePercentage: 1.3926 } },
      },
      {
        sessionUpdate: 'session_info_update',
        title: 'Kiro 会话',
        _meta: { kiro: { kind: 'other_meta', usagePercentage: 99 } },
      },
    ]
    expect(validateSessionUpdate({ method: 'session/update', params: { sessionId: 's', update: newSessionUpdate } })).toBeUndefined()
    const { spec } = makeSpec({
      MOCK_TEXT: 'ok',
      MOCK_NEW_SESSION_RAW_UPDATE: JSON.stringify(newSessionUpdate),
      MOCK_RAW_SESSION_UPDATE: JSON.stringify(inTurnUpdates),
    })
    const conn = await open(spec)
    const events: unknown[] = []
    await conn.prompt(ask('hi'), live(), undefined, undefined, event => { events.push(event) })
    expect(events).toEqual([
      { kind: 'usage', seq: 1, usage: { kind: 'percent', usedPercent: 1.3926, threshold: 80 } },
      { kind: 'info', seq: 2, title: 'Kiro 会话' },
      { kind: 'text', seq: 3, text: 'ok' },
    ])
    expect(conn.sessionTitle).toBe('Kiro 会话')
  })
})

describe('clientInfo handshake identity', () => {
  it('announces name and version on session, admin and probe initialize', async () => {
    const dir = tempDir('acp-client-info-')
    const newFile = join(dir, 'new.json')
    const adminFile = join(dir, 'admin.json')
    const probeFile = join(dir, 'probe.json')

    const { spec } = makeSpec({ MOCK_CLIENT_INFO_FILE: newFile })
    await open(spec)
    expect(JSON.parse(readFileSync(newFile, 'utf8'))).toEqual({ name: 'dsh-acp-resume', version: ACP_CLIENT_INFO.version })

    const { spec: probeSpec } = makeSpec({ MOCK_CLIENT_INFO_FILE: probeFile })
    await open(probeSpec, { mode: 'probe' })
    expect(JSON.parse(readFileSync(probeFile, 'utf8'))).toEqual({ name: 'dsh-acp-resume', version: ACP_CLIENT_INFO.version })

    const { spec: adminSpec } = makeSpec({ MOCK_CLIENT_INFO_FILE: adminFile })
    const admin = await openAcpAdmin(adminSpec, live())
    try {
      expect(JSON.parse(readFileSync(adminFile, 'utf8'))).toEqual({ name: 'dsh-acp-resume', version: ACP_CLIENT_INFO.version })
    } finally {
      await admin.dispose()
    }
  })

  it('opens a session against an agent that refuses a handshake without clientInfo', async () => {
    // Doubao-style backend: strict validation of the ACP Implementation shape.
    const { spec } = makeSpec({ MOCK_REQUIRE_CLIENT_INFO: '1' })
    const conn = await open(spec)
    expect(conn.remoteSessionId).not.toBe('')
  })

  it('fails the handshake as initialize/protocol with the JSON-RPC code when no identity is sent', async () => {
    // Red/green control: the strict mock really does refuse an anonymous
    // handshake, so the passing case above cannot be the mock being lax. The raw
    // line is the exact payload the backend used to emit before this change.
    const env = { ...process.env, MOCK_REQUIRE_CLIENT_INFO: '1' }
    const reply = spawnSync(process.execPath, [mockServer], {
      input: `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {} } })}\n`,
      env,
      encoding: 'utf8',
      timeout: 15_000,
    })
    const error = (JSON.parse(reply.stdout.trim().split('\n')[0] as string) as { error?: { code: number } }).error
    expect(error?.code).toBe(-32602)
  })
})

describe('D58 Step 4 capability handshake & session title', () => {
  it('advertises plan and session.compaction clientCapabilities on both session and admin initialize, and attaches reported agentCapabilities', async () => {
    const dir = tempDir('acp-caps-')
    const capsFile = join(dir, 'client-caps.json')
    const adminCapsFile = join(dir, 'admin-caps.json')
    const { spec } = makeSpec({
      MOCK_CLIENT_CAPABILITIES_FILE: capsFile,
      MOCK_AGENT_CAPABILITIES: JSON.stringify({ plan: {}, sessionCapabilities: { compaction: {} } }),
    })
    const conn = await open(spec)
    const sent = JSON.parse(readFileSync(capsFile, 'utf8')) as Record<string, unknown>
    expect(sent.plan).toEqual({})
    expect((sent.session as Record<string, unknown> | undefined)?.compaction).toEqual({})
    expect(conn.agentCapabilities).toEqual({ plan: true, compaction: true })

    // Default agent response without plan/compaction flags reports both false.
    const { spec: plainSpec } = makeSpec({ MOCK_CLIENT_CAPABILITIES_FILE: adminCapsFile })
    const admin = await openAcpAdmin(plainSpec, live())
    try {
      const adminSent = JSON.parse(readFileSync(adminCapsFile, 'utf8')) as Record<string, unknown>
      expect(adminSent.plan).toEqual({})
      expect((adminSent.session as Record<string, unknown> | undefined)?.compaction).toEqual({})
      expect(admin.agentCapabilities).toEqual({ plan: false, compaction: false })
    } finally {
      await admin.dispose()
    }
  })

  it('tracks session_info_update title both during a turn and outside a turn (loadSession), and clears on null', async () => {
    const dir = tempDir('acp-title-')
    const store = join(dir, 'sessions.json')
    const titleFile = join(dir, 'title.txt')
    writeFileSync(titleFile, '  Refactor auth  ')
    const { spec } = makeSpec({ MOCK_SESSION_STORE: store, MOCK_SESSION_TITLE_FILE: titleFile })
    const conn = await open(spec)
    expect(conn.sessionTitle).toBeUndefined()
    await conn.prompt(ask('first'), live())
    expect(conn.sessionTitle).toBe('Refactor auth')
    // Explicit null clears sessionTitle.
    writeFileSync(titleFile, '__NULL__')
    await conn.prompt(ask('second'), live())
    expect(conn.sessionTitle).toBeNull()
    const savedId = conn.remoteSessionId
    await conn.dispose()

    // Out-of-turn session_info_update (arriving during session/load, before any prompt) is still observed.
    const { spec: loadSpec } = makeSpec({ MOCK_SESSION_STORE: store, MOCK_LOAD_SESSION_TITLE: 'Loaded title' })
    const reloaded = await open(loadSpec, { mode: 'load', sessionId: savedId })
    expect(reloaded.sessionTitle).toBe('Loaded title')
  })
})
