/**
 * Per-session role rosters (D27 / D57 / D90): which chat instantiates which
 * workspace role (within which team and optional instance) for which DSH
 * session. Rosters are keyed by `ownerSessionId`, and within a session bindings
 * are uniquely identified by `(team, role, instance)` so different teams may
 * each define the same role name without colliding, and a single session may
 * run parallel named instances of the same role (e.g. different working
 * directories). Legacy entries without `team` normalize to {@link DEFAULT_TEAM_ID}
 * (`'default'`), and legacy entries without `instance` normalize to `undefined`
 * (the default instance); default-team and default-instance entries omit those
 * fields when persisted so pre-D57 / pre-D90 registries stay byte-identical on
 * round-trip. The table is persisted through a {@link RosterStore} — the pool's
 * registry file, as its `rosters` section — so every change is one atomic
 * registry write. A malformed section reads as an empty table. Instances only:
 * blueprints live in the workspace team files.
 *
 * @module dsh-acp-resume/roster
 */

import { DEFAULT_TEAM_ID } from './team-config.js'

/** One instantiated role (or named role instance, D90). */
export interface RosterEntry {
  readonly role: string
  readonly chatId: string
  readonly backend: string
  /** Team id this binding belongs to (D57); omitted for `'default'` on disk. */
  readonly team?: string
  /** Optional instance name for parallel role instances (D90); omitted for the default instance on disk. */
  readonly instance?: string
}

/** Resolved `(role, team, instance)` identity of a roster-bound chat (D57 / D90). */
export interface RosterBinding {
  readonly role: string
  readonly team: string
  readonly instance?: string
}

/** Normalize a roster entry's team id: absent/blank means `'default'` (D57). */
export function entryTeam(entry: Pick<RosterEntry, 'team'>): string {
  const team = entry.team?.trim() ?? ''
  return team === '' ? DEFAULT_TEAM_ID : team
}

/** Normalize a roster entry's instance id: absent/blank means the default instance (D90). */
export function entryInstance(entry: Pick<RosterEntry, 'instance'>): string | undefined {
  const instance = entry.instance?.trim() ?? ''
  return instance === '' ? undefined : instance
}

/** The persisted `rosters` section: owner session id → its entries. */
export type RosterTable = Readonly<Record<string, { readonly entries: readonly RosterEntry[] }>>

/** Where the table lives; `writeRosters` must persist before it returns, or throw. */
export interface RosterStore {
  readRosters(): unknown
  writeRosters(next: RosterTable): void
}

function normalizeEntry(raw: RosterEntry): RosterEntry {
  const team = typeof raw.team === 'string' ? raw.team.trim() : ''
  const instance = typeof raw.instance === 'string' ? raw.instance.trim() : ''
  return {
    role: raw.role,
    chatId: raw.chatId,
    backend: raw.backend,
    ...(team !== '' && team !== DEFAULT_TEAM_ID ? { team } : {}),
    ...(instance !== '' ? { instance } : {}),
  }
}

/** Normalize a stored section; anything malformed reads as empty (entries that are not well-formed are dropped). */
export function toRosterTable(value: unknown): RosterTable {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {}
  const table: Record<string, { entries: RosterEntry[] }> = {}
  for (const [owner, roster] of Object.entries(value)) {
    const entries: unknown = typeof roster === 'object' && roster !== null ? Reflect.get(roster, 'entries') : undefined
    if (!Array.isArray(entries)) continue
    const valid = entries.filter((e): e is RosterEntry => typeof e === 'object' && e !== null
      && typeof Reflect.get(e, 'role') === 'string' && typeof Reflect.get(e, 'chatId') === 'string' && typeof Reflect.get(e, 'backend') === 'string')
    table[owner] = { entries: valid.map(normalizeEntry) }
  }
  return table
}

function sameSlot(entry: RosterEntry, role: string, team: string, instance: string | undefined): boolean {
  return entry.role === role && entryTeam(entry) === team && entryInstance(entry) === instance
}

export class Roster {
  constructor(private readonly store: RosterStore) {}

  private table(): RosterTable {
    return toRosterTable(this.store.readRosters())
  }

  /** The session's entries, in registration order (optionally narrowed to one team). */
  list(ownerSessionId: string, team?: string): readonly RosterEntry[] {
    const entries = this.table()[ownerSessionId]?.entries ?? []
    return team === undefined ? entries : entries.filter(entry => entryTeam(entry) === team)
  }

  /** The chat instantiating `(team, role, instance)` for this session, if any. */
  resolve(role: string, ownerSessionId: string, team: string = DEFAULT_TEAM_ID, instance?: string): RosterEntry | undefined {
    const targetInstance = instance === undefined || instance === '' ? undefined : instance
    return this.list(ownerSessionId).find(entry => sameSlot(entry, role, team, targetInstance))
  }

  /** The `(role, team, instance)` binding a chat plays: in `ownerSessionId`'s roster, or in any roster when the owner is unknown. */
  bindingOf(chatId: string, ownerSessionId?: string): RosterBinding | undefined {
    const owners = ownerSessionId === undefined ? Object.values(this.table()) : [this.table()[ownerSessionId]]
    for (const roster of owners) {
      const entry = roster?.entries.find(e => e.chatId === chatId)
      if (entry !== undefined) {
        const instance = entryInstance(entry)
        return {
          role: entry.role,
          team: entryTeam(entry),
          ...(instance === undefined ? {} : { instance }),
        }
      }
    }
    return undefined
  }

  /** The role a chat plays: in `ownerSessionId`'s roster, or in any roster when the owner is unknown. */
  roleOf(chatId: string, ownerSessionId?: string): string | undefined {
    return this.bindingOf(chatId, ownerSessionId)?.role
  }

  /** Bind `(team, role, instance)` to `chatId` in this session's roster, replacing any previous binding of that exact slot. */
  register(role: string, chatId: string, backend: string, ownerSessionId: string, team: string = DEFAULT_TEAM_ID, instance?: string): void {
    const targetInstance = instance === undefined || instance === '' ? undefined : instance
    const entries = this.list(ownerSessionId).filter(entry => !sameSlot(entry, role, team, targetInstance))
    const next = normalizeEntry({
      role,
      chatId,
      backend,
      ...(team === DEFAULT_TEAM_ID ? {} : { team }),
      ...(targetInstance === undefined ? {} : { instance: targetInstance }),
    })
    this.write(ownerSessionId, [...entries, next])
  }

  /** Unbind `(team, role, instance)` in this session; true when a binding existed. */
  remove(role: string, ownerSessionId: string, team: string = DEFAULT_TEAM_ID, instance?: string): boolean {
    const targetInstance = instance === undefined || instance === '' ? undefined : instance
    const entries = this.list(ownerSessionId)
    const next = entries.filter(entry => !sameSlot(entry, role, team, targetInstance))
    if (next.length === entries.length) return false
    this.write(ownerSessionId, next)
    return true
  }

  /** Drop every binding to `chatId` in every session (the chat's record is gone). */
  removeChat(chatId: string): void {
    const table = this.table()
    if (!Object.values(table).some(r => r.entries.some(e => e.chatId === chatId))) return
    const next: Record<string, { entries: readonly RosterEntry[] }> = {}
    for (const [owner, roster] of Object.entries(table)) {
      const entries = roster.entries.filter(e => e.chatId !== chatId)
      if (entries.length > 0) next[owner] = { entries }
    }
    this.store.writeRosters(next)
  }

  private write(ownerSessionId: string, entries: readonly RosterEntry[]): void {
    const next: Record<string, { entries: readonly RosterEntry[] }> = { ...this.table() }
    if (entries.length === 0) delete next[ownerSessionId]
    else next[ownerSessionId] = { entries }
    this.store.writeRosters(next)
  }
}
