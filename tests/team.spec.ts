/**
 * D27 workspace teams: the `.agents/acp-team.yml` reader, per-session rosters,
 * role auto-provisioning through the pool (start, seeding turn, roster entry,
 * routing, release), and the chat tools' `role` parameter. Pool and tool
 * cases run real mock-acp-server subprocesses. Keyless; no model.
 *
 * @module dsh-acp-resume/tests/team.spec
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { AcpSessionPool, type RoleCallContext } from '../src/pool.ts'
import { Roster, entryTeam, type RosterTable } from '../src/roster.ts'
import { DEFAULT_TEAM_ID, TeamConfigWarnDeduper, findTeamConfig, findTeamWorkspace, loadTeamConfig, parseTeamConfig, readWorkspaceTeams, seedingWithTeam, teamContext } from '../src/team-config.ts'
import { registerChatTools, teamListTool, type ToolsRegistryFace } from '../src/tools.ts'
import { nodeSpawn } from './helpers/node-spawn.ts'

const mockServer = fileURLToPath(new URL('./mock-acp-server.ts', import.meta.url))

const dirs: string[] = []
const pools: AcpSessionPool[] = []

afterEach(async () => {
  await Promise.allSettled(pools.splice(0).map(p => p.disposeAll()))
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

/** Write `.agents/acp-team.yml` under `root`. */
function writeTeam(root: string, text: string): void {
  mkdirSync(join(root, '.agents'), { recursive: true })
  writeFileSync(join(root, '.agents', 'acp-team.yml'), text)
}

/** Write `.agents/acp-teams/<filename>` under `root`. */
function writeNamedTeam(root: string, filename: string, text: string): void {
  mkdirSync(join(root, '.agents', 'acp-teams'), { recursive: true })
  writeFileSync(join(root, '.agents', 'acp-teams', filename), text)
}

const TEAM = `
roles:
  - name: reviewer
    seeding: 你是审阅者
  - name: scout
templates:
  - name: double-review
    description: two reviews, merged by the model
    steps:
      - id: review
        parallel: [reviewer, { role: scout, prompt: "scan target" }]
        prompt: "review target"
      - id: merge
        merge: { mode: return_to_model }
`

/** What the plugin sends as the reviewer's seeding (D32): the team context, a blank line, then the user's seeding verbatim. */
const REVIEWER_CONTEXT = 'You are the team role "reviewer" in this workspace\'s ACP team.\n'
  + 'Your teammates (reached through the agent that dispatches you; workers do not talk to each other directly):\n'
  + '- scout\n'
  + 'When you need something from a teammate, state the request explicitly in your answer; the agent that dispatches you relays it.\n\n'

function makePool(env: Record<string, string> = {}, registryPath?: string): { pool: AcpSessionPool; registryPath: string; warnings: string[] } {
  const path = registryPath ?? join(tempDir('acp-resume-team-reg-'), 'registry.json')
  const warnings: string[] = []
  const store = join(tempDir('acp-resume-team-store-'), 's.json')
  const pool = new AcpSessionPool({
    specBase: { command: process.execPath, args: [mockServer], permission: 'reject', env: { MOCK_REMEMBER: '1', MOCK_SESSION_STORE: store, ...env }, disposeEofGraceMs: 500, disposeGraceMs: 500, spawn: nodeSpawn },
    registryPath: path,
    idleTimeoutMs: 600_000,
    onWarn: (m) => { warnings.push(m) },
  })
  pools.push(pool)
  return { pool, registryPath: path, warnings }
}

function workspace(team = TEAM): string {
  const root = tempDir('acp-resume-team-ws-')
  writeTeam(root, team)
  return root
}

describe('team config (D27)', () => {
  it('parses roles and templates, resolving role cwd against the workspace root', () => {
    const config = parseTeamConfig(`${TEAM}\n`.replace('  - name: scout', '  - name: scout\n    cwd: sub\n    backend: review'), '/ws')
    expect(config.roles).toEqual([{ name: 'reviewer', cwd: resolve('/ws'), seeding: '你是审阅者' }, { name: 'scout', cwd: resolve('/ws/sub'), backend: 'review' }])
    expect(config.templates[0]).toMatchObject({
      name: 'double-review',
      steps: [
        { id: 'review', parallel: [{ role: 'reviewer' }, { role: 'scout', prompt: 'scan target' }], prompt: 'review target' },
        { id: 'merge', merge: { mode: 'return_to_model' } },
      ],
    })
  })

  it('reads an optional one-line summary per role (D32): blank means unset, inner whitespace collapses', () => {
    const roles = parseTeamConfig('roles:\n  - name: a\n    summary: Reviews diffs for bugs.\n  - name: b\n    summary: "   "\n  - name: c\n  - name: d\n    summary: |\n      Two\n      lines\n', '/ws').roles
    expect(roles.map(r => r.summary)).toEqual(['Reviews diffs for bugs.', undefined, undefined, 'Two lines'])
    expect(roles[1]).not.toHaveProperty('summary')
    // The strict field check still holds next to the new field.
    expect(() => parseTeamConfig('roles:\n  - name: a\n    sumary: typo\n', '/ws')).toThrow('roles[0] has unknown field sumary; allowed: name, backend, cwd, summary, seeding')
    expect(() => parseTeamConfig('roles:\n  - name: a\n    summary: 3\n', '/ws')).toThrow('roles[0].summary must be a string')
  })

  it('accepts role names in any script, such as Chinese, and still rejects other characters', () => {
    const config = parseTeamConfig('roles:\n  - name: 调研员\n  - name: 审核员-2\ntemplates:\n  - name: t\n    steps:\n      - id: s\n        parallel: [调研员, 审核员-2]\n', '/ws')
    expect(config.roles.map(r => r.name)).toEqual(['调研员', '审核员-2'])
    expect(config.templates[0]?.steps[0]).toMatchObject({ parallel: [{ role: '调研员' }, { role: '审核员-2' }] })
    expect(() => parseTeamConfig('roles:\n  - name: 调研 员', '/ws')).toThrow('roles[0].name must be 1–32 letters, digits, _ or - (any script)')
    expect(() => parseTeamConfig(`roles:\n  - name: ${'调'.repeat(33)}`, '/ws')).toThrow('roles[0].name must be')
  })

  it('rejects unknown fields at every level, naming the field and the allowed ones', () => {
    expect(() => parseTeamConfig('roles:\n  - name: a\n    seed: hi\n', '/ws')).toThrow('roles[0] has unknown field seed; allowed: name, backend, cwd, summary, seeding')
    expect(() => parseTeamConfig('role:\n  - name: a\n', '/ws')).toThrow('file has unknown field role; allowed: version, name, roles, templates')
    expect(() => parseTeamConfig('roles:\n  - name: a\ntemplates:\n  - name: t\n    steps:\n      - id: s\n        parallel: [{ role: a, promt: x }]\n', '/ws')).toThrow('templates[0].steps[0].parallel[0] has unknown field promt')
    expect(() => parseTeamConfig('roles:\n  - name: a\ntemplates:\n  - name: t\n    steps:\n      - id: s\n        merge: { mode: role, role: a, extra: 1 }\n', '/ws')).toThrow('templates[0].steps[0].merge has unknown field extra')
    expect(() => parseTeamConfig('version: 2\n', '/ws')).toThrow('version must be 1 when given')
    expect(parseTeamConfig('version: 1\nroles:\n  - name: a\n', '/ws').roles).toHaveLength(1)
  })

  it('rejects a step that has both merge and parallel, or a step-level prompt on a merge', () => {
    const base = 'roles:\n  - name: a\ntemplates:\n  - name: t\n    steps:\n      - id: s\n'
    expect(() => parseTeamConfig(`${base}        parallel: [a]\n        merge: { mode: return_to_model }\n`, '/ws')).toThrow('templates[0].steps[0] has both merge and parallel; a step is one or the other')
    expect(() => parseTeamConfig(`${base}        prompt: x\n        merge: { mode: return_to_model }\n`, '/ws')).toThrow('templates[0].steps[0] is a merge step; put its instruction in merge.prompt')
  })

  it('finds the file at most three levels up and treats a missing one as no configuration, silently', () => {
    const root = workspace()
    mkdirSync(join(root, 'a', 'b', 'c'), { recursive: true })
    expect(findTeamConfig(join(root, 'a', 'b'))).toBe(join(root, '.agents', 'acp-team.yml'))
    expect(findTeamConfig(join(root, 'a', 'b', 'c'))).toBeUndefined()
    const warnings: string[] = []
    expect(loadTeamConfig(tempDir('acp-resume-team-none-'), (m) => { warnings.push(m) })).toBeUndefined()
    expect(warnings).toEqual([])
  })

  it('warns and degrades to no configuration on broken YAML or a bad reference', () => {
    for (const text of ['roles: [unclosed', 'roles:\n  - name: a\ntemplates:\n  - name: t\n    steps:\n      - id: s\n        parallel: [ghost]', 'roles:\n  - name: a\n  - name: a']) {
      const warnings: string[] = []
      expect(loadTeamConfig(workspace(text), (m) => { warnings.push(m) })).toBeUndefined()
      expect(warnings).toHaveLength(1)
      expect(warnings[0]).toMatch(/not usable/)
    }
    expect(() => parseTeamConfig('roles:\n  - name: a\ntemplates:\n  - name: t\n    steps:\n      - id: s\n        parallel: [ghost]', '/ws')).toThrow('names unknown role ghost')
  })

  it('accepts an optional top-level display name (D57) and rejects oversized ones', () => {
    const named = parseTeamConfig('name: "  研发  主队 "\nroles:\n  - name: a\n', '/ws')
    expect(named.label).toBe('研发 主队')
    expect(parseTeamConfig('name: "   "\nroles:\n  - name: a\n', '/ws')).not.toHaveProperty('label')
    expect(() => parseTeamConfig(`name: ${'队'.repeat(33)}\nroles:\n  - name: a\n`, '/ws')).toThrow('file.name must be at most 32 characters')
  })
})

describe('workspace multi-team config (D57)', () => {
  it('discovers the default team first and named teams in codepoint order, sharing one workspace root', () => {
    const root = tempDir('acp-resume-multi-ws-')
    writeTeam(root, 'name: 主团队\nroles:\n  - name: reviewer\n')
    writeNamedTeam(root, 'perf.yml', 'name: 性能专项\nroles:\n  - name: 性能分析师\n    cwd: bench\n')
    writeNamedTeam(root, 'audit.yml', 'roles:\n  - name: auditor\n')
    writeNamedTeam(root, '.DS_Store', 'ignored')
    writeNamedTeam(root, 'README.md', '# notes')

    const read = readWorkspaceTeams(root)
    expect(read.root).toBe(root)
    expect(read.errors).toEqual([])
    expect(read.teams.map(t => [t.id, t.label, t.roles.map(r => r.name)])).toEqual([
      [DEFAULT_TEAM_ID, '主团队', ['reviewer']],
      ['audit', undefined, ['auditor']],
      ['perf', '性能专项', ['性能分析师']],
    ])
    expect(read.teams[2]?.roles[0]?.cwd).toBe(join(root, 'bench'))
  })

  it('supports workspaces with only .agents/acp-teams/*.yml and uses a single upward anchor (no cross-level mixing)', () => {
    const parent = tempDir('acp-resume-anchor-')
    writeTeam(parent, 'roles:\n  - name: parent-role\n')
    const child = join(parent, 'pkg')
    writeNamedTeam(child, 'perf.yml', 'roles:\n  - name: child-perf\n')
    const nested = join(child, 'src', 'deep')
    mkdirSync(nested, { recursive: true })

    // Nested directory within 3 levels hits child's anchor and does NOT mix parent's acp-team.yml.
    expect(findTeamWorkspace(nested)).toEqual({ root: child, teamsDir: join(child, '.agents', 'acp-teams') })
    const read = readWorkspaceTeams(nested)
    expect(read.root).toBe(child)
    expect(read.teams.map(t => t.id)).toEqual(['perf'])
    expect(read.teams[0]?.roles.map(r => r.name)).toEqual(['child-perf'])

    // Beyond 3 levels finds nothing.
    const tooDeep = join(nested, 'too-deep')
    mkdirSync(tooDeep, { recursive: true })
    expect(findTeamWorkspace(tooDeep)).toBeUndefined()
    expect(readWorkspaceTeams(tooDeep)).toEqual({ teams: [], errors: [] })
  })

  it('isolates broken team files so valid teams still load (and rejects reserved/invalid filenames)', () => {
    const root = tempDir('acp-resume-broken-ws-')
    writeTeam(root, 'roles:\n  - name: reviewer\n')
    writeNamedTeam(root, 'good.yml', 'roles:\n  - name: 性能分析师\n')
    writeNamedTeam(root, 'broken.yml', 'roles: [unclosed')
    writeNamedTeam(root, 'bad-ref.yml', 'roles:\n  - name: a\ntemplates:\n  - name: t\n    steps:\n      - id: s\n        parallel: [ghost]\n')
    writeNamedTeam(root, 'default.yml', 'roles:\n  - name: nope\n')
    writeNamedTeam(root, 'legacy.yaml', 'roles:\n  - name: nope\n')
    writeNamedTeam(root, 'bad name.yml', 'roles:\n  - name: nope\n')

    const read = readWorkspaceTeams(root)
    expect(read.teams.map(t => t.id)).toEqual([DEFAULT_TEAM_ID, 'good'])
    expect(read.teams[1]?.roles.map(r => r.name)).toEqual(['性能分析师'])
    expect(read.errors.map(e => e.id)).toEqual(['bad name', 'bad-ref', 'broken', 'default', 'legacy.yaml'])
    expect(read.errors.find(e => e.id === 'default')?.error).toMatch(/reserved/)
    expect(read.errors.find(e => e.id === 'legacy.yaml')?.error).toMatch(/\.yml/)

    // A broken default file still does not block valid named teams.
    const brokenDefault = tempDir('acp-resume-broken-def-')
    writeTeam(brokenDefault, 'roles: [unclosed')
    writeNamedTeam(brokenDefault, 'perf.yml', 'roles:\n  - name: bench\n')
    const read2 = readWorkspaceTeams(brokenDefault)
    expect(read2.teams.map(t => t.id)).toEqual(['perf'])
    expect(read2.errors.map(e => e.id)).toEqual([DEFAULT_TEAM_ID])
  })

  it('deduplicates repeated team config warnings per (path, error) and re-warns after recovery or change', () => {
    const deduper = new TeamConfigWarnDeduper()
    const warnings: string[] = []
    const warn = (m: string) => { warnings.push(m) }
    const err1 = { id: 'broken', path: '/ws/.agents/acp-teams/broken.yml', error: 'bad yaml' }
    const err2 = { id: 'broken', path: '/ws/.agents/acp-teams/broken.yml', error: 'unknown role x' }

    deduper.report([err1], warn)
    deduper.report([err1], warn)
    expect(warnings).toHaveLength(1)
    // Error text changed -> warns again.
    deduper.report([err2], warn)
    expect(warnings).toHaveLength(2)
    // File recovered, then broke with err2 again -> warns again.
    deduper.report([], warn)
    deduper.report([err2], warn)
    expect(warnings).toHaveLength(3)
  })

  it('includes an explicit team name in teamContext only when given, keeping default-team text byte-identical', () => {
    const roles = parseTeamConfig('roles:\n  - name: a\n  - name: b\n', '/ws').roles
    expect(teamContext('a', roles)).toMatch(/^You are the team role "a" in this workspace's ACP team\.\n/)
    expect(teamContext('a', roles, 'perf')).toMatch(/^You are the team role "a" in the "perf" ACP team of this workspace\.\n/)
  })
})

describe('team context (D32)', () => {
  const roles = parseTeamConfig('roles:\n  - name: 调研员\n    summary: Finds facts with file paths.\n    seeding: 你是调研员。\n  - name: 审核员\n    summary: Checks the findings.\n  - name: 报告员\n', '/ws').roles

  it('names the role, lists every other role with its summary (name only without one), and ends with the relay rule', () => {
    expect(teamContext('调研员', roles)).toBe([
      'You are the team role "调研员" in this workspace\'s ACP team.',
      'Your teammates (reached through the agent that dispatches you; workers do not talk to each other directly):',
      '- 审核员: Checks the findings.',
      '- 报告员',
      'When you need something from a teammate, state the request explicitly in your answer; the agent that dispatches you relays it.',
    ].join('\n'))
    expect(teamContext('报告员', roles)).toContain('- 调研员: Finds facts with file paths.\n- 审核员: Checks the findings.')
    expect(teamContext('报告员', roles)).not.toContain('- 报告员')
  })

  it('drops the teammates lines for a one-role team, and keeps the user seeding verbatim after a blank line', () => {
    const [solo] = parseTeamConfig('roles:\n  - name: solo\n    seeding: "  原文\\n第二行  "\n', '/ws').roles as [Parameters<typeof seedingWithTeam>[0]]
    expect(seedingWithTeam(solo, [solo])).toBe('You are the team role "solo" in this workspace\'s ACP team.\n'
      + 'When you need something from a teammate, state the request explicitly in your answer; the agent that dispatches you relays it.\n\n  原文\n第二行  ')
  })
})

describe('Roster (D27)', () => {
  function memoryRoster(initial: unknown = undefined): { roster: Roster; table: () => RosterTable } {
    let stored: unknown = initial
    return { roster: new Roster({ readRosters: () => stored, writeRosters: (next) => { stored = next } }), table: () => stored as RosterTable }
  }

  it('registers, resolves, replaces, and removes per owner session, isolated between sessions', () => {
    const { roster, table } = memoryRoster()
    roster.register('reviewer', 'chat-1', 'default', 's1')
    roster.register('scout', 'chat-2', 'codex', 's1')
    roster.register('reviewer', 'chat-9', 'default', 's2')
    expect(roster.resolve('reviewer', 's1')?.chatId).toBe('chat-1')
    expect(roster.resolve('reviewer', 's2')?.chatId).toBe('chat-9')
    expect(roster.resolve('scout', 's2')).toBeUndefined()
    roster.register('reviewer', 'chat-3', 'default', 's1')
    expect(roster.list('s1').map(e => [e.role, e.chatId])).toEqual([['scout', 'chat-2'], ['reviewer', 'chat-3']])
    expect(roster.remove('scout', 's1')).toBe(true)
    expect(roster.remove('scout', 's1')).toBe(false)
    expect(roster.roleOf('chat-9')).toBe('reviewer')
    expect(roster.roleOf('chat-9', 's1')).toBeUndefined()
    roster.removeChat('chat-9')
    expect(table()).toEqual({ s1: { entries: [{ role: 'reviewer', chatId: 'chat-3', backend: 'default' }] } })
  })

  it('reads a malformed section as empty and drops malformed entries', () => {
    expect(memoryRoster('nope').roster.list('s1')).toEqual([])
    expect(memoryRoster({ s1: { entries: [{ role: 'r', chatId: 'c', backend: 'default' }, { role: 1 }] }, s2: 'x' }).roster.list('s1')).toEqual([{ role: 'r', chatId: 'c', backend: 'default' }])
  })

  it('isolates same-named roles across teams within one session and keeps default entries free of the team key (D57)', () => {
    const { roster, table } = memoryRoster({
      s1: { entries: [{ role: 'reviewer', chatId: 'chat-legacy', backend: 'default' }] },
    })
    // Legacy entry without `team` normalizes to `'default'`.
    expect(entryTeam(roster.resolve('reviewer', 's1')!)).toBe(DEFAULT_TEAM_ID)
    expect(roster.bindingOf('chat-legacy', 's1')).toEqual({ role: 'reviewer', team: DEFAULT_TEAM_ID })
    // Registering same role in another team does not overwrite default's binding.
    roster.register('reviewer', 'chat-perf', 'codex', 's1', 'perf')
    expect(roster.resolve('reviewer', 's1', DEFAULT_TEAM_ID)?.chatId).toBe('chat-legacy')
    expect(roster.resolve('reviewer', 's1', 'perf')?.chatId).toBe('chat-perf')
    expect(roster.list('s1', DEFAULT_TEAM_ID).map(e => e.chatId)).toEqual(['chat-legacy'])
    expect(roster.list('s1', 'perf').map(e => e.chatId)).toEqual(['chat-perf'])
    expect(roster.bindingOf('chat-perf', 's1')).toEqual({ role: 'reviewer', team: 'perf' })
    // Persisted table omits `team` for default and writes `team` for named teams.
    expect(table()).toEqual({
      s1: {
        entries: [
          { role: 'reviewer', chatId: 'chat-legacy', backend: 'default' },
          { role: 'reviewer', chatId: 'chat-perf', backend: 'codex', team: 'perf' },
        ],
      },
    })
    // Removing in `perf` leaves `default` intact.
    expect(roster.remove('reviewer', 's1', 'perf')).toBe(true)
    expect(roster.resolve('reviewer', 's1', 'perf')).toBeUndefined()
    expect(roster.resolve('reviewer', 's1', DEFAULT_TEAM_ID)?.chatId).toBe('chat-legacy')
  })
})

describe('AcpSessionPool roles (D27)', () => {
  const ctx = (workspaceDir: string, ownerSessionId = 'session-a'): RoleCallContext => ({ ownerSessionId, workspaceDir })

  it('provisions a role on first reference (start, seeding turn, roster entry), then routes later references to the same chat', async () => {
    const root = workspace()
    const { pool, registryPath } = makePool()
    const first = await pool.sendByRole('reviewer', '第一问', ctx(root))
    // MOCK_REMEMBER echoes the previous prompt: the seeding turn ran before the message.
    expect(first).toMatchObject({ role: 'reviewer', provisioned: true, stopReason: 'completed', output: `remember:${REVIEWER_CONTEXT}你是审阅者` })
    expect(pool.chatInfo(first.chatId)).toMatchObject({ label: 'reviewer', ownerSessionId: 'session-a', cwd: root, turnCount: 2 })
    const second = await pool.sendByRole('reviewer', '第二问', ctx(root))
    expect(second).toMatchObject({ chatId: first.chatId, provisioned: false, output: 'remember:第一问' })
    expect(pool.listChats()).toHaveLength(1)
    const file = JSON.parse(readFileSync(registryPath, 'utf8')) as { rosters: RosterTable }
    expect(file.rosters).toEqual({ 'session-a': { entries: [{ role: 'reviewer', chatId: first.chatId, backend: 'default' }] } })
  })

  it('keeps rosters per session and across a pool restart, reconnecting a released role through session/load', async () => {
    const root = workspace()
    const { pool, registryPath } = makePool()
    const a = await pool.sendByRole('scout', '记住暗号T', ctx(root, 'session-a'))
    const b = await pool.sendByRole('scout', 'hi', ctx(root, 'session-b'))
    expect(b.chatId).not.toBe(a.chatId)
    expect(pool.listRoster('session-a').map(e => e.chatId)).toEqual([a.chatId])
    await pool.disposeAll()
    const store = JSON.parse(readFileSync(registryPath, 'utf8')) as unknown
    expect(store).toHaveProperty('rosters')
    const env = pool as unknown as { opts: { specBase: { env: Record<string, string> } } }
    const { pool: again } = makePool(env.opts.specBase.env, registryPath)
    const back = await again.sendByRole('scout', '暗号是什么', ctx(root, 'session-a'))
    expect(back).toMatchObject({ chatId: a.chatId, provisioned: false, freshSession: false, output: 'remember:记住暗号T' })
  })

  it('does not rebuild a role when the blueprint changes; releasing the role makes the next reference use the new blueprint', async () => {
    const root = workspace()
    const { pool } = makePool()
    const first = await pool.sendByRole('reviewer', 'q1', ctx(root))
    writeTeam(root, TEAM.replace('你是审阅者', '你是新审阅者'))
    expect((await pool.sendByRole('reviewer', 'q2', ctx(root))).chatId).toBe(first.chatId)
    expect(await pool.releaseRole('reviewer', 'session-a', false)).toBe(first.chatId)
    // The released chat's record survives (purge false); only the binding is gone.
    expect(pool.knows(first.chatId)).toBe(true)
    const rebuilt = await pool.sendByRole('reviewer', 'q3', ctx(root))
    expect(rebuilt).toMatchObject({ provisioned: true, output: `remember:${REVIEWER_CONTEXT}你是新审阅者` })
    expect(rebuilt.chatId).not.toBe(first.chatId)
  })

  it('unbinds before releasing: a send for the role during the release gets a new chat, never the released one', async () => {
    const root = workspace()
    const { pool } = makePool()
    const first = await pool.sendByRole('scout', 'p1', ctx(root))
    const releasing = pool.releaseRole('scout', 'session-a', false)
    const during = pool.sendByRole('scout', 'p2', ctx(root))
    await releasing
    const second = await during
    expect(second).toMatchObject({ provisioned: true })
    expect(second.chatId).not.toBe(first.chatId)
    expect(pool.chatInfo(first.chatId)?.active).toBe(false)
    expect(pool.listRoster('session-a').map(e => e.chatId)).toEqual([second.chatId])
  })

  it('adds no seeding turn for a role without seeding (D27 unchanged by D32): its first turn is the message itself', async () => {
    const root = workspace()
    const { pool } = makePool()
    const sent = await pool.sendByRole('scout', '只这一条', ctx(root))
    // MOCK_REMEMBER answers with the previous prompt: none means this was the chat's first turn.
    expect(sent).toMatchObject({ provisioned: true, output: 'remember:none' })
    expect(pool.chatInfo(sent.chatId)?.turnCount).toBe(1)
  })

  it('purging a role chat drops its roster entry', async () => {
    const root = workspace()
    const { pool } = makePool()
    const sent = await pool.sendByRole('scout', 'p', ctx(root))
    await pool.remove(sent.chatId)
    expect(pool.listRoster('session-a')).toEqual([])
    expect(pool.resolveRole('scout', 'session-a')).toBeUndefined()
  })

  it('discards a half-built role when its seeding turn fails, and refuses undefined roles and concurrent provisioning', async () => {
    const root = workspace()
    const crash = join(root, 'crash')
    const { pool } = makePool({ MOCK_CRASH_ON_PROMPT_FILE: crash })
    writeFileSync(crash, 'on')
    await expect(pool.sendByRole('reviewer', 'p', ctx(root))).rejects.toThrow(/role reviewer could not be provisioned: its seeding turn ended error/)
    expect(pool.listChats()).toEqual([])
    expect(pool.listRoster('session-a')).toEqual([])
    rmSync(crash)
    expect(() => { pool.assertRoleSendable('ghost', ctx(root)) }).toThrow(/unknown role ghost; roles defined in .*: reviewer, scout/)
    expect(() => { pool.assertRoleSendable('reviewer', ctx(tempDir('acp-resume-team-empty-'))) }).toThrow(/unknown role reviewer: no workspace team config \([^)]*acp-team\.yml\) found from .*; pass chatId instead; roles need an [^ ]*acp-team\.yml in the workspace$/)
    const running = pool.sendByRole('reviewer', 'p', ctx(root))
    await expect(pool.sendByRole('reviewer', 'p2', ctx(root))).rejects.toThrow(/role reviewer is still being set up/)
    // Send-path refusals name the steer tool (D51); a release refused during provisioning must not.
    await expect(pool.sendByRole('reviewer', 'p2', ctx(root))).rejects.toThrow(/use the steer tool instead of send/)
    expect(() => { pool.assertRoleSendable('reviewer', ctx(root)) }).toThrow(/use the steer tool instead of send/)
    await expect(pool.releaseRole('reviewer', 'session-a', false)).rejects.toThrow(/still being set up/)
    await expect(pool.releaseRole('reviewer', 'session-a', false)).rejects.not.toThrow(/steer tool/)
    await expect(running).resolves.toMatchObject({ provisioned: true })
    expect(pool.listChats()).toHaveLength(1)
  })
})

describe('AcpSessionPool multi-team (D57)', () => {
  const ctx = (workspaceDir: string, ownerSessionId = 'session-a'): RoleCallContext => ({ ownerSessionId, workspaceDir })

  function multiWorkspace(): string {
    const root = tempDir('acp-resume-pool-multi-')
    writeTeam(root, `
roles:
  - name: reviewer
    seeding: 默认审阅者
  - name: scout
templates:
  - name: def-flow
    steps:
      - id: s1
        parallel: [reviewer]
`)
    writeNamedTeam(root, 'perf.yml', `
name: 性能专项
roles:
  - name: reviewer
    seeding: 性能审阅者
  - name: bench
    summary: Runs benchmarks.
templates:
  - name: perf-flow
    steps:
      - id: s1
        parallel: [reviewer]
`)
    return root
  }

  it('isolates same-named roles per team, scopes D32 seeding to active team teammates, and projects chat.team', async () => {
    const root = multiWorkspace()
    const { pool, registryPath } = makePool()

    // Default team first.
    const defRev = await pool.sendByRole('reviewer', '默认问题', ctx(root))
    expect(defRev).toMatchObject({ role: 'reviewer', provisioned: true })
    expect(defRev.output).toContain('in this workspace\'s ACP team.')
    expect(defRev.output).toContain('- scout')
    expect(defRev.output).not.toContain('bench')
    expect(pool.chatInfo(defRev.chatId)).toMatchObject({ role: 'reviewer', team: DEFAULT_TEAM_ID })

    // Switch session to `perf`: same role name `reviewer` gets a distinct chat and only `perf` teammates in seeding.
    pool.setActiveTeam('session-a', 'perf')
    const perfRev = await pool.sendByRole('reviewer', '性能问题', ctx(root))
    expect(perfRev.chatId).not.toBe(defRev.chatId)
    expect(perfRev.provisioned).toBe(true)
    expect(perfRev.output).toContain('in the "性能专项" ACP team of this workspace.')
    expect(perfRev.output).toContain('- bench: Runs benchmarks.')
    expect(perfRev.output).not.toContain('scout')
    expect(pool.chatInfo(perfRev.chatId)).toMatchObject({ role: 'reviewer', team: 'perf' })

    // Releasing `reviewer` while on `perf` only unbinds `perf`, leaving `default`'s reviewer intact.
    expect(await pool.releaseRole('reviewer', 'session-a', false)).toBe(perfRev.chatId)
    expect(pool.resolveRole('reviewer', 'session-a', 'perf')).toBeUndefined()
    expect(pool.resolveRole('reviewer', 'session-a', DEFAULT_TEAM_ID)).toBe(defRev.chatId)

    // Registry omits `team` for default entries.
    const stored = JSON.parse(readFileSync(registryPath, 'utf8')) as { rosters: RosterTable }
    expect(stored.rosters['session-a']?.entries).toEqual([{ role: 'reviewer', chatId: defRev.chatId, backend: 'default' }])
  })

  it('derives the initial active team after restart from the most recently active (max lastActive) roster chat', async () => {
    const root = multiWorkspace()
    const { pool, registryPath } = makePool()

    // Provision default/reviewer first, then switch to perf and provision perf/reviewer later (higher lastActive).
    const defRev = await pool.sendByRole('reviewer', 'd1', ctx(root))
    await new Promise(r => setTimeout(r, 15))
    pool.setActiveTeam('session-a', 'perf')
    const perfRev = await pool.sendByRole('reviewer', 'p1', ctx(root))
    await pool.disposeAll()

    // Restart pool (in-memory activeTeams is empty): must recover `perf` because perfRev has higher lastActive.
    const env = (pool as unknown as { opts: { specBase: { env: Record<string, string> } } }).opts.specBase.env
    const { pool: after1 } = makePool(env, registryPath)
    expect(after1.resolveActiveTeam('session-a', readWorkspaceTeams(root))).toBe('perf')
    const followPerf = await after1.sendByRole('reviewer', 'p2', ctx(root))
    expect(followPerf).toMatchObject({ chatId: perfRev.chatId, provisioned: false, output: 'remember:p1' })

    // Now switch back to default and send a newer turn so default's lastActive becomes highest; restart must recover `default`.
    await new Promise(r => setTimeout(r, 15))
    after1.setActiveTeam('session-a', DEFAULT_TEAM_ID)
    await after1.sendByRole('reviewer', 'd2', ctx(root))
    await after1.disposeAll()

    const { pool: after2 } = makePool(env, registryPath)
    expect(after2.resolveActiveTeam('session-a', readWorkspaceTeams(root))).toBe(DEFAULT_TEAM_ID)
    const followDef = await after2.sendByRole('reviewer', 'd3', ctx(root))
    expect(followDef).toMatchObject({ chatId: defRev.chatId, provisioned: false, output: 'remember:d2' })
  })

  it('enforces ruling 1 when no default file exists: sole named team auto-selects, >=2 named teams require explicit selection', async () => {
    const soleRoot = tempDir('acp-resume-sole-named-')
    writeNamedTeam(soleRoot, 'perf.yml', 'roles:\n  - name: bench\n')
    const { pool: solePool } = makePool()
    expect(solePool.resolveActiveTeam('session-a', readWorkspaceTeams(soleRoot))).toBe('perf')
    const sent = await solePool.sendByRole('bench', 'run', ctx(soleRoot))
    expect(sent).toMatchObject({ role: 'bench', provisioned: true })

    // Two named teams with no .agents/acp-team.yml: must NOT implicitly pick alphabetical first ('alpha').
    const multiNamedRoot = tempDir('acp-resume-two-named-')
    writeNamedTeam(multiNamedRoot, 'alpha.yml', 'roles:\n  - name: a-role\n')
    writeNamedTeam(multiNamedRoot, 'beta.yml', 'roles:\n  - name: b-role\n')
    const { pool: twoPool } = makePool()
    expect(twoPool.resolveActiveTeam('session-a', readWorkspaceTeams(multiNamedRoot))).toBeUndefined()
    await expect(twoPool.sendByRole('a-role', 'hi', ctx(multiNamedRoot))).rejects.toThrow(/no default team.*multiple teams exist \(alpha, beta\)/)

    // Once user selects `beta`, dispatch works normally.
    twoPool.setActiveTeam('session-a', 'beta')
    const betaSent = await twoPool.sendByRole('b-role', 'hi', ctx(multiNamedRoot))
    expect(betaSent).toMatchObject({ role: 'b-role', provisioned: true })
  })

  it('names the owning team when a role or template belongs to another team, and deduplicates broken-team warnings', async () => {
    const root = multiWorkspace()
    writeNamedTeam(root, 'broken.yml', 'roles: [unclosed')
    const { pool, warnings } = makePool()

    // Requesting `bench` while on `default` points the model to team `perf`.
    expect(() => { pool.assertRoleSendable('bench', ctx(root)) }).toThrow(/unknown role bench in active team default \(defined in team perf; ask the user to switch team in the sidebar\)/)
    expect(() => { pool.templateFor('perf-flow', ctx(root)) }).toThrow(/unknown template perf-flow in active team default \(defined in team perf; ask the user to switch team in the sidebar\)/)
    // Broken sibling team warns once despite repeated lookups.
    await pool.sendByRole('scout', 'hi', ctx(root))
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toMatch(/broken\.yml/)
  })
})

describe('acp_team_list (D32)', () => {
  const TEAM3 = 'roles:\n  - name: scout\n    summary: Maps the code.\n  - name: reviewer\n    summary: Reviews diffs.\n    seeding: 你是审阅者\n  - name: writer\n'
  const run = async (tool: ReturnType<typeof teamListTool>, agentId: string | null): Promise<string> =>
    ((await tool.execute({}, { signal: new AbortController().signal, ...(agentId === null ? {} : { agent: { id: agentId } }) } as unknown as ToolRunContext)) as { text: string }).text

  it('lists every role in written order with its summary and live state: not provisioned, idle, running', async () => {
    const root = workspace(TEAM3)
    const hold = join(root, 'hold')
    const { pool } = makePool({ MOCK_PROMPT_HOLD: hold })
    const tool = teamListTool(pool, { workspaceDirFor: () => root })
    expect(tool.name).toBe('acp_team_list')
    expect(teamListTool(pool, { workspaceDirFor: () => root }, 'kc_').name).toBe('kc_team_list')
    expect(await run(tool, 'session-a')).toBe('scout · Maps the code. · not provisioned\nreviewer · Reviews diffs. · not provisioned\nwriter · (no summary) · not provisioned')
    await pool.sendByRole('scout', 'p', { ownerSessionId: 'session-a', workspaceDir: root })
    writeFileSync(hold, 'held')
    const running = pool.sendByRole('writer', 'long', { ownerSessionId: 'session-a', workspaceDir: root })
    const deadline = Date.now() + 5000
    while (!/writer · \(no summary\) · running/.test(await run(tool, 'session-a')) && Date.now() < deadline) await new Promise(r => setTimeout(r, 20))
    expect(await run(tool, 'session-a')).toMatch(/^scout · Maps the code\. · idle · steer unknown\nreviewer · Reviews diffs\. · not provisioned\nwriter · \(no summary\) · running \(\d+s\) · steer unknown$/)
    // Rosters are per session: another session sees nothing provisioned.
    expect(await run(tool, 'session-b')).toContain('scout · Maps the code. · not provisioned')
    rmSync(hold)
    await running
    expect(await run(tool, 'session-a')).toContain('writer · (no summary) · idle · steer unknown')
  })

  it('reports unknown states without a calling session, and says when there is no or an invalid team file', async () => {
    const root = workspace(TEAM3)
    const { pool } = makePool()
    const previous = process.cwd()
    process.chdir(root)
    try {
      expect(await run(teamListTool(pool, { workspaceDirFor: () => root }), null)).toBe('scout · Maps the code. · unknown\nreviewer · Reviews diffs. · unknown\nwriter · (no summary) · unknown\nroles need a calling session')
    } finally {
      process.chdir(previous)
    }
    const empty = tempDir('acp-resume-team-none-')
    expect(await run(teamListTool(pool, { workspaceDirFor: () => empty }), 'session-a')).toBe(`no workspace team config (.agents/acp-team.yml) found from ${empty}; pass chatId instead; roles need an .agents/acp-team.yml in the workspace`)
    const bad = workspace('roles:\n  - name: a\n    seed: x\n')
    expect(await run(teamListTool(pool, { workspaceDirFor: () => bad }), 'session-a')).toMatch(/^workspace config error: .*roles\[0\] has unknown field seed/)
  })

  it('shows active team header, other teams footer, and invalid sibling summary in multi-team workspaces (D57)', async () => {
    const root = tempDir('acp-resume-team-list-multi-')
    writeTeam(root, 'roles:\n  - name: reviewer\n    summary: Reviews code.\n')
    writeNamedTeam(root, 'perf.yml', 'name: 性能专项\nroles:\n  - name: reviewer\n    summary: Profiles hot paths.\n  - name: bench\n    summary: Runs benchmarks.\n')
    writeNamedTeam(root, 'broken.yml', 'roles: [unclosed')
    const { pool } = makePool()
    const tool = teamListTool(pool, { workspaceDirFor: () => root })

    // Default active team: header + default roles + other teams + invalid config line.
    const defText = await run(tool, 'session-a')
    expect(defText).toContain('active team: default\nreviewer · Reviews code. · not provisioned\n')
    expect(defText).toContain('other teams in workspace: perf (性能专项) (2 roles) — ask the user to switch team in the right sidebar')
    expect(defText).toContain('invalid team configs: broken (')

    // Provision default/reviewer, then switch to perf: perf/reviewer must still show not provisioned.
    await pool.sendByRole('reviewer', 'd1', { ownerSessionId: 'session-a', workspaceDir: root })
    pool.setActiveTeam('session-a', 'perf')
    const perfText = await run(tool, 'session-a')
    expect(perfText).toMatch(/^active team: perf \(性能专项\)\nreviewer · Profiles hot paths\. · not provisioned\nbench · Runs benchmarks\. · not provisioned\n/)
    expect(perfText).toContain('other teams in workspace: default (1 role) — ask the user to switch team in the right sidebar')

    // Ruling 1: no default file + >=2 named teams + no active selection reports available teams to pick.
    const noDefRoot = tempDir('acp-resume-team-list-nodef-')
    writeNamedTeam(noDefRoot, 'alpha.yml', 'roles:\n  - name: a1\n')
    writeNamedTeam(noDefRoot, 'beta.yml', 'roles:\n  - name: b1\n')
    const noDefTool = teamListTool(pool, { workspaceDirFor: () => noDefRoot })
    const noDefText = await run(noDefTool, 'session-b')
    expect(noDefText).toBe('no active team selected (no default .agents/acp-team.yml)\navailable teams in workspace: alpha (1 role), beta (1 role) — ask the user to select a team in the right sidebar')
  })
})

describe('chat tools with roles (D27)', () => {
  type Definition = Parameters<ToolsRegistryFace['register']>[0]

  function mount(root: string, withRoles = true, templates?: boolean) {
    const tools = new Map<string, Definition>()
    const { pool } = makePool()
    const fakeCtx = { effect: (fn: () => () => void) => { fn() } }
    registerChatTools(fakeCtx as unknown as Context, { register: (d) => { tools.set(d.name, d); return () => {} } }, pool, 'acp_chat_', undefined,
      withRoles ? { workspaceDirFor: () => root, ...(templates === undefined ? {} : { templates }) } : undefined)
    /** `agentId: null` makes a headless call (no calling session). */
    const call = async (name: string, args: Record<string, unknown>, agentId: string | null = 'session-a'): Promise<{ text: string }> =>
      await (tools.get(`acp_chat_${name}`) as Definition).execute(args, { signal: new AbortController().signal, ...(agentId === null ? {} : { agent: { id: agentId } }) } as unknown as ToolRunContext) as { text: string }
    return { tools, pool, call }
  }

  it('sends by role, lists the role column, and closes by role', async () => {
    const root = workspace()
    const { pool, call } = mount(root)
    expect((await call('send', { role: 'reviewer', message: 'hi' })).text).toBe(`remember:${REVIEWER_CONTEXT}你是审阅者`)
    const chatId = pool.resolveRole('reviewer', 'session-a') as string
    expect((await call('list', {})).text).toMatch(new RegExp(`^role reviewer \\| ${chatId} \\| label "reviewer" \\| backend default \\| `))
    expect((await call('close', { role: 'reviewer' })).text).toBe(`role reviewer released (chat ${chatId}) and unbound; its next reference sets up a new chat from the workspace blueprint`)
    expect((await call('list', {})).text).toMatch(new RegExp(`^${chatId} \\| `))
  })

  it('tells the model what is wrong with an invalid team file instead of implying there is none', async () => {
    const root = workspace('roles:\n  - name: reviewer\ntemplates:\n  - name: t\n    steps:\n      - id: s\n        parallel: [ghost]\n')
    const { call } = mount(root)
    await expect(call('send', { role: 'reviewer', message: 'm' })).rejects.toThrow(/cannot resolve role reviewer: workspace team config .*acp-team\.yml is invalid: templates\[0\]\.steps\[0\]\.parallel\[0\] names unknown role ghost/)
    expect((await call('list', {})).text).toMatch(/^no persistent chats\nworkspace config error: .*acp-team\.yml: templates\[0\]\.steps\[0\]\.parallel\[0\] names unknown role ghost$/)
  })

  it('ends the list with the workspace roles and templates, and adds nothing without a team file', async () => {
    const { call } = mount(workspace())
    expect((await call('list', {})).text).toBe('no persistent chats\nworkspace roles: reviewer, scout; templates: double-review')
    // D33: with the workflow tool off (Config workflow: false) the line names roles only, and so does the description.
    const rolesOnly = mount(workspace(), true, false)
    expect((await rolesOnly.call('list', {})).text).toBe('no persistent chats\nworkspace roles: reviewer, scout')
    expect(rolesOnly.tools.get('acp_chat_list')?.description).toMatch(/names the workspace roles defined in/)
    expect(rolesOnly.tools.get('acp_chat_list')?.description).not.toMatch(/templates/)
    expect(mount(workspace()).tools.get('acp_chat_list')?.description).toMatch(/names the workspace roles and templates defined in/)
    const bare = mount(tempDir('acp-resume-team-bare-'))
    expect((await bare.call('list', {})).text).toBe('no persistent chats')
    expect((await mount(workspace(), false).call('list', {})).text).toBe('no persistent chats')
  })

  it('takes exactly one of chatId and role, and role only with a calling session', async () => {
    const { call } = mount(workspace())
    await expect(call('send', { chatId: 'chat-x', role: 'reviewer', message: 'm' })).rejects.toThrow('pass either chatId or role, not both')
    await expect(call('send', { message: 'm' })).rejects.toThrow('pass chatId or role')
    await expect(call('send', { role: 'reviewer', message: 'm' }, null)).rejects.toThrow(/role needs a calling DSH session/)
    await expect(call('close', { role: 'reviewer' })).rejects.toThrow(/role reviewer has no chat in this session/)
  })

  it('keeps the pre-D27 send and close schemas when the roles feature is off', () => {
    const on = mount(workspace()).tools
    const off = mount(workspace(), false).tools
    type Schema = { properties: Record<string, unknown>; required: string[] }
    for (const name of ['acp_chat_send', 'acp_chat_close']) {
      const withRoles = on.get(name)?.parameters as Schema
      expect(withRoles.properties).toHaveProperty('role')
      expect(withRoles.required ?? []).not.toContain('chatId')
      const without = off.get(name)?.parameters as Schema
      expect(without.properties).not.toHaveProperty('role')
      expect(without.required).toContain('chatId')
      expect(off.get(name)?.description).not.toMatch(/\brole\b/)
    }
    expect(off.get('acp_chat_list')?.description).not.toMatch(/\brole\b/)
  })

  it('routes send/steer/close via resolved active team after restart, keeps schemas team-free, and preserves cross-team errors (D57)', async () => {
    const root = tempDir('acp-resume-tools-multi-')
    writeTeam(root, 'roles:\n  - name: reviewer\n    seeding: 默认审阅\n')
    writeNamedTeam(root, 'perf.yml', 'roles:\n  - name: reviewer\n    seeding: 性能审阅\n  - name: bench\n')
    const hold = join(root, 'hold')
    const { pool, registryPath } = makePool({ MOCK_PROMPT_HOLD: hold })
    const tools = new Map<string, Definition>()
    const fakeCtx = { effect: (fn: () => () => void) => { fn() } }
    registerChatTools(fakeCtx as unknown as Context, { register: (d) => { tools.set(d.name, d); return () => {} } }, pool, 'acp_chat_', undefined, { workspaceDirFor: () => root })
    const execTool = async (name: string, args: Record<string, unknown>, tMap = tools): Promise<{ text: string }> =>
      await (tMap.get(name) as Definition).execute(args, { signal: new AbortController().signal, agent: { id: 'session-a' } } as unknown as ToolRunContext) as { text: string }

    // Schemas never add a `team` parameter.
    for (const name of ['acp_chat_send', 'acp_chat_close', 'acp_chat_steer', 'acp_workflow']) {
      const schema = tools.get(name)?.parameters as { properties: Record<string, unknown> }
      expect(schema.properties).not.toHaveProperty('team')
    }

    // Cross-team role error passes straight through the tool without being swallowed.
    await expect(execTool('acp_chat_send', { role: 'bench', message: 'go' })).rejects.toThrow(/defined in team perf; ask the user to switch team in the sidebar/)

    // Provision default/reviewer then perf/reviewer (higher lastActive).
    await execTool('acp_chat_send', { role: 'reviewer', message: 'd1' })
    const defId = pool.resolveRole('reviewer', 'session-a', DEFAULT_TEAM_ID) as string
    await new Promise(r => setTimeout(r, 15))
    pool.setActiveTeam('session-a', 'perf')
    await execTool('acp_chat_send', { role: 'reviewer', message: 'p1' })
    const perfId = pool.resolveRole('reviewer', 'session-a', 'perf') as string
    expect(perfId).not.toBe(defId)

    // `acp_chat_list` qualifies non-active team roles as `<team>/<role>` and lists other teams.
    const listed = (await execTool('acp_chat_list', {})).text
    expect(listed).toContain(`role default/reviewer | ${defId} |`)
    expect(listed).toContain(`role reviewer | ${perfId} |`)
    expect(listed).toContain('workspace team perf: roles: reviewer, bench; templates: (none); other teams: default')

    // Restart pool (activeTeams empty): steer and close by role must derive `perf` via resolveActiveTeam!
    const env = (pool as unknown as { opts: { specBase: { env: Record<string, string> } } }).opts.specBase.env
    await pool.disposeAll()
    const { pool: restarted } = makePool(env, registryPath)
    const tools2 = new Map<string, Definition>()
    registerChatTools(fakeCtx as unknown as Context, { register: (d) => { tools2.set(d.name, d); return () => {} } }, restarted, 'acp_chat_', undefined, { workspaceDirFor: () => root })

    writeFileSync(hold, 'held')
    const inFlight = execTool('acp_chat_send', { role: 'reviewer', message: 'p2' }, tools2)
    const deadline = Date.now() + 5000
    while (restarted.chatInfo(perfId)?.inFlight === undefined && Date.now() < deadline) await new Promise(r => setTimeout(r, 20))
    const steered = await execTool('acp_chat_steer', { role: 'reviewer', message: 'extra' }, tools2)
    expect(steered.text).toContain(`chat ${perfId}`)
    rmSync(hold)
    await inFlight

    const closed = await execTool('acp_chat_close', { role: 'reviewer' }, tools2)
    expect(closed.text).toContain(`chat ${perfId}`)
    expect(restarted.resolveRole('reviewer', 'session-a', 'perf')).toBeUndefined()
    expect(restarted.resolveRole('reviewer', 'session-a', DEFAULT_TEAM_ID)).toBe(defId)
  })
})
