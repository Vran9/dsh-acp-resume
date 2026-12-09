/** Connection-local selectors. Fetch on expansion and after an edit. @module */
import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import { panelActionError } from './chats-source.ts'
import type { ChatOptions, Selection } from '../chat-options.ts'
import type { ChatSettingsActions, PanelChat } from './face.ts'
import type { PanelTranslate } from './locales.ts'
import { DisclosureRow, FONT_SIZE_MICRO, FONT_SIZE_SMALL, IconSlidersTwoOutlineRegular, MetaDot, SECONDARY_ROW_TEXT_STYLE } from './panel-chrome.tsx'

interface Props {
  chat: PanelChat
  actions: ChatSettingsActions
  t: PanelTranslate
}

/** Reference-stable icon node for DisclosureRow memo (D62). */
const SETTINGS_ICON = <IconSlidersTwoOutlineRegular size={14} />

const styles = {
  wrap: { marginTop: 2 },
  // Matches DSH ReasoningRow / ToolRow 2x2 dot separator and secondary tier 13px/24px axis (D76).
  summaryValue: {
    flex: '0 1 auto',
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    ...SECONDARY_ROW_TEXT_STYLE,
    color: 'var(--dsw-alias-label-secondary)',
  },
  body: { display: 'flex', flexDirection: 'column', gap: 6, paddingTop: 6 },
  field: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, fontSize: FONT_SIZE_SMALL, color: 'var(--dsw-alias-label-secondary)' },
  select: {
    flex: 1, minWidth: 0, maxWidth: 200, padding: '3px 6px', borderRadius: 6, fontSize: FONT_SIZE_SMALL, font: 'inherit',
    background: 'var(--dsw-specific-selector)', color: 'var(--dsw-alias-label-primary)',
    border: '1px solid var(--dsw-alias-border-l3)',
  },
  hint: { margin: 0, fontSize: FONT_SIZE_MICRO, lineHeight: 1.45, color: 'var(--dsw-alias-label-tertiary)' },
  hintRow: { margin: 0, display: 'flex', alignItems: 'center', flexWrap: 'wrap', fontSize: FONT_SIZE_MICRO, lineHeight: 1.45, color: 'var(--dsw-alias-label-tertiary)' },
  notice: { margin: 0, fontSize: FONT_SIZE_SMALL, color: 'var(--dsw-alias-label-secondary)' },
  error: { margin: 0, fontSize: FONT_SIZE_SMALL, color: 'var(--dsw-alias-state-error-primary)' },
} satisfies Record<string, CSSProperties>

function SettingsForm({ chat, actions, t }: Props) {
  const [data, setData] = useState<ChatOptions>()
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const latest = useRef({ actions, t })
  latest.current = { actions, t }
  const readAt = useRef(chat.lastActive)
  const running = !!chat.inFlight || (data?.reason === 'running' && readAt.current === chat.lastActive)
  useEffect(() => {
    let mounted = true
    latest.current.actions.read(chat.chatId).then(value => { if (mounted) setData(value) },
      cause => { if (mounted) setError(panelActionError(cause, latest.current.t)) })
    return () => { mounted = false }
  }, [chat.chatId])

  async function change(field: 'model' | 'effort', value: string) {
    setSaving(true)
    setError('')
    try {
      await actions.change(chat.chatId, field, value)
      readAt.current = chat.lastActive
      setData(await actions.read(chat.chatId))
    } catch (cause) { setError(panelActionError(cause, t)) }
    finally { setSaving(false) }
  }
  function select(field: 'model' | 'effort', entry?: Selection) {
    const title = t(field === 'model' ? 'sessionModel' : 'sessionEffort')
    if (!entry?.options.length) return <p style={styles.hintRow}><span>{title}</span><MetaDot data-hint-sep="" /><span>{t('optionsUnreported')}</span></p>
    const disabled = saving || running || data?.reason === 'changing' || data?.canChange === false
    return (
      <label style={styles.field}>
        <span>{title}</span>
        <select style={styles.select} value={entry.current ?? ''} disabled={disabled}
          onChange={event => { void change(field, event.target.value) }}>
          {!entry.options.some(o => o.value === entry.current) && <option value={entry.current ?? ''} disabled>{entry.current ?? t('optionsUnreported')}</option>}
          {entry.options.map(option => <option key={option.value} value={option.value}>{option.name}</option>)}
        </select>
      </label>
    )
  }
  const released = data?.reason === 'released' || !chat.active
  const legacyReleased = released && data?.canChange === false
  return (
    <div style={styles.body} data-chat-settings-body="">
      {error && <p role="alert" style={styles.error}>{error}</p>}
      {!data ? !error && <p style={styles.notice}>{t('loading')}</p>
        : !data.supported ? <p style={styles.hint}>{t('switchUnsupported')}</p>
        : data.choicesUnknown ? <p style={styles.hint}>{t('switchChoicesUnknown')}</p>
        : legacyReleased ? <p style={styles.hint}>{t('switchReleased')}</p>
        : <>
          {select('model', data.model)}
          {data.effort === 'not-offered' ? <p style={styles.hintRow} data-effort-not-offered=""><span>{t('sessionEffort')}</span><MetaDot data-hint-sep="" /><span>{t('effortNotOffered')}</span></p> : select('effort', data.effort)}
          <p style={styles.hint}>{t(running ? 'switchRunning' : released ? 'switchReleased' : 'switchLifetime')}</p>
        </>}
    </div>
  )
}

export function ChatSettings(props: Props) {
  const [expanded, setExpanded] = useState(false)
  const toggle = useCallback(() => { setExpanded(open => !open) }, [])
  const model = props.chat.currentModel
  const effort = props.chat.currentEffort
  const collapsedContent = useMemo(() => {
    const parts = [model, effort].filter((part): part is string => part !== undefined && part !== '')
    if (parts.length === 0) return undefined
    return (
      <>
        {parts.map((part, idx) => (
          <Fragment key={idx}>
            <MetaDot data-settings-sep="" />
            <span style={styles.summaryValue} data-settings-value="" title={part}>{part}</span>
          </Fragment>
        ))}
      </>
    )
  }, [model, effort])
  return (
    <div style={styles.wrap} data-chat-settings="" onClick={event => event.stopPropagation()}>
      <DisclosureRow
        icon={SETTINGS_ICON}
        title={props.t('sessionSettings')}
        open={expanded}
        expandable
        expandOnRowClick
        keepContentWhenOpen
        collapsedContent={collapsedContent}
        onToggle={toggle}
      >
        <SettingsForm {...props} />
      </DisclosureRow>
    </div>
  )
}
