/**
 * Workspace team configuration (D27 / D57): role blueprints and workflow
 * templates read from `.agents/acp-team.yml` (the default team) and optional
 * named teams under `.agents/acp-teams/<name>.yml`. The workspace anchor is
 * looked up from a start directory upward, the start counting as level 1, at
 * most {@link TEAM_CONFIG_SEARCH_LEVELS} levels; the first directory holding
 * `.agents/acp-team.yml` or `.agents/acp-teams/` is the sole workspace root,
 * against which relative role `cwd`s resolve. Missing files mean "no workspace
 * configuration" without a warning; each team file is validated independently
 * so one broken team never blocks other valid teams in the same workspace.
 * Blueprints only: no instance state lives here (the roster holds instances).
 *
 * @module dsh-acp-resume/team-config
 */

import { readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { parse } from 'yaml'

/** Stable internal id of the default `.agents/acp-team.yml` team (D57). */
export const DEFAULT_TEAM_ID = 'default'
/** Path of the default team file below a workspace root. */
export const TEAM_CONFIG_FILE = join('.agents', 'acp-team.yml')
/** Directory of additional named team files (`<name>.yml`) below a workspace root (D57). */
export const TEAMS_DIR = join('.agents', 'acp-teams')
/** Directories searched, the start directory included. */
export const TEAM_CONFIG_SEARCH_LEVELS = 3

/** Role and team file stem names: Unicode letters and digits (any script, e.g. 调研员), `_` and `-`; 1–32 code points. */
/** Valid character/length rule for role, team, template, and instance names (D27 / D57 / D90). */
export const NAME_PATTERN = /^[\p{L}\p{N}_-]{1,32}$/u

/**
 * Normalize and validate an optional role instance name (D90).
 * Empty or omitted means the role's default instance; any non-empty value must
 * match {@link NAME_PATTERN} verbatim (no surrounding whitespace).
 */
export function normalizeInstanceName(instance: string | undefined): string | undefined {
  if (instance === undefined || instance === '') return undefined
  if (!NAME_PATTERN.test(instance)) {
    throw new Error(`acp-resume: invalid instance name "${instance}" (must be 1-32 letters, digits, "_" or "-")`)
  }
  return instance
}
/** Maximum display-label length for a team's optional top-level `name`. */
const TEAM_LABEL_MAX_CHARS = 32
/** Template params and step ids: the names a `{name}` placeholder can use. */
const PLACEHOLDER_NAME = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/

/** One role a workspace can instantiate. */
export interface RoleBlueprint {
  readonly name: string
  /** Backend name; absent means the default backend. Checked when the role is provisioned. */
  readonly backend?: string
  /** Absolute working directory of the role's chat (a relative file value is resolved against the workspace root). */
  readonly cwd: string
  /**
   * One sentence for OTHERS (D32): what this role does, shown to the
   * dispatcher choosing a role (`acp_team_list`) and to teammates in their
   * seeding context. Absent when unset or blank. Contrast `seeding`, the
   * role's full brief to itself.
   */
  readonly summary?: string
  /** First message sent to a freshly provisioned chat, for the role ITSELF (its full brief); absent means none. */
  readonly seeding?: string
  /** Free-form JSON metadata carried through events and checkpoints; the plugin never interprets it. */
  readonly meta?: Readonly<Record<string, unknown>>
}

/** A role in a parallel step, optionally with its own prompt. */
export interface RoleRef {
  readonly role: string
  readonly prompt?: string
  readonly meta?: Readonly<Record<string, unknown>>
}

/** When a completed step asks the caller before continuing. */
export type AskPolicy = 'never' | 'auto' | 'required'

/** Only raise an ask when an earlier step's JSON output satisfies this condition. */
export interface AskCondition {
  /** Earlier step id. */
  readonly step: string
  /** Dot path inside that step's JSON object; omitted means the object itself. */
  readonly path?: string
  /** Defaults to true: the value must be a non-empty string, array or object. */
  readonly nonEmpty?: boolean
}

/** Output contract an auto ask checks before deciding the step produced a real result. */
export interface AskExpectation {
  /** Defaults to true: the output must parse as a JSON object. */
  readonly json?: boolean
  /** Dot path inside that JSON object that must exist. */
  readonly path?: string
  /** Defaults to true: the value at `path` must be non-empty. */
  readonly nonEmpty?: boolean
}

/** Declarative ask gate configuration for a step (supports `{param}` placeholders). */
export interface AskConfig {
  readonly policy: AskPolicy
  readonly title?: string
  readonly text?: string
  readonly options?: readonly string[]
  readonly recommend?: number
  readonly allowFreeText?: boolean
  readonly about?: string
  readonly key?: string
  /** Skip the ask when this condition does not hold (fail-closed). */
  readonly when?: AskCondition
  /** For `auto`: ask with the step output when it does not satisfy this contract. */
  readonly expect?: AskExpectation
  /** Resume at this step (re-run it with the answer) instead of the next one. */
  readonly resume?: 'next' | 'step'
  /**
   * Role that writes the ask when the step output has none. The engine sends it
   * the step output and expects one JSON object `{"ask":{"title","text"}}`, so
   * the confirmation copy is always written by a model, never assembled by
   * string rules in this engine.
   */
  readonly summarize?: string
}

/** Step ask declaration: shorthand policy or full AskConfig object. */
export type StepAsk = AskPolicy | AskConfig

/** Whether one failed member stops the whole run. */
export type StepErrorPolicy = 'continue' | 'fail_fast'

/** Run every listed role at once; consecutive steps run in order. */
export interface ParallelStep {
  readonly id: string
  readonly parallel: readonly RoleRef[]
  readonly prompt?: string
  /** Optional display title for the DSH workflow card. */
  readonly title?: string
  /** Free-form JSON metadata carried through events and checkpoints. */
  readonly meta?: Readonly<Record<string, unknown>>
  /** `never` (default), `auto` (only when the output contains an ask), `required`, or an AskConfig object. */
  readonly ask?: StepAsk
  /** `continue` (default) keeps partial failures; `fail_fast` stops on the first failed member. */
  readonly onError?: StepErrorPolicy
  /** Maximum rework attempts allowed when targeting this step (overrides template `maxRework`). */
  readonly maxRework?: number
}

/**
 * Combine the previous results: hand them back to the model (last step only),
 * or send them to one role, whose answer becomes this step's result. `prompt`
 * is the merging role's instruction.
 */
export interface MergeStep {
  readonly id: string
  readonly merge: { readonly mode: 'return_to_model' } | { readonly mode: 'role'; readonly role: string; readonly prompt?: string }
  readonly title?: string
  readonly meta?: Readonly<Record<string, unknown>>
  readonly ask?: StepAsk
  readonly onError?: StepErrorPolicy
  /** Maximum rework attempts allowed when targeting this step (overrides template `maxRework`). */
  readonly maxRework?: number
}

export type Step = ParallelStep | MergeStep

export interface Template {
  readonly name: string
  readonly description: string
  readonly params: readonly string[]
  readonly steps: readonly Step[]
  readonly meta?: Readonly<Record<string, unknown>>
  /** Default maximum rework attempts per step for this template. */
  readonly maxRework?: number
}

export interface TeamConfig {
  /** Directory holding `.agents/`. */
  readonly root: string
  /** Optional single-line display label from top-level `name` (D57). */
  readonly label?: string
  readonly roles: readonly RoleBlueprint[]
  readonly templates: readonly Template[]
}

/** One valid team discovered in a workspace (D57). */
export interface NamedTeamConfig extends TeamConfig {
  /** Stable internal team id: `'default'` for `.agents/acp-team.yml`, else file stem. */
  readonly id: string
  /** Absolute path of the source YAML file. */
  readonly path: string
}

/** One invalid or unreadable team file discovered in a workspace (D57). */
export interface TeamConfigError {
  /** `'default'`, file stem, or raw filename when the stem itself is invalid. */
  readonly id: string
  readonly path: string
  readonly error: string
}

/** Result of discovering and independently validating all teams in one workspace anchor (D57). */
export interface WorkspaceTeamsRead {
  /** Workspace root when `.agents/acp-team.yml` or `.agents/acp-teams/` was found; absent otherwise. */
  readonly root?: string
  /** Valid teams: `'default'` first when present and valid, then named teams sorted by `id` (codepoint order). */
  readonly teams: readonly NamedTeamConfig[]
  /** Broken team files in the same workspace root; never blocks valid teams in `teams`. */
  readonly errors: readonly TeamConfigError[]
}

/** Single-anchor lookup result for a workspace's team configuration (D57). */
export interface TeamWorkspaceAnchor {
  readonly root: string
  readonly defaultFile?: string
  readonly teamsDir?: string
}

/**
 * Deduplicated reporter for workspace team config errors (D57): warns once per
 * `(path, error)` so repeated lookups do not flood logs, and warns again if the
 * error text changes or recurs after the file was fixed.
 */
export class TeamConfigWarnDeduper {
  private readonly reported = new Map<string, string>()

  report(errors: readonly TeamConfigError[], onWarn?: (message: string) => void): void {
    const activePaths = new Set<string>()
    for (const err of errors) {
      activePaths.add(err.path)
      if (this.reported.get(err.path) === err.error) continue
      this.reported.set(err.path, err.error)
      onWarn?.(`acp-resume: workspace team config ${err.path} is not usable (${err.error})`)
    }
    for (const path of this.reported.keys()) {
      if (!activePaths.has(path)) this.reported.delete(path)
    }
  }
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Find the single workspace anchor holding `.agents/acp-team.yml` or
 * `.agents/acp-teams/` from `start` upward, at most
 * {@link TEAM_CONFIG_SEARCH_LEVELS} levels (D57). Stops at the first hit so a
 * child directory's config is never mixed with a parent's.
 */
export function findTeamWorkspace(start: string): TeamWorkspaceAnchor | undefined {
  let dir = resolve(start)
  for (let level = 0; level < TEAM_CONFIG_SEARCH_LEVELS; level += 1) {
    const defaultFile = join(dir, TEAM_CONFIG_FILE)
    const teamsDir = join(dir, TEAMS_DIR)
    const hasFile = isFile(defaultFile)
    const hasDir = isDirectory(teamsDir)
    if (hasFile || hasDir) {
      return {
        root: dir,
        ...(hasFile ? { defaultFile } : {}),
        ...(hasDir ? { teamsDir } : {}),
      }
    }
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return undefined
}

/**
 * Discover and independently validate every team in the workspace seen from
 * `start` (D57). Never throws; never calls `onWarn`. A broken YAML file or bad
 * reference lands in `errors` without blocking valid teams in the same root.
 */
export function readWorkspaceTeams(start: string): WorkspaceTeamsRead {
  const anchor = findTeamWorkspace(start)
  if (anchor === undefined) return { teams: [], errors: [] }
  const { root, defaultFile, teamsDir } = anchor
  const teams: NamedTeamConfig[] = []
  const errors: TeamConfigError[] = []

  if (defaultFile !== undefined) {
    try {
      const parsed = parseTeamConfig(readFileSync(defaultFile, 'utf8'), root)
      teams.push({ ...parsed, id: DEFAULT_TEAM_ID, path: defaultFile })
    } catch (error: unknown) {
      errors.push({ id: DEFAULT_TEAM_ID, path: defaultFile, error: errorMessage(error) })
    }
  }

  if (teamsDir !== undefined) {
    let entries
    try {
      entries = readdirSync(teamsDir, { withFileTypes: true })
    } catch (error: unknown) {
      errors.push({ id: TEAMS_DIR, path: teamsDir, error: errorMessage(error) })
      return { root, teams, errors }
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    const seenLower = new Map<string, string>()
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue
      const fullPath = join(teamsDir, entry.name)
      if (entry.isDirectory()) continue
      if (entry.isSymbolicLink() && !isFile(fullPath)) continue
      if (!entry.isFile() && !entry.isSymbolicLink()) continue

      if (/\.yaml$/i.test(entry.name)) {
        errors.push({ id: entry.name, path: fullPath, error: 'team files must use the .yml extension (rename to .yml)' })
        continue
      }
      if (!entry.name.endsWith('.yml')) continue

      const stem = entry.name.slice(0, -4)
      if (stem.toLowerCase() === DEFAULT_TEAM_ID) {
        errors.push({ id: stem, path: fullPath, error: `team id "${DEFAULT_TEAM_ID}" is reserved for .agents/acp-team.yml` })
        continue
      }
      if (!NAME_PATTERN.test(stem)) {
        errors.push({ id: stem || entry.name, path: fullPath, error: 'team file name must be 1–32 letters, digits, _ or - (any script)' })
        continue
      }
      const lower = stem.toLowerCase()
      const prior = seenLower.get(lower)
      if (prior !== undefined) {
        errors.push({ id: stem, path: fullPath, error: `duplicate team id (case-insensitive collision with ${prior})` })
        continue
      }

      try {
        const parsed = parseTeamConfig(readFileSync(fullPath, 'utf8'), root)
        seenLower.set(lower, entry.name)
        teams.push({ ...parsed, id: stem, path: fullPath })
      } catch (error: unknown) {
        errors.push({ id: stem, path: fullPath, error: errorMessage(error) })
      }
    }
  }

  return { root, teams, errors }
}

/** Find `.agents/acp-team.yml` from `start` upward; undefined when no searched directory has one. */
export function findTeamConfig(start: string): string | undefined {
  let dir = resolve(start)
  for (let level = 0; level < TEAM_CONFIG_SEARCH_LEVELS; level += 1) {
    const candidate = join(dir, TEAM_CONFIG_FILE)
    try {
      readFileSync(candidate)
      return candidate
    } catch { /* not here */ }
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return undefined
}

/**
 * Read the workspace team configuration seen from `start`.
 * @param start - the calling session's working directory.
 * @param onWarn - receives one message when a found file cannot be used.
 * @returns the configuration, or undefined for none (missing or unusable).
 */
export function loadTeamConfig(start: string, onWarn?: (message: string) => void): TeamConfig | undefined {
  const read = readTeamConfig(start)
  if (read.kind === 'invalid') onWarn?.(`acp-resume: workspace team config ${read.path} is not usable (${read.error}); continuing without workspace roles`)
  return read.kind === 'ok' ? read.config : undefined
}

/** The outcome of looking up the workspace team file: none found, usable, or found but invalid (with the reason). */
export type TeamConfigRead =
  | { readonly kind: 'none' }
  | { readonly kind: 'ok'; readonly path: string; readonly config: TeamConfig }
  | { readonly kind: 'invalid'; readonly path: string; readonly error: string }

/**
 * Look up and parse the workspace team file seen from `start`, keeping the
 * reason an existing file is unusable, so model-facing errors can say what is
 * wrong instead of implying there is no file. Never throws; never warns.
 */
export function readTeamConfig(start: string): TeamConfigRead {
  const path = findTeamConfig(start)
  if (path === undefined) return { kind: 'none' }
  try {
    return { kind: 'ok', path, config: parseTeamConfig(readFileSync(path, 'utf8'), dirname(dirname(path))) }
  } catch (error: unknown) {
    return { kind: 'invalid', path, error: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * The team context the plugin prepends to a role's seeding (D32 / D57): who the
 * role is, its teammates (every OTHER role in the same team, with its summary
 * when set), and how to ask them for something. English on purpose: system
 * text, whatever the user's language. A one-role team leaves out the teammates
 * lines. When `teamName` is absent (default team without a custom label), the
 * first line stays byte-identical to D32.
 */
export function teamContext(role: string, roles: readonly RoleBlueprint[], teamName?: string): string {
  const others = roles.filter(r => r.name !== role)
  const label = teamName?.trim() ?? ''
  const intro = label === ''
    ? `You are the team role "${role}" in this workspace's ACP team.`
    : `You are the team role "${role}" in the "${label}" ACP team of this workspace.`
  return [
    intro,
    ...(others.length === 0 ? [] : [
      'Your teammates (reached through the agent that dispatches you; workers do not talk to each other directly):',
      ...others.map(r => r.summary === undefined ? `- ${r.name}` : `- ${r.name}: ${r.summary}`),
    ]),
    'When you need something from a teammate, state the request explicitly in your answer; the agent that dispatches you relays it.',
  ].join('\n')
}

/** A role's seeding message with the team context in front; the user's seeding follows verbatim after a blank line. */
export function seedingWithTeam(blueprint: RoleBlueprint & { readonly seeding: string }, roles: readonly RoleBlueprint[], teamName?: string): string {
  return `${teamContext(blueprint.name, roles, teamName)}\n\n${blueprint.seeding}`
}

/**
 * One line naming what the workspace offers, for `acp_chat_list`:
 * `workspace roles: a, b`, plus `; templates: t1(p1, p2), t2()` when the
 * workflow tool is on (D33), or `workspace config error: <reason>`;
 * undefined when there is no team file.
 * @param templates - whether to name the templates (Config `workflow`).
 */
export function describeTeamConfig(read: TeamConfigRead, templates: boolean): string | undefined {
  if (read.kind === 'none') return undefined
  if (read.kind === 'invalid') return `workspace config error: ${read.path}: ${read.error}`
  const roles = read.config.roles.map(r => r.name).join(', ') || '(none)'
  if (!templates) return `workspace roles: ${roles}`
  const named = read.config.templates.map(t => `${t.name}(${t.params.join(', ')})`).join(', ') || '(none)'
  return `workspace roles: ${roles}; templates: ${named}`
}

/**
 * Parse and validate team file text.
 * @param text - YAML source.
 * @param root - workspace root for relative role `cwd`s.
 * @throws on a YAML error or an invalid shape or reference, naming the offending field.
 */
export function parseTeamConfig(text: string, root: string): TeamConfig {
  const doc: unknown = parse(text)
  const top = doc === null || doc === undefined ? {} : record(doc, 'file', ['version', 'name', 'roles', 'templates'])
  if (top['version'] !== undefined && top['version'] !== 1) throw new Error('version must be 1 when given')
  const label = str(top['name'], 'file.name')?.replace(/\s+/g, ' ').trim()
  if (label !== undefined && label !== '' && Array.from(label).length > TEAM_LABEL_MAX_CHARS) {
    throw new Error(`file.name must be at most ${TEAM_LABEL_MAX_CHARS} characters`)
  }
  const roles = list(top['roles'], 'roles').map((raw, i) => role(record(raw, `roles[${i}]`, ['name', 'backend', 'cwd', 'summary', 'seeding', 'meta']), `roles[${i}]`, root))
  unique(roles.map(r => r.name), 'role name')
  const known = new Set(roles.map(r => r.name))
  const templates = list(top['templates'], 'templates').map((raw, i) => template(record(raw, `templates[${i}]`, ['name', 'description', 'params', 'steps', 'meta', 'maxRework']), `templates[${i}]`, known))
  unique(templates.map(t => t.name), 'template name')
  return { root, ...(label === undefined || label === '' ? {} : { label }), roles, templates }
}

function role(raw: Record<string, unknown>, at: string, root: string): RoleBlueprint {
  const name = str(raw['name'], `${at}.name`, true) as string
  if (!NAME_PATTERN.test(name)) throw new Error(`${at}.name must be 1–32 letters, digits, _ or - (any script)`)
  const backend = str(raw['backend'], `${at}.backend`)
  const cwd = str(raw['cwd'], `${at}.cwd`)
  const seeding = str(raw['seeding'], `${at}.seeding`)
  // One line: a summary is shown in lists, so inner whitespace (newlines included) collapses.
  const summary = str(raw['summary'], `${at}.summary`)?.replace(/\s+/g, ' ').trim()
  const meta = metaValue(raw['meta'], `${at}.meta`)
  return {
    name,
    cwd: resolve(root, cwd ?? '.'),
    ...(backend === undefined ? {} : { backend }),
    ...(summary === undefined || summary === '' ? {} : { summary }),
    ...(seeding === undefined || seeding.trim() === '' ? {} : { seeding }),
    ...(meta === undefined ? {} : { meta }),
  }
}

function template(raw: Record<string, unknown>, at: string, roles: ReadonlySet<string>): Template {
  const name = str(raw['name'], `${at}.name`, true) as string
  const params = list(raw['params'], `${at}.params`).map((p, i) => placeholderName(str(p, `${at}.params[${i}]`, true) as string, `${at}.params[${i}]`))
  unique(params, `param in ${at}`)
  const steps = list(raw['steps'], `${at}.steps`).map((s, i) => step(record(s, `${at}.steps[${i}]`, ['id', 'parallel', 'prompt', 'merge', 'title', 'meta', 'ask', 'onError', 'maxRework']), `${at}.steps[${i}]`, roles))
  if (steps.length === 0) throw new Error(`${at}.steps must not be empty`)
  unique(steps.map(s => s.id), `step id in ${at}`)
  // One namespace for {name} placeholders: a param and a step id may not share a name.
  for (const s of steps) if (params.includes(s.id)) throw new Error(`${at}: step id ${s.id} collides with a param of the same name`)
  steps.forEach((s, i) => {
    if ('merge' in s && s.merge.mode === 'return_to_model' && i !== steps.length - 1) {
      throw new Error(`${at}.steps[${i}]: a return_to_model merge must be the last step`)
    }
  })
  const meta = metaValue(raw['meta'], `${at}.meta`)
  const maxRework = nonNegativeInt(raw['maxRework'], `${at}.maxRework`)
  return {
    name,
    description: str(raw['description'], `${at}.description`) ?? '',
    params,
    steps,
    ...(meta === undefined ? {} : { meta }),
    ...(maxRework === undefined ? {} : { maxRework }),
  }
}

function nonNegativeInt(value: unknown, at: string): number | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${at} must be a non-negative integer`)
  }
  return value
}

function step(raw: Record<string, unknown>, at: string, roles: ReadonlySet<string>): Step {
  const id = placeholderName(str(raw['id'], `${at}.id`, true) as string, `${at}.id`)
  const title = str(raw['title'], `${at}.title`)
  const meta = metaValue(raw['meta'], `${at}.meta`)
  const ask = askPolicy(raw['ask'], `${at}.ask`)
  const onError = errorPolicy(raw['onError'], `${at}.onError`)
  const maxRework = nonNegativeInt(raw['maxRework'], `${at}.maxRework`)
  const common = {
    ...(title === undefined ? {} : { title }),
    ...(meta === undefined ? {} : { meta }),
    ...(ask === undefined ? {} : { ask }),
    ...(onError === undefined ? {} : { onError }),
    ...(maxRework === undefined ? {} : { maxRework }),
  }
  const knownRole = (name: string, where: string): string => {
    if (!roles.has(name)) throw new Error(`${where} names unknown role ${name}`)
    return name
  }
  if (raw['merge'] !== undefined) {
    // A merge step is only a merge: a parallel list or a step-level prompt beside it would be dropped silently.
    if (raw['parallel'] !== undefined) throw new Error(`${at} has both merge and parallel; a step is one or the other`)
    if (raw['prompt'] !== undefined) throw new Error(`${at} is a merge step; put its instruction in merge.prompt`)
    const merge = record(raw['merge'], `${at}.merge`, ['mode', 'role', 'prompt'])
    const mode = merge['mode']
    if (mode === 'return_to_model') return { id, ...common, merge: { mode } }
    if (mode === 'role') {
      const prompt = str(merge['prompt'], `${at}.merge.prompt`)
      return { id, ...common, merge: { mode, role: knownRole(str(merge['role'], `${at}.merge.role`, true) as string, `${at}.merge.role`), ...(prompt === undefined ? {} : { prompt }) } }
    }
    throw new Error(`${at}.merge.mode must be return_to_model or role`)
  }
  const parallel = list(raw['parallel'], `${at}.parallel`).map((ref, i): RoleRef => {
    const where = `${at}.parallel[${i}]`
    if (typeof ref === 'string') return { role: knownRole(ref, where) }
    const fields = record(ref, where, ['role', 'prompt', 'meta'])
    const prompt = str(fields['prompt'], `${where}.prompt`)
    const roleMeta = metaValue(fields['meta'], `${where}.meta`)
    return { role: knownRole(str(fields['role'], `${where}.role`, true) as string, where), ...(prompt === undefined ? {} : { prompt }), ...(roleMeta === undefined ? {} : { meta: roleMeta }) }
  })
  if (parallel.length === 0) throw new Error(`${at} needs a non-empty parallel list or a merge`)
  // A role serves one prompt at a time (D6 single flight): listing it twice in one step would fail the second.
  unique(parallel.map(r => r.role), `role in ${at}.parallel`)
  const prompt = str(raw['prompt'], `${at}.prompt`)
  return { id, ...common, parallel, ...(prompt === undefined ? {} : { prompt }) }
}

function askPolicy(value: unknown, at: string): StepAsk | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value === 'string') return askPolicyName(value, at)
  const raw = record(value, at, ['policy', 'title', 'text', 'options', 'recommend', 'allowFreeText', 'about', 'key', 'when', 'expect', 'resume', 'summarize'])
  const policy = askPolicyName(str(raw['policy'], `${at}.policy`, true) as string, `${at}.policy`)
  const title = str(raw['title'], `${at}.title`)
  const text = str(raw['text'], `${at}.text`)
  const about = str(raw['about'], `${at}.about`)
  const key = str(raw['key'], `${at}.key`)
  let options: readonly string[] | undefined
  if (raw['options'] !== undefined && raw['options'] !== null) {
    const items = list(raw['options'], `${at}.options`).map((item, i) => str(item, `${at}.options[${i}]`, true) as string)
    if (items.length === 0) throw new Error(`${at}.options must not be empty when given`)
    options = items
  }
  let recommend: number | undefined
  if (raw['recommend'] !== undefined && raw['recommend'] !== null) {
    if (typeof raw['recommend'] !== 'number' || !Number.isSafeInteger(raw['recommend']) || raw['recommend'] < 0) {
      throw new Error(`${at}.recommend must be a non-negative integer`)
    }
    recommend = raw['recommend']
  }
  let allowFreeText: boolean | undefined
  if (raw['allowFreeText'] !== undefined && raw['allowFreeText'] !== null) {
    if (typeof raw['allowFreeText'] !== 'boolean') throw new Error(`${at}.allowFreeText must be a boolean`)
    allowFreeText = raw['allowFreeText']
  }
  const when = askCondition(raw['when'], `${at}.when`)
  const expect = askExpectation(raw['expect'], `${at}.expect`)
  const summarize = str(raw['summarize'], `${at}.summarize`)
  let resume: 'next' | 'step' | undefined
  if (raw['resume'] !== undefined && raw['resume'] !== null) {
    const value = str(raw['resume'], `${at}.resume`, true) as string
    if (value !== 'next' && value !== 'step') throw new Error(`${at}.resume must be next or step`)
    resume = value
  }
  return {
    policy,
    ...(title === undefined ? {} : { title }),
    ...(text === undefined ? {} : { text }),
    ...(options === undefined ? {} : { options }),
    ...(recommend === undefined ? {} : { recommend }),
    ...(allowFreeText === undefined ? {} : { allowFreeText }),
    ...(about === undefined ? {} : { about }),
    ...(key === undefined ? {} : { key }),
    ...(when === undefined ? {} : { when }),
    ...(expect === undefined ? {} : { expect }),
    ...(resume === undefined ? {} : { resume }),
    ...(summarize === undefined ? {} : { summarize }),
  }
}

function askCondition(value: unknown, at: string): AskCondition | undefined {
  if (value === undefined || value === null) return undefined
  const raw = record(value, at, ['step', 'path', 'nonEmpty'])
  const step = str(raw['step'], `${at}.step`, true) as string
  const path = str(raw['path'], `${at}.path`)
  const nonEmpty = optionalBoolean(raw['nonEmpty'], `${at}.nonEmpty`)
  return { step, ...(path === undefined ? {} : { path }), ...(nonEmpty === undefined ? {} : { nonEmpty }) }
}

function askExpectation(value: unknown, at: string): AskExpectation | undefined {
  if (value === undefined || value === null) return undefined
  const raw = record(value, at, ['json', 'path', 'nonEmpty'])
  const json = optionalBoolean(raw['json'], `${at}.json`)
  const path = str(raw['path'], `${at}.path`)
  const nonEmpty = optionalBoolean(raw['nonEmpty'], `${at}.nonEmpty`)
  return { ...(json === undefined ? {} : { json }), ...(path === undefined ? {} : { path }), ...(nonEmpty === undefined ? {} : { nonEmpty }) }
}

function optionalBoolean(value: unknown, at: string): boolean | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'boolean') throw new Error(`${at} must be a boolean`)
  return value
}

function askPolicyName(value: string, at: string): AskPolicy {
  if (value === 'never' || value === 'auto' || value === 'required') return value
  throw new Error(`${at} must be never, auto, or required`)
}

function errorPolicy(value: unknown, at: string): StepErrorPolicy | undefined {
  const parsed = str(value, at)
  if (parsed === undefined) return undefined
  if (parsed === 'continue' || parsed === 'fail_fast') return parsed
  throw new Error(`${at} must be continue or fail_fast`)
}

function metaValue(value: unknown, at: string): Readonly<Record<string, unknown>> | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'object' || Array.isArray(value)) throw new Error(`${at} must be a JSON object`)
  let copy: unknown
  try {
    copy = JSON.parse(JSON.stringify(value))
  } catch {
    throw new Error(`${at} must be JSON-serializable`)
  }
  if (typeof copy !== 'object' || copy === null || Array.isArray(copy)) throw new Error(`${at} must be a JSON object`)
  return copy as Record<string, unknown>
}

function placeholderName(name: string, at: string): string {
  if (!PLACEHOLDER_NAME.test(name)) throw new Error(`${at} must match [A-Za-z_][A-Za-z0-9_-]{0,63}`)
  return name
}

/** A mapping with only `allowed` keys: an unknown key (a typo such as `seed` for `seeding`) is an error, not a silent no-op. */
function record(value: unknown, at: string, allowed: readonly string[]): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error(`${at} must be a mapping`)
  const unknown = Object.keys(value).filter(key => !allowed.includes(key))
  if (unknown.length > 0) throw new Error(`${at} has unknown field${unknown.length > 1 ? 's' : ''} ${unknown.join(', ')}; allowed: ${allowed.join(', ')}`)
  return value as Record<string, unknown>
}

function list(value: unknown, at: string): unknown[] {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) throw new Error(`${at} must be a list`)
  return value
}

function str(value: unknown, at: string, required = false): string | undefined {
  if (value === undefined || value === null) {
    if (required) throw new Error(`${at} is required`)
    return undefined
  }
  if (typeof value !== 'string' || (required && value.trim() === '')) throw new Error(`${at} must be a${required ? ' non-empty' : ''} string`)
  return value
}

function unique(names: readonly string[], what: string): void {
  const seen = new Set<string>()
  for (const name of names) {
    if (seen.has(name)) throw new Error(`duplicate ${what} ${name}`)
    seen.add(name)
  }
}
