/**
 * Direct ACP chat launcher (D89/D93): shared backend/role menu builder plus two
 * native entry surfaces:
 * 1. `DirectChatGuideEntry` — right-sidebar `+` guide card registered under
 *    `sidebar.right.tab.guide.entry`, matching DSH's official `TerminalGuide`
 *    pattern (primary click starts the default ready backend — or opens the
 *    picker when the cached default backend is known-unready; trailing `▾` menu
 *    lists ready backends, disabled unready backends with reasons, and unbound
 *    workspace roles, then replaces the guide tab).
 * 2. `DirectChatTopbarButton` — compact chat-plus button placed beside Refresh
 *    in `ChatsPanel`'s header (using `DirectChatGlyph` instead of bare `+` so it
 *    never collides visually with DSH's right-sidebar tab-strip `+`).
 * 3. `DirectChatTabStarter` — fallback body for `sidebar.right.pane.tab` if
 *    opened via Guide's More menu or `openTab('acp-resume.direct')`, offering
 *    Retry + backend switcher menu on failure.
 *
 * D93: the guide card and starter tab subscribe to chats and backend readiness
 * only while a menu is open (a closed card polls nothing, as the official
 * `TerminalGuide` loads only on open), and a starter tab starts at most one
 * chat per tab record even when its body unmounts and remounts mid-start.
 *
 * @module dsh-acp-resume/client/DirectChatLauncher
 */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type ReactNode } from 'react'
import { Button, IconChevronDownOutlineRegular, Menu, type MenuEntry } from '@deepseek-ai/dsh-client-ui-primitives'
import type { BackendStatus } from '../backend-status.ts'
import { chatAddress } from './chat-address.ts'
import { panelStartActionError } from './chats-source.ts'
import type {
  BackendStatusSourceFace,
  BackendStatusView,
  ChatsSnapshot,
  FeatureStore,
  Observable,
  StartChatOptions,
  StartChatResult,
  TabInfoHook,
} from './face.ts'
import type { PanelTranslate } from './locales.ts'
import { FONT_SIZE_BODY, FONT_SIZE_MICRO, FONT_SIZE_SECONDARY, FONT_SIZE_SMALL } from './panel-chrome.tsx'
import { formatPanelDuration } from './panel-time.ts'

/** Stable id prefix for ready backend menu rows. */
const BACKEND_PREFIX = 'backend:'
/** Stable id prefix for disabled unready backend menu rows (D93). */
const UNREADY_PREFIX = 'unready:'
/** Stable id prefix for unbound workspace role menu rows. */
const ROLE_PREFIX = 'role:'
/** Action menu row id jumping to the ACP chats tab's Backend status (D93). */
const OPEN_PANEL_ID = 'action:open-backend-status'
/** Kind of the `ChatsPanel` page tab registered in `src/client/index.ts`. */
const CHATS_PANEL_KIND = 'acp-resume.chats'

const NO_CHATS_SNAPSHOT: ChatsSnapshot = { status: 'loading', chats: [] }
const NO_CHATS: Observable<ChatsSnapshot> = { getSnapshot: () => NO_CHATS_SNAPSHOT, subscribe: () => () => {} }
const NO_BACKENDS: Observable<BackendStatusView | undefined> = { getSnapshot: () => undefined, subscribe: () => () => {} }

const styles = {
  // Mirrors official `TerminalGuide.module.css` using DSH semantic tokens (zero bare numeric fontSize per D88).
  guideEntry: {
    position: 'relative',
    boxSizing: 'border-box',
    display: 'flex',
    alignItems: 'center',
    gap: 14,
    width: '100%',
    minHeight: 56,
    padding: '14px 20px',
    overflow: 'hidden',
    border: '0.5px solid var(--dsw-alias-border-l3)',
    borderRadius: 'var(--dsl-guide-entry-radius, 12px)',
    background: 'var(--dsw-alias-bg-layer-1)',
  },
  guideMain: {
    position: 'absolute',
    inset: 0,
    width: '100%',
    height: '100%',
    borderRadius: 0,
  },
  guideIcon: {
    position: 'relative',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    flex: 'none',
    width: 26,
    height: 26,
    color: 'var(--dsw-alias-label-secondary)',
    pointerEvents: 'none',
  },
  guideText: {
    position: 'relative',
    flex: 1,
    display: 'flex',
    flexDirection: 'column',
    gap: 3,
    minWidth: 0,
    pointerEvents: 'none',
  },
  guideTitleRow: {
    display: 'flex',
    alignItems: 'center',
    minWidth: 0,
    gap: 4,
  },
  guideTitle: {
    overflow: 'hidden',
    color: 'var(--dsw-alias-label-primary)',
    fontSize: FONT_SIZE_BODY,
    lineHeight: 1.4,
    whiteSpace: 'nowrap',
    textOverflow: 'ellipsis',
  },
  guideDescription: {
    overflow: 'hidden',
    color: 'var(--dsw-alias-label-tertiary)',
    fontSize: FONT_SIZE_MICRO,
    lineHeight: 1.4,
    whiteSpace: 'nowrap',
    textOverflow: 'ellipsis',
  },
  guideErrorRow: {
    display: 'flex',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 6,
    pointerEvents: 'auto',
  },
  guideError: {
    margin: 0,
    color: 'var(--dsw-alias-state-error-primary)',
    fontSize: FONT_SIZE_MICRO,
    lineHeight: 1.4,
    overflowWrap: 'anywhere',
  },
  guideInlineLink: {
    padding: 0,
    height: 'auto',
    minHeight: 0,
    border: 'none',
    background: 'transparent',
    color: 'var(--dsw-alias-link, var(--dsw-alias-label-secondary))',
    fontSize: FONT_SIZE_MICRO,
    lineHeight: 1.4,
    textDecoration: 'underline',
    cursor: 'pointer',
  },
  guideTrigger: {
    flex: 'none',
    minWidth: 20,
    height: 20,
    width: 20,
    padding: 0,
    borderRadius: 4,
    color: 'var(--dsw-alias-label-tertiary)',
  },
  guideMenuWrap: {
    display: 'flex',
    flex: 'none',
    pointerEvents: 'auto',
  },
  starterRoot: {
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 10,
    height: '100%',
    padding: 24,
    boxSizing: 'border-box',
    background: 'var(--dsw-alias-bg-base)',
    textAlign: 'center',
  },
  starterText: {
    margin: 0,
    fontSize: FONT_SIZE_SECONDARY,
    color: 'var(--dsw-alias-label-secondary)',
  },
  starterError: {
    margin: 0,
    fontSize: FONT_SIZE_SMALL,
    color: 'var(--dsw-alias-state-error-primary)',
  },
  starterActions: {
    display: 'flex',
    alignItems: 'center',
    flexWrap: 'wrap',
    justifyContent: 'center',
    gap: 8,
  },
} satisfies Record<string, CSSProperties>

/** Shared chat-plus glyph used by both the guide card (22/26px) and ChatsPanel topbar (14px), avoiding collision with DSH's bare `+` tab button (D93). */
function DirectChatGlyph({ size }: { readonly size: number }): ReactNode {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path
        d="M5.5 5.5H14.5M18.5 11.5V15C18.5 16.3807 17.3807 17.5 16 17.5H9.4L5.5 20.5V17.5H5C3.89543 17.5 3 16.6046 3 15.5V8C3 6.61929 4.11929 5.5 5.5 5.5Z"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path d="M18.5 3.5V8.5M16 6H21" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
    </svg>
  )
}

/** 1-second local elapsed counter mounted ONLY while a role seeding turn is in progress (D93). */
function StartingRoleLabel({ startedAt, t }: { readonly startedAt: number; readonly t: PanelTranslate }): ReactNode {
  const [elapsedMs, setElapsedMs] = useState(0)
  useEffect(() => {
    const timer = setInterval(() => {
      setElapsedMs(Math.max(0, Date.now() - startedAt))
    }, 1_000)
    return () => { clearInterval(timer) }
  }, [startedAt])
  if (elapsedMs < 1_000) return t('directChatStartingRole')
  return t('directChatStartingRoleElapsed', { duration: formatPanelDuration(t, elapsedMs) })
}

/**
 * Derive defined-but-unprovisioned role names for the current session's active
 * team (pure, zero extra IO). Mirrors `TeamSection`'s active-team binding rule.
 */
export function unprovisionedRolesOf(
  snapshot: ChatsSnapshot | undefined,
  currentSessionId: string | undefined,
  rolesEnabled = true,
): readonly string[] {
  if (!rolesEnabled || snapshot === undefined || currentSessionId === undefined || currentSessionId === '') return []
  const defined = snapshot.teamState?.definedRoles ?? snapshot.teamRoles ?? []
  if (defined.length === 0) return []
  const activeTeam = snapshot.teamState?.activeTeam ?? 'default'
  const bound = new Set<string>()
  for (const chat of snapshot.chats) {
    if (chat.ownerSessionId !== currentSessionId) continue
    const role = chat.role?.trim()
    if (role === undefined || role === '') continue
    if ((chat.team ?? 'default') !== activeTeam) continue
    bound.add(role)
  }
  const seen = new Set<string>()
  const idle: string[] = []
  for (const raw of defined) {
    const role = raw.trim()
    if (role === '' || bound.has(role) || seen.has(role)) continue
    seen.add(role)
    idle.push(role)
  }
  return idle
}

/** Parse a menu item id built by {@link buildDirectChatMenuEntries} back into {@link StartChatOptions}. */
export function parseDirectChatMenuChoice(id: string): StartChatOptions | undefined {
  if (id.startsWith(BACKEND_PREFIX)) {
    const backend = id.slice(BACKEND_PREFIX.length)
    return backend === '' ? undefined : { backend }
  }
  if (id.startsWith(ROLE_PREFIX)) {
    const role = id.slice(ROLE_PREFIX.length)
    return role === '' ? undefined : { role }
  }
  return undefined
}

/** Format a non-ready backend row with its short status reason (D93). */
function unreadyBackendLabel(row: BackendStatus, t: PanelTranslate): string {
  switch (row.readiness) {
    case 'needs-login': return t('directChatBackendNeedsLogin', { name: row.label })
    case 'needs-configuration': return t('directChatBackendNeedsConfig', { name: row.label })
    case 'unverified': return t('directChatBackendUnverified', { name: row.label })
    default: return t('directChatBackendUnavailable', { name: row.label })
  }
}

/**
 * Resolve the cached default backend's display name and readiness without
 * subscribing (D93: preserves zero idle polling on closed guide cards).
 */
function cachedDefaultBackendInfo(view: BackendStatusView | undefined): {
  readonly readyName?: string
  readonly defaultKnownUnready: boolean
} {
  const data = view?.data
  if (data === undefined || data.backends.length === 0) return { defaultKnownUnready: false }
  const defaultRow = data.defaultBackend === undefined
    ? data.backends.find(row => row.readiness === 'ready')
    : data.backends.find(row => row.id === data.defaultBackend)
  if (defaultRow !== undefined && defaultRow.readiness === 'ready') {
    return { readyName: defaultRow.label, defaultKnownUnready: false }
  }
  // A default backend exists (or none is ready at all) and is known not ready: opening the menu is safer than spawning a doomed process.
  return { defaultKnownUnready: true }
}

/**
 * Build the shared launcher menu items from live backend readiness and unbound
 * workspace roles. Ready backends come first (default backend pinned at top),
 * followed by disabled unready backends with reasons (D93), an optional action
 * row to open Backend status when no backend is ready, and an optional Idle
 * roles section when the active team has unbound roles.
 */
export function buildDirectChatMenuEntries({
  backendView,
  unprovisionedRoles,
  canOpenBackendStatus = false,
  t,
}: {
  readonly backendView: BackendStatusView | undefined
  readonly unprovisionedRoles: readonly string[]
  readonly canOpenBackendStatus?: boolean
  readonly t: PanelTranslate
}): readonly MenuEntry[] {
  const entries: MenuEntry[] = []
  const loading = backendView === undefined || (backendView.status === 'loading' && backendView.data === undefined)
  const snapshot = backendView?.data
  const defaultId = snapshot?.defaultBackend
  const readyBackends: readonly BackendStatus[] = snapshot === undefined
    ? []
    : [...snapshot.backends]
      .filter(row => row.readiness === 'ready')
      .sort((a, b) => {
        const aDef = a.id === defaultId ? 0 : 1
        const bDef = b.id === defaultId ? 0 : 1
        return aDef - bDef
      })
  const unreadyBackends: readonly BackendStatus[] = snapshot === undefined
    ? []
    : snapshot.backends.filter(row => row.readiness !== 'ready')

  entries.push({ type: 'label', id: 'label-backends', text: t('directChatBackendsHeading') })
  if (loading) {
    entries.push({ id: 'loading', label: t('directChatLoadingBackends'), disabled: true })
  } else {
    if (readyBackends.length === 0) {
      entries.push({ id: 'empty', label: t('directChatNoReadyBackend'), disabled: true })
    } else {
      for (const row of readyBackends) {
        const label = row.id === defaultId
          ? t('directChatDefaultOption', { name: row.label })
          : row.label
        entries.push({ id: `${BACKEND_PREFIX}${row.id}`, label })
      }
    }
    for (const row of unreadyBackends) {
      entries.push({
        id: `${UNREADY_PREFIX}${row.id}`,
        label: unreadyBackendLabel(row, t),
        disabled: true,
      })
    }
    if (readyBackends.length === 0 && canOpenBackendStatus) {
      entries.push({ id: OPEN_PANEL_ID, label: t('directChatOpenBackendStatus') })
    }
  }

  if (unprovisionedRoles.length > 0) {
    entries.push({ type: 'separator', id: 'sep-roles' })
    entries.push({ type: 'label', id: 'label-roles', text: t('directChatRolesHeading') })
    for (const role of unprovisionedRoles) {
      entries.push({ id: `${ROLE_PREFIX}${role}`, label: role })
    }
  }

  return entries
}

export interface DirectChatTopbarButtonProps {
  readonly backendView: BackendStatusView | undefined
  readonly unprovisionedRoles: readonly string[]
  readonly startChat: (options?: StartChatOptions) => Promise<StartChatResult>
  readonly onOpened: (chatId: string) => void
  readonly onError: (message: string) => void
  readonly t: PanelTranslate
}

/** Compact chat-plus launcher button rendered beside Refresh in `ChatsPanel`'s header (D89/D93). */
export function DirectChatTopbarButton({
  backendView,
  unprovisionedRoles,
  startChat,
  onOpened,
  onError,
  t,
}: DirectChatTopbarButtonProps): ReactNode {
  const [open, setOpen] = useState(false)
  const [startingKind, setStartingKind] = useState<'backend' | 'role' | undefined>(undefined)
  const startingRef = useRef(false)

  const items = useMemo(
    () => buildDirectChatMenuEntries({ backendView, unprovisionedRoles, t }),
    [backendView, unprovisionedRoles, t],
  )

  const handleSelect = useCallback((id: string) => {
    const choice = parseDirectChatMenuChoice(id)
    if (choice === undefined || startingRef.current) return
    setOpen(false)
    startingRef.current = true
    setStartingKind(choice.role !== undefined ? 'role' : 'backend')
    startChat(choice).then(
      (res) => { onOpened(res.chatId) },
      (err: unknown) => { onError(panelStartActionError(err, t)) },
    ).finally(() => {
      startingRef.current = false
      setStartingKind(undefined)
    })
  }, [onError, onOpened, startChat, t])

  const starting = startingKind !== undefined
  const buttonTitle = startingKind === 'role'
    ? t('directChatStartingRole')
    : startingKind === 'backend'
      ? t('directChatStarting')
      : t('newDirectChatTitle')

  return (
    <Menu
      open={open}
      onClose={() => { setOpen(false) }}
      portal
      autoFocus
      align="end"
      items={items}
      onSelect={handleSelect}
      anchor={(
        <Button
          size="sm"
          variant="ghost"
          icon={<DirectChatGlyph size={14} />}
          disabled={starting}
          aria-label={t('newDirectChatTitle')}
          aria-haspopup="menu"
          aria-expanded={open}
          title={buttonTitle}
          data-new-direct-chat=""
          onClick={() => { setOpen(value => !value) }}
        />
      )}
    />
  )
}

/** Injected face for `sidebar.right.tab.guide.entry` and fallback `sidebar.right.pane.tab` (D89). */
export interface DirectChatGuideInjected {
  readonly features: FeatureStore
  readonly chats?: Observable<ChatsSnapshot>
  readonly backendStatus?: BackendStatusSourceFace
  readonly currentSessionId: string | undefined
  readonly startChat: (options?: StartChatOptions) => Promise<StartChatResult>
}

export type DirectChatGuideEntryProps = DirectChatGuideInjected & {
  readonly entryId?: string
  readonly kind: string
  readonly title: string
  readonly description?: string
  readonly useTabInfo: TabInfoHook
  readonly t: PanelTranslate
}

/**
 * Right-sidebar `+` guide entry card (D89/D93): mirrors DSH's `TerminalGuide` —
 * clicking the card opens a direct ACP chat with the default ready backend (or
 * opens the picker when the cached default backend is known-unready) and
 * replaces the guide tab; clicking `▾` opens the backend/role picker menu.
 */
export function DirectChatGuideEntry({
  features,
  chats,
  backendStatus,
  currentSessionId,
  startChat,
  kind,
  title,
  description,
  useTabInfo,
  t,
}: DirectChatGuideEntryProps): ReactNode {
  const { tab } = useTabInfo()
  const featureView = useSyncExternalStore(features.subscribe, features.getSnapshot)
  const [open, setOpen] = useState(false)
  // D93: both sources poll while subscribed, and the guide body stays mounted with the sidebar collapsed; read them only for the open menu.
  const chatsStore = open && chats !== undefined ? chats : NO_CHATS
  const backendStore = open && backendStatus !== undefined ? backendStatus : NO_BACKENDS
  const chatsSnapshot = useSyncExternalStore(chatsStore.subscribe, chatsStore.getSnapshot)
  const liveBackendView = useSyncExternalStore(backendStore.subscribe, backendStore.getSnapshot)
  // Passive cache read (zero subscribe / zero polling when closed) so cached default backend name is visible upfront (D93).
  const passiveBackendView = open ? liveBackendView : backendStatus?.getSnapshot()
  const [startingState, setStartingState] = useState<{ readonly kind: 'backend' | 'role'; readonly startedAt: number } | undefined>(undefined)
  const [error, setError] = useState<string | undefined>(undefined)
  const startingRef = useRef(false)

  const canOpenPanel = tab.actions.openTab !== undefined
  const openBackendStatus = useCallback(() => {
    setOpen(false)
    setError(undefined)
    tab.actions.openTab?.(CHATS_PANEL_KIND, { replaceTab: true })
  }, [tab.actions])

  const rolesEnabled = featureView.status !== 'ready' || featureView.features.rolesEnabled
  const unprovisionedRoles = useMemo(
    () => unprovisionedRolesOf(chatsSnapshot, currentSessionId, rolesEnabled),
    [chatsSnapshot, currentSessionId, rolesEnabled],
  )
  const items = useMemo(
    () => buildDirectChatMenuEntries({ backendView: liveBackendView, unprovisionedRoles, canOpenBackendStatus: canOpenPanel, t }),
    [liveBackendView, unprovisionedRoles, canOpenPanel, t],
  )

  const launch = useCallback((options?: StartChatOptions) => {
    if (startingRef.current) return
    setOpen(false)
    startingRef.current = true
    setStartingState({ kind: options?.role !== undefined ? 'role' : 'backend', startedAt: Date.now() })
    setError(undefined)
    startChat(options).then(
      (res) => {
        tab.actions.openResource(chatAddress(res.chatId), { replaceTab: true })
      },
      (err: unknown) => {
        setError(panelStartActionError(err, t))
      },
    ).finally(() => {
      startingRef.current = false
      setStartingState(undefined)
    })
  }, [startChat, t, tab.actions])

  const handleSelect = useCallback((id: string) => {
    if (id === OPEN_PANEL_ID) {
      openBackendStatus()
      return
    }
    const choice = parseDirectChatMenuChoice(id)
    if (choice !== undefined) launch(choice)
  }, [launch, openBackendStatus])

  const featureDisabled = featureView.status === 'ready' && !featureView.features.chatToolsEnabled
  const starting = startingState !== undefined
  const disabled = starting || featureDisabled
  const { readyName, defaultKnownUnready } = cachedDefaultBackendInfo(passiveBackendView)
  const resolvedDescription = featureDisabled
    ? t('directChatDisabledHint')
    : readyName !== undefined
      ? t('newDirectChatDescriptionWithBackend', { name: readyName })
      : description
  const iconSize = resolvedDescription === undefined && error === undefined ? 22 : 26

  const handlePrimaryClick = useCallback(() => {
    if (defaultKnownUnready) {
      setError(undefined)
      setOpen(true)
      return
    }
    launch()
  }, [defaultKnownUnready, launch])

  const toggleMenu = useCallback(() => {
    setOpen((value) => {
      const next = !value
      if (next) setError(undefined)
      return next
    })
  }, [])

  const headingContent: ReactNode = startingState === undefined
    ? title
    : startingState.kind === 'role'
      ? <StartingRoleLabel startedAt={startingState.startedAt} t={t} />
      : t('directChatStarting')

  return (
    <div style={styles.guideEntry} data-sidebar-right-guide-entry={kind} data-direct-chat-guide="">
      <Button
        variant="ghost"
        style={styles.guideMain}
        disabled={disabled}
        aria-label={resolvedDescription === undefined ? title : `${title} ${resolvedDescription}`}
        data-direct-chat-launch=""
        onClick={handlePrimaryClick}
      />
      <span style={styles.guideIcon} aria-hidden="true">
        <DirectChatGlyph size={iconSize} />
      </span>
      <span style={styles.guideText}>
        <span style={styles.guideTitleRow}>
          <span style={styles.guideTitle} aria-hidden="true">{headingContent}</span>
          <span style={styles.guideMenuWrap}>
            <Menu
              open={open}
              portal
              autoFocus
              align="end"
              items={items}
              onClose={() => { setOpen(false) }}
              onSelect={handleSelect}
              anchor={(
                <Button
                  size="sm"
                  variant="ghost"
                  icon={<IconChevronDownOutlineRegular size={14} />}
                  style={styles.guideTrigger}
                  disabled={disabled}
                  aria-label={t('newDirectChatSelectAria')}
                  aria-haspopup="menu"
                  aria-expanded={open}
                  data-direct-chat-menu-trigger=""
                  onClick={toggleMenu}
                />
              )}
            />
          </span>
        </span>
        {resolvedDescription !== undefined && error === undefined ? (
          <span style={styles.guideDescription} data-direct-chat-description="" aria-hidden="true">{resolvedDescription}</span>
        ) : null}
        {error !== undefined ? (
          <div style={styles.guideErrorRow}>
            <p style={styles.guideError} role="alert" data-direct-chat-error="">{error}</p>
            {canOpenPanel ? (
              <button
                type="button"
                style={styles.guideInlineLink}
                data-direct-chat-open-panel=""
                onClick={openBackendStatus}
              >
                {t('directChatOpenBackendStatus')}
              </button>
            ) : null}
          </div>
        ) : null}
      </span>
    </div>
  )
}

export type DirectChatTabStarterProps = DirectChatGuideInjected & {
  readonly useTabInfo: TabInfoHook
  readonly t: PanelTranslate
}

/**
 * Starts by tab record (D93). The key is the tab's record-lifetime signal, stable
 * across body remounts (session switch) and released with the record. A success
 * stays until a mounted body opens it; a failure is dropped so Retry or the next
 * mount starts again.
 */
const starterStarts = new WeakMap<AbortSignal, Promise<StartChatResult>>()

/**
 * Fallback tab body when `acp-resume.direct` is opened via Guide's More menu or
 * `openTab`: starts a default direct chat on mount and replaces itself with the
 * opened detail resource tab. On failure, offers Retry, a backend/role switcher
 * menu (subscribed only while open per D93), and a jump to Backend status.
 */
export function DirectChatTabStarter({ features, chats, backendStatus, currentSessionId, startChat, useTabInfo, t }: DirectChatTabStarterProps): ReactNode {
  const { tab } = useTabInfo()
  const featureView = useSyncExternalStore(features.subscribe, features.getSnapshot)
  const [error, setError] = useState<string | undefined>(undefined)
  const [request, setRequest] = useState<{ readonly attempt: number; readonly options?: StartChatOptions }>({ attempt: 0 })
  const [menuOpen, setMenuOpen] = useState(false)
  const latest = useRef({ startChat, t, actions: tab.actions })
  latest.current = { startChat, t, actions: tab.actions }
  const record = tab.signal

  // D93: subscribe to backend/chats sources only while the failure-recovery switcher menu is open.
  const chatsStore = menuOpen && chats !== undefined ? chats : NO_CHATS
  const backendStore = menuOpen && backendStatus !== undefined ? backendStatus : NO_BACKENDS
  const chatsSnapshot = useSyncExternalStore(chatsStore.subscribe, chatsStore.getSnapshot)
  const backendView = useSyncExternalStore(backendStore.subscribe, backendStore.getSnapshot)

  const canOpenPanel = tab.actions.openTab !== undefined
  const rolesEnabled = featureView.status !== 'ready' || featureView.features.rolesEnabled
  const unprovisionedRoles = useMemo(
    () => unprovisionedRolesOf(chatsSnapshot, currentSessionId, rolesEnabled),
    [chatsSnapshot, currentSessionId, rolesEnabled],
  )
  const items = useMemo(
    () => buildDirectChatMenuEntries({ backendView, unprovisionedRoles, canOpenBackendStatus: canOpenPanel, t }),
    [backendView, unprovisionedRoles, canOpenPanel, t],
  )

  useEffect(() => {
    let cancelled = false
    setError(undefined)
    let pending = record === undefined ? undefined : starterStarts.get(record)
    if (pending === undefined) {
      pending = request.options === undefined ? latest.current.startChat() : latest.current.startChat(request.options)
      if (record !== undefined) starterStarts.set(record, pending)
    }
    const mine = pending
    mine.then(
      (res) => {
        if (cancelled) return
        if (record !== undefined && starterStarts.get(record) === mine) starterStarts.delete(record)
        latest.current.actions.openResource(chatAddress(res.chatId), { replaceTab: true })
      },
      (err: unknown) => {
        if (record !== undefined && starterStarts.get(record) === mine) starterStarts.delete(record)
        if (!cancelled) setError(panelStartActionError(err, latest.current.t))
      },
    )
    return () => { cancelled = true }
  }, [request, record])

  const handleSelect = useCallback((id: string) => {
    setMenuOpen(false)
    if (id === OPEN_PANEL_ID) {
      tab.actions.openTab?.(CHATS_PANEL_KIND, { replaceTab: true })
      return
    }
    const choice = parseDirectChatMenuChoice(id)
    if (choice !== undefined) {
      setRequest(prev => ({ attempt: prev.attempt + 1, options: choice }))
    }
  }, [tab.actions])

  return (
    <section style={styles.starterRoot} data-direct-chat-starter="">
      {error === undefined ? (
        <p style={styles.starterText}>
          {request.options?.role !== undefined ? t('directChatStartingRole') : t('directChatStarting')}
        </p>
      ) : (
        <>
          <p style={styles.starterError} role="alert">{error}</p>
          <div style={styles.starterActions}>
            <Button size="sm" variant="outline" onClick={() => { setRequest(prev => ({ attempt: prev.attempt + 1, options: prev.options })) }}>
              {t('directChatRetry')}
            </Button>
            {backendStatus !== undefined ? (
              <Menu
                open={menuOpen}
                portal
                autoFocus
                align="end"
                items={items}
                onClose={() => { setMenuOpen(false) }}
                onSelect={handleSelect}
                anchor={(
                  <Button
                    size="sm"
                    variant="ghost"
                    aria-haspopup="menu"
                    aria-expanded={menuOpen}
                    data-starter-switch-backend=""
                    onClick={() => { setMenuOpen(value => !value) }}
                  >
                    {t('directChatSwitchBackend')}
                  </Button>
                )}
              />
            ) : null}
            {canOpenPanel ? (
              <Button
                size="sm"
                variant="ghost"
                data-starter-open-panel=""
                onClick={() => { tab.actions.openTab?.(CHATS_PANEL_KIND, { replaceTab: true }) }}
              >
                {t('directChatOpenBackendStatus')}
              </Button>
            ) : null}
          </div>
        </>
      )}
    </section>
  )
}
