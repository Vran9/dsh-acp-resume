/**
 * D93 host regressions for the D89 direct chat:
 * - `direct` survives a restart (new pool + panel over the same registry): the
 *   next sidebar send still skips the owner job, for backend and role starts.
 * - Without a known session workspace, `start` opens in the home directory,
 *   never the host process directory (the DSH profile directory in the app).
 * - A direct send during a session-setting change is refused instead of being
 *   accepted and silently dropped by the unawaited `pool.send`.
 *
 * @module dsh-acp-resume/tests/d93-direct-chat-audit-host.spec
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AcpSessionPool, type BackendSpec } from '../src/pool.js'
import { AcpResumePanelService, type PanelChatDeps } from '../src/panel.js'
import type { ChatJobsFace } from '../src/tools.js'
import { nodeSpawn } from './helpers/node-spawn.js'

const MOCK_SERVER = resolve(import.meta.dirname, 'mock-acp-server.ts')
const OWNER_A = 'session-aaaa1111-1111-4111-8111-111111111111'

const tempDirs: string[] = []
const pools: AcpSessionPool[] = []
const contexts: Context[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makePool(registryPath: string, env: Record<string, string>): AcpSessionPool {
  const pool = new AcpSessionPool({
    specBase: {
      command: process.execPath,
      args: [MOCK_SERVER],
      permission: 'reject',
      env,
      disposeEofGraceMs: 500,
      disposeGraceMs: 500,
      spawn: nodeSpawn,
    },
    registryPath,
    idleTimeoutMs: 60_000,
  })
  pools.push(pool)
  return pool
}

function makeService(pool: AcpSessionPool, workspaceDirFor?: (id: string) => string | undefined, panelChat?: PanelChatDeps): AcpResumePanelService {
  const ctx = new Context()
  contexts.push(ctx)
  return new AcpResumePanelService(ctx, pool, undefined, undefined, workspaceDirFor, () => true, undefined, panelChat)
}

/** A cold blank owner: any job mount is refused, as `jobs.start` does for an owner without a live Agent. */
function coldJobs(): ChatJobsFace {
  return {
    start() { throw Object.assign(new Error('owner session is not live'), { code: 'JOB_OWNER_NOT_LIVE' }) },
  }
}

async function waitUntil(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate() && Date.now() < deadline) await new Promise(r => setTimeout(r, 15))
  expect(predicate()).toBe(true)
}

afterEach(async () => {
  while (pools.length > 0) await pools.pop()!.disposeAll()
  while (contexts.length > 0) await contexts.pop()!.fiber.dispose()
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

describe('D93 direct chat host fixes', () => {
  it('a direct chat stays direct after a restart: the next sidebar send mounts no owner job (backend and role starts)', async () => {
    const ws = makeTempDir('d93-ws-')
    mkdirSync(join(ws, '.agents'), { recursive: true })
    writeFileSync(join(ws, '.agents', 'acp-team.yml'), 'version: 1\nroles:\n  - name: reviewer\n')
    const stateDir = makeTempDir('d93-reg-')
    const registryPath = join(stateDir, 'registry.json')
    const store = join(stateDir, 'mock-sessions.json')
    const workspaceDirFor = (id: string): string | undefined => (id === OWNER_A ? ws : undefined)

    const before = makePool(registryPath, { MOCK_TEXT: 'answer', MOCK_SESSION_STORE: store })
    const firstPanel = makeService(before, workspaceDirFor)
    const plain = await firstPanel.start(OWNER_A)
    const role = await firstPanel.start(OWNER_A, { role: 'reviewer' })
    const saved = JSON.parse(readFileSync(registryPath, 'utf8')) as { sessions: { chatId: string; direct?: unknown }[] }
    expect(saved.sessions.filter(row => row.direct === true).map(row => row.chatId).sort()).toEqual([plain.chatId, role.chatId].sort())
    await before.disposeAll()

    // "Restart": a new pool and panel service over the same registry, with a cold owner session.
    const after = makePool(registryPath, { MOCK_TEXT: 'after restart', MOCK_SESSION_STORE: store })
    const jobs = coldJobs()
    const jobsSpy = vi.spyOn(jobs, 'start')
    const panel = makeService(after, workspaceDirFor, { jobs: () => jobs })
    expect(panel.list().filter(chat => chat.direct === true).map(chat => chat.chatId).sort()).toEqual([plain.chatId, role.chatId].sort())
    expect(panel.turns(plain.chatId, 5).chat.direct).toBe(true)

    for (const chatId of [plain.chatId, role.chatId]) {
      await expect(panel.send(chatId, '重启后接着聊', OWNER_A)).resolves.toEqual({ direct: true })
      await waitUntil(() => after.turnEntries(chatId).some(entry => entry.kind === 'turn' && entry.message === '重启后接着聊'))
      expect(after.turnEntries(chatId).at(-1)).toMatchObject({ kind: 'turn', stopReason: 'completed', freshSession: false })
    }
    expect(jobsSpy).not.toHaveBeenCalled()

    // A chat the main model dispatched (no direct flag) keeps isDirect === false;
    // under D94 default sidebar send stays quiet on cold owners, while opt-in notifyOwner: true refuses honestly.
    const dispatched = await after.start(ws, undefined, { ownerSessionId: OWNER_A })
    expect(after.isDirect(dispatched.chatId)).toBe(false)
    await expect(panel.send(dispatched.chatId, '派工会话同步', OWNER_A, true)).rejects.toMatchObject({ code: 'acp-resume/owner-not-live' })
    await expect(panel.send(dispatched.chatId, '派工会话静默', OWNER_A)).resolves.toEqual({ direct: true })
    await waitUntil(() => after.turnEntries(dispatched.chatId).some(entry => entry.kind === 'turn' && entry.message === '派工会话静默'))
  })

  it('without a known session workspace, start opens the chat in the home directory, not the host process directory', async () => {
    const registryPath = join(makeTempDir('d93-reg-'), 'registry.json')
    const pool = makePool(registryPath, { MOCK_TEXT: 'ok' })
    const panel = makeService(pool, () => undefined)
    expect(process.cwd()).not.toBe(homedir())

    const { chatId } = await panel.start(OWNER_A)
    expect(pool.chatInfo(chatId)?.cwd).toBe(homedir())
  })

  it('a direct send while the chat changes a session setting is refused, not accepted and dropped', async () => {
    const registryPath = join(makeTempDir('d93-reg-'), 'registry.json')
    const pool = makePool(registryPath, { MOCK_TEXT: 'ok' })
    const panel = makeService(pool)
    const { chatId } = await panel.start(OWNER_A)
    // Hold the live chat inside a setting change, as `setChatModel` does while its RPC runs.
    const live = (pool as unknown as { live: Map<string, { changing?: boolean }> }).live.get(chatId)!
    live.changing = true

    const sent = panel.send(chatId, '改模型时发的', OWNER_A)
    await expect(sent).rejects.toBeInstanceOf(RemoteError)
    await expect(sent).rejects.toMatchObject({ code: 'gateway/bad-request' })

    live.changing = false
    await expect(panel.send(chatId, '改完再发', OWNER_A)).resolves.toEqual({ direct: true })
    await waitUntil(() => pool.turnEntries(chatId).length === 1)
    expect(pool.turnEntries(chatId)[0]).toMatchObject({ kind: 'turn', message: '改完再发' })
  })
})
