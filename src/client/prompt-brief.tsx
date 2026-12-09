/**
 * Neutral task-brief renderer for ACP subagent prompts (1.2.2 / D80).
 *
 * Replaces the chat-style blue `UserMessageBubble` with a low-saturation
 * structured brief card: inline `<code>` drops heavy grey pill patches via the
 * scoped `.acp-prompt-brief` stylesheet (fenced `CodeBlock` stays untouched),
 * conservative leading `Key: value` lines render as a clean field list while
 * ordinary single-sentence prompts pass through as plain lightweight Markdown
 * untouched, collapsed previews clip at token boundaries instead of mid-hash,
 * and expanding ("Show prompt") reveals the full brief inside a borderless
 * viewport-bounded scroll window (`min(360px, 45vh)`, static edge fades,
 * `overscroll-behavior-y: auto`, no sticky D49, no second "Show all" fold D80).
 * @module dsh-acp-resume/client/prompt-brief
 */
import { memo, useCallback, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { DetailMarkdown } from './detail-markdown.tsx'
import { Button, FONT_SIZE_MICRO, FONT_SIZE_SMALL, PROMPT_BRIEF_CLASS, cleanPreviewResult, useClipboardCopy } from './panel-chrome.tsx'
import type { PanelTranslate } from './locales.ts'

/** A single parsed `Key: value` field row inside a structured task brief. */
export interface PromptBriefField {
  readonly key: string
  readonly value: string
}

/** A renderable block of a parsed task brief. */
export type PromptBriefSection =
  | { readonly kind: 'markdown'; readonly text: string }
  | { readonly kind: 'fields'; readonly items: readonly PromptBriefField[] }

/** Parsed representation of a prompt: structured when >= 2 short key-value lines are found. */
export interface ParsedPromptBrief {
  readonly structured: boolean
  readonly sections: readonly PromptBriefSection[]
  readonly fields: readonly PromptBriefField[]
  readonly leadLine: string | undefined
}

/** Reject keys with sentence/clause/path/code punctuation so URLs, paths, and prose never misclassify. */
const DISALLOWED_KEY_CHARS = /[。！？.!?，,;；()（）[\]{}"'`/\\=<>@#$%^&*+~|]/
const FIELD_LINE_RE = /^(?:[-*]\s+)?(?:\*\*([^*\n]+)\*\*|([^:\n：]+))[:：]\s*(.+)$/
const FENCE_RE = /^\s*(?:`{3,}|~{3,})/

/** Maximum code points for a field key (covers short labels like `对象`, `MR 到`, `Target branch`). */
const MAX_KEY_LENGTH = 16
/** Minimum matched key-value lines required before treating a prompt as a structured brief. */
const MIN_STRUCTURED_FIELDS = 2
/** Collapsed summary limits. */
const SUMMARY_LEAD_CHARS = 96
const SUMMARY_FIELD_VALUE_CHARS = 72
const SUMMARY_FIELDS_MAX = 3

function matchFieldLine(line: string): PromptBriefField | undefined {
  const trimmed = line.trim()
  if (trimmed === '') return undefined
  const match = FIELD_LINE_RE.exec(trimmed)
  if (!match) return undefined
  const key = (match[1] ?? match[2] ?? '').trim()
  const value = (match[3] ?? '').trim()
  if (key.length === 0 || key.length > MAX_KEY_LENGTH || value === '') return undefined
  if (DISALLOWED_KEY_CHARS.test(key)) return undefined
  if (/^\d+$/.test(key)) return undefined
  // Allow at most one internal space (e.g. `MR 到`, `Target branch`), rejecting multi-word sentences.
  if ((key.match(/\s+/g)?.length ?? 0) > 1) return undefined
  return { key, value }
}

/**
 * Conservatively detect structured `Key: value` fields in a prompt without
 * altering fenced code blocks or single-sentence messages.
 */
export function parsePromptBrief(text: string): ParsedPromptBrief {
  const lines = text.split(/\r?\n/)
  const classified: Array<
    | { readonly kind: 'field'; readonly field: PromptBriefField }
    | { readonly kind: 'line'; readonly text: string }
  > = []
  let inFence = false
  let fieldCount = 0
  for (const line of lines) {
    if (FENCE_RE.test(line)) {
      inFence = !inFence
      classified.push({ kind: 'line', text: line })
      continue
    }
    if (!inFence) {
      const field = matchFieldLine(line)
      if (field !== undefined) {
        fieldCount += 1
        classified.push({ kind: 'field', field })
        continue
      }
    }
    classified.push({ kind: 'line', text: line })
  }

  const firstNonEmpty = lines.map(line => line.trim()).find(line => line !== '')
  if (fieldCount < MIN_STRUCTURED_FIELDS) {
    return {
      structured: false,
      sections: [{ kind: 'markdown', text }],
      fields: [],
      leadLine: firstNonEmpty,
    }
  }

  const sections: PromptBriefSection[] = []
  const allFields: PromptBriefField[] = []
  let proseBuffer: string[] = []
  let fieldBuffer: PromptBriefField[] = []
  let leadLine: string | undefined

  const flushProse = (): void => {
    const joined = proseBuffer.join('\n').trim()
    proseBuffer = []
    if (joined !== '') sections.push({ kind: 'markdown', text: joined })
  }
  const flushFields = (): void => {
    if (fieldBuffer.length === 0) return
    sections.push({ kind: 'fields', items: fieldBuffer })
    fieldBuffer = []
  }

  for (const item of classified) {
    if (item.kind === 'field') {
      flushProse()
      fieldBuffer.push(item.field)
      allFields.push(item.field)
    } else {
      if (item.text.trim() === '' && fieldBuffer.length > 0) {
        // Keep a single blank line from fragmenting prose; end the current field group cleanly.
        flushFields()
        continue
      }
      if (allFields.length === 0 && leadLine === undefined && item.text.trim() !== '') {
        leadLine = item.text.trim()
      }
      flushFields()
      proseBuffer.push(item.text)
    }
  }
  flushProse()
  flushFields()

  return { structured: true, sections, fields: allFields, leadLine }
}

/**
 * Truncate text at a whitespace or punctuation boundary so identifiers and
 * commit hashes are not sliced in half.
 */
export function clipAtBoundary(text: string, maxChars: number): { readonly text: string; readonly clipped: boolean } {
  const chars = Array.from(text)
  if (chars.length <= maxChars) return { text, clipped: false }
  let prefix = chars.slice(0, maxChars).join('')
  const minCut = Math.floor(prefix.length * 0.4)
  // Step back to the last clean separator so a hash, branch name, or path token stays intact.
  let cutAt = -1
  for (let i = prefix.length - 1; i >= minCut; i -= 1) {
    if (/[\s,，;；·|]/.test(prefix[i]!)) {
      cutAt = i
      break
    }
  }
  if (cutAt >= minCut) prefix = prefix.slice(0, cutAt)
  prefix = prefix.trimEnd()
  // Drop an unpaired trailing backtick if boundary cut landed after opening one.
  if (((prefix.match(/`/g)?.length ?? 0) % 2) === 1) {
    const lastTick = prefix.lastIndexOf('`')
    if (lastTick >= 0) prefix = prefix.slice(0, lastTick).trimEnd()
  }
  return { text: `${prefix}…`, clipped: true }
}

/** Collapsed summary of a prompt: lead line + top fields for structured briefs, else boundary-clipped plain text. */
export interface PromptSummary {
  readonly structured: boolean
  readonly lead?: string
  readonly fields: readonly PromptBriefField[]
  readonly plainText: string
  readonly clipped: boolean
}

export function summarizePromptBrief(text: string, maxLines = 2): PromptSummary {
  const parsed = parsePromptBrief(text)
  if (parsed.structured) {
    const leadClip = parsed.leadLine !== undefined
      ? clipAtBoundary(cleanPreviewResult(parsed.leadLine, { maxLines: 1, maxChars: SUMMARY_LEAD_CHARS + 32 }).text, SUMMARY_LEAD_CHARS)
      : undefined
    const fields = parsed.fields.slice(0, SUMMARY_FIELDS_MAX).map((field) => {
      const cleaned = cleanPreviewResult(field.value, { maxLines: 1, maxChars: SUMMARY_FIELD_VALUE_CHARS + 32 }).text
      const clippedValue = clipAtBoundary(cleaned, SUMMARY_FIELD_VALUE_CHARS)
      return { key: field.key, value: clippedValue.text, clipped: clippedValue.clipped }
    })
    const clipped = (leadClip?.clipped ?? false)
      || fields.some(f => f.clipped)
      || parsed.fields.length > SUMMARY_FIELDS_MAX
      || parsed.sections.some(s => s.kind === 'markdown' && s.text.trim() !== (parsed.leadLine ?? ''))
    const plainParts = [
      ...(leadClip !== undefined && leadClip.text !== '' ? [leadClip.text] : []),
      ...fields.map(f => `${f.key}: ${f.value}`),
    ]
    return {
      structured: true,
      ...(leadClip !== undefined && leadClip.text !== '' ? { lead: leadClip.text } : {}),
      fields: fields.map(({ key, value }) => ({ key, value })),
      plainText: plainParts.join('\n'),
      clipped,
    }
  }

  const raw = cleanPreviewResult(text, { maxLines, maxChars: 240 })
  if (!raw.clipped) {
    return { structured: false, fields: [], plainText: raw.text, clipped: false }
  }
  const lines = raw.text.split('\n')
  const last = lines.pop() ?? ''
  // Only re-clip at a token boundary when character-capped (not when cleanly clipped at a line break).
  const body = last.endsWith('…') ? last.slice(0, -1) : last
  const hitCharCap = Array.from(raw.text).length >= 200
  const cleanLast = hitCharCap
    ? clipAtBoundary(body, Math.max(12, Array.from(body).length - 1)).text
    : last
  const plainText = [...lines, cleanLast].join('\n')
  return { structured: false, fields: [], plainText, clipped: true }
}

/** Static edge-fade gradients for an overflowing expanded brief viewport (matching 1.3.4/1.4.0; zero animation, D55/D56). */
const FADE_TOP_MASK = 'linear-gradient(to bottom, transparent 0, #000 24px, #000 100%)'
const FADE_BOTTOM_MASK = 'linear-gradient(to bottom, #000 0, #000 calc(100% - 24px), transparent 100%)'
const FADE_BOTH_MASK = 'linear-gradient(to bottom, transparent 0, #000 24px, #000 calc(100% - 24px), transparent 100%)'

function briefViewportMask(canScrollUp: boolean, canScrollDown: boolean): string | undefined {
  if (canScrollUp && canScrollDown) return FADE_BOTH_MASK
  if (canScrollUp) return FADE_TOP_MASK
  if (canScrollDown) return FADE_BOTTOM_MASK
  return undefined
}

/** Shared secondary typography tokens so collapsed & expanded briefs stay on the exact same font-size axis (1.3.3). */
const BRIEF_FONT_SIZE = 'var(--dsh-content-font-size-secondary, 13px)'
const BRIEF_LINE_HEIGHT = 'calc(20px + var(--dsh-content-font-delta-secondary, 0px))'

const styles = {
  brief: {
    display: 'flex',
    flexDirection: 'column',
    gap: 6,
    padding: '8px 10px',
    borderRadius: 8,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: 'var(--dsw-alias-border-l2)',
    // D79: subtle card-fill block over `bg-base` so the task brief floats cleanly in both light and dark themes.
    background: 'var(--dsw-alias-card-fill)',
    minWidth: 0,
  },
  header: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 6,
    minWidth: 0,
  },
  label: {
    fontSize: FONT_SIZE_MICRO,
    fontWeight: 600,
    color: 'var(--dsw-alias-label-tertiary)',
    letterSpacing: '0.02em',
  },
  actions: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 2,
    flex: 'none',
  },
  previewText: {
    margin: 0,
    fontSize: BRIEF_FONT_SIZE,
    lineHeight: BRIEF_LINE_HEIGHT,
    color: 'var(--dsw-alias-label-primary)',
    whiteSpace: 'pre-line',
    overflowWrap: 'anywhere',
    overflow: 'hidden',
    display: '-webkit-box',
    WebkitBoxOrient: 'vertical',
    WebkitLineClamp: 2,
  },
  summaryWrap: {
    display: 'flex',
    flexDirection: 'column',
    gap: 4,
    minWidth: 0,
  },
  summaryLead: {
    margin: 0,
    fontSize: BRIEF_FONT_SIZE,
    fontWeight: 500,
    lineHeight: BRIEF_LINE_HEIGHT,
    color: 'var(--dsw-alias-label-primary)',
    overflowWrap: 'anywhere',
  },
  summaryFields: {
    display: 'flex',
    flexDirection: 'column',
    gap: 2,
    margin: 0,
    minWidth: 0,
  },
  summaryRow: {
    display: 'flex',
    alignItems: 'baseline',
    gap: 6,
    fontSize: BRIEF_FONT_SIZE,
    lineHeight: BRIEF_LINE_HEIGHT,
    minWidth: 0,
  },
  summaryKey: {
    flex: 'none',
    fontSize: FONT_SIZE_SMALL,
    fontWeight: 600,
    color: 'var(--dsw-alias-label-tertiary)',
  },
  summaryValue: {
    flex: 1,
    minWidth: 0,
    color: 'var(--dsw-alias-label-secondary)',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  fieldList: {
    display: 'flex',
    flexDirection: 'column',
    gap: 6,
    margin: '4px 0',
    padding: 0,
    minWidth: 0,
  },
  fieldRow: {
    display: 'grid',
    gridTemplateColumns: 'minmax(56px, auto) minmax(0, 1fr)',
    columnGap: 10,
    rowGap: 2,
    alignItems: 'baseline',
    minWidth: 0,
  },
  fieldKey: {
    margin: 0,
    fontSize: FONT_SIZE_SMALL,
    fontWeight: 600,
    color: 'var(--dsw-alias-label-tertiary)',
    whiteSpace: 'nowrap',
  },
  fieldValue: {
    margin: 0,
    minWidth: 0,
    fontSize: BRIEF_FONT_SIZE,
    lineHeight: BRIEF_LINE_HEIGHT,
    color: 'var(--dsw-alias-label-primary)',
    overflowWrap: 'anywhere',
  },
  // Expanded brief bounded scroll viewport (D80, aligned with 1.3.4 ThoughtView): no second fold, chains cleanly to outer scroll, zero sticky (D49).
  briefBody: {
    minWidth: 0,
    maxHeight: 'min(360px, 45vh)',
    overflowY: 'auto',
    overscrollBehaviorY: 'auto',
  },
} satisfies Record<string, CSSProperties>

export interface PromptBriefProps {
  readonly text: string
  readonly open: boolean
  readonly collapsible?: boolean
  readonly onToggle?: () => void
  readonly copyable?: boolean
  readonly copyDisabled?: boolean
  /** Mark DOM attributes expected by running vs history detail views. */
  readonly mode: 'running' | 'history'
  readonly t: PanelTranslate
}

/**
 * Neutral task-brief container for both in-flight and history prompts.
 * Never wraps content in `UserMessageBubble`.
 */
export const PromptBrief = memo(function PromptBrief({
  text,
  open,
  collapsible = false,
  onToggle,
  copyable = open,
  copyDisabled = false,
  mode,
  t,
}: PromptBriefProps): ReactNode {
  const copy = useClipboardCopy(text)
  const parsed = useMemo(() => parsePromptBrief(text), [text])
  const summary = useMemo(() => (open ? undefined : summarizePromptBrief(text)), [open, text])
  const bodyRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const [edges, setEdges] = useState<{ readonly canScrollUp: boolean; readonly canScrollDown: boolean }>({
    canScrollUp: false,
    canScrollDown: false,
  })

  const syncEdges = useCallback((el: HTMLDivElement) => {
    const canScrollUp = el.scrollTop > 1
    const canScrollDown = el.scrollHeight - el.scrollTop - el.clientHeight > 1
    setEdges(prev => (prev.canScrollUp === canScrollUp && prev.canScrollDown === canScrollDown
      ? prev
      : { canScrollUp, canScrollDown }))
  }, [])

  useLayoutEffect(() => {
    if (!open) {
      setEdges(prev => (!prev.canScrollUp && !prev.canScrollDown ? prev : { canScrollUp: false, canScrollDown: false }))
      return
    }
    const el = bodyRef.current
    if (el !== null) syncEdges(el)
  }, [open, text, syncEdges])

  useLayoutEffect(() => {
    if (!open || typeof ResizeObserver === 'undefined') return
    const body = bodyRef.current
    if (body === null) return
    const observer = new ResizeObserver(() => { syncEdges(body) })
    observer.observe(body)
    if (contentRef.current !== null) observer.observe(contentRef.current)
    return () => { observer.disconnect() }
  }, [open, syncEdges])

  const onBodyScroll = useCallback(() => {
    const el = bodyRef.current
    if (el !== null) syncEdges(el)
  }, [syncEdges])

  const bodyStyle = useMemo<CSSProperties>(() => {
    const mask = briefViewportMask(edges.canScrollUp, edges.canScrollDown)
    return mask === undefined ? styles.briefBody : { ...styles.briefBody, maskImage: mask }
  }, [edges.canScrollUp, edges.canScrollDown])

  const showHeader = open || collapsible
  const fullDataAttr = mode === 'running' ? { 'data-running-full': '' } : { 'data-full': 'message' }

  return (
    <div style={styles.brief} data-prompt-brief="" data-structured={parsed.structured ? '' : undefined}>
      {showHeader && (
        <div style={styles.header}>
          <span style={styles.label}>{t('detailPrompt')}</span>
          <div style={styles.actions}>
            {copyable && (
              <Button variant="ghost" size="sm" disabled={copyDisabled} onClick={copy.onCopy}>
                {t(copy.copied ? 'copiedText' : 'copyText')}
              </Button>
            )}
            {collapsible && onToggle !== undefined && (
              <Button variant="ghost" size="sm" aria-expanded={open} onClick={onToggle}>
                {t(open ? 'liveHidePrompt' : 'liveShowPrompt')}
              </Button>
            )}
          </div>
        </div>
      )}
      {!open && summary !== undefined && (
        summary.structured ? (
          <div style={styles.summaryWrap} {...(mode === 'running' ? { 'data-running-preview': '' } : { 'data-question': '' })}>
            {summary.lead !== undefined && <p style={styles.summaryLead}>{summary.lead}</p>}
            <dl style={styles.summaryFields} data-brief-summary-fields="">
              {summary.fields.map((field, index) => (
                <div key={`${field.key}-${index}`} style={styles.summaryRow}>
                  <dt style={styles.summaryKey}>{field.key}</dt>
                  <dd style={styles.summaryValue}>{field.value}</dd>
                </div>
              ))}
            </dl>
          </div>
        ) : (
          <p style={styles.previewText} {...(mode === 'running' ? { 'data-running-preview': '' } : { 'data-question': '' })}>
            {summary.plainText}
          </p>
        )
      )}
      {open && (
        <div
          ref={bodyRef}
          className={PROMPT_BRIEF_CLASS}
          style={bodyStyle}
          data-brief-body=""
          data-brief-viewport=""
          data-scroll-up={edges.canScrollUp ? '' : undefined}
          data-scroll-down={edges.canScrollDown ? '' : undefined}
          onScroll={onBodyScroll}
          {...fullDataAttr}
        >
          <div ref={contentRef}>
            {parsed.sections.map((section, idx) => (
              section.kind === 'fields' ? (
                <dl key={`fields-${idx}`} style={styles.fieldList} data-brief-fields="">
                  {section.items.map((field, fIdx) => (
                    <div key={`${field.key}-${fIdx}`} style={styles.fieldRow} data-brief-field={field.key}>
                      <dt style={styles.fieldKey}>{field.key}</dt>
                      <dd style={styles.fieldValue}><DetailMarkdown text={field.value} variant="compact" t={t} /></dd>
                    </div>
                  ))}
                </dl>
              ) : (
                <DetailMarkdown key={`md-${idx}`} text={section.text} variant="compact" t={t} />
              )
            ))}
          </div>
        </div>
      )}
    </div>
  )
})
