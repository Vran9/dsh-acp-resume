/** Edit the two live plugin entries using the official revision-fenced ConfigForm inside `plugins.bundle.config` (D45/D48/1.3.2/D86). @module */
import { Fragment, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type ReactNode } from 'react'
import { effortLevelsFor, OVERRIDE_REQUIRES_RULES, validateBackendDefaultEffort, WORKFLOW_REQUIRES_ROLES, type EffortKind } from '../settings-rules.ts'
import type { BackendStatusSourceFace, BackendStatusView } from './face.ts'
import { PANEL_LOCALE, type PanelCopyKey, type PanelTranslate } from './locales.ts'
import { Button, DISCLOSURE_TITLE_CLASS, DisclosureRow, FONT_SIZE_MICRO, FONT_SIZE_SMALL, IconSettingsOutlineRegular, IconSlidersTwoOutlineRegular, Input, META_DOT_INLINE_STYLE, MarkdownCompactStyle, MetaDot, Modal, PanelCard, SECONDARY_ROW_TEXT_STYLE, SectionHeading, Switch, Tag } from './panel-chrome.tsx'

type Value = boolean | number | string
interface Snapshot {
  readonly status: string
  readonly writable: boolean
  readonly revision?: number
  readonly value?: Record<string, unknown>
}
export interface SettingsForm {
  getSnapshot(): Snapshot
  subscribe(listener: () => void): () => void
  mutate(ops: readonly ({ op: 'set'; path: string[]; value: Value } | { op: 'unset'; path: string[] })[], revision?: number): Promise<boolean>
}
export interface ProfileForms { main: SettingsForm; dispatcher: SettingsForm }

/** Metadata for one backend shown in the sidebar defaults editor (D48). */
export interface ProfileBackendInfo {
  readonly id: string
  readonly label?: string
  readonly automatic?: true
  readonly effortKind?: EffortKind
  readonly staticModel?: string
  readonly staticEffort?: string
}

const acknowledgment = 'dsh-acp-resume/profile-write-confirmed'
const sessionAcknowledgments = new Set<string | undefined>()
function acknowledged(sessionId?: string) {
  try { if (localStorage.getItem(acknowledgment) === 'true') return true } catch { /* Storage blocked. */ }
  return sessionAcknowledgments.has(sessionId)
}
function remember(sessionId?: string) {
  try { localStorage.setItem(acknowledgment, 'true') } catch { sessionAcknowledgments.add(sessionId) }
}

/** One-shot focus marker set when navigating via a "Plugin settings ↗" entry (D86). */
export const SETTINGS_FOCUS_KEY = 'dsh-acp-resume/focus-settings'
/** Same-window notification for when `BundleConfig` is already mounted (D86). */
export const SETTINGS_FOCUS_EVENT = 'dsh-acp-resume:focus-settings'
let pendingSettingsFocus = false

/** Mark that the next (or already-mounted) `BundleConfig` should auto-expand and scroll into view (D86). */
export function requestSettingsFocus(): void {
  pendingSettingsFocus = true
  try { sessionStorage.setItem(SETTINGS_FOCUS_KEY, '1') } catch { /* Storage blocked; memory flag covers same-window nav. */ }
  try {
    if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
      window.dispatchEvent(new Event(SETTINGS_FOCUS_EVENT))
    }
  } catch { /* Event dispatch unavailable in bare environments. */ }
}

/** Consume and clear the one-shot settings focus intent (D86). */
export function consumeSettingsFocus(): boolean {
  let requested = pendingSettingsFocus
  pendingSettingsFocus = false
  try {
    if (sessionStorage.getItem(SETTINGS_FOCUS_KEY) === '1') {
      requested = true
      sessionStorage.removeItem(SETTINGS_FOCUS_KEY)
    }
  } catch { /* Storage blocked. */ }
  return requested
}

const mainFields = ['defaultBackend', 'roles', 'workflow', 'allowChatJobWait', 'allowUnverifiedBackends', 'idleTimeoutMs', 'probeTimeoutMs'] as const
const tools = ['readOnlyFs', 'web', 'present', 'todo', 'askUser', 'compaction'] as const
const dispatcherFields = [...tools.map(key => 'dispatcherTools.' + key), 'dispatcherPrompt.extraRules', 'dispatcherPrompt.overrideRules']
type Field = typeof mainFields[number] | typeof tools[number] | 'extraRules' | 'overrideRules'
type Edit = { path: string[]; value: Value | undefined; revision: number }
function at(value: unknown, path: string[]) {
  return path.reduce<unknown>((node, key) => node && typeof node === 'object' ? Reflect.get(node, key) : undefined, value)
}

function normalizeBackend(item: string | ProfileBackendInfo): ProfileBackendInfo {
  if (typeof item !== 'string') return item
  const effortKind: EffortKind = item === 'codex' ? 'codex' : item === 'agy' ? 'agy' : 'kiro'
  return { id: item, effortKind }
}

function backendEffortKind(info: ProfileBackendInfo): EffortKind {
  return info.effortKind ?? (info.id === 'codex' ? 'codex' : info.id === 'agy' ? 'agy' : 'kiro')
}

const styles = {
  drawer: { display: 'flex', flexDirection: 'column', gap: 6, padding: '8px 12px' },
  group: { display: 'flex', flexDirection: 'column', minWidth: 0 },
  groupDivider: { paddingTop: 6, borderTop: '1px solid var(--dsw-alias-border-l2)' },
  // D76 / D86: secondary 13px/24px tier + tertiary summary values separated by 2x2 circular dots (zero `·` chars).
  groupSummaryRow: { display: 'inline-flex', alignItems: 'center', minWidth: 0, overflow: 'hidden' },
  groupSummary: {
    flex: '0 1 auto',
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    ...SECONDARY_ROW_TEXT_STYLE,
    color: 'var(--dsw-alias-label-tertiary)',
  },
  groupBody: { paddingTop: 8, paddingBottom: 4 },
  section: { display: 'flex', flexDirection: 'column', gap: 8 },
  sectionDivider: { paddingTop: 12, borderTop: '1px solid var(--dsw-alias-border-l2)' },
  fieldStack: { display: 'flex', flexDirection: 'column', gap: 4 },
  switchRow: { display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 10 },
  switchText: { flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 2 },
  label: { fontSize: FONT_SIZE_SMALL, fontWeight: 500, color: 'var(--dsw-alias-label-primary)' },
  help: { fontSize: FONT_SIZE_MICRO, lineHeight: 1.45, color: 'var(--dsw-alias-label-tertiary)', overflowWrap: 'anywhere' },
  code: { fontSize: FONT_SIZE_MICRO, color: 'var(--dsw-alias-label-tertiary)' },
  select: {
    width: '100%', boxSizing: 'border-box', padding: '5px 8px', borderRadius: 6, fontSize: FONT_SIZE_SMALL, font: 'inherit',
    background: 'var(--dsw-specific-input-major)', color: 'var(--dsw-alias-label-primary)',
    border: '1px solid var(--dsw-alias-border-l3)',
  },
  textarea: {
    width: '100%', boxSizing: 'border-box', padding: '6px 8px', borderRadius: 6, fontSize: FONT_SIZE_SMALL, font: 'inherit',
    lineHeight: 1.5, resize: 'vertical',
    background: 'var(--dsw-specific-input-major)', color: 'var(--dsw-alias-label-primary)',
    border: '1px solid var(--dsw-alias-border-l3)',
  },
  numberInput: { width: '100%', boxSizing: 'border-box', fontSize: FONT_SIZE_SMALL },
  defaultsList: { display: 'flex', flexDirection: 'column', gap: 8 },
  backendCard: { display: 'flex', flexDirection: 'column', gap: 6, padding: '8px 10px' },
  backendHead: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6, minWidth: 0 },
  backendIdentity: { display: 'flex', alignItems: 'center', gap: 6, flex: 1, minWidth: 0, flexWrap: 'wrap' },
  backendRow: { display: 'flex', flexDirection: 'column', gap: 3 },
  subLabel: { fontSize: FONT_SIZE_MICRO, fontWeight: 500, color: 'var(--dsw-alias-label-secondary)' },
  status: { margin: 0, fontSize: FONT_SIZE_SMALL, color: 'var(--dsw-alias-label-secondary)' },
  error: { margin: 0, fontSize: FONT_SIZE_SMALL, color: 'var(--dsw-alias-state-error-primary)' },
} satisfies Record<string, CSSProperties>

function Section({ form, fields, backends, t, onSaved, blocked, lock, sessionId, hideHeading = false }: {
  sessionId?: string
  blocked: boolean; lock(value: boolean): void
  form: SettingsForm; fields: readonly string[]; backends: readonly ProfileBackendInfo[]; t: PanelTranslate; onSaved: (path: string) => void
  hideHeading?: boolean
}) {
  const subscription = useMemo(() => ({ subscribe: (fn: () => void) => form.subscribe(fn), read: () => form.getSnapshot() }), [form])
  const snapshot = useSyncExternalStore(subscription.subscribe, subscription.read)
  const [confirm, setConfirm] = useState<Edit>()
  const [status, setStatus] = useState('')
  const [statusError, setStatusError] = useState(false)
  const [saving, setSaving] = useState(false)
  const [draft, setDraft] = useState<{ field: string; text: string; revision: number }>()
  const isMain = fields === mainFields
  const backendItems = useMemo(() => {
    const map = new Map<string, ProfileBackendInfo>()
    for (const item of backends) map.set(item.id, item)
    const liveDefaults = snapshot.value?.backendDefaults
    if (liveDefaults && typeof liveDefaults === 'object') {
      for (const id of Object.keys(liveDefaults)) {
        if (!map.has(id)) map.set(id, normalizeBackend(id))
      }
    }
    return [...map.values()]
  }, [backends, snapshot.value])
  async function save(edit: Edit) {
    setConfirm(undefined)
    lock(true)
    setSaving(true)
    setStatusError(false)
    setStatus(t('profileSaving'))
    try {
      const { path, value } = edit
      const ok = await form.mutate([value === undefined ? { op: 'unset', path } : { op: 'set', path, value }], edit.revision)
      setStatusError(!ok)
      const clearedDefault = ok && value === undefined && path[0] === 'backendDefaults'
      setStatus(t(!ok ? 'profileRefused' : clearedDefault ? 'profileBackendCleared' : 'profileSaved'))
      if (ok) onSaved(path.join('.'))
    } catch {
      setStatusError(true)
      setStatus(t('profileTransportError'))
    }
    finally { setSaving(false); setDraft(undefined); lock(false) }
  }
  function submit(field: string, value: Value | undefined, revision = snapshot.revision) {
    if (revision === undefined || saving || confirm) return
    const path = field.split('.')
    if (value === at(snapshot.value, path)) { setDraft(undefined); return }
    const roles = field === 'roles' ? value : snapshot.value?.roles
    const workflow = field === 'workflow' ? value : snapshot.value?.workflow
    const override = field === 'dispatcherPrompt.overrideRules' ? value : at(snapshot.value, ['dispatcherPrompt', 'overrideRules'])
    const rules = field === 'dispatcherPrompt.extraRules' ? value : at(snapshot.value, ['dispatcherPrompt', 'extraRules'])
    let backendEffortError: string | undefined
    if (path[0] === 'backendDefaults' && path[2] === 'effort' && typeof value === 'string') {
      const backendId = path[1]!
      const info = backendItems.find(b => b.id === backendId) ?? normalizeBackend(backendId)
      backendEffortError = validateBackendDefaultEffort(backendId, value, backendEffortKind(info))
    }
    const invalid = workflow && roles === false ? WORKFLOW_REQUIRES_ROLES
      : override && !String(rules ?? '').trim() ? OVERRIDE_REQUIRES_RULES
      : backendEffortError !== undefined ? backendEffortError
      : value !== undefined && field.endsWith('TimeoutMs') && (!Number.isFinite(value) || Number(value) <= 0 || Number(value) > 2147483647 || (field === 'probeTimeoutMs' && !Number.isInteger(value)))
        ? t(field === 'probeTimeoutMs' ? 'profileInvalidDuration' : 'profileInvalidIdle') : undefined
    if (invalid) { setStatusError(true); setStatus(invalid); setDraft(undefined); return }
    const edit = { path, value, revision }
    if (acknowledged(sessionId)) void save(edit)
    else { lock(true); setConfirm(edit) }
  }
  const heading = t(isMain ? 'profileMain' : 'profileDispatcher')
  if (snapshot.status !== 'ready') {
    return (
      <section style={styles.section} aria-label={heading}>
        {!hideHeading && <SectionHeading title={heading} />}
        <p style={styles.status}>{t(snapshot.status === 'loading' ? 'loading' : 'profileUnavailable')}</p>
      </section>
    )
  }
  const disabled = blocked || !snapshot.writable || saving || !!confirm
  const dismissConfirm = () => { setConfirm(undefined); setDraft(undefined); lock(false) }
  return (
    <section style={styles.section} aria-label={heading}>
      {!hideHeading && <SectionHeading title={heading} />}
      {fields.map(field => {
        const path = field.split('.')
        const key = path.at(-1) as Field
        const value = at(snapshot.value, path)
        const label = t(('pref_' + key) as PanelCopyKey)
        const help = <div style={styles.help}><code style={styles.code}>{field}</code><MetaDot style={META_DOT_INLINE_STYLE} data-help-sep="" /><span data-help-text="">{t(('prefHelp_' + key) as PanelCopyKey)}</span></div>
        if (key === 'defaultBackend') {
          const names = new Set([...backends.map(b => b.id), ...(typeof value === 'string' ? [value] : [])])
          return (
            <div key={field} style={styles.fieldStack}>
              <span style={styles.label}>{label}</span>
              <select aria-label={label} disabled={disabled} style={styles.select} value={String(value ?? '')}
                onChange={e => submit(field, e.target.value || undefined)}>
                <option value="">{t('profileAutomatic')}</option>
                {[...names].map(name => <option key={name} value={name}>{name}</option>)}
              </select>
              {help}
            </div>
          )
        }
        if (key === 'extraRules' || key.endsWith('TimeoutMs')) {
          const text = draft?.field === field ? draft.text : String(value ?? '')
          const common = {
            'aria-label': label,
            disabled,
            value: text,
            onChange: (e: { target: { value: string } }) => setDraft({ field, text: e.target.value, revision: draft?.revision ?? snapshot.revision! }),
            onBlur: () => { if (draft?.field === field) submit(field, key === 'extraRules' ? text : text === '' ? undefined : Number(text), draft.revision) },
          }
          return (
            <div key={field} style={styles.fieldStack}>
              <span style={styles.label}>{label}</span>
              {key === 'extraRules'
                ? <textarea {...common} rows={3} style={styles.textarea} />
                : <Input {...common} type="number" min={key === 'probeTimeoutMs' ? 1 : 0} max={2147483647} step={key === 'probeTimeoutMs' ? 1 : 'any'} style={styles.numberInput} />}
              {help}
            </div>
          )
        }
        return (
          <div key={field} style={styles.switchRow}>
            <div style={styles.switchText}>
              <span style={styles.label}>{label}</span>
              {help}
            </div>
            <Switch checked={value === true} disabled={disabled} label={label} onChange={next => submit(field, next)} />
          </div>
        )
      })}
      {isMain && backendItems.length > 0 && (
        <div style={{ ...styles.section, ...styles.sectionDivider }} data-backend-defaults-section="">
          <SectionHeading title={t('profileBackendDefaults')} />
          <div style={styles.help}><code style={styles.code}>backendDefaults</code><MetaDot style={META_DOT_INLINE_STYLE} data-help-sep="" /><span data-help-text="">{t('profileBackendDefaultsHelp')}</span></div>
          <div style={styles.defaultsList}>
            {backendItems.map(item => {
              const modelField = `backendDefaults.${item.id}.model`
              const effortField = `backendDefaults.${item.id}.effort`
              const liveModel = at(snapshot.value, ['backendDefaults', item.id, 'model'])
              const liveEffort = at(snapshot.value, ['backendDefaults', item.id, 'effort'])
              const hasOverride = typeof liveModel === 'string' && liveModel !== '' || typeof liveEffort === 'string' && liveEffort !== ''
              const kind = backendEffortKind(item)
              const levels = effortLevelsFor(kind)
              const modelText = draft?.field === modelField ? draft.text : typeof liveModel === 'string' ? liveModel : ''
              const effortText = draft?.field === effortField ? draft.text : typeof liveEffort === 'string' ? liveEffort : ''
              const title = item.label && item.label.toLowerCase() !== item.id.toLowerCase() ? `${item.label} (${item.id})` : (item.label ?? item.id)
              const modelPlaceholder = item.staticModel
                ? t('profileBackendStaticPlaceholder', { value: item.staticModel })
                : t(item.automatic ? 'profileBackendAutoPlaceholder' : 'profileBackendDefaultPlaceholder')
              const effortPlaceholder = item.staticEffort
                ? t('profileBackendStaticPlaceholder', { value: item.staticEffort })
                : t(item.automatic ? 'profileBackendAutoPlaceholder' : 'profileBackendDefaultPlaceholder')
              const modelLabel = t('profileBackendModelLabel', { backend: item.id })
              const effortLabel = t('profileBackendEffortLabel', { backend: item.id })
              return (
                <PanelCard key={item.id} style={styles.backendCard} data-backend-defaults={item.id}>
                  <div style={styles.backendHead}>
                    <div style={styles.backendIdentity}>
                      <span style={styles.label}>{title}</span>
                      {item.automatic ? <Tag tone="neutral">{t('backendAutomatic')}</Tag> : null}
                    </div>
                    <Button
                      size="sm"
                      variant="ghost"
                      aria-label={t('profileBackendClearLabel', { backend: item.id })}
                      disabled={disabled || !hasOverride}
                      onClick={() => submit(`backendDefaults.${item.id}`, undefined)}
                    >
                      {t('profileBackendClear')}
                    </Button>
                  </div>
                  <div style={styles.backendRow}>
                    <span style={styles.subLabel}>{t('sessionModel')}</span>
                    <Input
                      type="text"
                      aria-label={modelLabel}
                      disabled={disabled}
                      placeholder={modelPlaceholder}
                      value={modelText}
                      style={styles.numberInput}
                      onChange={e => setDraft({ field: modelField, text: e.target.value, revision: draft?.revision ?? snapshot.revision! })}
                      onBlur={() => {
                        if (draft?.field !== modelField) return
                        const trimmed = draft.text.trim()
                        submit(modelField, trimmed === '' ? undefined : trimmed, draft.revision)
                      }}
                    />
                  </div>
                  <div style={styles.backendRow}>
                    <span style={styles.subLabel}>{t('sessionEffort')}</span>
                    {levels !== undefined ? (
                      <select
                        aria-label={effortLabel}
                        disabled={disabled}
                        style={styles.select}
                        value={typeof liveEffort === 'string' ? liveEffort : ''}
                        onChange={e => submit(effortField, e.target.value || undefined)}
                      >
                        <option value="">{effortPlaceholder}</option>
                        {typeof liveEffort === 'string' && liveEffort !== '' && !levels.includes(liveEffort) && (
                          <option value={liveEffort}>{liveEffort}</option>
                        )}
                        {levels.map(level => <option key={level} value={level}>{level}</option>)}
                      </select>
                    ) : (
                      <Input
                        type="text"
                        aria-label={effortLabel}
                        disabled={disabled}
                        placeholder={effortPlaceholder}
                        value={effortText}
                        style={styles.numberInput}
                        onChange={e => setDraft({ field: effortField, text: e.target.value, revision: draft?.revision ?? snapshot.revision! })}
                        onBlur={() => {
                          if (draft?.field !== effortField) return
                          const trimmed = draft.text.trim()
                          submit(effortField, trimmed === '' ? undefined : trimmed, draft.revision)
                        }}
                      />
                    )}
                  </div>
                  <div style={styles.help}>
                    {t(item.automatic && !item.staticModel && !item.staticEffort ? 'profileBackendAutoHint' : 'profileBackendClearFallback')}
                  </div>
                </PanelCard>
              )
            })}
          </div>
        </div>
      )}
      <Modal
        open={confirm !== undefined}
        tone="warning"
        title={t('profileConfirmTitle')}
        description={t('profileConfirm')}
        closeLabel={t('dismiss')}
        onClose={dismissConfirm}
        footer={(
          <>
            <Button size="sm" variant="outline" data-modal-autofocus onClick={dismissConfirm}>{t('cancel')}</Button>
            <Button size="sm" variant="primary" onClick={() => {
              if (confirm !== undefined) { remember(sessionId); void save(confirm) }
            }}>{t('profileConfirmSave')}</Button>
          </>
        )}
      />
      {status && <p role="status" style={statusError ? styles.error : styles.status}>{status}</p>}
    </section>
  )
}

function useFormSnapshot(form: SettingsForm): Snapshot {
  const subscription = useMemo(() => ({ subscribe: (fn: () => void) => form.subscribe(fn), read: () => form.getSnapshot() }), [form])
  return useSyncExternalStore(subscription.subscribe, subscription.read)
}

function resolveBackendLabel(id: string, backends: readonly ProfileBackendInfo[]): string {
  const matched = backends.find(b => b.id === id)
  return matched?.label ?? id
}

function summarizeMain(snapshot: Snapshot, backends: readonly ProfileBackendInfo[], fallbackBackend: string | undefined, t: PanelTranslate): readonly string[] {
  if (snapshot.status !== 'ready') return []
  const configured = typeof snapshot.value?.defaultBackend === 'string' && snapshot.value.defaultBackend !== ''
    ? snapshot.value.defaultBackend
    : fallbackBackend
  const backendLabel = configured !== undefined && configured !== ''
    ? resolveBackendLabel(configured, backends)
    : t('profileAutomatic')
  const rolesOn = snapshot.value?.roles !== false
  const workflowOn = snapshot.value?.workflow === true
  return [
    t('profileSummaryBackend', { backend: backendLabel }),
    t(rolesOn ? 'profileSummaryRolesOn' : 'profileSummaryRolesOff'),
    ...(workflowOn ? [t('profileSummaryWorkflowOn')] : []),
  ]
}

function summarizeDispatcher(snapshot: Snapshot, t: PanelTranslate): readonly string[] {
  if (snapshot.status !== 'ready') return []
  const enabled = tools.filter(key => at(snapshot.value, ['dispatcherTools', key]) === true).length
  const hasExtra = String(at(snapshot.value, ['dispatcherPrompt', 'extraRules']) ?? '').trim() !== ''
  const override = at(snapshot.value, ['dispatcherPrompt', 'overrideRules']) === true
  const promptPart = override && hasExtra
    ? t('profileSummaryPromptOverride')
    : hasExtra
      ? t('profileSummaryPromptExtra')
      : t('profileSummaryPromptDefault')
  return [
    t('profileSummaryToolsCount', { enabled, total: tools.length }),
    promptPart,
  ]
}

function renderConfigSummary(section: 'main' | 'dispatcher', parts: readonly string[]): ReactNode {
  if (parts.length === 0) return undefined
  return (
    <span style={styles.groupSummaryRow} data-config-summary={section}>
      {parts.map((part, idx) => (
        <Fragment key={idx}>
          <MetaDot data-config-sep="" />
          <span style={styles.groupSummary} data-config-summary-item="" title={part}>{part}</span>
        </Fragment>
      ))}
    </span>
  )
}

function FoldedSections({ forms, backends, defaultBackend, t, onSaved, sessionId, focusTick = 0 }: {
  readonly sessionId?: string
  readonly forms: ProfileForms
  readonly backends: readonly ProfileBackendInfo[]
  readonly defaultBackend?: string
  readonly t: PanelTranslate
  readonly onSaved: (path: string) => void
  readonly focusTick?: number
}): ReactNode {
  const [locked, setLocked] = useState(false)
  const [mainOpen, setMainOpen] = useState(() => focusTick > 0)
  const [dispatcherOpen, setDispatcherOpen] = useState(false)
  const mainSectionRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (focusTick <= 0) return
    setMainOpen(true)
    const scrollTarget = () => {
      try { mainSectionRef.current?.scrollIntoView?.({ block: 'start', behavior: 'auto' }) } catch { /* Older host / test DOM without scrollIntoView. */ }
    }
    scrollTarget()
    if (typeof requestAnimationFrame !== 'function') return
    const frame = requestAnimationFrame(scrollTarget)
    return () => { if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frame) }
  }, [focusTick])
  const toggleMain = useCallback(() => { setMainOpen(open => !open) }, [])
  const toggleDispatcher = useCallback(() => { setDispatcherOpen(open => !open) }, [])
  const mainSnap = useFormSnapshot(forms.main)
  const dispatcherSnap = useFormSnapshot(forms.dispatcher)
  const mainParts = summarizeMain(mainSnap, backends, defaultBackend, t)
  const dispatcherParts = summarizeDispatcher(dispatcherSnap, t)
  const mainKey = mainParts.join('\0')
  const dispatcherKey = dispatcherParts.join('\0')
  const mainIcon = useMemo(() => <IconSlidersTwoOutlineRegular size={14} />, [])
  const dispatcherIcon = useMemo(() => <IconSettingsOutlineRegular size={14} />, [])
  const mainCollapsed = useMemo(() => renderConfigSummary('main', mainParts), [mainKey])
  const dispatcherCollapsed = useMemo(() => renderConfigSummary('dispatcher', dispatcherParts), [dispatcherKey])
  return (
    <>
      <div ref={mainSectionRef} style={styles.group} data-config-section="main">
        <DisclosureRow
          icon={mainIcon}
          title={t('profileMain')}
          titleClassName={DISCLOSURE_TITLE_CLASS}
          open={mainOpen}
          expandable
          expandOnRowClick
          onToggle={toggleMain}
          collapsedContent={mainCollapsed}
        >
          {mainOpen ? (
            <div style={styles.groupBody}>
              <Section sessionId={sessionId} blocked={locked} lock={setLocked} form={forms.main} fields={mainFields} backends={backends} t={t} onSaved={onSaved} hideHeading />
            </div>
          ) : null}
        </DisclosureRow>
      </div>
      <div style={{ ...styles.group, ...styles.groupDivider }} data-config-section="dispatcher">
        <DisclosureRow
          icon={dispatcherIcon}
          title={t('profileDispatcher')}
          titleClassName={DISCLOSURE_TITLE_CLASS}
          open={dispatcherOpen}
          expandable
          expandOnRowClick
          onToggle={toggleDispatcher}
          collapsedContent={dispatcherCollapsed}
        >
          {dispatcherOpen ? (
            <div style={styles.groupBody}>
              <Section sessionId={sessionId} blocked={locked} lock={setLocked} form={forms.dispatcher} fields={dispatcherFields} backends={backends} t={t} onSaved={onSaved} hideHeading />
            </div>
          ) : null}
        </DisclosureRow>
      </div>
    </>
  )
}

export function ProfileSettings({ forms, backends, defaultBackend, t, onSaved, sessionId, focusTick = 0 }: {
  sessionId?: string
  forms?: ProfileForms
  backends: readonly (string | ProfileBackendInfo)[]
  defaultBackend?: string
  t: PanelTranslate
  onSaved: (path: string) => void
  focusTick?: number
}) {
  const normalized = useMemo(() => backends.map(normalizeBackend), [backends])
  const cardRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (focusTick <= 0 || forms !== undefined) return
    try { cardRef.current?.scrollIntoView?.({ block: 'start', behavior: 'auto' }) } catch { /* Older host / test DOM. */ }
  }, [focusTick, forms])
  return (
    <div ref={cardRef} data-settings-focused={focusTick > 0 ? '' : undefined}>
      <MarkdownCompactStyle />
      <PanelCard style={styles.drawer} data-profile-settings="">
        {forms
          ? <FoldedSections sessionId={sessionId} forms={forms} backends={normalized} defaultBackend={defaultBackend} t={t} onSaved={onSaved} focusTick={focusTick} />
          : <p style={styles.status}>{t('profileUnavailable')}</p>}
      </PanelCard>
    </div>
  )
}

const EMPTY_BACKEND_VIEW: BackendStatusView = { status: 'loading', checking: false }
const EMPTY_BACKEND_SOURCE: BackendStatusSourceFace = {
  getSnapshot: () => EMPTY_BACKEND_VIEW,
  subscribe: () => () => {},
  check: async () => {},
}
const noop = (): void => {}

/** Props for the official `plugins.bundle.config` slot component (1.3.2). */
export interface BundleConfigProps {
  readonly profileForms?: () => ProfileForms | undefined
  readonly backendStatus?: BackendStatusSourceFace
  readonly onSaved?: (path: string) => void
  readonly t: PanelTranslate
}

/**
 * Official `plugins.bundle.config` occupant (1.3.2): renders two default-collapsed
 * `DisclosureRow` configuration sections with live 1-line summaries inside the
 * bundle detail page, keeping DSH's own components / version / source visible.
 */
export function BundleConfig({ profileForms, backendStatus, onSaved, t }: BundleConfigProps): ReactNode {
  const store = backendStatus ?? EMPTY_BACKEND_SOURCE
  const backendView = useSyncExternalStore(store.subscribe, store.getSnapshot)
  // D86: open collapsed when navigated from the Plugins sidebar icon (1.3.2),
  // but auto-expand & scroll into view when opened via "Plugin settings ↗".
  const [focusTick, setFocusTick] = useState(() => (consumeSettingsFocus() ? 1 : 0))
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return
    const onFocus = (): void => {
      if (consumeSettingsFocus()) setFocusTick(tick => tick + 1)
    }
    window.addEventListener(SETTINGS_FOCUS_EVENT, onFocus)
    return () => { window.removeEventListener(SETTINGS_FOCUS_EVENT, onFocus) }
  }, [])
  const backends = useMemo<readonly ProfileBackendInfo[]>(() => (
    (backendView.data?.backends ?? [])
      .filter(b => b.configured || b.automatic)
      .map(b => ({
        id: b.id,
        label: b.label,
        ...(b.automatic ? { automatic: true as const } : {}),
        ...(b.effortKind ? { effortKind: b.effortKind } : {}),
        ...(b.staticModel ? { staticModel: b.staticModel } : {}),
        ...(b.staticEffort ? { staticEffort: b.staticEffort } : {}),
      }))
  ), [backendView.data])
  return (
    <ProfileSettings
      forms={profileForms?.()}
      backends={backends}
      defaultBackend={backendView.data?.defaultBackend}
      t={t}
      onSaved={onSaved ?? noop}
      focusTick={focusTick}
    />
  )
}

/** Package name key for `plugins.bundle.config` and `pluginNavigation.openBundle` (1.2.2). */
export const PLUGINS_BUNDLE_NAME = 'dsh-acp-resume'

/**
 * Resolve DSH's `pluginNavigation.openBundle('dsh-acp-resume')` so outbound settings links
 * (MainMonitor & right sidebar) land directly on our bundle detail page, auto-expand the
 * main configuration section, and scroll it into view (1.2.2 / D86).
 */
export function openPluginBundleSettings(scope: { get(name: string): unknown }): (() => void) | undefined {
  const nav = scope.get('pluginNavigation') as { readonly openBundle?: (packageName: string) => void } | undefined
  if (typeof nav?.openBundle !== 'function') return undefined
  return () => {
    requestSettingsFocus()
    nav.openBundle?.(PLUGINS_BUNDLE_NAME)
  }
}

/** Minimal Cordis scope slice needed to register `plugins.bundle.config`. */
export interface BundleConfigHostScope {
  readonly slots: {
    inject(name: string, register: () => () => void): () => void
    register(options: object, component: unknown): () => void
  }
}

/**
 * Register the ACP settings section exclusively under DSH's `plugins.bundle.config`
 * slot (keyed by `dsh-acp-resume`, 1.3.2). Third-party bundles must not occupy
 * `plugins.item` (which is reserved for built-in DSH plugins).
 */
export function registerBundleConfig(
  scope: BundleConfigHostScope,
  deps: {
    readonly profileForms: () => ProfileForms | undefined
    readonly backendStatus: BackendStatusSourceFace
    readonly onSaved: (path: string) => void
  },
): () => void {
  const injectProps = () => ({
    profileForms: deps.profileForms,
    backendStatus: deps.backendStatus,
    onSaved: deps.onSaved,
  })
  return scope.slots.inject('plugins.bundle.config', () => scope.slots.register({
    name: 'plugins.bundle.config',
    key: PLUGINS_BUNDLE_NAME,
    locale: PANEL_LOCALE,
    inject: injectProps,
  }, BundleConfig))
}
