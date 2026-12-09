/**
 * Shared visual primitives for the right sidebar (D47): re-exports official
 * `@deepseek-ai/dsh-client-ui-primitives` controls and adds only what the
 * shell does not ship — the four-state 3px left status rail (D30 baseline),
 * the unified 10px card surface (`border-l2` + `--dsw-alias-card-fill`),
 * section heading, reference-stable {@link useMarkdownLabels}, plain-text
 * Markdown preview stripping via {@link extractMarkdownPlainText}, and the
 * hover's short owner id ({@link shortOwner}).
 * @module dsh-acp-resume/client/panel-chrome
 */

import { useEffect, useLayoutEffect, useMemo, useState, type CSSProperties, type HTMLAttributes, type ReactNode, type RefCallback } from 'react'
import {
  extractMarkdownPlainText,
  type MarkdownLabels,
  type MarkdownPlainTextMode,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { PanelTranslate } from './locales.ts'
import { formatPanelDuration } from './panel-time.ts'

export {
  Button,
  CodeBlock,
  CommandText,
  DEFAULT_DIFF_MAX_LINES,
  DEFAULT_TERMINAL_MAX_LINES,
  DiffBlock,
  DisclosureRow,
  FileTypeIcon,
  IconApiOutlineRegular,
  IconArchiveOutlineRegular,
  IconBrowseOutlineRegular,
  IconEditOutlineRegular,
  IconGlobeOutlineRegular,
  IconSearchOutlineRegular,
  IconSparkleRegular,
  IconThinkOutlineRegular,
  IconChevronDownOutlineRegular,
  IconChevronUpOutlineRegular,
  IconEllipsisOutlineRegular,
  IconRefreshOutlineRegular,
  IconSettingsOutlineRegular,
  IconSlidersTwoOutlineRegular,
  IconStopFillRegular,
  IconWarningOutlineRegular,
  ImageLightbox,
  Input,
  JsonTree,
  MarkdownText,
  Menu,
  Modal,
  PathLabel,
  Pill,
  StateDot,
  Switch,
  Tag,
  TerminalBlock,
  TextShimmer,
  UserMessageBubble,
  extractMarkdownPlainText,
  languageForPath,
  useClipboardCopy,
  type ButtonVariant,
  type CommandTextProps,
  type DiffBlockLabels,
  type DiffHunk,
  type DisclosureRowProps,
  type FileTypeIconProps,
  type ImageLightboxLabels,
  type JsonTreeLabels,
  type MarkdownLabels,
  type MarkdownPlainTextMode,
  type MenuEntry,
  type StateDotState,
  type TagTone,
  type TerminalBlockLabels,
  type UserMessageBubbleProps,
} from '@deepseek-ai/dsh-client-ui-primitives'

/** Shared card surface border token (`0.5px border-l2` aligns with DSH Deliverables/ChangedFiles on `bg-base`; D79). */
export const CARD_BORDER = '0.5px solid var(--dsw-alias-border-l2)'
/** Shared card fill token. */
export const CARD_SURFACE = 'var(--dsw-alias-card-fill)'
/** Shared card corner radius in pixels. */
export const CARD_RADIUS = 10

/** Shared DSH typography token ladder (D76 / D86 / D88): zero bare numeric font sizes across client views. */
/** Body text tier (DSH default 14px, tracks user font-size setting). */
export const FONT_SIZE_BODY = 'var(--dsh-content-font-size, 14px)'
/** Secondary information tier (DSH default 13px, tracks user font-size setting). */
export const FONT_SIZE_SECONDARY = 'var(--dsh-content-font-size-secondary, 13px)'
/** Intentional small chrome tier (DSH official 12px markdown-small token; DSH defines no tertiary content token). */
export const FONT_SIZE_SMALL = 'var(--dsw-font-markdown-small-font-size, 12px)'
/** Compact micro caption / badge / code tier (11px default, scales with secondary tier; matches turn-blocks diffStat). */
export const FONT_SIZE_MICRO = 'calc(var(--dsh-content-font-size-secondary, 13px) - 2px)'

/** Shared `DisclosureRow` title class giving two-tier contrast against `label-tertiary` collapsed summaries (D86 / D88). */
export const DISCLOSURE_TITLE_CLASS = 'acp-config-title'

export { META_DOT_COMPACT_STYLE, META_DOT_INLINE_STYLE, META_DOT_STYLE, MetaDot } from './meta-dot.tsx'

/** Shared DSH secondary-tier row typography (13px / 24px DisclosureRow axis; D76 / D86 / D88). */
export const SECONDARY_ROW_TEXT_STYLE: CSSProperties = {
  fontSize: FONT_SIZE_SECONDARY,
  lineHeight: 'calc(24px + var(--dsh-content-font-delta, 0px))',
}

/** Shared DSH secondary-tier compact inline typography (13px / 20px; aligns with MarkdownText compact; D88). */
export const SECONDARY_INLINE_TEXT_STYLE: CSSProperties = {
  fontSize: FONT_SIZE_SECONDARY,
  lineHeight: 'calc(20px + var(--dsh-content-font-delta-secondary, 0px))',
}

/** Shared flat borderless ghost text-link style for header/footer navigation links (D86 / D88). */
export const GHOST_LINK_STYLE: CSSProperties = {
  height: 24,
  padding: '0 6px',
  fontSize: FONT_SIZE_SMALL,
  lineHeight: '18px',
  fontWeight: 400,
  color: 'var(--dsw-alias-label-secondary)',
  border: 'none',
  boxShadow: 'none',
  background: 'transparent',
}

/** Props for {@link PanelCard}. */
export interface PanelCardProps extends HTMLAttributes<HTMLDivElement> {
  readonly children?: ReactNode
}

/**
 * Unified sidebar card shell: 10px radius, `0.5px solid var(--dsw-alias-border-l2)`
 * stroke, and `--dsw-alias-card-fill` fill (D79 / D84: status is shown by the leading
 * `StateDot` and tags, never a 3px colored left rail).
 */
export function PanelCard({ style, children, ...rest }: PanelCardProps): ReactNode {
  return (
    <div
      {...rest}
      data-panel-card=""
      style={{
        borderRadius: CARD_RADIUS,
        border: CARD_BORDER,
        background: CARD_SURFACE,
        ...style,
      }}
    >
      {children}
    </div>
  )
}

const sectionHeadingStyles = {
  row: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
  title: { margin: 0, fontSize: FONT_SIZE_SMALL, fontWeight: 600, color: 'var(--dsw-alias-label-secondary)' },
  aside: { fontSize: FONT_SIZE_MICRO, color: 'var(--dsw-alias-label-tertiary)', flex: 'none' },
} satisfies Record<string, CSSProperties>

/** Unified 12px/600 sidebar section heading with optional right-aligned summary/count. */
export function SectionHeading({ title, aside }: { readonly title: string; readonly aside?: ReactNode }): ReactNode {
  return (
    <div style={sectionHeadingStyles.row}>
      <h3 style={sectionHeadingStyles.title}>{title}</h3>
      {aside === undefined ? null : <span style={sectionHeadingStyles.aside}>{aside}</span>}
    </div>
  )
}

/**
 * Reference-stable {@link MarkdownLabels} memoized on resolved localized strings,
 * so `MarkdownText` keeps its streaming block cache even if the caller's `t`
 * closure changes identity across renders.
 * @param t - panel copy translator.
 */
export function useMarkdownLabels(t: PanelTranslate): MarkdownLabels {
  const copyLabel = t('copyText')
  const copiedLabel = t('copiedText')
  const codeLabel = t('mdCodeFallback')
  const wrapLabel = t('mdCodeWrap')
  const unwrapLabel = t('mdCodeUnwrap')
  const footnotes = t('mdFootnotes')
  return useMemo<MarkdownLabels>(() => ({
    code: {
      copyLabel,
      copiedLabel,
      toolbarLabels: { codeLabel, wrapLabel, unwrapLabel },
    },
    footnotes,
  }), [copyLabel, copiedLabel, codeLabel, wrapLabel, unwrapLabel, footnotes])
}

/** Options for {@link cleanPreview} and {@link cleanPreviewResult}. */
export interface CleanPreviewOptions {
  /** Extraction boundary passed to `extractMarkdownPlainText`; defaults to `'all'`. */
  readonly mode?: MarkdownPlainTextMode
  /** Maximum visible non-empty lines; omitted keeps all extracted lines. */
  readonly maxLines?: number
  /** Maximum code points in the returned preview; defaults to 200. */
  readonly maxChars?: number
}

/** Default preview character limit (in Unicode code points). */
export const DEFAULT_PREVIEW_CHARS = 200

/** Bounded LRU cache for {@link cleanPreviewResult} so repeated card/row renders skip re-parsing Markdown (D77). */
const CLEAN_PREVIEW_CACHE_MAX = 512
const CLEAN_PREVIEW_MAX_INPUT = 8192
const cleanPreviewCache = new Map<string, { readonly text: string; readonly clipped: boolean }>()

/** Clear the {@link cleanPreviewResult} cache (tests only). */
export function clearCleanPreviewCache(): void {
  cleanPreviewCache.clear()
}

/**
 * Strip Markdown syntax via official {@link extractMarkdownPlainText}, normalize
 * table tabs and blank lines, and clamp to `maxLines` / `maxChars` code points.
 * Results are memoized in a bounded LRU cache keyed by `(mode, maxLines, maxChars, markdown)`.
 * @param markdown - raw Markdown or plain text.
 * @param options - extraction boundary and truncation limits.
 * @returns normalized plain-text preview and whether truncation occurred.
 */
export function cleanPreviewResult(markdown: string, options: CleanPreviewOptions = {}): { readonly text: string; readonly clipped: boolean } {
  if (markdown.trim() === '') return { text: '', clipped: false }
  const mode = options.mode ?? 'all'
  const maxChars = options.maxChars ?? DEFAULT_PREVIEW_CHARS
  const cacheable = markdown.length <= CLEAN_PREVIEW_MAX_INPUT
  const cacheKey = cacheable ? `${mode}\0${options.maxLines ?? ''}\0${maxChars}\0${markdown}` : ''
  if (cacheable) {
    const hit = cleanPreviewCache.get(cacheKey)
    if (hit !== undefined) {
      cleanPreviewCache.delete(cacheKey)
      cleanPreviewCache.set(cacheKey, hit)
      return hit
    }
  }
  const extracted = extractMarkdownPlainText(markdown, { mode })
  const lines = extracted
    .split('\n')
    .map(line => line.replace(/[ \t]+/g, ' ').trim())
    .filter(line => line !== '')
  let result: { readonly text: string; readonly clipped: boolean }
  if (lines.length === 0) {
    result = { text: '', clipped: false }
  } else {
    let clipped = false
    const limitedLines = options.maxLines !== undefined && lines.length > options.maxLines
      ? (clipped = true, lines.slice(0, options.maxLines))
      : lines
    const joined = limitedLines.join('\n')
    const chars = Array.from(joined)
    if (maxChars > 0 && chars.length > maxChars) {
      const cut = chars.slice(0, maxChars).join('').trimEnd()
      result = { text: `${cut}…`, clipped: true }
    } else {
      result = { text: clipped ? `${joined}…` : joined, clipped }
    }
  }
  if (cacheable) {
    if (cleanPreviewCache.size >= CLEAN_PREVIEW_CACHE_MAX) {
      const oldest = cleanPreviewCache.keys().next().value
      if (oldest !== undefined) cleanPreviewCache.delete(oldest)
    }
    cleanPreviewCache.set(cacheKey, result)
  }
  return result
}

/**
 * Plain-text preview string stripped of Markdown syntax and truncated safely by code point.
 * @param markdown - raw Markdown or plain text.
 * @param options - extraction boundary and truncation limits.
 */
export function cleanPreview(markdown: string, options: CleanPreviewOptions = {}): string {
  return cleanPreviewResult(markdown, options).text
}

/** Prefix the DSH host puts on every session id (`session-<uuid>`, or `session-<n>` from an in-memory store). */
const OWNER_PREFIX = 'session-'

/**
 * The opening DSH session's short id for hover text (D20 2026-12-02): the
 * first 8 characters after the `session-` prefix, so `session-4b73dbf3-…`
 * reads `4b73dbf3`. Every host id carries that prefix, so cutting before it
 * would show `session-` for every owner. An id without the prefix is cut as is.
 * @param owner - `PanelChat.ownerSessionId`; absent on chats recorded before owners were kept.
 * @returns the short id, or `undefined` when there is no owner to show.
 */
export function shortOwner(owner: string | undefined): string | undefined {
  if (owner === undefined || owner === '') return undefined
  const rest = owner.startsWith(OWNER_PREFIX) && owner.length > OWNER_PREFIX.length ? owner.slice(OWNER_PREFIX.length) : owner
  return rest.slice(0, 8)
}

/** Scoped class name for compact `MarkdownText variant="body"` rendering inside narrow sidebars. */
export const MARKDOWN_COMPACT_CLASS = 'acp-detail-md'

/** Scoped class name for neutral task-brief prompt rendering (strips heavy grey inline-code pills; 1.2.2). */
export const PROMPT_BRIEF_CLASS = 'acp-prompt-brief'

/** Marker attribute on the single document-head `<style>` managed by {@link MarkdownCompactStyle} (D77). */
export const COMPACT_STYLE_ATTR = 'data-acp-compact-style'

const MARKDOWN_COMPACT_CSS = `
.${MARKDOWN_COMPACT_CLASS} > :first-child { margin-top: 0; }
.${MARKDOWN_COMPACT_CLASS} > :last-child { margin-bottom: 0; }
.${MARKDOWN_COMPACT_CLASS} .md-code-block > :has(> [data-code-block-banner]) { position: static; z-index: auto; }
.${PROMPT_BRIEF_CLASS} { font-size: var(--dsh-content-font-size-secondary, 13px); line-height: calc(20px + var(--dsh-content-font-delta-secondary, 0px)); color: var(--dsw-alias-label-primary); white-space: normal; }
.${PROMPT_BRIEF_CLASS} .${MARKDOWN_COMPACT_CLASS} > * { color: var(--dsw-alias-label-primary); }
.${PROMPT_BRIEF_CLASS} .${MARKDOWN_COMPACT_CLASS} p, .${PROMPT_BRIEF_CLASS} .${MARKDOWN_COMPACT_CLASS} ul, .${PROMPT_BRIEF_CLASS} .${MARKDOWN_COMPACT_CLASS} ol { margin: 0.55em 0; }
.${PROMPT_BRIEF_CLASS} .${MARKDOWN_COMPACT_CLASS} h1, .${PROMPT_BRIEF_CLASS} .${MARKDOWN_COMPACT_CLASS} h2, .${PROMPT_BRIEF_CLASS} .${MARKDOWN_COMPACT_CLASS} h3 { font-size: var(--dsh-content-font-size-secondary, 13px); font-weight: 600; margin: 0.75em 0 0.35em; }
.${PROMPT_BRIEF_CLASS} .${MARKDOWN_COMPACT_CLASS} :not(pre) > code, .${PROMPT_BRIEF_CLASS} :not(pre) > code { display: inline !important; background: transparent !important; background-color: transparent !important; border: none !important; padding: 0 !important; border-radius: 0 !important; box-decoration-break: clone; font-family: var(--ds-font-family-code, var(--dsw-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace)); font-size: 0.94em !important; color: var(--dsw-alias-label-secondary); }
.acp-tool-row:hover .acp-diff-added, .acp-tool-row[data-open] .acp-diff-added { color: var(--dsw-alias-state-success-primary); }
.acp-tool-row:hover .acp-diff-removed, .acp-tool-row[data-open] .acp-diff-removed { color: var(--dsw-alias-state-error-primary); }
.acp-io-section::-webkit-scrollbar-thumb { border: 2px solid transparent; background-clip: padding-box; border-radius: var(--dsw-radius-sm, 6px); }
.acp-io-section::-webkit-scrollbar-track { margin: 6px 0; }
.acp-terminal-body { --dsl-terminal-font: var(--dsw-font-markdown-code-block-small, 400 12px/18px var(--ds-font-family-code, var(--dsw-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace))); --dsl-terminal-line-height: 18px; --dsl-terminal-output-max-height: 224px; --dsl-terminal-gutter: 14px; --dsl-terminal-command-whitespace: pre-wrap; --dsl-terminal-line-whitespace: pre-wrap; margin: 0; border: 0.5px solid var(--dsw-alias-border-l1); }
.acp-config-title { color: var(--dsw-alias-label-secondary); font-weight: 500; }
[data-detail-offscreen] svg[data-state="ongoing"] > g, [data-detail-offscreen] svg[data-state="ongoing"] > g > circle, [data-detail-offscreen] [data-shimmer] > [inert] > span, [data-detail-offscreen] [data-shimmer] > [inert] > span > span { animation-play-state: paused !important; }
[data-dot-still] svg[data-state="ongoing"] > g, [data-dot-still] svg[data-state="ongoing"] > g > circle { animation: none !important; }
`

let compactStyleUsers = 0
let compactStyleNode: HTMLStyleElement | undefined

/**
 * Reference-counted singleton `<style>` injector in `document.head` (D77):
 * multiple mounted sidebar/detail/monitor views share one stylesheet instead of
 * duplicating `<style>` blocks on every tab. Carries `.acp-detail-md`,
 * `.acp-prompt-brief`, targeted `[data-detail-offscreen]` pause rules (no `*`
 * universal matcher), and `[data-dot-still]` `animation: none` rules (D56).
 */
export function MarkdownCompactStyle(): ReactNode {
  useLayoutEffect(() => {
    if (typeof document === 'undefined') return
    compactStyleUsers += 1
    if (compactStyleNode === undefined || !compactStyleNode.isConnected) {
      const style = document.createElement('style')
      style.setAttribute(COMPACT_STYLE_ATTR, '')
      style.textContent = MARKDOWN_COMPACT_CSS
      document.head.appendChild(style)
      compactStyleNode = style
    }
    return () => {
      compactStyleUsers = Math.max(0, compactStyleUsers - 1)
      if (compactStyleUsers === 0) {
        compactStyleNode?.remove()
        compactStyleNode = undefined
      }
    }
  }, [])
  return null
}

/**
 * Whether an element intersects its clipping scrollports (D55). No root is
 * passed, so every scrolling ancestor (the panel body included) clips it and
 * one hook serves every list. Starts `true` and stays `true` where
 * `IntersectionObserver` is missing (jsdom). Callers mark the element
 * `data-detail-offscreen` when this or tab visibility is false.
 * @returns a callback ref for the observed element, and the latest intersection state.
 */
export function useInView<T extends Element>(): readonly [RefCallback<T>, boolean] {
  const [node, setNode] = useState<T | null>(null)
  const [inView, setInView] = useState(true)
  useEffect(() => {
    if (node === null || typeof IntersectionObserver === 'undefined') return
    const observer = new IntersectionObserver((entries) => {
      const latest = entries.at(-1)
      if (latest) setInView(latest.isIntersecting)
    })
    observer.observe(node)
    return () => { observer.disconnect() }
  }, [node])
  return [setNode, inView]
}

const liveElapsedStyle: CSSProperties = {
  flex: 'none',
  fontSize: FONT_SIZE_SMALL,
  color: 'var(--dsw-alias-label-tertiary)',
  fontVariantNumeric: 'tabular-nums',
}

/**
 * A running turn's elapsed time, ticking once a second while mounted. Mounted
 * only for an in-flight turn or workflow, so no clock runs while idle (D21).
 */
export function LiveElapsed({ startedAt, now, t, label = 'runningFor' }: {
  readonly startedAt: number
  readonly now: number
  readonly t: PanelTranslate
  /** Copy key taking `{duration}`; `runningFor` (`已运行 …`) by default. */
  readonly label?: 'runningFor' | 'inFlightFor'
}): ReactNode {
  const [drift, setDrift] = useState(0)
  useEffect(() => {
    const base = Date.now()
    setDrift(0)
    const timer = setInterval(() => { setDrift(Date.now() - base) }, 1000)
    return () => { clearInterval(timer) }
  }, [now, startedAt])
  return <span style={liveElapsedStyle} data-elapsed>{t(label, { duration: formatPanelDuration(t, now + drift - startedAt) })}</span>
}
