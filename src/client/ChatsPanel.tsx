/**
 * The persistent-chat panel body (PANEL-DESIGN §2.2/§2.3): header with
 * refresh, empty state, one card per chat, release without confirmation
 * while idle (behind one while a turn is in flight, since releasing cancels
 * it), delete behind a confirmation dialog. A card's summary line shows the
 * in-flight message's first line (`当前:…`) while a turn runs, else the
 * first-turn title. A card opens the chat's detail tab
 * (D18) on a click anywhere on it; its release/delete buttons stop the click.
 * A header line counts the session's chats by state (running · idle ·
 * released). Each row is one line (dot, name, backend badge, running time);
 * the current message, turn count and last activity sit in its hover text.
 * The dot is the official StateDot over the panel states ({@link chatDotState}).
 * Active chats come first; past six, the first five show and the rest sit
 * behind a "show the other N" toggle whose state survives a remount; released ones
 * sit under a "Released (N)" group header, collapsed by default, with the
 * open state kept in component state only. Both groups keep the snapshot's
 * newest-first order. The panel is strictly scoped to chats opened by the visible DSH session (D20),
 * so rows show no owner. This is discovery only:
 * knowing a chat id still permits operations from any session. The host list
 * remains profile-global; this component only filters its local view. Pure props: data arrives
 * through the bound `useChats` hook, the current session id and commands
 * through props, copy through `t`. The backend readiness block is profile-wide
 * and rendered independently of the chat list and its empty states.
 * Chat cards and the workflow block pause their CSS animations (`data-detail-offscreen`,
 * D55) while the panel tab is hidden or they sit outside the scrollport. Their
 * running dots draw the official loader without motion (`still`, D56): only the
 * detail page animates it.
 * @module dsh-acp-resume/client/ChatsPanel
 */

import { Fragment, useCallback, useId, useMemo, useState, useSyncExternalStore, type CSSProperties, type MouseEvent, type ReactNode } from 'react'
import {
  Button,
  DISCLOSURE_TITLE_CLASS,
  DisclosureRow,
  FONT_SIZE_BODY,
  FONT_SIZE_MICRO,
  FONT_SIZE_SECONDARY,
  FONT_SIZE_SMALL,
  GHOST_LINK_STYLE,
  IconArchiveOutlineRegular,
  IconChevronDownOutlineRegular,
  IconChevronUpOutlineRegular,
  IconEllipsisOutlineRegular,
  IconRefreshOutlineRegular,
  IconWarningOutlineRegular,
  LiveElapsed,
  META_DOT_COMPACT_STYLE,
  MarkdownCompactStyle,
  Menu,
  MetaDot,
  Modal,
  PanelCard,
  SECONDARY_INLINE_TEXT_STYLE,
  SECONDARY_ROW_TEXT_STYLE,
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
import type { BackendStatus } from '../backend-status.ts'
import { partitionOwnerChats } from '../team-view.ts'
import { TeamRoleCard, TeamSection } from './TeamSection.tsx'
import { panelActionError } from './chats-source.ts'
import { DirectChatTopbarButton, unprovisionedRolesOf } from './DirectChatLauncher.tsx'
import { PanelFeatureGate } from './PanelFeatureGate.tsx'
import type { PanelFeatures } from '../panel-features.ts'
import { chatAddress } from './chat-address.ts'
import type { BackendStatusSourceFace, BackendStatusView, ChatsPanelInjected, ChatsSnapshot, Observable, PanelChat, PanelUsage, PanelWorkflowStep, SelectorHook, TabInfoHook, WorkflowsSnapshot } from './face.ts'
import type { PanelCopyKey, PanelTranslate } from './locales.ts'

/** The panel's props: the injected face with `hooks.chats` bound to `useChats`, plus the locale seat. */
export type ChatsPanelProps = Omit<ChatsPanelInjected, 'hooks'> & {
  readonly useChats: SelectorHook<ChatsSnapshot>
  /** The framework's tab-info hook: its `tab.actions.openResource` opens a detail tab. */
  readonly useTabInfo: TabInfoHook
  /** The DSH session viewing the panel; without one no owned chats are discoverable. */
  readonly currentSessionId: string | undefined
  readonly t: PanelTranslate
}

/** Active chats fold only past this many: the toggle takes a row itself, so hiding a single chat saves nothing. */
const ACTIVE_FOLD_ABOVE = 6
/** Active chats left visible while folded. */
const ACTIVE_FOLD_SHOWN = 5

/**
 * Whether the active group is unfolded. Module scope on purpose: the panel
 * remounts when hidden and shown again, and the choice should survive that
 * (but not a reload).
 */
let activeExpanded = false

/** Reset module-scoped view state (tests only). */
export function resetChatsPanelViewState(): void {
  activeExpanded = false
}

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

const styles = {
  // D79: explicit `bg-base` ground (matches DSH dockkit right sidebar in light & dark themes); local small cards sit above it.
  root: { display: 'flex', flexDirection: 'column', gap: 14, padding: 12, height: '100%', overflowY: 'auto', boxSizing: 'border-box', background: 'var(--dsw-alias-bg-base)' },
  headerWrap: { display: 'flex', flexDirection: 'column', gap: 4 },
  header: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
  heading: { margin: 0, fontSize: FONT_SIZE_BODY, fontWeight: 600, color: 'var(--dsw-alias-label-primary)' },
  notice: { margin: 0, fontSize: FONT_SIZE_SMALL, color: 'var(--dsw-alias-label-secondary)' },
  error: { margin: 0, fontSize: FONT_SIZE_SMALL, color: 'var(--dsw-alias-state-error-primary)' },
  empty: { display: 'flex', flexDirection: 'column', gap: 4, padding: '24px 4px', textAlign: 'center' },
  section: { display: 'flex', flexDirection: 'column', gap: 8 },
  cardItem: { listStyle: 'none' },
  card: { cursor: 'pointer', display: 'flex', flexDirection: 'column', gap: 4, padding: '8px 10px' },
  nameButton: { flex: 1, minWidth: 0, padding: 0, border: 0, background: 'transparent', textAlign: 'left', font: 'inherit', cursor: 'pointer' },
  cardHead: { display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 },
  cardMeta: { display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '2px 8px', fontSize: FONT_SIZE_MICRO, color: 'var(--dsw-alias-label-tertiary)' },
  cardPreview: { fontSize: FONT_SIZE_SMALL, lineHeight: 1.4, color: 'var(--dsw-alias-label-secondary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  menuWrap: { flex: 'none', display: 'inline-flex', alignItems: 'center' },
  name: { flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: FONT_SIZE_SECONDARY, fontWeight: 600, color: 'var(--dsw-alias-label-primary)' },
  wfNameRow: { flex: 1, minWidth: 0, display: 'inline-flex', alignItems: 'center', overflow: 'hidden', fontSize: FONT_SIZE_SECONDARY, fontWeight: 600, color: 'var(--dsw-alias-label-primary)' },
  wfNamePart: { flex: '0 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  wfStepPart: { flex: '0 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontWeight: 400, color: 'var(--dsw-alias-label-secondary)' },
  id: { fontSize: FONT_SIZE_SMALL, fontWeight: 400, color: 'var(--dsw-alias-label-tertiary)' },
  dot: { display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: 14, flex: 'none' },
  list: { display: 'flex', flexDirection: 'column', gap: 8, margin: 0, padding: 0, listStyle: 'none' },
  groupToggle: { alignSelf: 'flex-start' },
  controls: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' },
  // D76 / D86 / D88: secondary tier header stats separated by 2x2 circular dots.
  countNote: {
    margin: 0,
    display: 'flex',
    alignItems: 'center',
    flexWrap: 'wrap',
    ...SECONDARY_INLINE_TEXT_STYLE,
    color: 'var(--dsw-alias-label-tertiary)',
  },
  backendSection: { flexShrink: 0, overflow: 'hidden' },
  backendHeaderWrap: { padding: '4px 8px' },
  backendSummary: {
    flex: '0 1 auto',
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    ...SECONDARY_ROW_TEXT_STYLE,
    color: 'var(--dsw-alias-label-tertiary)',
  },
  backendCheckBtn: {
    flex: 'none',
    whiteSpace: 'nowrap',
  },
  backendCheckBtnBusy: {
    flex: 'none',
    whiteSpace: 'nowrap',
    opacity: 0.6,
  },
  releasedHint: {
    flex: 'none',
    ...SECONDARY_ROW_TEXT_STYLE,
    color: 'var(--dsw-alias-label-tertiary)',
  },
  visuallyHidden: { position: 'absolute', width: 1, height: 1, padding: 0, overflow: 'hidden', clipPath: 'inset(50%)', whiteSpace: 'nowrap' },
  backendContent: { display: 'flex', flexDirection: 'column', gap: 8, padding: '8px 10px 10px', borderTop: '1px solid var(--dsw-alias-border-l2)' },
  backendCard: { display: 'flex', flexDirection: 'column', gap: 5, padding: '8px 10px', overflowWrap: 'anywhere' },
  backendCardHead: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6, minWidth: 0 },
  backendCardIdentity: { display: 'flex', alignItems: 'center', gap: 6, flex: 1, minWidth: 0, flexWrap: 'wrap' },
  backendName: { fontSize: FONT_SIZE_SECONDARY, fontWeight: 600, color: 'var(--dsw-alias-label-primary)' },
  backendMeta: { display: 'flex', flexWrap: 'wrap', gap: '2px 10px', fontSize: FONT_SIZE_SMALL, color: 'var(--dsw-alias-label-secondary)' },
  backendDetail: { display: 'flex', flexWrap: 'wrap', gap: '2px 10px', fontSize: FONT_SIZE_MICRO, color: 'var(--dsw-alias-label-tertiary)' },
  backendUsageBar: { padding: '6px 10px', borderTop: '1px solid var(--dsw-alias-border-l2)' },
  backendAlertWarn: {
    display: 'flex', alignItems: 'center', gap: 6, width: '100%', padding: '6px 10px', borderRadius: 8,
    border: '1px solid var(--dsw-alias-state-warn-primary)', borderLeft: '3px solid var(--dsw-alias-state-warn-primary)',
    background: 'var(--dsw-alias-card-fill)', color: 'var(--dsw-alias-label-primary)',
    textAlign: 'left', font: 'inherit', fontSize: FONT_SIZE_SMALL, cursor: 'pointer', boxSizing: 'border-box',
  },
  backendAlertError: {
    display: 'flex', alignItems: 'center', gap: 6, width: '100%', padding: '6px 10px', borderRadius: 8,
    border: '1px solid var(--dsw-alias-state-error-primary)', borderLeft: '3px solid var(--dsw-alias-state-error-primary)',
    background: 'var(--dsw-alias-card-fill)', color: 'var(--dsw-alias-state-error-primary)',
    textAlign: 'left', font: 'inherit', fontSize: FONT_SIZE_SMALL, cursor: 'pointer', boxSizing: 'border-box',
  },
  backendAlertText: { flex: 1, minWidth: 0, overflowWrap: 'anywhere' },
  backendSettingsFooter: { display: 'flex', justifyContent: 'flex-start', padding: '4px 10px 6px', borderTop: '1px solid var(--dsw-alias-border-l2)' },
  backendSettingsLink: { ...GHOST_LINK_STYLE, padding: '0 4px' },
  presetFallbackCard: { display: 'flex', flexDirection: 'column', gap: 6, padding: '8px 10px' },
  presetFallbackHead: { display: 'flex', alignItems: 'center', gap: 6, color: 'var(--dsw-alias-state-warn-primary)' },
  presetFallbackBody: { margin: 0, fontSize: FONT_SIZE_SMALL, lineHeight: 1.45, color: 'var(--dsw-alias-label-secondary)' },
  presetFallbackActions: { display: 'flex', alignItems: 'center', gap: 6 },
  usage: { display: 'flex', flexDirection: 'column', gap: 2 },
  wfSection: { display: 'flex', flexDirection: 'column', gap: 8 },
  wfRow: { display: 'flex', flexDirection: 'column', gap: 4, padding: '8px 10px' },
  wfHead: { display: 'flex', alignItems: 'center', gap: 6, width: '100%', padding: 0, border: 0, background: 'transparent', textAlign: 'left', font: 'inherit', cursor: 'pointer', minWidth: 0 },
  wfChevron: { flex: 'none', display: 'inline-flex', alignItems: 'center', color: 'var(--dsw-alias-label-tertiary)' },
  wfSteps: { display: 'flex', flexDirection: 'column', gap: 4, margin: 0, paddingLeft: 20, listStyle: 'none' },
  wfStep: { display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 6, fontSize: FONT_SIZE_SMALL, color: 'var(--dsw-alias-label-secondary)' },
  wfStepId: { fontWeight: 600 },
  wfMeta: { color: 'var(--dsw-alias-label-tertiary)' },
  wfMember: { display: 'inline-flex', alignItems: 'center', gap: 4 },
  wfMemberButton: { display: 'inline-flex', alignItems: 'center', gap: 4, padding: 0, border: 0, background: 'transparent', font: 'inherit', fontSize: FONT_SIZE_SMALL, color: 'var(--dsw-alias-label-secondary)', cursor: 'pointer', textDecoration: 'underline' },
  usageError: { margin: 0, display: 'flex', alignItems: 'center', flexWrap: 'wrap', ...SECONDARY_INLINE_TEXT_STYLE, color: 'var(--dsw-alias-state-error-primary)' },
  elapsed: { flex: 'none', fontSize: FONT_SIZE_SMALL, color: 'var(--dsw-alias-label-tertiary)', fontVariantNumeric: 'tabular-nums' },
} satisfies Record<string, CSSProperties>

/**
 * A chat's panel state, most urgent first: a turn in flight (`ongoing`), the
 * newest log entry's attention (`error` / `warning`), then for a live process
 * `done` when its newest turn completed or `idle` otherwise; a released process
 * is `released`.
 */
export type ChatDotState = 'ongoing' | 'error' | 'warning' | 'done' | 'idle' | 'released'

/**
 * The official StateDot state per panel state, following the DSH colour rule
 * (green means finished, grey means tracked but not working). `released`
 * draws the grey `idle` dot hollow (the `step` appearance) so it reads weaker
 * than a live idle chat.
 */
const STATE_DOT: Readonly<Record<ChatDotState, StateDotState>> = {
  ongoing: 'ongoing', error: 'error', warning: 'warning', done: 'done', idle: 'idle', released: 'idle',
}

/**
 * Classify a chat for its state dot. Attention outranks liveness on purpose: an
 * `error` turn releases its process, so a released chat is exactly where a
 * failure must still show.
 * @param chat - the row, or the detail page's chat plus whether a running entry is shown.
 * @param running - a turn is known to be in flight even if `chat.inFlight` lags.
 */
export function chatDotState(chat: Pick<PanelChat, 'inFlight' | 'attention' | 'active' | 'lastCompleted'>, running = false): ChatDotState {
  if (running || chat.inFlight !== undefined) return 'ongoing'
  if (chat.attention !== undefined) return chat.attention
  if (!chat.active) return 'released'
  return chat.lastCompleted === true ? 'done' : 'idle'
}

/**
 * Render a chat's state dot (the official StateDot), tagged `data-dot` with the panel state.
 * @param props.state - the panel state from {@link chatDotState}.
 * @param props.still - draw without motion (D56): the `ongoing` loader keeps its official
 *   shape and colour but its animations are removed, even while the card is on screen.
 *   List, team and workflow dots pass it; the detail page does not.
 */
export function ChatStateDot({ state, still = false }: { readonly state: ChatDotState; readonly still?: boolean }): ReactNode {
  return (
    <span data-dot={state} style={styles.dot} {...(still ? { 'data-dot-still': '' } : {})}>
      <StateDot state={STATE_DOT[state]} {...(state === 'released' ? { appearance: 'step' as const } : {})} />
    </span>
  )
}

/**
 * `chat-` plus the first 8 characters of the minted id (`chat-a1b2c3d4`).
 * @param chatId - pool chat id, normally `chat-<uuid>`.
 * @returns the short display form.
 */
export function shortChatId(chatId: string): string {
  return chatId.startsWith('chat-') ? `chat-${chatId.slice(5, 13)}` : chatId.slice(0, 8)
}

/**
 * Coarse relative time of `then` seen from `now`.
 * @param t - panel copy.
 * @param then - past epoch milliseconds.
 * @param now - reference epoch milliseconds.
 * @returns localized "n minutes ago" style text.
 */
export function relativeTime(t: PanelTranslate, then: number, now: number): string {
  const elapsed = Math.max(0, now - then)
  if (elapsed < MINUTE) return t('justNow')
  if (elapsed < HOUR) return t('minutesAgo', { count: Math.floor(elapsed / MINUTE) })
  if (elapsed < DAY) return t('hoursAgo', { count: Math.floor(elapsed / HOUR) })
  return t('daysAgo', { count: Math.floor(elapsed / DAY) })
}

/**
 * A duration in at most two adjacent units: `12秒`, `3分12秒`, `1时5分`, `2天3时`
 * (`12s`, `3m 12s`, `1h 5m`, `2d 3h` in English).
 * @param t - panel copy.
 * @param ms - duration in milliseconds; negative reads as zero.
 */
export function formatDuration(t: PanelTranslate, ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000))
  if (seconds < 60) return t('durationSeconds', { s: seconds })
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return t('durationMinutes', { m: minutes, s: seconds % 60 })
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return t('durationHours', { h: hours, m: minutes % 60 })
  return t('durationDays', { d: Math.floor(hours / 24), h: hours % 24 })
}

/** `已运行 3分12秒`: how long a turn has been running at `now`. */
export function elapsedTime(t: PanelTranslate, startedAt: number, now: number): string {
  return t('runningFor', { duration: formatDuration(t, now - startedAt) })
}

export { LiveElapsed }

/** Longest in-flight message excerpt on a card, in characters (code points). */
const CURRENT_MESSAGE_MAX = 60

/** First non-empty line of a message, cut to {@link CURRENT_MESSAGE_MAX} characters with an ellipsis. */
function messageExcerpt(message: string): string {
  const line = message.split('\n').map(part => part.trim()).find(part => part !== '') ?? ''
  const chars = Array.from(line)
  return chars.length > CURRENT_MESSAGE_MAX ? `${chars.slice(0, CURRENT_MESSAGE_MAX).join('')}…` : line
}

interface ChatCardProps {
  readonly chat: PanelChat
  readonly now: number
  readonly pending: boolean
  /** Show the role name badge on released team chats grouped into bottom "Released" (1.3.0). */
  readonly showRoleBadge?: boolean
  readonly onRelease: (chat: PanelChat) => void
  readonly onDelete: (chat: PanelChat) => void
  /** Delete the local record together with the remote session (D54); offered only when the backend declared `session/delete`. */
  readonly onDeleteRemote: (chat: PanelChat) => void
  readonly onOpen: (chat: PanelChat) => void
  /** The panel tab is visible (D55); false pauses the card's animations like scrolling it out of view. */
  readonly animationsOn: boolean
  readonly t: PanelTranslate
}

/** A usage window's length in words: `周` for 7 days, else hours or minutes. */
function windowLabel(t: PanelTranslate, mins: number): string {
  if (mins === 10_080) return t('usageWeek')
  return mins % 60 === 0 ? t('usageHours', { hours: mins / 60 }) : t('usageMinutes', { minutes: mins })
}

/**
 * Backend usage lines (D28 / D47): `codex · prolite · 剩 17%` per backend read
 * `ok`, `codex · 额度读取失败` per `error`; `unsupported` backends are hidden.
 * Hover text names the window and hybrid reset time, or the failure.
 */
function UsageLines({ usage, now, t }: { readonly usage: readonly PanelUsage[] | undefined; readonly now: number; readonly t: PanelTranslate }): ReactNode {
  const shown = (usage ?? []).filter(u => u.status !== 'unsupported')
  if (shown.length === 0) return null
  return (
    <div style={styles.usage} data-usage>
      {shown.map((u) => {
        const parts = u.status === 'error'
          ? [u.backend, t('usageFailed')]
          : [u.backend, ...(u.plan === undefined ? [] : [u.plan]), ...(u.usedPercent === undefined ? [] : [t('usageRemaining', { percent: u.remainingPercent ?? Math.max(0, Math.round(100 - u.usedPercent)) })])]
        const hint = u.status === 'error'
          ? u.error ?? ''
          : [
              ...(u.usedPercent === undefined || u.windowMins === undefined ? [] : [t('usageWindow', { window: windowLabel(t, u.windowMins), percent: Math.round(u.usedPercent) })]),
              ...(u.resetsAt === undefined ? [] : [t('usageResets', { time: formatHybridTime(t, u.resetsAt * 1000, now) })]),
            ].join(' · ') // lint-allow: plain-text-dot (native HTML title tooltip)
        return (
          <p key={u.backend} style={u.status === 'error' ? styles.usageError : styles.countNote} data-usage-backend={u.backend} title={hint}>
            {parts.map((part, idx) => (
              <Fragment key={idx}>
                {idx > 0 && <MetaDot data-usage-sep="" />}
                <span data-usage-part="">{part}</span>
              </Fragment>
            ))}
          </p>
        )
      })}
    </div>
  )
}

const COMPATIBILITY_COPY = {
  supported: 'backendSupported', unsupported: 'backendUnsupported', unknown: 'backendUnknown',
  'not-found': 'backendNotFound', custom: 'backendCustom', 'unverified-version': 'backendUnverifiedVersion',
} satisfies Record<BackendStatus['compatibility'], PanelCopyKey>

const READINESS_COPY = {
  ready: 'backendReady', 'needs-configuration': 'backendNeedsConfiguration', 'needs-login': 'backendNeedsLogin',
  unverified: 'backendUnverified', unavailable: 'backendUnavailable',
} satisfies Record<BackendStatus['readiness'], PanelCopyKey>

const READINESS_TONE = {
  ready: 'success', 'needs-configuration': 'warning', 'needs-login': 'warning',
  unverified: 'neutral', unavailable: 'danger',
} satisfies Record<BackendStatus['readiness'], TagTone>

const READINESS_DOT = {
  ready: 'done', 'needs-configuration': 'warning', 'needs-login': 'warning',
  unverified: 'warning', unavailable: 'error',
} satisfies Record<BackendStatus['readiness'], StateDotState>

const REMEDIATION_COPY = {
  'missing-executable': 'backendFixMissing', 'version-unreadable': 'backendFixVersionUnreadable',
  'unsupported-version': 'backendFixUnsupportedVersion', 'unsupported-mode': 'backendFixUnsupportedMode',
  'not-configured': 'backendFixNotConfigured', 'model-required': 'backendFixModel', 'model-override-unavailable': 'backendFixModelOverride', 'custom-unverified': 'backendFixCustom',
  'login-required': 'backendFixLogin', 'handshake-failed': 'backendFixHandshake', 'probe-timeout': 'backendFixTimeout', 'backend-unready': 'backendFixUnready',
} satisfies Record<NonNullable<BackendStatus['reason']>, PanelCopyKey>

const NO_BACKEND_STATUS: Observable<BackendStatusView | undefined> = { getSnapshot: () => undefined, subscribe: () => () => {} }

function copyFor<Key extends string>(map: Record<Key, PanelCopyKey>, key: Key): PanelCopyKey | undefined {
  return Object.hasOwn(map, key) ? map[key] : undefined
}

function backendName(t: PanelTranslate, backend: BackendStatus): string {
  return backend.configured && backend.id.toLowerCase() !== backend.label.toLowerCase()
    ? t('backendNameWithId', { name: backend.label, id: backend.id })
    : backend.label
}

/** Format a reported value; an override is shown only alongside conflicting backend evidence. */
function selectionValue(actual: string | undefined, configured: string | undefined, label: string | undefined, t: PanelTranslate): string {
  if (!actual) return t('backendNotReported')
  const value = label && label !== actual ? `${actual} (${label})` : actual
  return configured && configured !== actual ? t('backendSelectionMismatch', { configured, actual: value }) : value
}

function BackendStatusRow({ backend, visibleChats, now, t }: {
  readonly backend: BackendStatus
  readonly visibleChats: readonly PanelChat[]
  readonly now: number
  readonly t: PanelTranslate
}): ReactNode {
  const remediation = backend.reason === undefined ? undefined
    : backend.configured && backend.reason === 'probe-timeout' ? 'backendFixConfiguredTimeout' as const
    : backend.automatic && backend.id === 'agy' && backend.reason === 'login-required' ? 'backendFixAgyLogin' as const
      : backend.reason === 'unsupported-version' && backend.configured ? 'backendFixConfiguredVersion' as const
        : backend.reason === 'unsupported-version' && backend.readiness === 'ready' ? 'backendSelectUnverifiedVersion' as const
          : copyFor(REMEDIATION_COPY, backend.reason)
  const session = backend.report?.source === 'session' ? backend.report : undefined
  const readinessCopy = copyFor(READINESS_COPY, backend.readiness) ?? 'backendUnverified'
  const dot = READINESS_DOT[backend.readiness] ?? 'warning'
  const tone = READINESS_TONE[backend.readiness] ?? 'neutral'
  return (
    <li>
      <PanelCard style={styles.backendCard} data-backend-id={backend.id}>
        <div style={styles.backendCardHead}>
          <div style={styles.backendCardIdentity}>
            <span data-dot={dot} style={styles.dot}><StateDot state={dot} /></span>
            <strong style={styles.backendName}>{backendName(t, backend)}</strong>
            {backend.configured ? null : <Tag tone="neutral">{t(backend.automatic ? 'backendAutomatic' : 'backendNotConfigured')}</Tag>}
          </div>
          <Tag tone={tone}>{t(readinessCopy)}</Tag>
        </div>
        <div style={styles.backendMeta}>
          <span>{backend.version === undefined ? t('backendVersionUnknown') : t('backendVersion', { version: backend.version })}</span>
          {backend.range === undefined ? null : <span>{t('backendRange', { range: backend.range })}</span>}
        </div>
        <div style={styles.backendMeta}>
          <span>{t('backendModel', { value: selectionValue(backend.report?.model, backend.configuredModel, backend.report?.modelName, t) })}</span>
          <span>{t('backendEffort', { value: selectionValue(backend.report?.effort, backend.configuredEffort, undefined, t) })}</span>
        </div>
        <div style={styles.backendDetail}>
          <span>{t('backendCompatibility', { status: t(copyFor(COMPATIBILITY_COPY, backend.compatibility) ?? 'backendUnknown') })}</span>
          <span>{t('backendReadiness', { status: t(readinessCopy) })}</span>
        </div>
        {session ? (
          <p style={styles.notice} title={formatTurnTimeTitle(t, { at: session.at }, now)}>
            {t(
              visibleChats.some(chat => chat.chatId === session.chatId) ? 'backendReportSession' : 'backendReportTime',
              { chat: session.chatId, time: formatHybridTime(t, session.at, now) },
            )}
          </p>
        ) : backend.report?.source === 'probe' ? <p style={styles.notice}>{t('backendReportProbe')}</p>
          : backend.sessionReporting ? <p style={styles.notice}>{t('backendAfterDispatch')}</p> : null}
        {backend.automatic && backend.readiness === 'ready' ? (
          <p style={styles.notice}>{t(backend.id === 'agy' ? 'backendAutomaticAgyReady' : 'backendAutomaticReady')}</p>
        ) : null}
        {remediation === undefined ? null : <p style={styles.notice}>{t(remediation)}</p>}
      </PanelCard>
    </li>
  )
}

/** Keep one status line visible via DisclosureRow; mount diagnostics only when expanded, with usage and an outbound settings link in the footer. */
function BackendStatusSection({ source, view, visibleChats, usage, now, expanded, onToggle, openSettingsLink, animationsOn, t }: {
  readonly visibleChats: readonly PanelChat[]
  readonly source: BackendStatusSourceFace
  readonly view: BackendStatusView
  readonly usage: readonly PanelUsage[] | undefined
  readonly now: number
  readonly expanded: boolean
  readonly onToggle: () => void
  readonly openSettingsLink?: () => void
  /** The panel tab is visible (D55/D77); false stills the header dot and turns off header shimmer. */
  readonly animationsOn: boolean
  readonly t: PanelTranslate
}): ReactNode {
  const { data, status } = view
  const helpId = useId()
  const checking = view.checking || data?.checking === true
  const startup = status === 'loading' || (checking && data !== undefined && data.backends.length > 0
    && data.backends.every(row => row.reason === 'backend-unready'))
  const selected = data?.backends.find(backend => backend.id === data.defaultBackend)
  const defaultName = selected === undefined ? data?.defaultBackend : backendName(t, selected)
  const readyBackends = data?.dispatchEnabled ? data.backends.filter(backend => backend.readiness === 'ready') : []
  const readyNames = readyBackends.map(backend => backendName(t, backend))
  const onlyAutomaticAgy = readyBackends.length === 1 && readyBackends[0]?.id === 'agy' && readyBackends[0].automatic === true
  const summary = startup || checking ? t('backendSummaryChecking')
    : status === 'unavailable' ? t('backendSummaryUnavailable')
      : view.checkFailed ? t('backendSummaryCheckFailed')
        : status === 'error' ? t('backendSummaryReadFailed')
          : selected !== undefined && selected.readiness !== 'ready' ? t(selected.reason === 'probe-timeout' ? 'backendSummaryTimeout' : 'backendSummaryPinnedUnready', { name: defaultName! })
            : onlyAutomaticAgy ? t('backendAgyHandshakeReady')
              : readyNames.length === 0 ? t('backendSummaryNone')
                : readyNames.length === 1 ? t('backendSummaryOne', { name: readyNames[0]! })
                  : defaultName !== undefined ? t('backendSummaryDefault', { name: defaultName })
                    : t('backendSummaryMany', { count: readyNames.length })
  const headerDot: StateDotState = startup || checking ? 'ongoing'
    : status === 'error' || view.checkFailed || (data !== undefined && !data.dispatchEnabled) ? 'error'
      : status === 'unavailable' ? 'idle'
        : (selected !== undefined && selected.readiness !== 'ready') || onlyAutomaticAgy ? 'warning'
          : readyNames.length > 0 ? 'done' : 'idle'
  const noneVerifiedAfterTimeout = readyNames.length === 0 && data?.backends.some(row => row.reason === 'probe-timeout')
  const checkResult = !view.checkCompleted ? null
    : noneVerifiedAfterTimeout ? t('backendCheckTimeout')
      : readyNames.length === 0 ? t('backendCheckNoneReady')
      : onlyAutomaticAgy ? t('backendAgyHandshakeReady')
        : readyNames.length === 1 ? t('backendCheckReady', { name: readyNames[0]! })
          : t('backendCheckMultipleReady', { names: readyNames.join(t('backendNameSeparator')) })
  const hasUsage = (usage ?? []).some(u => u.status !== 'unsupported')
  const recheckAccessory = status === 'unavailable' || startup ? undefined : (
    <Button
      size="sm"
      variant="outline"
      style={checking ? styles.backendCheckBtnBusy : styles.backendCheckBtn}
      aria-describedby={expanded ? helpId : undefined}
      aria-disabled={checking}
      onClick={() => { if (!checking) void source.check() }}
    >
      {t(checking ? 'backendChecking' : 'backendCheck')}
    </Button>
  )
  const headerIcon = useMemo(() => (
    <span data-dot={headerDot} {...(!animationsOn ? { 'data-dot-still': '' } : {})} style={styles.dot}>
      <StateDot state={headerDot} />
    </span>
  ), [headerDot, animationsOn])
  return (
    <section aria-label={t('backendStatusHeading')} data-section="backend">
      <PanelCard style={styles.backendSection}>
        <div style={styles.backendHeaderWrap}>
          <DisclosureRow
            icon={headerIcon}
            title={t('backendStatusHeading')}
            titleClassName={DISCLOSURE_TITLE_CLASS}
            open={expanded}
            expandable
            expandOnRowClick
            keepContentWhenOpen
            running={animationsOn && (startup || checking)}
            onToggle={onToggle}
            collapsedContent={summary === '' ? undefined : <>{' '}<MetaDot data-backend-sep="" /><span style={styles.backendSummary} title={summary}>{summary}</span></>}
            headerAccessory={recheckAccessory}
          >
            <div style={styles.backendContent}>
              {status === 'unavailable' || startup ? null : <p id={helpId} style={styles.notice}>{t('backendCheckHelp')}</p>}
              {startup ? <p style={styles.notice}>{t('backendLoading')}</p> : null}
              {status === 'unavailable' ? <p style={styles.notice}>{t('backendStatusUnavailable')}</p> : null}
              {status === 'error' || view.checkFailed ? <p style={styles.error}>{t(view.checkFailed ? 'backendCheckFailed' : data === undefined ? 'backendReadFailed' : 'backendReadFailedWithCache')}</p> : null}
              {status === 'ready' && !checking && !view.checkFailed && checkResult !== null ? <p style={styles.notice}>{checkResult}</p> : null}
              {data === undefined || startup ? null : (
                <>
                  <p style={styles.notice}>{defaultName === undefined ? t('backendNoDefault') : t('backendDefault', { name: defaultName })}</p>
                  {selected !== undefined && selected.readiness !== 'ready' && selected.reason !== 'probe-timeout' && !checking ? <p style={styles.notice}>{t('backendPinnedUnready')}</p> : null}
                  {data.dispatchEnabled
                    ? defaultName === undefined ? <p style={styles.notice}>{t('backendChooseReady')}</p> : null
                    : checking || noneVerifiedAfterTimeout ? null : <p style={styles.notice}>{t('backendNoDispatch')}</p>}
                  {data.backends.length === 0 ? <p style={styles.notice}>{t('backendNoEntries')}</p> : (
                    <ul style={styles.list}>
                      {data.backends.map(backend => <BackendStatusRow key={backend.id} backend={backend} visibleChats={visibleChats} now={now} t={t} />)}
                    </ul>
                  )}
                </>
              )}
            </div>
          </DisclosureRow>
        </div>
        <div role="status" style={styles.visuallyHidden}>{view.checkCompleted && !checking && !view.checkFailed && status === 'ready' ? checkResult : summary}</div>
        {hasUsage ? (
          <div style={styles.backendUsageBar}>
            <UsageLines usage={usage} now={now} t={t} />
          </div>
        ) : null}
        {openSettingsLink === undefined ? null : (
          <div style={styles.backendSettingsFooter}>
            <Button
              size="sm"
              variant="ghost"
              style={styles.backendSettingsLink}
              data-backend-settings-link=""
              onClick={() => { openSettingsLink() }}
            >
              {t('openPluginSettingsLink')}
            </Button>
          </div>
        )}
      </PanelCard>
    </section>
  )
}

/** Dot of a finished run: green completed, red failed, orange cancelled or interrupted. */
const RUN_DOT: Readonly<Record<'completed' | 'failed' | 'aborted' | 'suspended' | 'interrupted', ChatDotState>> = { completed: 'done', failed: 'error', aborted: 'warning', suspended: 'warning', interrupted: 'warning' }
/** Dot of a member: by outcome; still running shows the spinner, never started (a finished run) grey. */
const MEMBER_DOT: Readonly<Record<'completed' | 'failed' | 'cancelled', ChatDotState>> = { completed: 'done', failed: 'error', cancelled: 'warning' }
const RUN_STATUS_COPY = { completed: 'workflowCompleted', failed: 'workflowFailed', aborted: 'workflowAborted', suspended: 'workflowSuspended', interrupted: 'workflowInterrupted' } as const

function emptyWorkflows(): Observable<WorkflowsSnapshot> {
  const snapshot: WorkflowsSnapshot = { status: 'ready', running: [], recent: [] }
  return { getSnapshot: () => snapshot, subscribe: () => () => {} }
}
const NO_WORKFLOWS = emptyWorkflows()

/** The expanded steps of one run: step id, then each member (role and short chat id) opening its chat. */
function WorkflowSteps({ steps, running, onOpenChat, t }: { readonly steps: readonly PanelWorkflowStep[]; readonly running: boolean; readonly onOpenChat: (chatId: string) => void; readonly t: PanelTranslate }): ReactNode {
  return (
    <ul style={styles.wfSteps} data-workflow-steps>
      {steps.map(step => (
        <li key={step.id} style={styles.wfStep}>
          <span style={styles.wfStepId}>{step.id}</span>
          {step.members.length === 0 ? <><MetaDot data-wf-sep="" /><span style={styles.wfMeta}>{t('workflowNoMembers')}</span></> : null}
          {step.members.map((member, index) => {
            const dot: ChatDotState = member.outcome === undefined ? (running ? 'ongoing' : 'idle') : MEMBER_DOT[member.outcome]
            const label = member.chatId === undefined ? member.role : `${member.role} ${shortChatId(member.chatId)}`
            return member.chatId === undefined
              ? <span key={index} style={styles.wfMember} data-member={member.role}><ChatStateDot state={dot} still />{label}</span>
              : (
                <button key={index} type="button" style={styles.wfMemberButton} data-member={member.role} aria-label={t('workflowOpenMember', { role: member.role })}
                  onClick={(event: MouseEvent) => { event.stopPropagation(); onOpenChat(member.chatId as string) }}>
                  <ChatStateDot state={dot} still />{label}
                </button>
              )
          })}
        </li>
      ))}
    </ul>
  )
}

/** One expandable workflow row (running or finished), shared by the pinned running zone and collapsed recent workflows group (1.3.0). */
function WorkflowRunRow({
  runId,
  template,
  dot,
  body,
  title,
  steps,
  running,
  expanded,
  onToggle,
  onOpenChat,
  t,
}: {
  readonly runId: string
  readonly template: string
  readonly dot: ChatDotState
  readonly body: ReactNode
  readonly title: string | undefined
  readonly steps: readonly PanelWorkflowStep[]
  readonly running: boolean
  readonly expanded: boolean
  readonly onToggle: (runId: string) => void
  readonly onOpenChat: (chatId: string) => void
  readonly t: PanelTranslate
}): ReactNode {
  return (
    <li style={styles.cardItem} data-workflow={runId}>
      <PanelCard style={styles.wfRow}>
        <button type="button" style={styles.wfHead} aria-expanded={expanded} title={title}
          aria-label={t(expanded ? 'workflowCollapse' : 'workflowExpand', { template })} onClick={() => { onToggle(runId) }}>
          <ChatStateDot state={dot} still />
          {body}
          <span style={styles.wfChevron} aria-hidden="true">
            {expanded ? <IconChevronUpOutlineRegular size={12} /> : <IconChevronDownOutlineRegular size={12} />}
          </span>
        </button>
        {expanded ? <WorkflowSteps steps={steps} running={running} onOpenChat={onOpenChat} t={t} /> : null}
      </PanelCard>
    </li>
  )
}

/** Running workflow rows rendered inside the top priority zone (1.3.0), with D55 offscreen animation pause. */
function RunningWorkflowsList({
  runs,
  now,
  open,
  onToggle,
  onOpenChat,
  animationsOn,
  t,
}: {
  readonly runs: WorkflowsSnapshot['running']
  readonly now: number
  readonly open: ReadonlySet<string>
  readonly onToggle: (runId: string) => void
  readonly onOpenChat: (chatId: string) => void
  readonly animationsOn: boolean
  readonly t: PanelTranslate
}): ReactNode {
  const [listRef, inView] = useInView<HTMLUListElement>()
  if (runs.length === 0) return null
  return (
    <ul ref={listRef} style={styles.list} data-workflows="" data-workflows-running="" data-detail-offscreen={animationsOn && inView ? undefined : ''}>
      {runs.map(run => (
        <WorkflowRunRow
          key={run.runId}
          runId={run.runId}
          template={run.template}
          dot="ongoing"
          body={(
            <>
              <span style={styles.wfNameRow} data-workflow-name="">
                <span style={styles.wfNamePart}>{run.template}</span>
                {run.currentStep !== undefined ? <><MetaDot data-wf-sep="" /><span style={styles.wfStepPart}>{run.currentStep}</span></> : null}
              </span>
              <LiveElapsed startedAt={run.startedAt} now={now} t={t} />
            </>
          )}
          title={undefined}
          steps={run.steps}
          running={true}
          expanded={open.has(run.runId)}
          onToggle={onToggle}
          onOpenChat={onOpenChat}
          t={t}
        />
      ))}
    </ul>
  )

}

/**
 * Finished workflow runs folded into one DisclosureRow by default (`近期工作流 (N)`, 1.3.0)
 * so days-old runs never push running or active chats out of view.
 */
function RecentWorkflowsSection({
  runs,
  now,
  open,
  onToggleRun,
  onOpenChat,
  animationsOn,
  t,
}: {
  readonly runs: WorkflowsSnapshot['recent']
  readonly now: number
  readonly open: ReadonlySet<string>
  readonly onToggleRun: (runId: string) => void
  readonly onOpenChat: (chatId: string) => void
  readonly animationsOn: boolean
  readonly t: PanelTranslate
}): ReactNode {
  const [groupOpen, setGroupOpen] = useState(false)
  const toggleGroup = useCallback(() => { setGroupOpen(v => !v) }, [])
  const [sectionRef, inView] = useInView<HTMLElement>()
  if (runs.length === 0) return null
  return (
    <section ref={sectionRef} style={styles.wfSection} data-workflows="" data-section="workflows" data-detail-offscreen={animationsOn && inView ? undefined : ''}>
      <DisclosureRow
        icon={<IconChevronDownOutlineRegular size={12} />}
        title={t('recentWorkflowsGroup', { count: runs.length })}
        titleClassName={DISCLOSURE_TITLE_CLASS}
        open={groupOpen}
        expandable
        expandOnRowClick
        keepContentWhenOpen
        onToggle={toggleGroup}
      >
        {groupOpen ? (
          <ul style={styles.list}>
            {runs.map(run => (
              <WorkflowRunRow
                key={run.runId}
                runId={run.runId}
                template={run.template}
                dot={RUN_DOT[run.status]}
                body={(
                  <>
                    <span style={styles.name}>{run.template}</span>
                    <span style={styles.elapsed} data-workflow-time="" title={formatTurnTimeTitle(t, { startedAt: run.startedAt, endedAt: run.endedAt }, now)}>
                      {formatTurnTime(t, { startedAt: run.startedAt, endedAt: run.endedAt }, now)}
                    </span>
                  </>
                )}
                title={run.error === undefined
                  ? (run.status === 'suspended' && run.pendingAsk !== undefined ? run.pendingAsk.title : t(RUN_STATUS_COPY[run.status]))
                  : `${t(RUN_STATUS_COPY[run.status])}: ${run.error}`}
                steps={run.steps}
                running={false}
                expanded={open.has(run.runId)}
                onToggle={onToggleRun}
                onOpenChat={onOpenChat}
                t={t}
              />
            ))}
          </ul>
        ) : null}
      </DisclosureRow>

    </section>
  )
}

/**
 * The row's hover text (native `title`): the in-flight message's first line
 * (`当前:…`) or the first-turn title, then state, turn count, and last activity,
 * then the opening session's short id when recorded (D20; matches the detail
 * page's hover). Recomputed on refresh only; it does not tick.
 */
function rowHint(t: PanelTranslate, chat: PanelChat, now: number): string {
  const turns = chat.turnCount === undefined ? t('noValue') : String(chat.turnCount)
  const summary = chat.inFlight !== undefined
    ? t('currentMessage', { message: messageExcerpt(chat.inFlight.message) })
    : chat.title === undefined ? undefined : t('chatTitle', { title: chat.title })
  const status = [chat.active ? t('active') : t('released'), t('turns', { count: turns }), relativeTime(t, chat.lastActive, now)].join(' · ') // lint-allow: plain-text-dot (native HTML title tooltip)
  const owner = shortOwner(chat.ownerSessionId)
  return [
    ...(summary === undefined ? [] : [summary]),
    status,
    ...(owner === undefined ? [] : [t('owner', { id: owner })]),
  ].join('\n')
}

/**
 * Slim 2-line chat card (1.3.0): line 1 = static state dot, name, optional role
 * badge (for released team roles in the bottom Released group), multi-backend
 * tag, live elapsed or hybrid time, `⋯` menu; line 2 = single-line preview.
 * Per-chat settings live in ChatDetail rather than on every list card.
 */
function ChatCard({ chat, now, pending, showRoleBadge = false, onRelease, onDelete, onDeleteRemote, onOpen, animationsOn, t }: ChatCardProps): ReactNode {
  const [menuOpen, setMenuOpen] = useState(false)
  const [cardRef, inView] = useInView<HTMLLIElement>()
  const short = shortChatId(chat.chatId)
  const name = chat.role ?? chat.label ?? chat.title ?? short
  const previewSource = chat.inFlight !== undefined
    ? chat.inFlight.message
    : chat.latestTurn?.output !== undefined && chat.latestTurn.output !== ''
      ? chat.latestTurn.output
      : (chat.label !== undefined || chat.role !== undefined) && chat.title !== undefined
        ? chat.title
        : undefined
  const previewText = previewSource === undefined ? '' : cleanPreview(previewSource, { maxLines: 1, maxChars: 120 })
  const menuItems: MenuEntry[] = [
    { id: 'release', label: t(chat.inFlight !== undefined ? 'stopTurn' : 'releaseProcess'), disabled: pending || !chat.active },
    { type: 'separator', id: 'sep' },
    { id: 'delete', label: t('deleteRecord'), disabled: pending, danger: true },
    // Hidden unless the backend can delete its remote session (D54); never a bare "remote only".
    ...(chat.remoteDelete === 'supported' ? [{ id: 'delete-remote', label: t('remoteDeleteMenu'), disabled: pending, danger: true }] : []),
  ]
  return (
    <li ref={cardRef} style={styles.cardItem} data-chat-id={chat.chatId} data-detail-offscreen={animationsOn && inView ? undefined : ''} title={rowHint(t, chat, now)} onClick={() => { onOpen(chat) }}>
      <PanelCard style={styles.card}>
        <div style={styles.cardHead}>
          {/* Still even while visible (D56): six list loaders kept the renderer near one core; the <li>'s offscreen mark (D55) cannot stop a loader that mounts under it. */}
          <ChatStateDot state={chatDotState(chat)} still />
          {/* The click is handled by the card; this button is the keyboard and screen-reader way in. */}
          <button type="button" style={styles.nameButton} aria-label={t('viewDetail', { chatId: short })}>
            <span style={styles.name} data-name>{name}</span>
          </button>
          {showRoleBadge && chat.role !== undefined && chat.role !== '' ? (
            <Tag tone="neutral">
              <span data-role-badge={chat.role}>
                {chat.role}
                {chat.instance !== undefined && chat.instance !== '' ? (
                  <>
                    <MetaDot style={META_DOT_COMPACT_STYLE} data-role-instance-sep="" />
                    <span data-role-instance={chat.instance}>{chat.instance}</span>
                  </>
                ) : null}
              </span>
            </Tag>
          ) : null}
          {chat.direct === true ? <Tag tone="neutral"><span data-direct-badge="" title={t('directChatBadgeTitle')}>{t('directChatBadge')}</span></Tag> : null}
          {(chat.backendCount ?? 1) > 1 && chat.backend !== undefined ? <Tag tone="neutral">{t('backendBadge', { name: chat.backendDisplay ?? chat.backend })}</Tag> : null}
          {chat.inFlight !== undefined
            ? <LiveElapsed startedAt={chat.inFlight.startedAt} now={now} t={t} />
            : <span style={styles.elapsed} data-time="" title={formatTurnTimeTitle(t, { at: chat.lastActive }, now)}>{formatHybridTime(t, chat.lastActive, now)}</span>}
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
        {previewText !== '' ? <div style={styles.cardPreview} data-preview="">{previewText}</div> : null}
      </PanelCard>
    </li>
  )
}

/** Recent unhandled error window (24h): a released chat whose latest turn errored within this window stays pinned at the top (1.3.0). */
const RECENT_ERROR_MS = DAY

/** Whether a chat belongs in the top priority zone (1.3.0): running now, active with error, or recently errored. */
function isPinnedChat(chat: PanelChat, now: number): boolean {
  if (chat.inFlight !== undefined) return true
  if (chat.active && (chat.attention === 'error' || chat.latestTurn?.stopReason === 'error')) return true
  if (chat.latestTurn?.stopReason === 'error' && (now === 0 || now - chat.latestTurn.at <= RECENT_ERROR_MS)) return true
  return false
}

function comparePinnedChats(a: PanelChat, b: PanelChat): number {
  const aRunning = a.inFlight !== undefined
  const bRunning = b.inFlight !== undefined
  if (aRunning && bRunning) return (b.inFlight?.startedAt ?? 0) - (a.inFlight?.startedAt ?? 0)
  if (aRunning) return -1
  if (bRunning) return 1
  return (b.latestTurn?.at ?? b.lastActive) - (a.latestTurn?.at ?? a.lastActive)
}

/**
 * Render the panel.
 * @param props - bound chats hook, commands, and copy.
 * @returns the panel body.
 */
export function ChatsPanel(props: ChatsPanelProps): ReactNode {
  return <PanelFeatureGate source={props.features} t={props.t}>
    {config => <ChatsPanelView {...props} config={config} />}
  </PanelFeatureGate>
}

function ChatsPanelView({ useChats, useTabInfo, currentSessionId, openSettingsLink, backendStatus, workflowsFor, config, startChat, refresh, close, purge, selectTeam, restoreDispatcher, t }:
  ChatsPanelProps & { config?: PanelFeatures }): ReactNode {
  const [switchingTeam, setSwitchingTeam] = useState(false)
  const [restoringPreset, setRestoringPreset] = useState(false)
  const [backendExpanded, setBackendExpanded] = useState(false)
  const toggleBackend = useCallback(() => { setBackendExpanded(open => !open) }, [])
  const snapshot = useChats(s => s)
  const backendStore = backendStatus ?? NO_BACKEND_STATUS
  const backendView = useSyncExternalStore(backendStore.subscribe, backendStore.getSnapshot)
  const [openWorkflows, setOpenWorkflows] = useState<ReadonlySet<string>>(() => new Set())
  const toggleWorkflow = useCallback((runId: string) => {
    setOpenWorkflows((current) => {
      const next = new Set(current)
      if (next.has(runId)) next.delete(runId)
      else next.add(runId)
      return next
    })
  }, [])
  const { tab } = useTabInfo()
  const tabVisible = tab.visible !== false
  const [pending, setPending] = useState<ReadonlySet<string>>(() => new Set())
  const [confirming, setConfirming] = useState<{ readonly chat: PanelChat; readonly kind: 'delete' | 'delete-remote' | 'release' } | undefined>(undefined)
  const [actionError, setActionError] = useState<string | undefined>(undefined)
  // Outcome of a remote delete (D54): shown as a notice, not an error; cleared on the next action.
  const [remoteNotice, setRemoteNotice] = useState<string | undefined>(undefined)
  const [releasedOpen, setReleasedOpen] = useState(false)
  const toggleReleased = useCallback(() => { setReleasedOpen(open => !open) }, [])
  const [activeOpen, setActiveOpenState] = useState(activeExpanded)
  const setActiveOpen = (open: boolean): void => {
    activeExpanded = open
    setActiveOpenState(open)
  }

  const run = (chatId: string, action: (chatId: string) => Promise<void>): void => {
    setPending(current => new Set(current).add(chatId))
    setActionError(undefined)
    setRemoteNotice(undefined)
    action(chatId).catch((error: unknown) => { setActionError(panelActionError(error, t)) }).finally(() => {
      setPending((current) => {
        const next = new Set(current)
        next.delete(chatId)
        return next
      })
    })
  }

  const now = snapshot.fetchedAt ?? 0
  // Partition strictly by owner (D20), then prioritize live/error work at the top and unify
  // all released chats (standalone + released team roles) in the bottom folded group (1.3.0).
  const { visible, team: teamChats, activeStandalone, releasedStandalone } = partitionOwnerChats(snapshot.chats, currentSessionId)
  const workflowsStore = (snapshot.status !== 'loading' && visible.length > 0 ? workflowsFor?.(config?.workflowEnabled ?? true) : undefined) ?? NO_WORKFLOWS
  const workflowsSnapshot = useSyncExternalStore(workflowsStore.subscribe, workflowsStore.getSnapshot)
  const wfNow = workflowsSnapshot.fetchedAt ?? now
  const pinnedChats = visible.filter(c => isPinnedChat(c, now)).sort(comparePinnedChats)
  const pinnedIds = new Set(pinnedChats.map(c => c.chatId))
  const activeTeamId = snapshot.teamState?.activeTeam
  const activeTeamChats = teamChats.filter(c => c.active && !pinnedIds.has(c.chatId))
  const activeChats = activeStandalone.filter(c => !pinnedIds.has(c.chatId))
  const releasedTeamChats = teamChats.filter(c => !c.active && !pinnedIds.has(c.chatId))
  // D90 rule 3: any bound instance (pinned, active, or released) suppresses the unprovisioned idle card for that role.
  const pinnedRoles = new Set(
    [...pinnedChats, ...releasedTeamChats]
      .filter(c => snapshot.teamState === undefined || (c.team ?? 'default') === activeTeamId)
      .map(c => c.role?.trim())
      .filter((r): r is string => r !== undefined && r !== ''),
  )
  const releasedChats = [...releasedStandalone, ...releasedTeamChats].sort((a, b) => b.lastActive - a.lastActive)
  const runningWorkflows = workflowsSnapshot.running
  const recentWorkflows = workflowsSnapshot.recent
  const hasPinned = runningWorkflows.length > 0 || pinnedChats.length > 0

  const openChat = (target: PanelChat): void => { tab.actions.openResource(chatAddress(target.chatId)) }
  const openChatById = (chatId: string): void => { tab.actions.openResource(chatAddress(chatId)) }
  const releaseChat = (target: PanelChat): void => {
    // Releasing cancels an in-flight turn: ask first. An idle chat releases at once.
    if (target.inFlight === undefined) run(target.chatId, close)
    else setConfirming({ chat: target, kind: 'release' })
  }
  const deleteChat = (target: PanelChat): void => { setConfirming({ chat: target, kind: 'delete' }) }
  const deleteChatRemote = (target: PanelChat): void => { setConfirming({ chat: target, kind: 'delete-remote' }) }
  const cards = (chats: readonly PanelChat[], showRoleBadge = false): ReactNode => (
    <ul style={styles.list}>
      {chats.map(chat => (
        <ChatCard key={chat.chatId} chat={chat} now={now} pending={pending.has(chat.chatId)} showRoleBadge={showRoleBadge} animationsOn={tabVisible} t={t}
          onOpen={openChat} onRelease={releaseChat} onDelete={deleteChat} onDeleteRemote={deleteChatRemote} />
      ))}
    </ul>
  )
  const runningCount = visible.filter(c => c.inFlight !== undefined).length
  const liveCount = visible.filter(c => c.active).length
  const idleCount = liveCount - runningCount
  const releasedCount = visible.length - liveCount
  const statParts = [
    ...(runningCount > 0 ? [t('statRunning', { count: runningCount })] : []),
    ...(idleCount > 0 ? [t('statIdle', { count: idleCount })] : []),
    ...(releasedCount > 0 ? [t('statReleased', { count: releasedCount })] : []),
  ]
  const foldable = activeChats.length > ACTIVE_FOLD_ABOVE
  const shownActive = activeOpen || !foldable ? activeChats : activeChats.slice(0, ACTIVE_FOLD_SHOWN)
  const confirmingShort = confirming === undefined ? '' : shortChatId(confirming.chat.chatId)
  const releasing = confirming?.kind === 'release'
  const deletingRemote = confirming?.kind === 'delete-remote'
  const backendPending = backendView?.status === 'loading' || backendView?.checking || backendView?.data?.checking
  const backendAlert: 'check-failed' | 'no-dispatch' | undefined = backendView === undefined || backendPending
    ? undefined
    : (backendView.checkFailed === true || backendView.status === 'error')
      ? 'check-failed'
      : (backendView.status === 'ready' && backendView.data?.dispatchEnabled === false)
        ? 'no-dispatch'
        : undefined
  const handleSelectTeam = useCallback((teamId: string): void => {
    if (!selectTeam || switchingTeam) return
    setSwitchingTeam(true)
    setActionError(undefined)
    setRemoteNotice(undefined)
    selectTeam(teamId)
      .catch((error: unknown) => { setActionError(panelActionError(error, t)) })
      .finally(() => { setSwitchingTeam(false) })
  }, [selectTeam, switchingTeam, t])

  const handleRestoreDispatcher = useCallback((): void => {
    if (!restoreDispatcher || restoringPreset) return
    setRestoringPreset(true)
    setActionError(undefined)
    setRemoteNotice(undefined)
    restoreDispatcher()
      .catch((error: unknown) => { setActionError(panelActionError(error, t)) })
      .finally(() => { setRestoringPreset(false) })
  }, [restoreDispatcher, restoringPreset, t])

  const presetFallback = snapshot.presetFallback?.fallenBack === true ? snapshot.presetFallback : undefined
  const teams = snapshot.teamState?.teams
  const resolveTeamName = (teamId: string | undefined): string => {
    const id = teamId ?? 'default'
    const matched = teams?.find(opt => opt.id === id)
    if (matched?.label !== undefined && matched.label !== '') return matched.label
    return id === 'default' ? t('teamDefaultName') : id
  }

  const rolesEnabled = config?.rolesEnabled !== false && currentSessionId !== undefined
  const unprovisionedRoles = useMemo(
    () => unprovisionedRolesOf(snapshot, currentSessionId, rolesEnabled),
    [snapshot, currentSessionId, rolesEnabled],
  )
  const handleDirectOpened = useCallback((chatId: string) => {
    setActionError(undefined)
    tab.actions.openResource(chatAddress(chatId))
  }, [tab.actions])
  const handleDirectError = useCallback((message: string) => {
    setActionError(message)
  }, [])
  const teamSection = (
    <TeamSection
      chats={activeTeamChats}
      definedRoles={snapshot.teamRoles}
      teamState={snapshot.teamState}
      switchingTeam={switchingTeam}
      onSelectTeam={handleSelectTeam}
      rolesEnabled={rolesEnabled}
      pinnedRoles={pinnedRoles}
      hasAnyTeamChats={teamChats.length > 0}
      collapseUnprovisioned={hasPinned}
      now={now}
      pending={pending}
      onOpen={openChat}
      onRelease={releaseChat}
      onDelete={deleteChat}
      onDeleteRemote={deleteChatRemote}
      standaloneChats={[...activeStandalone, ...releasedStandalone]}
      animationsOn={tabVisible}
      t={t}
    />
  )
  const pinnedSection = !hasPinned ? null : (
    <section style={styles.section} data-section="running-pinned">
      <SectionHeading title={t('pinnedRunningHeading')} aside={t('chatCountShort', { count: runningWorkflows.length + pinnedChats.length })} />
      <RunningWorkflowsList runs={runningWorkflows} now={wfNow} open={openWorkflows} onToggle={toggleWorkflow} onOpenChat={openChatById} animationsOn={tabVisible} t={t} />
      {pinnedChats.length > 0 ? (
        <ul style={styles.list}>
          {pinnedChats.map(chat => (
            chat.role !== undefined && chat.role !== '' ? (
              <TeamRoleCard
                key={chat.chatId}
                chat={chat}
                teamName={resolveTeamName(chat.team)}
                now={now}
                pending={pending.has(chat.chatId)}
                onOpen={openChat}
                onRelease={releaseChat}
                onDelete={deleteChat}
                onDeleteRemote={deleteChatRemote}
                animationsOn={tabVisible}
                t={t}
              />
            ) : (
              <ChatCard
                key={chat.chatId}
                chat={chat}
                now={now}
                pending={pending.has(chat.chatId)}
                animationsOn={tabVisible}
                t={t}
                onOpen={openChat}
                onRelease={releaseChat}
                onDelete={deleteChat}
                onDeleteRemote={deleteChatRemote}
              />
            )
          ))}
        </ul>
      ) : null}
    </section>
  )
  const backendSection = backendStatus === undefined || backendView === undefined
    ? <UsageLines usage={snapshot.usage} now={now} t={t} />
    : <BackendStatusSection source={backendStatus} view={backendView} visibleChats={visible} usage={snapshot.usage} now={now} expanded={backendExpanded} onToggle={toggleBackend} openSettingsLink={openSettingsLink} animationsOn={tabVisible} t={t} />
  return (
    <section style={styles.root} aria-label={t('title')}>
      {/* Carries the offscreen pause rule (D55): without it the cards' marks do nothing unless a detail tab is mounted. */}
      <MarkdownCompactStyle />
      <div style={styles.headerWrap} data-section="header">
        <div style={styles.header}>
          <h2 style={styles.heading}>{t('title')}</h2>
          <div style={styles.controls}>
            {startChat !== undefined && currentSessionId !== undefined ? (
              <DirectChatTopbarButton
                backendView={backendView}
                unprovisionedRoles={unprovisionedRoles}
                startChat={startChat}
                onOpened={handleDirectOpened}
                onError={handleDirectError}
                t={t}
              />
            ) : null}
            <Button size="sm" variant="ghost" icon={<IconRefreshOutlineRegular size={14} />}
              aria-label={t('refresh')} title={t('refresh')} onClick={() => { refresh() }} />
          </div>
        </div>
        {snapshot.status !== 'loading' && statParts.length > 0 ? (
          <p style={styles.countNote} data-count="states" title={t('countMine', { count: visible.length, total: snapshot.chats.length })}>
            {statParts.map((part, idx) => (
              <Fragment key={idx}>
                {idx > 0 && <MetaDot data-stat-sep="" />}
                <span data-count-part="">{part}</span>
              </Fragment>
            ))}
          </p>
        ) : null}
      </div>
      {presetFallback === undefined ? null : (
        <PanelCard style={styles.presetFallbackCard} data-preset-fallback="">
          <div style={styles.presetFallbackHead}>
            <IconWarningOutlineRegular size={14} />
            <Tag tone="warning">{t('presetFallbackTag')}</Tag>
          </div>
          <p style={styles.presetFallbackBody}>
            {t(presetFallback.canSwitch ? 'presetFallbackBody' : 'presetFallbackLockedBody')}
          </p>
          {presetFallback.canSwitch && restoreDispatcher ? (
            <div style={styles.presetFallbackActions}>
              <Button size="sm" variant="primary" disabled={restoringPreset} onClick={handleRestoreDispatcher}>
                {t(restoringPreset ? 'presetFallbackSwitching' : 'presetFallbackSwitch')}
              </Button>
            </div>
          ) : null}
        </PanelCard>
      )}
      {backendAlert === undefined ? null : (
        <button
          type="button"
          data-backend-alert={backendAlert}
          style={backendAlert === 'check-failed' ? styles.backendAlertError : styles.backendAlertWarn}
          onClick={() => { setBackendExpanded(true) }}
        >
          <IconWarningOutlineRegular size={14} />
          <span style={styles.backendAlertText}>{t(backendAlert === 'check-failed' ? 'backendAlertCheckFailed' : 'backendAlertNoDispatch')}</span>
        </button>
      )}
      {snapshot.status === 'error' && snapshot.error !== undefined
        ? <p role="alert" style={styles.error}>{t('loadFailed', { message: snapshot.error })}</p>
        : null}
      {actionError === undefined ? null : <p role="alert" style={styles.error}>{actionError}</p>}
      {actionError === undefined && remoteNotice !== undefined ? <p role="status" style={styles.notice}>{remoteNotice}</p> : null}
      {snapshot.status === 'loading'
        ? (
          <>
            {backendSection}
            <p style={styles.notice}>{t('loading')}</p>
          </>
        )
        : visible.length === 0
          ? (
            <>
              {pinnedSection}
              {teamSection}
              <RecentWorkflowsSection runs={recentWorkflows} now={wfNow} open={openWorkflows} onToggleRun={toggleWorkflow} onOpenChat={openChatById} animationsOn={tabVisible} t={t} />
              {backendSection}
              <div style={styles.empty} data-empty="session">
                <p style={styles.heading}>{snapshot.chats.length === 0 ? t('emptyTitle') : t('countMine', { count: 0, total: snapshot.chats.length })}</p>
                {backendPending ? null : <p style={styles.notice}>{backendView?.data?.dispatchEnabled === false
                  ? t('backendEmptyChatHint')
                  : snapshot.chats.length > 0 ? t('emptySessionHint')
                    : config ? t('emptyHint', { tool: config.startToolName }) : t('emptyGenericHint')}</p>}
              </div>
            </>
          )
          : (
            <>
              {pinnedSection}
              {teamSection}
              {activeChats.length === 0 ? null : (
                <section style={styles.section} data-section="active-chats">
                  <SectionHeading title={t(teamChats.length > 0 ? 'otherActiveChatsHeading' : 'activeChatsHeading')} aside={t('chatCountShort', { count: activeChats.length })} />
                  {cards(shownActive)}
                  {!foldable ? null : (
                    <Button size="sm" variant="ghost" style={styles.groupToggle} aria-expanded={activeOpen}
                      onClick={() => { setActiveOpen(!activeOpen) }}>
                      {activeOpen ? t('collapseActive') : t('showRest', { count: activeChats.length - ACTIVE_FOLD_SHOWN })}
                    </Button>
                  )}
                </section>
              )}
              <RecentWorkflowsSection runs={recentWorkflows} now={wfNow} open={openWorkflows} onToggleRun={toggleWorkflow} onOpenChat={openChatById} animationsOn={tabVisible} t={t} />
              {backendSection}
              {releasedChats.length === 0 ? null : (
                <section style={styles.section} data-section="released-chats">
                  <DisclosureRow
                    icon={<IconArchiveOutlineRegular size={14} />}
                    title={t('releasedGroup', { count: releasedChats.length })}
                    titleClassName={DISCLOSURE_TITLE_CLASS}
                    open={releasedOpen}
                    expandable
                    expandOnRowClick
                    keepContentWhenOpen
                    onToggle={toggleReleased}
                    collapsedContent={<>{' '}<MetaDot data-released-sep="" /><span style={styles.releasedHint}>{releasedOpen ? t('collapse') : t('expand')}</span></>}
                  >
                    {releasedOpen ? cards(releasedChats, true) : null}
                  </DisclosureRow>
                </section>
              )}
            </>
          )}
      <Modal open={confirming !== undefined} onClose={() => { setConfirming(undefined) }} closeLabel={t('dismiss')}
        title={t(releasing ? 'stopTurnConfirmTitle' : deletingRemote ? 'remoteDeleteTitle' : 'confirmTitle', { chatId: confirmingShort, backend: confirming?.chat.backendDisplay ?? confirming?.chat.backend ?? '' })}
        description={t(releasing ? 'releaseConfirmBody' : deletingRemote ? 'remoteDeleteBody' : 'confirmBody', { backend: confirming?.chat.backendDisplay ?? confirming?.chat.backend ?? '' })}
        footer={(
          <>
            <Button variant="outline" data-modal-autofocus onClick={() => { setConfirming(undefined) }}>{t('cancel')}</Button>
            <Button variant="primary" onClick={() => {
              const target = confirming
              setConfirming(undefined)
              if (target === undefined) return
              if (target.kind === 'release') run(target.chat.chatId, close)
              else if (target.kind === 'delete-remote') {
                // The host reports whether the remote session was deleted or already gone (D54); failures surface through actionError.
                run(target.chat.chatId, async chatId => {
                  const result = await purge(chatId, true)
                  setRemoteNotice(t(result.remote === 'already-gone' ? 'remoteDeleteAlreadyGone' : 'remoteDeleteDone'))
                })
              }
              else run(target.chat.chatId, async chatId => { await purge(chatId) })
            }}>{t(releasing ? 'stopTurn' : deletingRemote ? 'remoteDeleteMenu' : 'delete')}</Button>
          </>
        )} />
    </section>
  )
}
