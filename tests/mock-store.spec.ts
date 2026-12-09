/**
 * The mock's shared session store under concurrent processes (D68). Mock
 * processes of one pool share `MOCK_SESSION_STORE` and each reads it once at
 * startup; a write that truncates the store before filling it let a sibling
 * starting at that moment read an empty file and exit before `initialize` —
 * the full-suite flake of `workflow.spec` (a role of a parallel step failing
 * with `stage: initialize; category: process-exit`). `MOCK_STORE_HOLD` freezes
 * one process in the middle of a store write, deterministically, so the test
 * does not depend on scheduler timing. Keyless; no model.
 *
 * @module dsh-acp-resume/tests/mock-store.spec
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, expect, it } from 'vitest'
import { AcpSessionPool } from '../src/pool.ts'
import { nodeSpawn } from './helpers/node-spawn.ts'

const mockServer = fileURLToPath(new URL('./mock-acp-server.ts', import.meta.url))
const dirs: string[] = []
const pools: AcpSessionPool[] = []

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

afterEach(async () => {
  await Promise.allSettled(pools.splice(0).map(pool => pool.disposeAll()))
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function makePool(env: Record<string, string>): AcpSessionPool {
  const pool = new AcpSessionPool({
    specBase: { command: process.execPath, args: [mockServer], permission: 'reject', env, disposeEofGraceMs: 500, disposeGraceMs: 500, spawn: nodeSpawn },
    registryPath: join(tempDir('acp-resume-store-reg-'), 'registry.json'),
    idleTimeoutMs: 600_000,
  })
  pools.push(pool)
  return pool
}

async function until(predicate: () => boolean, what: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

it('lets a sibling process start while another is in the middle of writing the shared store, and keeps the store whole (D68)', async () => {
  const dir = tempDir('acp-resume-store-')
  const store = join(dir, 's.json')
  const hold = join(dir, 'hold')
  // A store that already holds a session, as after a role's first turn.
  writeFileSync(store, JSON.stringify({ 'sess-earlier': { cwd: dir, prompts: ['earlier'] } }))
  const writer = makePool({ MOCK_SESSION_STORE: store, MOCK_STORE_HOLD: hold })
  const reader = makePool({ MOCK_SESSION_STORE: store })

  writeFileSync(hold, 'hold')
  const writing = writer.start(dir)
  await until(() => existsSync(`${hold}.held`), 'the writer to be held inside its store write')
  // A sibling starting now loads the store at startup and must get through initialize and session/new.
  const sibling = await reader.start(dir)
  expect(sibling.active).toBe(true)
  // While the writer is still held, the store is whole: the earlier table plus the sibling's own write.
  expect(JSON.parse(readFileSync(store, 'utf8'))).toMatchObject({ 'sess-earlier': { cwd: dir, prompts: ['earlier'] } })

  rmSync(hold)
  const written = await writing
  const table = JSON.parse(readFileSync(store, 'utf8')) as Record<string, unknown>
  expect(Object.keys(table)).toContain(written.remoteSessionId)
}, 30_000)
