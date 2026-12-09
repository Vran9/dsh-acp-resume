/**
 * Team dispatch overview section (D47, revised 2026-11-27 for discoverability):
 * renders three states instead of hiding on zero roster entries:
 * 1. Workspace defines roles (or the session already has roster-bound chats):
 *    shows urgency-ordered five-state cards (`running > error > cancelled >
 *    completed > idle`) plus non-clickable, menu-less "idle · awaiting task"
 *    cards for defined roles not yet dispatched (no chatId, never persisted).
 * 2. Workspace defines no roles (and `roles` is enabled): shows a one-line gray
 *    setup hint naming `.agents/acp-team.yml` in `<code>`.
 * 3. Connection-level `roles` switch is off (D33): returns `null`.
 * Role cards pause their CSS animations (`data-detail-offscreen`, D55) while
 * the panel tab is hidden or the card sits outside the scrollport, and draw
 * the running loader without motion (`data-dot-still`, D56).
 * @module dsh-acp-resume/client/TeamSection
 */

import { Fragment, useCallback, useState, type CSSProperties, type MouseEvent, type ReactNode } from 'react'
import type { FailureKind } from '../failure-class.ts'
import { buildTeamSectionView, teamCardState, type TeamCardState } from '../team-view.ts'
import type { PanelChat, PanelTeamOption, PanelTeamState } from './face.ts'
import type { PanelCopyKey, PanelTranslate } from './locales.ts'
import {
  Button,
  DISCLOSURE_TITLE_CLASS,
  DisclosureRow,
  FONT_SIZE_MICRO,
  FONT_SIZE_SECONDARY,
  FONT_SIZE_SMALL,
  IconChevronDownOutlineRegular,
  IconEllipsisOutlineRegular,
  LiveElapsed,
  META_DOT_COMPACT_STYLE,
  Menu,
  MetaDot,
  PanelCard,
  SectionHeading,
  StateDot,
  Tag,
  cleanPreview,
  shortOwner,
  useInView,
  type MenuEntry,
  type StateDotState,
  type TagTone,
} from './panel-chrome.tsx'
import { formatHybridTime, formatTurnTime, formatTurnTimeTitle } from './panel-time.ts'

/** Displayed path for the workspace team file inside the unconfigured hint. */
const TEAM_CONFIG_DISPLAY_PATH = '.agents/acp-team.yml'
/** Secondary contrast for the instance segment in `role · instance` (D90). */
const instanceNameStyle: CSSProperties = { fontWeight: 400, color: 'var(--dsw-alias-label-secondary)' }

export interface TeamSectionProps {
  /** Active non-pinned role-bound chats for the current owner session, already sorted by urgency. */
  readonly chats: readonly PanelChat[]
  /** Defined role names from the viewing session's workspace `.agents/acp-team.yml`. */
  readonly definedRoles?: readonly string[]
  /** Multi-team state for the viewing session (D57); absent on older hosts. */
  readonly teamState?: PanelTeamState
  /** True while a `setTeam` RPC is in flight (disables the switcher button). */
  readonly switchingTeam?: boolean
  /** Switch the viewing session's active team (D57). */
  readonly onSelectTeam?: (teamId: string) => void
  /** Connection-level `roles` switch (D33); false hides the section. */
  readonly rolesEnabled?: boolean
  /** Standalone chats of the same owner (D54): lets an idle role card say when a same-labelled chat exists outside the team. */
  readonly standaloneChats?: readonly PanelChat[]
  /** Role names already displayed in the top pinned section so they are not duplicated as idle cards (1.3.0). */
  readonly pinnedRoles?: ReadonlySet<string>
  /** True when the owner session has any role-bound chat (even if pinned/released), avoiding a false unconfigured hint (1.3.0). */
  readonly hasAnyTeamChats?: boolean
  /** Fold unprovisioned idle role cards into a 1-line disclosure while live work is running (1.3.0). */
  readonly collapseUnprovisioned?: boolean
  readonly now: number
  readonly pending: ReadonlySet<string>
  readonly onOpen: (chat: PanelChat) => void
  readonly onRelease: (chat: PanelChat) => void
  readonly onDelete: (chat: PanelChat) => void
  /** Delete with the remote session (D54); the item shows only when the backend declared `session/delete`. */
  readonly onDeleteRemote: (chat: PanelChat) => void
  /** The panel tab is visible (D55); false pauses the role cards' animations. Defaults to `true`. */
  readonly animationsOn?: boolean
  readonly t: PanelTranslate
}

const styles = {
  section: { display: 'flex', flexDirection: 'column', gap: 8 },
  list: { display: 'flex', flexDirection: 'column', gap: 8, margin: 0, padding: 0, listStyle: 'none' },
  item: { listStyle: 'none' },
  card: { cursor: 'pointer', display: 'flex', flexDirection: 'column', gap: 4, padding: '8px 10px' },
  unprovisionedCard: { cursor: 'default', display: 'flex', flexDirection: 'column', gap: 4, padding: '8px 10px' },
  head: { display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 },
  dot: { display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: 14, flex: 'none' },
  nameButton: { flex: 1, minWidth: 0, padding: 0, border: 0, background: 'transparent', textAlign: 'left', font: 'inherit', cursor: 'pointer' },
  name: { flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: FONT_SIZE_SECONDARY, fontWeight: 600, color: 'var(--dsw-alias-label-primary)' },
  time: { flex: 'none', fontSize: FONT_SIZE_SMALL, color: 'var(--dsw-alias-label-tertiary)', fontVariantNumeric: 'tabular-nums' },
  menuWrap: { flex: 'none', display: 'inline-flex', alignItems: 'center' },
  taskLine: {
    fontSize: FONT_SIZE_SMALL, lineHeight: 1.4, color: 'var(--dsw-alias-label-secondary)',
    overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
  },
  replyLine: {
    fontSize: FONT_SIZE_SMALL, lineHeight: 1.4, color: 'var(--dsw-alias-label-secondary)',
    overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
  },
  hintLine: { fontSize: FONT_SIZE_MICRO, lineHeight: 1.4, color: 'var(--dsw-alias-label-tertiary)', display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' },
  unconfigured: { margin: 0, fontSize: FONT_SIZE_SMALL, lineHeight: 1.5, color: 'var(--dsw-alias-label-tertiary)' },
  invalidNotice: { margin: 0, fontSize: FONT_SIZE_MICRO, lineHeight: 1.4, color: 'var(--dsw-alias-state-warn-primary)' },
  switcherWrap: { display: 'inline-flex', alignItems: 'center', gap: 6 },
  switcherLabel: { maxWidth: 110, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: FONT_SIZE_MICRO },
  otherRunning: { fontSize: FONT_SIZE_MICRO, color: 'var(--dsw-alias-label-tertiary)', fontVariantNumeric: 'tabular-nums' },
  teamMenuItem: { display: 'inline-flex', alignItems: 'center', minWidth: 0 },
  codePath: {
    fontFamily: 'var(--dsw-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace)',
    fontSize: FONT_SIZE_MICRO,
    padding: '1px 4px',
    borderRadius: 4,
    background: 'var(--dsw-alias-bg-subtle, rgba(127, 127, 127, 0.12))',
    color: 'var(--dsw-alias-label-secondary)',
  },
} satisfies Record<string, CSSProperties>

function shortId(chatId: string): string {
  return chatId.startsWith('chat-') ? `chat-${chatId.slice(5, 13)}` : chatId.slice(0, 8)
}

function teamDisplayName(teamId: string, teams: readonly PanelTeamOption[] | undefined, t: PanelTranslate): string {
  const matched = teams?.find(opt => opt.id === teamId)
  if (matched?.label !== undefined && matched.label !== '') return matched.label
  return teamId === 'default' ? t('teamDefaultName') : teamId
}

function teamDot(state: TeamCardState, active: boolean, failureKind?: FailureKind): { readonly key: string; readonly dot: StateDotState; readonly step?: true } {
  switch (state) {
    case 'running': return { key: 'ongoing', dot: 'ongoing' }
    case 'error': return failureKind === 'quota' || failureKind === 'upstream-unavailable' ? { key: 'warning', dot: 'warning' } : { key: 'error', dot: 'error' }
    case 'cancelled': return { key: 'warning', dot: 'warning' }
    case 'completed': return { key: 'done', dot: 'done' }
    case 'idle': return active ? { key: 'idle', dot: 'idle' } : { key: 'released', dot: 'idle', step: true }
  }
}

function teamTag(state: TeamCardState, stopReason: string | undefined, freshSession: boolean, failureKind?: FailureKind): { readonly key: PanelCopyKey; readonly tone: TagTone } | undefined {
  if (state === 'error') {
    if (failureKind === 'quota') return { key: 'stopQuota', tone: 'warning' }
    if (failureKind === 'upstream-unavailable') return { key: 'stopUpstream', tone: 'warning' }
    return { key: 'stopError', tone: 'danger' }
  }
  if (state === 'cancelled') {
    if (stopReason === 'max-tokens') return { key: 'stopMaxTokens', tone: 'warning' }
    if (stopReason === 'refusal') return { key: 'stopRefusal', tone: 'warning' }
    return { key: 'stopAborted', tone: 'neutral' }
  }
  if (state === 'completed' && freshSession) return { key: 'freshBadge', tone: 'info' }
  return undefined
}

/**
 * Slim 2-line team role card (1.3.0): line 1 = static dot, role name, status/backend
 * tags, live elapsed or settled time, `⋯` menu; line 2 = single-line task preview
 * (when running) or single-line conclusion/idle hint (when settled/idle). No
 * standalone "已释放" line and no inline ChatSettings (moved to ChatDetail).
 */
export function TeamRoleCard({ chat, teamName, now, pending, onOpen, onRelease, onDelete, onDeleteRemote, animationsOn, t }: {
  readonly chat: PanelChat
  readonly teamName: string
  readonly now: number
  readonly pending: boolean
  readonly onOpen: (chat: PanelChat) => void
  readonly onRelease: (chat: PanelChat) => void
  readonly onDelete: (chat: PanelChat) => void
  /** Delete with the remote session (D54); the item shows only when the backend declared `session/delete`. */
  readonly onDeleteRemote: (chat: PanelChat) => void
  readonly animationsOn: boolean
  readonly t: PanelTranslate
}): ReactNode {
  const [menuOpen, setMenuOpen] = useState(false)
  const [cardRef, inView] = useInView<HTMLLIElement>()
  const state = teamCardState(chat)
  const turn = chat.latestTurn
  const fresh = turn?.freshSession === true
  const dotInfo = teamDot(state, chat.active, turn?.failureKind)
  const tag = teamTag(state, turn?.stopReason, fresh, turn?.failureKind)
  const short = shortId(chat.chatId)
  const roleName = chat.role ?? chat.label ?? short
  const owner = shortOwner(chat.ownerSessionId)
  const menuItems: MenuEntry[] = [
    { id: 'release', label: t(chat.inFlight !== undefined ? 'stopTurn' : 'releaseProcess'), disabled: pending || !chat.active },
    { type: 'separator', id: 'sep' },
    { id: 'delete', label: t('deleteRecord'), disabled: pending, danger: true },
    ...(chat.remoteDelete === 'supported' ? [{ id: 'delete-remote', label: t('remoteDeleteMenu'), disabled: pending, danger: true }] : []),
  ]
  const taskRaw = state === 'running' ? chat.inFlight?.message : turn?.message
  const taskText = taskRaw === undefined ? '' : cleanPreview(taskRaw, { maxLines: 1, maxChars: 140 })
  const replyRaw = state === 'running' || state === 'idle' ? undefined : turn?.output
  const replyClean = replyRaw === undefined ? '' : cleanPreview(replyRaw, { maxLines: 1, maxChars: 140 })
  const replyText = state === 'error' && turn !== undefined
    ? (replyClean || t('noAnswer'))
    : replyClean
  const instanceName = chat.instance !== undefined && chat.instance !== '' ? chat.instance : undefined
  const cardHeadingText = instanceName === undefined
    ? roleName
    : `${roleName} · ${instanceName}` // lint-allow: plain-text-dot (native HTML title tooltip)
  const cardTitle = [
    cardHeadingText,
    t('teamHoverName', { name: teamName }),
    chat.chatId,
    owner === undefined ? undefined : t('owner', { id: owner }),
    chat.cwd === '' ? undefined : t('cwd', { cwd: chat.cwd }),
    chat.active ? t('active') : t('released'),
  ].filter(Boolean).join('\n')

  return (
    <li
      ref={cardRef}
      style={styles.item}
      data-chat-id={chat.chatId}
      data-team-role={roleName}
      data-team-instance={instanceName}
      data-team-state={state}
      data-detail-offscreen={animationsOn && inView ? undefined : ''}
      title={cardTitle}
      onClick={() => { onOpen(chat) }}
    >
      <PanelCard style={styles.card}>
        <div style={styles.head}>
          {/* Still even while visible (D56), like the list cards' ChatStateDot. */}
          <span data-dot={dotInfo.key} data-dot-still="" style={styles.dot}>
            <StateDot state={dotInfo.dot} {...(dotInfo.step ? { appearance: 'step' as const } : {})} />
          </span>
          <button type="button" style={styles.nameButton} aria-label={t('viewDetail', { chatId: short })}>
            <span style={styles.name} data-name="">
              {roleName}
              {instanceName === undefined ? null : (
                <>
                  <MetaDot style={META_DOT_COMPACT_STYLE} data-team-instance-sep="" />
                  <span style={instanceNameStyle} data-team-instance-label="">{instanceName}</span>
                </>
              )}
            </span>
          </button>
          {tag === undefined ? null : <Tag tone={tag.tone}>{t(tag.key)}</Tag>}
          {(chat.backendCount ?? 1) > 1 && chat.backend !== undefined ? <Tag tone="neutral">{t('backendBadge', { name: chat.backendDisplay ?? chat.backend })}</Tag> : null}
          {state === 'running' && chat.inFlight !== undefined ? (
            <LiveElapsed startedAt={chat.inFlight.startedAt} now={now} t={t} />
          ) : turn !== undefined ? (
            <span style={styles.time} data-time="" title={formatTurnTimeTitle(t, { startedAt: turn.startedAt, at: turn.at }, now)}>
              {formatTurnTime(t, { startedAt: turn.startedAt, at: turn.at }, now)}
            </span>
          ) : (
            <span style={styles.time} data-time="" title={formatTurnTimeTitle(t, { at: chat.lastActive }, now)}>
              {formatHybridTime(t, chat.lastActive, now)}
            </span>
          )}
          <div style={styles.menuWrap} onClick={(event: MouseEvent) => { event.stopPropagation() }}>
            <Menu
              open={menuOpen}
              align="end"
              onClose={() => { setMenuOpen(false) }}
              items={menuItems}
              onSelect={(id) => {
                setMenuOpen(false)
                if (id === 'release') onRelease(chat)
                else if (id === 'delete') onDelete(chat)
                else if (id === 'delete-remote') onDeleteRemote(chat)
              }}
              anchor={(
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={pending}
                  icon={<IconEllipsisOutlineRegular size={14} />}
                  aria-label={t('moreActions')}
                  aria-expanded={menuOpen}
                  onClick={(event: MouseEvent) => { event.stopPropagation(); setMenuOpen(open => !open) }}
                />
              )}
            />
          </div>
        </div>
        {state === 'idle' ? (
          <div style={styles.hintLine} data-team-hint="">
            <span>{t('teamIdleHint')}</span>
          </div>
        ) : state === 'running' ? (
          taskText !== '' ? <div style={styles.taskLine} data-team-task="">↗ {taskText}</div> : null
        ) : replyText !== '' ? (
          <div style={styles.replyLine} data-team-reply="">{replyText}</div>
        ) : taskText !== '' ? (
          <div style={styles.taskLine} data-team-task="">↗ {taskText}</div>
        ) : null}
      </PanelCard>
    </li>
  )
}

/** Memory-only idle card for a defined workspace role that has not been dispatched yet (D47 2026-11-27). */
function UnprovisionedRoleCard({ role, shadowed, t }: { readonly role: string; readonly shadowed: boolean; readonly t: PanelTranslate }): ReactNode {
  const hint = shadowed ? t('teamShadowedHint') : t('teamUnprovisionedHint')
  return (
    <li style={styles.item} data-team-role={role} data-team-state="idle" data-team-unprovisioned="" {...(shadowed ? { 'data-team-shadowed': '' } : {})} title={`${role}\n${hint}`}>
      <PanelCard style={styles.unprovisionedCard}>
        <div style={styles.head}>
          <span data-dot="idle" style={styles.dot}>
            <StateDot state="idle" />
          </span>
          <span style={styles.name} data-name="">{role}</span>
        </div>
        <div style={styles.hintLine} data-team-hint="">{hint}</div>
      </PanelCard>
    </li>
  )
}

/**
 * Render the session's team dispatch section (D47, revised 2026-11-27):
 * hidden only when `roles` is disabled; shows defined roles (dispatched +
 * unprovisioned idle cards) or a one-line setup hint when no roles are defined.
 */
export function TeamSection({
  chats,
  definedRoles,
  teamState,
  switchingTeam = false,
  onSelectTeam,
  standaloneChats = [],
  pinnedRoles,
  hasAnyTeamChats = false,
  collapseUnprovisioned = false,
  rolesEnabled = true,
  now,
  pending,
  onOpen,
  onRelease,
  onDelete,
  onDeleteRemote,
  animationsOn = true,
  t,
}: TeamSectionProps): ReactNode {
  const [teamMenuOpen, setTeamMenuOpen] = useState(false)
  const [idleOpen, setIdleOpen] = useState(false)
  const toggleIdle = useCallback(() => { setIdleOpen(open => !open) }, [])
  if (!rolesEnabled) return null

  const teams = teamState?.teams ?? []
  const showSwitcher = teams.length >= 2
  const activeTeam = teamState?.activeTeam
  const effectiveDefinedRoles = teamState !== undefined ? teamState.definedRoles : definedRoles
  const filterTeam = teamState !== undefined ? (activeTeam ?? (showSwitcher ? '' : undefined)) : undefined
  const invalidErrors = teamState?.errors ?? []
  const invalidNotice = invalidErrors.length === 0 ? null : (
    <p style={styles.invalidNotice} data-team-errors="">
      {t('teamInvalidFiles', { names: invalidErrors.map(err => err.id).join(', ') })}
    </p>
  )

  const switcherAside = !showSwitcher ? undefined : (() => {
    const activeLabel = activeTeam === undefined ? t('teamSelectPlaceholder') : teamDisplayName(activeTeam, teams, t)
    const otherRunning = teams.filter(opt => opt.id !== activeTeam).reduce((sum, opt) => sum + opt.runningCount, 0)
    const teamMenuItems: MenuEntry[] = teams.map((opt) => {
      const name = opt.label ?? (opt.id === 'default' ? t('teamDefaultName') : opt.id)
      const parts = [
        name,
        t('teamMenuRoles', { count: opt.roleCount }),
        ...(opt.provisionedCount > 0 ? [t('teamMenuProvisioned', { count: opt.provisionedCount })] : []),
        ...(opt.runningCount > 0 ? [t('teamMenuRunning', { count: opt.runningCount })] : []),
      ]
      const label = (
        <span style={styles.teamMenuItem}>
          {parts.map((part, idx) => (
            <Fragment key={idx}>
              {idx > 0 && <MetaDot data-team-menu-sep="" />}
              <span data-team-menu-part="">{part}</span>
            </Fragment>
          ))}
        </span>
      )
      return { id: opt.id, label, disabled: switchingTeam }
    })
    return (
      <span style={styles.switcherWrap} data-team-switcher="">
        {otherRunning > 0 ? <span style={styles.otherRunning} data-team-other-running="">{t('teamOtherRunning', { count: otherRunning })}</span> : null}
        <Menu
          open={teamMenuOpen}
          align="end"
          compact
          selectedId={activeTeam}
          onClose={() => { setTeamMenuOpen(false) }}
          items={teamMenuItems}
          onSelect={(id) => {
            setTeamMenuOpen(false)
            if (id !== activeTeam) onSelectTeam?.(id)
          }}
          anchor={(
            <Button
              size="sm"
              variant="ghost"
              disabled={switchingTeam}
              aria-label={t('teamSwitchLabel')}
              aria-expanded={teamMenuOpen}
              onClick={() => { setTeamMenuOpen(open => !open) }}
            >
              <span style={styles.switcherLabel} data-team-active-label="">{activeLabel}</span>
              <IconChevronDownOutlineRegular size={12} />
            </Button>
          )}
        />
      </span>
    )
  })()

  // Ruling 1 (D57): no default file and >=2 valid named teams -> force the switcher and prompt once.
  if (showSwitcher && activeTeam === undefined) {
    return (
      <section style={styles.section} data-section="team" data-team="" data-team-mode="select">
        <SectionHeading title={t('teamHeading')} aside={switcherAside} />
        <p style={styles.unconfigured} data-team-select-hint="">{t('teamSelectHint')}</p>
        {invalidNotice}
      </section>
    )
  }

  // Omit roles already pinned at top so they never duplicate as idle cards (1.3.0).
  const remainingDefined = effectiveDefinedRoles === undefined || pinnedRoles === undefined || pinnedRoles.size === 0
    ? effectiveDefinedRoles
    : effectiveDefinedRoles.filter(role => !pinnedRoles.has(role.trim()))
  const view = buildTeamSectionView(chats, remainingDefined, rolesEnabled, standaloneChats, filterTeam)
  if (view.mode === 'hidden') return null
  if (view.mode === 'unconfigured') {
    // If all team roles are currently shown in the top running zone or bottom released group, keep only the D57 switcher when present.
    if (hasAnyTeamChats) {
      if (!showSwitcher && invalidNotice === null) return null
      return (
        <section style={styles.section} data-section="team" data-team="" data-team-mode="roles">
          <SectionHeading title={t('teamHeading')} aside={switcherAside} />
          {invalidNotice}
        </section>
      )
    }
    const [before, after = ''] = t('teamUnconfiguredHint', { path: '\0' }).split('\0')
    return (
      <section style={styles.section} data-section="team" data-team="" data-team-mode="unconfigured">
        <SectionHeading title={t('teamHeading')} aside={switcherAside} />
        <p style={styles.unconfigured} data-team-empty="">
          {before}<code style={styles.codePath}>{TEAM_CONFIG_DISPLAY_PATH}</code>{after}
        </p>
        {invalidNotice}
      </section>
    )
  }

  const chatEntries = view.entries.filter((e): e is Extract<typeof e, { kind: 'chat' }> => e.kind === 'chat')
  const unprovisionedEntries = view.entries.filter((e): e is Extract<typeof e, { kind: 'unprovisioned' }> => e.kind === 'unprovisioned')
  const foldUnprovisioned = collapseUnprovisioned && unprovisionedEntries.length > 2

  return (
    <section style={styles.section} data-section="team" data-team="" data-team-mode="roles">
      <SectionHeading title={t('teamHeading')} aside={switcherAside ?? t('teamRoleCount', { count: view.entries.length })} />
      {chatEntries.length > 0 || !foldUnprovisioned ? (
        <ul style={styles.list}>
          {chatEntries.map(entry => (
            <TeamRoleCard
              key={entry.chat.chatId}
              chat={entry.chat}
              teamName={teamDisplayName(entry.chat.team ?? 'default', teams, t)}
              now={now}
              pending={pending.has(entry.chat.chatId)}
              onOpen={onOpen}
              onRelease={onRelease}
              onDelete={onDelete}
              onDeleteRemote={onDeleteRemote}
              animationsOn={animationsOn}
              t={t}
            />
          ))}
          {!foldUnprovisioned && unprovisionedEntries.map(entry => (
            <UnprovisionedRoleCard key={`role:${entry.role}`} role={entry.role} shadowed={entry.shadowedBy === 'standalone-label'} t={t} />
          ))}
        </ul>
      ) : null}
      {foldUnprovisioned ? (
        <div data-team-idle-group="">
          <DisclosureRow
            icon={<IconChevronDownOutlineRegular size={12} />}
            title={t('teamIdleRolesGroup', { count: unprovisionedEntries.length })}
            titleClassName={DISCLOSURE_TITLE_CLASS}
            open={idleOpen}
            expandable
            expandOnRowClick
            onToggle={toggleIdle}
          >
            {idleOpen ? (
              <ul style={styles.list}>
                {unprovisionedEntries.map(entry => (
                  <UnprovisionedRoleCard key={`role:${entry.role}`} role={entry.role} shadowed={entry.shadowedBy === 'standalone-label'} t={t} />
                ))}
              </ul>
            ) : null}
          </DisclosureRow>
        </div>
      ) : null}
      {invalidNotice}
    </section>
  )
}
