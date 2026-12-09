/**
 * One turn's structured blocks as an editor-style timeline (D58 Step 2): no
 * chat bubbles, one compact row per step in event order. Text renders as
 * Markdown; a thought is a disclosure row matching DSH `ReasoningRow` (1.3.4):
 * live tail thoughts start collapsed to one line (`Thinking… · <latest completed
 * paragraph first line>` with right fade and active-gated shimmer); clicking
 * opens a borderless viewport-bounded live scroll window with top/bottom static
 * fade masks that follows new text to the bottom until the reader scrolls up
 * (resuming on return to bottom, `overscroll-behavior-y: auto`, no sticky);
 * once another block arrives or the turn settles, it collapses to one line +
 * duration, and opening a non-tail/settled/history thought renders uncapped in
 * the single-scroll document flow (1.0.1);
 * a tool call is a one-line disclosure (kind icon, title, status, duration)
 * whose body shows `rawInput`, its `content`, and `rawOutput` only when
 * `content` is empty (Zed's rule). Content items use the official
 * primitives (D58 Step 3): a diff is a `DiffBlock`, inline terminal output a
 * `TerminalBlock`, a live image a thumbnail that opens `ImageLightbox`, a text
 * resource a `CodeBlock` (a `text/x-diff` one in the official diff mode, rows
 * verbatim — no parser of ours), a resource link a `PathLabel`; consecutive
 * diffs of one file share a `DiffBlock`, which draws `⋯` between hunks. A
 * settled view never claims a tool is still running: an unfinished call reads
 * 「未结束」 and its terminal is not in the running state. What cannot be shown
 * gets a placeholder — logged images were never saved, so a `*-ref` only
 * states its size and loads nothing. Folded bodies are not mounted at all —
 * they are absent from the DOM, not hidden — so a long history costs one row
 * per step. Pure props; no timers, no polling; the only motion is the
 * official header shimmer on the live tail, gated by `active`.
 * Live frames cross the Gateway as JSON, so every frame's blocks arrive as new
 * objects even where nothing changed (D62). `TurnBlocks` first hands each
 * block that equals the previous frame's block of the same key back as that
 * previous object, then the block views are `memo`ed with the default shallow
 * comparison: a frame that changes one block re-renders one block view.
 * @module dsh-acp-resume/client/turn-blocks
 */

import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { DetailMarkdown } from './detail-markdown.tsx'
import {
  Button,
  CodeBlock,
  DEFAULT_DIFF_MAX_LINES,
  DEFAULT_TERMINAL_MAX_LINES,
  DiffBlock,
  DisclosureRow,
  FONT_SIZE_MICRO,
  FONT_SIZE_SECONDARY,
  FONT_SIZE_SMALL,
  FileTypeIcon,
  IconApiOutlineRegular,
  IconBrowseOutlineRegular,
  IconEditOutlineRegular,
  IconGlobeOutlineRegular,
  IconSearchOutlineRegular,
  IconSparkleRegular,
  IconThinkOutlineRegular,
  ImageLightbox,
  MetaDot,
  PathLabel,
  SECONDARY_INLINE_TEXT_STYLE,
  SECONDARY_ROW_TEXT_STYLE,
  Tag,
  TerminalBlock,
  cleanPreview,
  languageForPath,
  useMarkdownLabels,
  type DiffBlockLabels,
  type DiffHunk,
  type ImageLightboxLabels,
  type TagTone,
  type TerminalBlockLabels,
} from './panel-chrome.tsx'
import { formatSettledDuration } from './panel-time.ts'
import { CompactionDivider } from './turn-status.tsx'
import type { PanelCopyKey, PanelTranslate } from './locales.ts'
import type { ToolBlock, ToolContent, ToolKindName, ToolStatus, TurnBlock, TurnContentBlock } from '../turn-events.ts'
import type { LoggedContentBlock } from '../turn-log.ts'

/** A content item as the viewer receives it: live (binary included) or logged (binary replaced by a reference). */
export type ViewContent = TurnContentBlock | LoggedContentBlock
/** A block as the viewer receives it. */
export type ViewBlock = TurnBlock<ViewContent>
type ViewTool = ToolBlock<ViewContent>

const styles = {
  root: { display: 'flex', flexDirection: 'column', gap: 4, minWidth: 0 },
  // Matches DSH ReasoningRow.module.css `.summary`: secondary tier 13px, single-line CSS ellipsis.
  summary: { flex: '1 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', ...SECONDARY_INLINE_TEXT_STYLE, color: 'var(--dsw-alias-label-tertiary)' },
  aside: { display: 'inline-flex', alignItems: 'center', gap: 6, marginLeft: 8, flex: 'none' },
  duration: { fontSize: FONT_SIZE_MICRO, color: 'var(--dsw-alias-label-tertiary)', fontVariantNumeric: 'tabular-nums' },
  // Matches DSH ReasoningRow.module.css `.thinkBody`: indent under title (16px icon + 6px gap), paired with `MarkdownText variant="compact"`.
  thoughtBody: { padding: '4px 0 4px calc(22px + var(--dsh-content-font-delta, 0px))', minWidth: 0 },
  // Live-tail thought expanded viewport (1.3.4, matching DSH ChatGroupSeat.module.css): borderless transparent cap, chains cleanly to outer scroll, zero sticky (D49).
  thoughtBodyLive: {
    padding: '4px 0 4px calc(22px + var(--dsh-content-font-delta, 0px))',
    minWidth: 0,
    maxHeight: 'min(360px, 45vh)',
    overflowY: 'auto',
    overscrollBehaviorY: 'auto',
  },
  // Secondary process-group expanded viewport (1.4.0, matching DSH ChatGroupSeat.module.css): borderless transparent cap, zero sticky (D49).
  processGroupBody: {
    padding: '4px 0 4px calc(16px + var(--dsh-content-font-delta, 0px))',
    minWidth: 0,
    maxHeight: 'min(400px, 50vh)',
    overflowY: 'auto',
    overscrollBehaviorY: 'auto',
  },
  processGroupContent: { display: 'flex', flexDirection: 'column', gap: 4, minWidth: 0 },
  // D84: matches DSH ToolRow.module.css body inset (no outer borderLeft rail).
  toolBody: { display: 'flex', flexDirection: 'column', gap: 6, margin: '4px 0 4px 4px', minWidth: 0 },
  // D84: matches DSH ToolRow.module.css `.ioCard` / `.ioSection` / `.ioLabel` / `.ioText`:
  // single 12px/18px code font across labels and values, stacked label over full-width body (so `{` starts on its own line), 150px scroll panes (zero sticky, D49).
  ioCard: {
    display: 'flex',
    flexDirection: 'column',
    border: '0.5px solid var(--dsw-alias-border-l1)',
    borderRadius: 'var(--dsw-radius-lg, 10px)',
    background: 'var(--dsw-alias-markdown-code-block, var(--dsw-alias-card-fill))',
    font: 'var(--dsw-font-markdown-code-block-small, 400 12px/18px var(--ds-font-family-code, var(--dsw-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace)))',
    overflow: 'hidden',
    minWidth: 0,
  },
  ioSection: {
    display: 'flex',
    flexDirection: 'column',
    gap: 4,
    padding: '10px 14px',
    maxHeight: 150,
    overflowY: 'auto',
    overscrollBehaviorY: 'auto',
    minWidth: 0,
  },
  ioLabel: {
    margin: 0,
    color: 'var(--dsw-alias-label-caption)',
    userSelect: 'none',
  },
  ioText: {
    minWidth: 0,
    whiteSpace: 'pre-wrap',
    wordBreak: 'break-word',
    color: 'var(--dsw-alias-label-secondary)',
  },
  ioTextError: {
    minWidth: 0,
    whiteSpace: 'pre-wrap',
    wordBreak: 'break-word',
    color: 'var(--dsw-alias-state-error-primary)',
  },
  ioDivider: { flex: 'none', height: 0.5, background: 'var(--dsw-alias-border-l2)' },
  summarySuffix: { flex: 'none', display: 'inline-flex', alignItems: 'center', gap: 6, marginLeft: 8, whiteSpace: 'nowrap', ...SECONDARY_ROW_TEXT_STYLE },
  exitBadge: { flex: 'none', padding: '0 5px', borderRadius: 4, fontSize: FONT_SIZE_MICRO, lineHeight: '18px', fontFamily: 'var(--ds-font-family-code, var(--dsw-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace))', color: 'var(--dsw-alias-state-error-primary)', background: 'var(--dsw-alias-interactive-bg-hover)' },
  diffStat: { flex: 'none', fontFamily: 'var(--ds-font-family-code, var(--dsw-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace))', fontSize: FONT_SIZE_MICRO, color: 'var(--dsw-alias-label-tertiary)', fontVariantNumeric: 'tabular-nums' },
  note: { margin: 0, fontSize: FONT_SIZE_MICRO, color: 'var(--dsw-alias-label-tertiary)' },
  placeholder: { margin: 0, fontSize: FONT_SIZE_SMALL, color: 'var(--dsw-alias-label-tertiary)', overflowWrap: 'anywhere' },
  thumb: { display: 'block', padding: 0, border: '1px solid var(--dsw-alias-border-l2)', borderRadius: 6, background: 'transparent', cursor: 'zoom-in', maxWidth: '100%', alignSelf: 'flex-start' },
  thumbImage: { display: 'block', maxHeight: 160, maxWidth: '100%', borderRadius: 6 },
  // Single vertical scrollport (D58 1.0.1): long unified-diff text resources fold head/tail instead of scrolling inside fixed boxes.
  diffResource: { display: 'flex', flexDirection: 'column', gap: 4, minWidth: 0 },
  foldToggle: { alignSelf: 'flex-start' },
  pathRow: { display: 'inline-flex', alignItems: 'center', gap: 5, minWidth: 0, maxWidth: '100%' },
  // Matches DSH ToolRow.module.css `.summary`: secondary tier 13px sans, single-line tail ellipsis, zero inline horizontal scrollbar (1.2.1/1.2.2).
  commandPreview: {
    minWidth: 0,
    flex: '1 1 auto',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    ...SECONDARY_ROW_TEXT_STYLE,
    color: 'var(--dsw-alias-label-tertiary)',
  },
  errorPreview: { color: 'var(--dsw-alias-state-error-primary)' },
  // D85: inline narrative steer marker (no 3px colored rail per D84; semantic surface tokens per D79).
  steerRow: {
    display: 'flex',
    alignItems: 'baseline',
    gap: 8,
    margin: '6px 0',
    padding: '6px 10px',
    borderRadius: 8,
    border: '0.5px solid var(--dsw-alias-border-l2)',
    background: 'var(--dsw-alias-card-fill)',
    ...SECONDARY_INLINE_TEXT_STYLE,
    minWidth: 0,
  },
  steerLabel: {
    flex: 'none',
    fontSize: FONT_SIZE_MICRO,
    fontWeight: 600,
    color: 'var(--dsw-alias-label-secondary)',
    whiteSpace: 'nowrap',
  },
  steerText: {
    flex: 1,
    minWidth: 0,
    margin: 0,
    color: 'var(--dsw-alias-label-primary)',
    whiteSpace: 'pre-wrap',
    overflowWrap: 'anywhere',
  },
} satisfies Record<string, CSSProperties>

/** Default head + tail line budget before folding long diff resources and raw text blocks (8 head + 8 tail, matching official blocks). */
export const DEFAULT_FOLD_MAX_LINES = 16

/**
 * Pure head/tail line-cap arithmetic matching `@deepseek-ai/dsh-client-ui-primitives` `head-tail-cap.ts`.
 * @param total - total line count.
 * @param maxLines - combined head + tail line cap when collapsed.
 * @param expanded - true disables capping.
 */
export function headTailCap(total: number, maxLines: number, expanded: boolean): {
  readonly hidden: number
  readonly capped: boolean
  readonly headLines: number
  readonly tailLines: number
} {
  const hidden = total - maxLines
  const headLines = Math.ceil(maxLines / 2)
  return { hidden, capped: hidden > 0 && !expanded, headLines, tailLines: maxLines - headLines }
}

function splitLines(text: string): string[] {
  const lines = text.split('\n')
  if (lines.length > 1 && lines.at(-1) === '') lines.pop()
  return lines
}

const STATUS: Readonly<Record<ToolStatus, { readonly key: PanelCopyKey; readonly tone: TagTone }>> = {
  pending: { key: 'turnToolPending', tone: 'neutral' },
  in_progress: { key: 'turnToolRunning', tone: 'info' },
  completed: { key: 'turnToolCompleted', tone: 'success' },
  failed: { key: 'turnToolFailed', tone: 'danger' },
}
/** A settled turn's call that never reported an end (cancelled or failed turn): render-only, the record keeps its status (D18). */
const UNFINISHED = { key: 'turnToolUnfinished', tone: 'neutral' } as const satisfies { readonly key: PanelCopyKey; readonly tone: TagTone }

const unfinished = (status: ToolStatus): boolean => status === 'pending' || status === 'in_progress'

/**
 * The turn-level notice for what the turn's bounds left out (D75), or
 * undefined when there is nothing to say: counts when the host reported them
 * (`blocksOmitted`; zeros mean only text was cut, which each block notes
 * itself), the generic line for a record or frame from before D75.
 */
export function omittedNotice(truncated: boolean, omitted: { readonly dropped: number; readonly elided: number } | undefined, t: PanelTranslate): string | undefined {
  if (omitted === undefined) return truncated ? t('turnBlocksTruncated') : undefined
  const { dropped, elided } = omitted
  if (dropped > 0 && elided > 0) return t('turnOmittedBoth', { dropped, elided })
  if (dropped > 0) return t('turnOmittedDropped', { dropped })
  if (elided > 0) return t('turnOmittedElided', { elided })
  return undefined
}

/**
 * Which part of a cut text block survived. The live timeline keeps the tail
 * (`true` / `'tail'`: earlier text omitted); the log keeps the final answer's
 * head (`'head'`: later text omitted). Read loosely so records from either
 * writer render.
 */
export function keptPart(truncated: unknown): 'head' | 'tail' | undefined {
  if (truncated === 'head') return 'head'
  if (truncated === true || truncated === 'tail') return 'tail'
  return undefined
}

/** The leading icon per tool kind (the official tool rows' glyphs, at their 14px size). */
function toolIcon(kind: ToolKindName | undefined): ReactNode {
  switch (kind) {
    case 'read': return <IconBrowseOutlineRegular size={14} />
    case 'search': return <IconSearchOutlineRegular size={14} />
    case 'edit':
    case 'delete':
    case 'move': return <IconEditOutlineRegular size={14} />
    case 'execute': return <IconApiOutlineRegular size={14} />
    case 'fetch': return <IconGlobeOutlineRegular size={14} />
    case 'think': return <IconThinkOutlineRegular size={14} />
    default: return <IconSparkleRegular size={14} />
  }
}

/** Localized labels for the official DiffBlock, TerminalBlock and ImageLightbox, stable per locale. */
function usePrimitiveLabels(t: PanelTranslate): { readonly diff: DiffBlockLabels; readonly terminal: TerminalBlockLabels; readonly lightbox: ImageLightboxLabels } {
  return useMemo(() => ({
    diff: {
      codeLabel: t('mdCodeFallback'), wrapLabel: t('mdCodeWrap'), unwrapLabel: t('mdCodeUnwrap'),
      copy: t('copyText'), copied: t('copiedText'), collapse: t('collapse'),
      collapseAria: t('turnDiffCollapseAria'),
      expandAria: (count: number) => t('turnDiffExpandAria', { count }),
      expand: (count: number) => t('turnDiffExpand', { count }),
    },
    terminal: {
      commandLine: (n: number) => t('turnTermCommandLine', { n }),
      signal: (signal: string) => t('turnTermSignal', { signal }),
      exitCode: (code: number) => t('turnTermExitCode', { code }),
      noExitCode: t('turnTermNoExitCode'),
      running: t('turnTermRunning'),
      failed: t('turnTermFailed'),
      done: t('turnTermDone'),
      copy: t('copyText'),
      copied: t('copiedText'),
      noOutput: t('turnTermNoOutput'),
      collapseAria: t('turnTermCollapseAria'),
      collapse: t('collapse'),
      expandAria: (n: number) => t('turnTermExpandAria', { n }),
      expand: (n: number) => t('turnTermExpand', { n }),
    },
    lightbox: { dialog: t('turnImageDialog'), close: t('turnImageClose') },
  }), [t])
}

/** `12 B`, `3 KB`, `1.4 MB`: a logged payload's decoded size. */
function byteSize(size: number): string {
  if (!Number.isFinite(size) || size < 1024) return `${Math.max(0, Math.round(size || 0))} B`
  if (size < 1024 * 1024) return `${Math.round(size / 1024)} KB`
  return `${(size / (1024 * 1024)).toFixed(1)} MB`
}

/** A `data:` URL for an inline image, only for an `image/*` type and a base64 payload; anything else is not shown. */
function imageSource(mimeType: string, data: string): string | undefined {
  if (!/^image\/[a-z0-9.+-]+$/i.test(mimeType) || !/^[A-Za-z0-9+/=\s]*$/.test(data)) return undefined
  return `data:${mimeType};base64,${data}`
}

/** A unified-diff text resource (`text/x-diff`, `text/x-patch`). */
const isDiffMime = (mimeType: string | undefined): boolean => mimeType !== undefined && /^text\/x-(?:diff|patch)$/i.test(mimeType)

/** The language of a text resource: `diff` for a unified diff, else its path suffix, else a JSON MIME type. */
function resourceLanguage(uri: string, mimeType: string | undefined): string | undefined {
  if (isDiffMime(mimeType)) return 'diff'
  const path = uri.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').replace(/[?#].*$/, '')
  return languageForPath(path) ?? (mimeType !== undefined && /json/i.test(mimeType) ? 'json' : undefined)
}

/** A live image: a 160px-high thumbnail that opens the official lightbox. */
function ImageThumb({ src, t }: { readonly src: string; readonly t: PanelTranslate }): ReactNode {
  const [open, setOpen] = useState(false)
  const close = useCallback(() => { setOpen(false) }, [])
  const { lightbox } = usePrimitiveLabels(t)
  return (
    <>
      <button type="button" style={styles.thumb} aria-label={t('turnImageOpen')} data-image-thumb="" onClick={() => { setOpen(true) }}>
        <img src={src} alt={t('turnImageAlt')} style={styles.thumbImage} />
      </button>
      {open && <ImageLightbox src={src} alt={t('turnImageAlt')} labels={lightbox} onClose={close} />}
    </>
  )
}

/**
 * Format a tool input/output payload as plain monospace text matching DSH
 * `tool-call-model.ts` `formatToolBody` (D84): pretty-print JSON objects/arrays
 * (or JSON-encoded strings) with 2-space indent, keeping non-JSON text verbatim.
 */
function formatIoValue(value: unknown): string {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
      try {
        return JSON.stringify(JSON.parse(trimmed), null, 2)
      } catch { /* fall through to verbatim string */ }
    }
    return value
  }
  if (typeof value === 'object' && value !== null) {
    try {
      return JSON.stringify(value, null, 2)
    } catch {
      return String(value)
    }
  }
  return String(value)
}

const SHELL_INPUT_KEYS = new Set([
  'command', 'cwd', 'workdir', 'working_directory', 'description', 'summary', 'timeout', 'timeoutMs', 'timeout_ms',
])
const SHELL_EXIT_ONLY_KEYS = new Set(['exitCode', 'exit_code', 'durationMs', 'duration_ms'])
const LEADING_OUTPUT_HEADING = /^(?:输出|Output)[：:][ \t]*(?:\r?\n|$)/

/** Strip redundant leading `输出:` / `Output:` heading emitted by backends like kiro-cli for clean display parity with colon-less `输入` / `输出` labels. */
function stripLeadingOutputHeading(text: string): string {
  return text.replace(LEADING_OUTPUT_HEADING, '')
}

/** Extra non-shell keys from an execute call's `rawInput`, or `undefined` when all fields are already shown in the terminal card/header. */
function extraExecuteInput(rawInput: unknown): unknown {
  if (rawInput === undefined) return undefined
  if (typeof rawInput !== 'object' || rawInput === null || Array.isArray(rawInput)) return rawInput
  const entries = Object.entries(rawInput).filter(([key]) => !SHELL_INPUT_KEYS.has(key))
  return entries.length > 0 ? Object.fromEntries(entries) : undefined
}

/** Output text for a unified execute `TerminalBlock`: prefers plain-text content items, else `stdout`/`stderr`/`output` or formatted `rawOutput`. */
function extractExecuteOutput(block: ViewTool, textParts: readonly string[], showRawOutput: boolean): string | undefined {
  if (textParts.some(part => part !== '')) return textParts.join('\n')
  if (!showRawOutput || block.rawOutput === undefined) return undefined
  const raw = block.rawOutput
  if (typeof raw === 'string') return raw
  if (typeof raw === 'object' && raw !== null && !Array.isArray(raw)) {
    const stdout = Reflect.get(raw, 'stdout')
    const stderr = Reflect.get(raw, 'stderr')
    if (typeof stdout === 'string' || typeof stderr === 'string') {
      const parts = [typeof stdout === 'string' ? stdout : '', typeof stderr === 'string' ? stderr : ''].filter(part => part !== '')
      return parts.length > 0 ? parts.join('\n') : undefined
    }
    const output = Reflect.get(raw, 'output')
    if (typeof output === 'string') return output
    const keys = Object.keys(raw)
    if (keys.length > 0 && keys.every(key => SHELL_EXIT_ONLY_KEYS.has(key))) return undefined
  }
  return formatIoValue(raw)
}

/** Unified-diff text resource rendered in official `CodeBlock lang="diff"` with head/tail folding (D58 1.0.1). */
function DiffResourceView({ text, markdown, t }: {
  readonly text: string
  readonly markdown: ReturnType<typeof useMarkdownLabels>
  readonly t: PanelTranslate
}): ReactNode {
  const [expanded, setExpanded] = useState(false)
  const lines = useMemo(() => splitLines(text), [text])
  const cap = headTailCap(lines.length, DEFAULT_FOLD_MAX_LINES, expanded)
  if (cap.capped) {
    return (
      <div style={styles.diffResource} data-diff-resource="" data-diff-folded="">
        <CodeBlock code={lines.slice(0, cap.headLines).join('\n')} lang="diff" copyLabel={markdown.code.copyLabel}
          copiedLabel={markdown.code.copiedLabel} toolbarLabels={markdown.code.toolbarLabels} />
        <Button variant="ghost" size="sm" style={styles.foldToggle} data-fold-toggle="" onClick={() => setExpanded(true)}>
          {t('turnLinesExpand', { count: cap.hidden })}
        </Button>
        <CodeBlock code={lines.slice(-cap.tailLines).join('\n')} lang="diff" copyLabel={markdown.code.copyLabel}
          copiedLabel={markdown.code.copiedLabel} toolbarLabels={markdown.code.toolbarLabels} />
      </div>
    )
  }
  return (
    <div style={styles.diffResource} data-diff-resource="">
      <CodeBlock code={text} lang="diff" copyLabel={markdown.code.copyLabel}
        copiedLabel={markdown.code.copiedLabel} toolbarLabels={markdown.code.toolbarLabels} />
      {cap.hidden > 0 && (
        <Button variant="ghost" size="sm" style={styles.foldToggle} data-fold-toggle="" onClick={() => setExpanded(false)}>
          {t('turnLinesCollapse')}
        </Button>
      )}
    </div>
  )
}

function Placeholder({ kind, children }: { readonly kind: string; readonly children: ReactNode }): ReactNode {
  return <p style={styles.placeholder} data-placeholder={kind}>{children}</p>
}

/** A content item through the official primitive for its type; a placeholder for what cannot be shown. */
const ContentItem = memo(function ContentItem({ block, t }: { readonly block: ViewContent; readonly t: PanelTranslate }): ReactNode {
  const markdown = useMarkdownLabels(t)
  switch (block.type) {
    case 'text': return <DetailMarkdown text={block.text} t={t} />
    case 'image': {
      const src = imageSource(block.mimeType, block.data)
      return src === undefined
        ? <Placeholder kind="image">{t('turnUnsupported', { type: block.mimeType })}</Placeholder>
        : <ImageThumb src={src} t={t} />
    }
    // Logged images were never written to disk: say so, load nothing.
    case 'image-ref': return <Placeholder kind="image-ref">{t('turnImageUnsaved', { size: byteSize(block.size) })}</Placeholder>
    case 'audio':
    case 'audio-ref': return <Placeholder kind={block.type}>{t('turnAudioUnsupported')}</Placeholder>
    case 'resource': {
      if (block.text === undefined) return <Placeholder kind="resource-blob">{t('turnBinaryResource', { uri: block.uri })}</Placeholder>
      const displayPath = block.uri.replace(/^file:\/\//, '')
      return (
        <div data-resource={block.uri}>
          <div style={styles.pathRow}>
            <FileTypeIcon path={displayPath} size={14} />
            <PathLabel path={displayPath} />
          </div>
          {/* A unified diff keeps every row as written (headers, binary notes, renames): the official diff mode colors rows, folded head/tail without a fixed-height scrollbox. */}
          {isDiffMime(block.mimeType)
            ? <DiffResourceView text={block.text} markdown={markdown} t={t} />
            : (
              <CodeBlock code={block.text} lang={resourceLanguage(block.uri, block.mimeType)} copyLabel={markdown.code.copyLabel}
                copiedLabel={markdown.code.copiedLabel} toolbarLabels={markdown.code.toolbarLabels} />
            )}
        </div>
      )
    }
    case 'resource-ref': return <Placeholder kind="resource-ref">{t('turnResourceUnsaved', { uri: block.uri, size: byteSize(block.size) })}</Placeholder>
    case 'resource_link': {
      const displayPath = block.uri.replace(/^file:\/\//, '')
      return (
        <div style={styles.pathRow} data-resource-link="">
          <FileTypeIcon path={displayPath} size={14} />
          <PathLabel path={displayPath} />
        </div>
      )
    }
    default: {
      // A record from a future writer: name the type, render nothing of it.
      const type = String((block as { type?: unknown }).type ?? '').slice(0, 32)
      return <Placeholder kind="unknown">{t('turnUnsupported', { type })}</Placeholder>
    }
  }
})

/** A string field of a tool's `rawInput` / `rawOutput` object, when present. */
function rawField(value: unknown, key: string): unknown {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? Reflect.get(value, key) : undefined
}

/** The command an execute call ran, from its `rawInput` (`command` as a string or an argv array). */
function commandOf(block: ViewTool): string {
  const command = rawField(block.rawInput, 'command')
  if (typeof command === 'string') return command
  if (Array.isArray(command) && command.every(part => typeof part === 'string')) return command.join(' ')
  return block.title ?? ''
}

/** The working directory and settled exit code a call reported (`rawInput.cwd`, `rawOutput.exitCode`), for the terminal prompt and status pill. */
function terminalFacts(block: ViewTool, inFlight: boolean): { cwd?: string; exitCode?: number } {
  const cwd = rawField(block.rawInput, 'cwd') ?? rawField(block.rawInput, 'workdir') ?? rawField(block.rawInput, 'working_directory')
  const exitCode = rawField(block.rawOutput, 'exitCode') ?? rawField(block.rawOutput, 'exit_code')
  return {
    ...(typeof cwd === 'string' && cwd !== '' ? { cwd } : {}),
    ...(!inFlight && typeof exitCode === 'number' && Number.isInteger(exitCode) ? { exitCode } : {}),
  }
}

/** Notes for a cut text block: which side was omitted. */
function OmittedNote({ part, t }: { readonly part: 'head' | 'tail' | undefined; readonly t: PanelTranslate }): ReactNode {
  if (part === 'tail') return <p style={styles.note} data-head-omitted="">{t('turnHeadOmitted')}</p>
  if (part === 'head') return <p style={styles.note} data-tail-omitted="">{t('turnTailOmitted')}</p>
  return null
}

/** One non-diff item of a tool call's output. */
function ToolContentItem({ item, block, cwd, inFlight, t }: {
  readonly item: Exclude<ToolContent<ViewContent>, { type: 'diff' }>
  readonly block: ViewTool
  readonly cwd?: string
  /** The call is still running in a live turn; a settled view never shows a running terminal. */
  readonly inFlight: boolean
  readonly t: PanelTranslate
}): ReactNode {
  const labels = usePrimitiveLabels(t)
  switch (item.type) {
    case 'content': return <ContentItem block={item.block} t={t} />
    case 'terminal': {
      // ACP names a client-hosted terminal by id; this viewer hosts none, so only inline output can be shown.
      if (item.output === undefined) return <Placeholder kind="terminal">{t('turnRemoteTerminal', { id: item.terminalId })}</Placeholder>
      const facts = terminalFacts(block, inFlight)
      const effectiveCwd = cwd ?? facts.cwd
      const displayOutput = shortenDisplayPath(stripLeadingOutputHeading(item.output), effectiveCwd)
      return (
        <TerminalBlock
          className="acp-terminal-body"
          command={shortenDisplayPath(commandOf(block), effectiveCwd)}
          output={displayOutput}
          copyText={item.output}
          running={inFlight}
          {...facts}
          runStateDot={false}
          maxLines={DEFAULT_TERMINAL_MAX_LINES}
          labels={labels.terminal}
        />
      )
    }
  }
}

/** A tool's content in render order: consecutive diffs of the same path become one group (one DiffBlock, `⋯` between hunks). */
type ContentGroup =
  | { readonly kind: 'diff'; readonly index: number; readonly hunks: DiffHunk[] }
  | { readonly kind: 'item'; readonly index: number; readonly item: Exclude<ToolContent<ViewContent>, { type: 'diff' }> }

function groupContent(items: readonly ToolContent<ViewContent>[]): ContentGroup[] {
  const groups: ContentGroup[] = []
  items.forEach((item, index) => {
    if (item.type !== 'diff') { groups.push({ kind: 'item', index, item }); return }
    const hunk: DiffHunk = { path: item.path, oldText: item.oldText, newText: item.newText }
    const last = groups.at(-1)
    if (last?.kind === 'diff' && last.hunks[0]?.path === item.path) last.hunks.push(hunk)
    else groups.push({ kind: 'diff', index, hunks: [hunk] })
  })
  return groups
}

/** Shared 2x2 dot separator matching DSH `ReasoningRow` and `ToolRow` (1.2.2). */
const ROW_SEP = <MetaDot data-row-sep="" />

const STREAMING_SUMMARY_STYLE: CSSProperties = {
  ...styles.summary,
  maskImage: 'linear-gradient(to right, black calc(100% - 48px), transparent)',
}

/**
 * Shorten absolute paths in folded tool rows the way DSH `ToolRow` does:
 * strip the active workspace `cwd` prefix to a relative path, then abbreviate
 * `/Users/<name>/` and `/home/<name>/` to `~/` (full text stays in `title`).
 */
export function shortenDisplayPath(text: string, cwd?: string): string {
  let out = text
  if (cwd !== undefined && cwd !== '') {
    const base = cwd.replace(/\/+$/, '')
    if (base !== '' && base !== '/') {
      const prefix = `${base}/`
      if (out.includes(prefix)) out = out.split(prefix).join('')
    }
  }
  return out.replace(/\/(?:Users|home)\/[^/\s"'`]+\//g, '~/')
}

function firstNonEmptyLine(text: string): string {
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (line !== '') return line
  }
  return ''
}

/** DSH `ReasoningRow.tsx` helper: advance streaming preview as each paragraph's first line completes. */
function latestCompletedParagraphFirstLine(text: string): string {
  let summary = ''
  let paragraphStart = 0
  const separator = /\r?\n(?:[\t ]*\r?\n)+/g
  while (true) {
    const nextParagraph = separator.exec(text)
    const paragraphEnd = nextParagraph === null ? text.length
      : nextParagraph.index + nextParagraph[0].indexOf('\n')
    const newline = text.indexOf('\n', paragraphStart)
    if (newline !== -1 && newline <= paragraphEnd) {
      const candidate = text.slice(paragraphStart, newline).trim()
      if (candidate !== '') summary = candidate
    }
    if (nextParagraph === null) return summary
    paragraphStart = nextParagraph.index + nextParagraph[0].length
  }
}

/** Collapsed thought summary: first line (or latest completed paragraph line while streaming), stripped of `**`, left to CSS ellipsis (no 80-char hard chop). */
function thoughtSummaryText(text: string, running: boolean): string {
  const picked = (running ? latestCompletedParagraphFirstLine(text) : '') || firstNonEmptyLine(text)
  if (picked === '') return ''
  return cleanPreview(picked.replaceAll('**', ''), { maxLines: 1, maxChars: 240 })
}

const TextView = memo(function TextView({ text, part, streaming, padTop, padBottom, t }: {
  readonly text: string
  readonly part: 'head' | 'tail' | undefined
  readonly streaming: boolean
  /** Match DSH ChatView.module.css: 12px breathing gap (4px flex gap + 8px margin) around prose beside process rows. */
  readonly padTop: boolean
  readonly padBottom: boolean
  readonly t: PanelTranslate
}): ReactNode {
  const style = padTop || padBottom
    ? { ...(padTop ? { marginTop: 8 } : {}), ...(padBottom ? { marginBottom: 8 } : {}) }
    : undefined
  return (
    <div data-block="text" style={style}>
      {part === 'tail' && <OmittedNote part={part} t={t} />}
      <DetailMarkdown text={text} streaming={streaming} t={t} />
      {part === 'head' && <OmittedNote part={part} t={t} />}
    </div>
  )
})

/** One element for every thought row: `DisclosureRow` compares its `icon` by reference. */
const THOUGHT_ICON = <IconThinkOutlineRegular size={14} />

/** Bottom-proximity tolerance (px) for pausing/resuming live thought auto-follow (1.3.4). */
const THOUGHT_FOLLOW_EPSILON = 16

/** Static edge-fade gradients for a scrolling live thought viewport (DSH `ChatGroupSeat.module.css`; zero animation, D55/D56). */
const FADE_TOP_MASK = 'linear-gradient(to bottom, transparent 0, #000 24px, #000 100%)'
const FADE_BOTTOM_MASK = 'linear-gradient(to bottom, #000 0, #000 calc(100% - 24px), transparent 100%)'
const FADE_BOTH_MASK = 'linear-gradient(to bottom, transparent 0, #000 24px, #000 calc(100% - 24px), transparent 100%)'

function liveViewportMask(canScrollUp: boolean, canScrollDown: boolean): string | undefined {
  if (canScrollUp && canScrollDown) return FADE_BOTH_MASK
  if (canScrollUp) return FADE_TOP_MASK
  if (canScrollDown) return FADE_BOTTOM_MASK
  return undefined
}

/**
 * A thought (1.3.4, matching DSH `ReasoningRow` + `ChatGroupSeat`):
 * - Always starts collapsed (never `autoOpen`), showing one inline streaming
 *   summary line (`latestCompletedParagraphFirstLine` with right fade +
 *   active-gated shimmer) while it is the live timeline tail.
 * - Clicking open while `liveTail` mounts a borderless, viewport-bounded scroll
 *   window that follows new text to the bottom until the reader scrolls up
 *   (resuming on return to bottom), with static top/bottom edge fades and
 *   `overscroll-behavior-y: auto` (no `sticky`, D49).
 * - When a subsequent block arrives or the turn settles (`liveTail`: true -> false),
 *   it collapses back to one row + settled duration (D59); opening any non-tail,
 *   settled, or history thought renders uncapped in the 1.0.1 single-scroll flow.
 */
const ThoughtView = memo(function ThoughtView({ text, part, liveTail, shimmer, duration, t }: {
  readonly text: string
  readonly part: 'head' | 'tail' | undefined
  /** True only while this thought is the live turn's trailing block. */
  readonly liveTail: boolean
  /** True only when `liveTail` AND the view is visible (`active`), gating header shimmer (D55/D56). */
  readonly shimmer: boolean
  /** Settled duration text; absent for records before D59 and for a thought still running. */
  readonly duration: string | undefined
  readonly t: PanelTranslate
}): ReactNode {
  const [open, setOpen] = useState(false)
  const [prevLiveTail, setPrevLiveTail] = useState(liveTail)
  if (prevLiveTail !== liveTail) {
    setPrevLiveTail(liveTail)
    if (prevLiveTail && !liveTail && open) setOpen(false)
  }

  const bodyRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const pausedRef = useRef(false)
  const [edges, setEdges] = useState<{ readonly canScrollUp: boolean; readonly canScrollDown: boolean }>({
    canScrollUp: false,
    canScrollDown: false,
  })

  const bounded = open && liveTail

  const toggle = useCallback(() => {
    setOpen(prev => {
      if (!prev && liveTail) pausedRef.current = false
      return !prev
    })
  }, [liveTail])

  const syncEdges = useCallback((el: HTMLDivElement) => {
    const canScrollUp = el.scrollTop > 1
    const canScrollDown = el.scrollHeight - el.scrollTop - el.clientHeight > 1
    setEdges(prev => (prev.canScrollUp === canScrollUp && prev.canScrollDown === canScrollDown
      ? prev
      : { canScrollUp, canScrollDown }))
  }, [])

  const followBottom = useCallback(() => {
    const el = bodyRef.current
    if (el === null) return
    if (!pausedRef.current) {
      const floor = Math.max(0, el.scrollHeight - el.clientHeight)
      el.scrollTop = floor
    }
    syncEdges(el)
  }, [syncEdges])

  useLayoutEffect(() => {
    if (!bounded) {
      pausedRef.current = false
      setEdges(prev => (!prev.canScrollUp && !prev.canScrollDown ? prev : { canScrollUp: false, canScrollDown: false }))
      return
    }
    followBottom()
  }, [bounded, text, followBottom])

  useLayoutEffect(() => {
    if (!bounded || typeof ResizeObserver === 'undefined') return
    const body = bodyRef.current
    if (body === null) return
    const observer = new ResizeObserver(() => { followBottom() })
    observer.observe(body)
    if (contentRef.current !== null) observer.observe(contentRef.current)
    return () => { observer.disconnect() }
  }, [bounded, followBottom])

  const onBodyScroll = useCallback(() => {
    if (!bounded) return
    const el = bodyRef.current
    if (el === null) return
    const distFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight
    pausedRef.current = distFromBottom > THOUGHT_FOLLOW_EPSILON
    syncEdges(el)
  }, [bounded, syncEdges])

  const summary = useMemo(() => open ? '' : thoughtSummaryText(text, liveTail), [open, text, liveTail])
  const folded = useMemo(() => summary === '' && duration === undefined ? undefined : (
    <>
      {summary === '' ? null : (
        <>
          {ROW_SEP}
          <span style={liveTail ? STREAMING_SUMMARY_STYLE : styles.summary} data-thought-summary="" title={summary}>{summary}</span>
        </>
      )}
      {duration === undefined ? null : <span style={styles.aside}><span style={styles.duration} data-thought-duration="">{duration}</span></span>}
    </>
  ), [summary, liveTail, duration])

  const bodyStyle = useMemo<CSSProperties>(() => {
    if (!bounded) return styles.thoughtBody
    const mask = liveViewportMask(edges.canScrollUp, edges.canScrollDown)
    return mask === undefined ? styles.thoughtBodyLive : { ...styles.thoughtBodyLive, maskImage: mask }
  }, [bounded, edges.canScrollUp, edges.canScrollDown])

  return (
    <div data-block="thought" data-open={open || undefined}>
      <DisclosureRow
        icon={THOUGHT_ICON}
        title={t(liveTail ? 'turnThinking' : 'turnThought')}
        open={open}
        expandable
        expandOnRowClick
        running={shimmer}
        onToggle={toggle}
        collapsedContent={folded}
      />
      {open && (
        <div
          ref={bodyRef}
          style={bodyStyle}
          data-thought-body=""
          data-thought-live-viewport={bounded ? '' : undefined}
          data-scroll-up={bounded && edges.canScrollUp ? '' : undefined}
          data-scroll-down={bounded && edges.canScrollDown ? '' : undefined}
          onScroll={bounded ? onBodyScroll : undefined}
        >
          <div ref={contentRef}>
            {part === 'tail' && <OmittedNote part={part} t={t} />}
            <DetailMarkdown text={text} streaming={liveTail} variant="compact" t={t} />
            {part === 'head' && <OmittedNote part={part} t={t} />}
          </div>
        </div>
      )}
    </div>
  )
})

/** A thought's settled duration (D59); `undefined` unless both `startedAt` and `endedAt` are recorded. */
function thoughtDuration(block: Extract<ViewBlock, { kind: 'thought' }>, t: PanelTranslate): string | undefined {
  const { startedAt, endedAt } = block
  if (startedAt === undefined || endedAt === undefined || !Number.isFinite(startedAt) || !Number.isFinite(endedAt)) return undefined
  return formatSettledDuration(t, endedAt - startedAt)
}

/** Count added and removed lines across one diff hunk by trimming shared head/tail lines. */
function countHunkLines(oldText: string | null, newText: string): { readonly added: number; readonly removed: number } {
  const oldLines = oldText === null || oldText === '' ? [] : splitLines(oldText)
  const newLines = newText === '' ? [] : splitLines(newText)
  let head = 0
  while (head < oldLines.length && head < newLines.length && oldLines[head] === newLines[head]) head += 1
  let tail = 0
  while (
    tail < oldLines.length - head
    && tail < newLines.length - head
    && oldLines[oldLines.length - 1 - tail] === newLines[newLines.length - 1 - tail]
  ) tail += 1
  return {
    added: newLines.length - head - tail,
    removed: oldLines.length - head - tail,
  }
}

/** Aggregate `+added / -removed` line totals across a tool call's diff content items (1.4.0). */
export function toolDiffStats(block: ViewTool): { readonly added: number; readonly removed: number } | undefined {
  if (block.content === undefined || block.content.length === 0) return undefined
  let added = 0
  let removed = 0
  let found = false
  for (const item of block.content) {
    if (item.type !== 'diff') continue
    found = true
    const delta = countHunkLines(item.oldText, item.newText)
    added += delta.added
    removed += delta.removed
  }
  return found && (added > 0 || removed > 0) ? { added, removed } : undefined
}

/**
 * The expanded tool body aligned with DSH `ToolRow.tsx` (D84):
 * - Execute calls render ONE unified `<TerminalBlock className="acp-terminal-body">`
 *   (wrapping command + divider + output, zero bare `CommandText`, zero duplicate
 *   `rawInput` `ioCard`, zero 14px prose Markdown).
 * - Other calls flatten plain-text `content` items and `rawInput`/`rawOutput` into
 *   DSH's `.ioCard` (single 12px/18px code font, 2-col gutter grid, plain formatted
 *   JSON/text without `JsonTree`, error OUT above IN on failure), while rich content
 *   items (diffs, images, code resources, links, terminals) keep their official primitives.
 */
const ToolBody = memo(function ToolBody({ block, command, cwd, showRawOutput, inFlight, t }: {
  readonly block: ViewTool
  readonly command: string
  readonly cwd?: string
  readonly showRawOutput: boolean
  readonly inFlight: boolean
  readonly t: PanelTranslate
}): ReactNode {
  const primitives = usePrimitiveLabels(t)
  const { textParts, richGroups, hasExplicitTerminal } = useMemo(() => {
    const items = block.content ?? []
    const texts: string[] = []
    const rich: ToolContent<ViewContent>[] = []
    let explicitTerm = false
    for (const item of items) {
      if (item.type === 'terminal') {
        explicitTerm = true
        rich.push(item)
      } else if (item.type === 'content' && item.block.type === 'text') {
        texts.push(item.block.text)
      } else {
        rich.push(item)
      }
    }
    return { textParts: texts, richGroups: groupContent(rich), hasExplicitTerminal: explicitTerm }
  }, [block.content])
  const firstDiff = richGroups.find(group => group.kind === 'diff')
  const isFailed = block.status === 'failed'
  const isExecute = command !== ''
  const useUnifiedTerminal = isExecute && !hasExplicitTerminal
  const facts = useMemo(() => terminalFacts(block, inFlight), [block, inFlight])
  const effectiveCwd = cwd ?? facts.cwd
  const rawExecOutput = useMemo(
    () => (useUnifiedTerminal ? extractExecuteOutput(block, textParts, showRawOutput) : undefined),
    [useUnifiedTerminal, block, textParts, showRawOutput],
  )
  const displayExecOutput = useMemo(
    () => (rawExecOutput !== undefined ? shortenDisplayPath(stripLeadingOutputHeading(rawExecOutput), effectiveCwd) : undefined),
    [rawExecOutput, effectiveCwd],
  )
  const displayCommand = useMemo(
    () => (useUnifiedTerminal ? shortenDisplayPath(command, effectiveCwd) : command),
    [useUnifiedTerminal, command, effectiveCwd],
  )
  const ioInputValue = isExecute ? extraExecuteInput(block.rawInput) : block.rawInput
  const ioInputRaw = useMemo(
    () => (ioInputValue !== undefined ? formatIoValue(ioInputValue) : undefined),
    [ioInputValue],
  )
  const ioInputDisplay = useMemo(
    () => (ioInputRaw !== undefined ? shortenDisplayPath(ioInputRaw, effectiveCwd) : undefined),
    [ioInputRaw, effectiveCwd],
  )
  const ioOutputRaw = useMemo(() => {
    if (useUnifiedTerminal) return undefined
    if (textParts.some(part => part !== '')) return formatIoValue(textParts.join('\n'))
    if (showRawOutput && block.rawOutput !== undefined) return formatIoValue(block.rawOutput)
    return undefined
  }, [useUnifiedTerminal, textParts, showRawOutput, block.rawOutput])
  const ioOutputDisplay = useMemo(
    () => (ioOutputRaw !== undefined ? shortenDisplayPath(stripLeadingOutputHeading(ioOutputRaw), effectiveCwd) : undefined),
    [ioOutputRaw, effectiveCwd],
  )
  const hasIoCard = ioInputDisplay !== undefined || ioOutputDisplay !== undefined
  const inputSection = ioInputDisplay !== undefined ? (
    <section className="acp-io-section" style={styles.ioSection} data-tool-input="">
      <span style={styles.ioLabel}>{t('turnToolInput')}</span>
      <span style={styles.ioText} data-tool-io-text="" title={ioInputDisplay !== ioInputRaw ? ioInputRaw : undefined}>{ioInputDisplay}</span>
    </section>
  ) : null
  const outputSection = ioOutputDisplay !== undefined ? (
    <section className="acp-io-section" style={styles.ioSection} data-tool-output="" data-error={isFailed || undefined}>
      <span style={styles.ioLabel}>{t('turnToolOutput')}</span>
      <span style={isFailed ? styles.ioTextError : styles.ioText} data-tool-io-text="" title={ioOutputDisplay !== ioOutputRaw ? ioOutputRaw : undefined}>{ioOutputDisplay}</span>
    </section>
  ) : null
  return (
    <div style={styles.toolBody} data-tool-body="">
      {block.elided === true && <p style={styles.note} data-tool-elided="">{t('turnToolElided')}</p>}
      {keptPart(block.truncated) !== undefined && <p style={styles.note} data-tool-truncated="">{t('turnToolTruncated')}</p>}
      {useUnifiedTerminal && (
        <TerminalBlock
          className="acp-terminal-body"
          command={displayCommand}
          output={displayExecOutput}
          copyText={rawExecOutput}
          running={inFlight}
          background={block.elided === true && rawExecOutput === undefined}
          {...facts}
          runStateDot={false}
          maxLines={DEFAULT_TERMINAL_MAX_LINES}
          labels={primitives.terminal}
        />
      )}
      {hasIoCard && (
        <div style={styles.ioCard} data-tool-io-card="">
          {isFailed && outputSection !== null && inputSection !== null ? (
            <>
              {outputSection}
              <div style={styles.ioDivider} data-tool-io-divider="" aria-hidden="true" />
              {inputSection}
            </>
          ) : (
            <>
              {inputSection}
              {inputSection !== null && outputSection !== null && (
                <div style={styles.ioDivider} data-tool-io-divider="" aria-hidden="true" />
              )}
              {outputSection}
            </>
          )}
        </div>
      )}
      {richGroups.map(group => group.kind === 'diff'
        ? (
          <div key={group.index} data-tool-content="diff">
            {group.hunks[0]?.path !== undefined && (
              <div style={styles.pathRow} data-diff-path={group.hunks[0].path}>
                <FileTypeIcon path={group.hunks[0].path} size={14} />
                <PathLabel path={group.hunks[0].path} />
              </div>
            )}
            {/* One note per tool: a cut diff only shows the end of the file. */}
            {keptPart(block.truncated) !== undefined && group === firstDiff && <p style={styles.note} data-diff-truncated="">{t('turnDiffTruncated')}</p>}
            <DiffBlock diffs={group.hunks} labels={primitives.diff} maxLines={DEFAULT_DIFF_MAX_LINES} />
          </div>
        )
        : <div key={group.index} data-tool-content={group.item.type}><ToolContentItem item={group.item} block={block} cwd={effectiveCwd} inFlight={inFlight} t={t} /></div>)}
    </div>
  )
})

/**
 * A tool call: one folded line by default; the body mounts only while open.
 * Matches DSH `ToolRow` (1.2.2): 2x2 dot separator, secondary sans summary with
 * cwd/home path shortening, silent completed state (no green tag), error tint
 * on failures. Full command stays in `title` hover and expanded `TerminalBlock`.
 */
const ToolCard = memo(function ToolCard({ block, live, active, cwd, defaultOpen = false, onToggleOpen, t }: {
  readonly block: ViewTool
  readonly live: boolean
  readonly active: boolean
  readonly cwd?: string
  readonly defaultOpen?: boolean
  readonly onToggleOpen?: (toolCallId: string, open: boolean) => void
  readonly t: PanelTranslate
}): ReactNode {
  const [open, setOpen] = useState(defaultOpen)
  const toggle = useCallback(() => {
    setOpen(value => {
      const next = !value
      onToggleOpen?.(block.toolCallId, next)
      return next
    })
  }, [block.toolCallId, onToggleOpen])
  const hasContent = (block.content?.length ?? 0) > 0
  // Zed: the raw output is only a fallback for a call that reported no content.
  const showRawOutput = !hasContent && block.rawOutput !== undefined
  const command = block.toolKind === 'execute' ? commandOf(block) : ''
  const useCommandText = command !== ''
  const expandable = useCommandText || block.rawInput !== undefined || hasContent || showRawOutput || keptPart(block.truncated) !== undefined || block.elided === true
  const shown = open && expandable
  const inFlight = live && unfinished(block.status)
  const running = inFlight && active
  // A settled turn's call that never reported an end is not "running" any more; the record keeps its status.
  const status = !live && unfinished(block.status) ? UNFINISHED : STATUS[block.status] ?? STATUS.pending
  // DSH ToolRow rule: completed tool calls stay silent (zero green pills); only non-completed states tag.
  const showStatusTag = block.status !== 'completed'
  const isFailed = block.status === 'failed'
  const duration = block.endedAt !== undefined && Number.isFinite(block.startedAt) ? formatSettledDuration(t, block.endedAt - block.startedAt) : undefined
  const commandLine = useCommandText ? command.replace(/[\r\n]+/g, ' ').trim() : ''
  const commandDisplay = useCommandText ? shortenDisplayPath(commandLine, cwd) : ''
  const rawTitle = useCommandText
    ? (block.title !== undefined && block.title !== command && !block.title.includes(command) ? block.title : t('turnCommandLabel'))
    : (block.title ?? block.name ?? block.toolCallId.slice(0, 8))
  const rowTitle = shortenDisplayPath(rawTitle, cwd)
  // `DisclosureRow` compares its props shallowly: hand it the same nodes while their inputs are unchanged.
  const icon = useMemo(() => toolIcon(block.toolKind), [block.toolKind])
  const statusKey = status.key
  const statusTone = status.tone
  const exitCode = terminalFacts(block, inFlight).exitCode
  const showExitBadge = exitCode !== undefined && exitCode !== 0
  const diffStat = useMemo(() => (!isFailed && !inFlight ? toolDiffStats(block) : undefined), [block, isFailed, inFlight])
  const hasSuffix = showExitBadge || diffStat !== undefined
  const previewStyle = isFailed ? { ...styles.commandPreview, ...styles.errorPreview } : styles.commandPreview
  const collapsedContent = useMemo(() => (
    !useCommandText && !hasSuffix && !showStatusTag && duration === undefined ? undefined : (
      <>
        {useCommandText && (
          <>
            {ROW_SEP}
            <span style={previewStyle} title={command} data-command-preview="">{commandDisplay}</span>
          </>
        )}
        {hasSuffix && (
          <span style={styles.summarySuffix} data-tool-suffix="">
            {showExitBadge && (
              <span style={styles.exitBadge} data-tool-exit-code={String(exitCode)}>
                {t('turnTermExitCode', { code: exitCode })}
              </span>
            )}
            {diffStat !== undefined && (
              <span className="acp-diff-stat" style={styles.diffStat} data-tool-diff-stat="">
                <span className="acp-diff-added">{`+${diffStat.added}`}</span>{' '}
                <span className="acp-diff-removed">{`-${diffStat.removed}`}</span>
              </span>
            )}
          </span>
        )}
        {(showStatusTag || duration !== undefined) && (
          <span style={styles.aside}>
            {showStatusTag && <Tag tone={statusTone}>{t(statusKey)}</Tag>}
            {duration === undefined ? null : <span style={styles.duration} data-tool-duration="">{duration}</span>}
          </span>
        )}
      </>
    )
  ), [useCommandText, command, commandDisplay, isFailed, hasSuffix, showExitBadge, exitCode, diffStat, showStatusTag, statusKey, statusTone, duration, t])
  return (
    <div className="acp-tool-row" data-block="tool" data-tool-id={block.toolCallId} data-tool-status={block.status} data-open={shown || undefined}>
      <DisclosureRow
        icon={icon}
        title={rowTitle}
        open={shown}
        expandable={expandable}
        expandOnRowClick
        keepContentWhenOpen
        running={running}
        onToggle={toggle}
        collapsedContent={collapsedContent}
      />
      {shown && <ToolBody block={block} command={command} cwd={cwd} showRawOutput={showRawOutput} inFlight={inFlight} t={t} />}
    </div>
  )
})

/** Structural equality of two JSON-shaped values: what a frame that crossed the Gateway can hold. */
function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
    return a.every((item, index) => sameJson(item, b[index]))
  }
  const keys = Object.keys(a)
  if (keys.length !== Object.keys(b).length) return false
  return keys.every(key => Object.hasOwn(b, key) && sameJson(Reflect.get(a, key), Reflect.get(b, key)))
}

/** The block's identity across frames: a tool or compaction by id, text, thought, content and steer by their running ordinal (as the React keys). */
function blockKeys(blocks: readonly ViewBlock[]): string[] {
  const ordinals = { text: 0, thought: 0, content: 0, steer: 0 }
  return blocks.map(block => {
    switch (block.kind) {
      case 'tool': return `tool:${block.toolCallId}`
      case 'compaction': return `compaction:${block.compactionId}`
      default: return `${block.kind}:${ordinals[block.kind]++}`
    }
  })
}

/**
 * D62: give back last frame's object for every block whose content did not
 * change, so the memoized views below skip it. One structural comparison per
 * block per frame replaces a re-render of every block per frame. Writing the
 * ref during render is safe here: a discarded render only leaves equal-content
 * objects behind.
 */
function useStableBlocks(blocks: readonly ViewBlock[]): readonly ViewBlock[] {
  const previous = useRef<ReadonlyMap<string, ViewBlock>>(new Map())
  return useMemo(() => {
    const keys = blockKeys(blocks)
    const next = new Map<string, ViewBlock>()
    const stable = blocks.map((block, index) => {
      const key = keys[index]!
      const prior = previous.current.get(key)
      const kept = prior !== undefined && sameJson(prior, block) ? prior : block
      next.set(key, kept)
      return kept
    })
    previous.current = next
    return stable
  }, [blocks])
}

const Compaction = memo(CompactionDivider)

/** Process activity bucket matching DSH `process-activity.ts` / `ChatGroupSeat` (1.4.0). */
export type ProcessActivityKind = 'read' | 'search' | 'edit' | 'commands' | 'web' | 'tools'
export type ProcessHeaderActivity = ProcessActivityKind | 'thinking'

/** Minimum dwell time (ms) for live process-group titles to prevent flicker (DSH `ChatGroupSeat.tsx:28`; pure logic, zero animation). */
export const PROCESS_TITLE_MINIMUM_MS = 150

/** DSH `process-activity.ts` priority field list for extracting a 1-line live tool detail. */
const LIVE_DETAIL_KEYS = [
  'title', 'description', 'objective', 'task', 'task_name', 'name',
  'question', 'prompt', 'message', 'command', 'cmd', 'queries', 'query',
  'pattern', 'url', 'uri', 'file_path', 'path', 'target', 'action', 'status',
] as const

const MAX_LIVE_DETAIL_CHARS = 160

/** Classify one tool block into its DSH-aligned process activity bucket. */
export function classifyToolActivity(block: ViewTool): ProcessActivityKind {
  const name = (block.name ?? '').toLowerCase()
  if (name.endsWith('_inspect') || name === 'grep' || name === 'glob' || block.toolKind === 'search') return 'search'
  if (name === 'read' || name === 'read_image' || block.toolKind === 'read') return 'read'
  if (name === 'write' || name === 'edit' || name === 'apply_patch' || block.toolKind === 'edit' || block.toolKind === 'delete' || block.toolKind === 'move') return 'edit'
  if (name === 'bash' || name === 'pwsh' || name === 'exec_command' || name.startsWith('terminal_') || block.toolKind === 'execute') return 'commands'
  if (name === 'web_search' || name === 'web_fetch' || block.toolKind === 'fetch') return 'web'
  return 'tools'
}

function clipLiveDetail(raw: string): string {
  const collapsed = raw.replace(/\s+/g, ' ').trim()
  if (collapsed === '') return ''
  const chars = Array.from(collapsed)
  return chars.length <= MAX_LIVE_DETAIL_CHARS ? collapsed : `${chars.slice(0, MAX_LIVE_DETAIL_CHARS - 1).join('').trimEnd()}…`
}

function liveToolDetail(block: ViewTool, cwd?: string): string {
  if (block.toolKind === 'execute') {
    const cmd = commandOf(block)
    if (cmd !== '') return clipLiveDetail(shortenDisplayPath(cmd, cwd))
  }
  for (const key of LIVE_DETAIL_KEYS) {
    const val = rawField(block.rawInput, key)
    if (typeof val === 'string' && val.trim() !== '') return clipLiveDetail(shortenDisplayPath(val, cwd))
    if (Array.isArray(val) && val.length > 0 && val.every(item => typeof item === 'string')) {
      const joined = val.map(s => s.trim()).filter(Boolean).join(', ')
      if (joined !== '') return clipLiveDetail(shortenDisplayPath(joined, cwd))
    }
  }
  const fallback = block.title ?? block.name ?? ''
  return fallback === '' ? '' : clipLiveDetail(shortenDisplayPath(fallback, cwd))
}

function latestLiveThoughtDetail(blocks: readonly ProcessMemberBlock[]): string {
  for (let i = blocks.length - 1; i >= 0; i -= 1) {
    const item = blocks[i]!
    if (item.kind !== 'thought') continue
    const summary = thoughtSummaryText(item.text, true)
    if (summary !== '') return clipLiveDetail(summary)
  }
  return ''
}

const RUNNING_ACTIVITY_KEYS: Readonly<Record<ProcessHeaderActivity, PanelCopyKey>> = {
  thinking: 'turnGroupRunningThinking',
  read: 'turnGroupRunningRead',
  search: 'turnGroupRunningSearch',
  edit: 'turnGroupRunningEdit',
  commands: 'turnGroupRunningCommands',
  web: 'turnGroupRunningWeb',
  tools: 'turnGroupRunningTools',
}

const DONE_ACTIVITY_KEYS: Readonly<Record<ProcessHeaderActivity, PanelCopyKey>> = {
  thinking: 'turnGroupDoneThinking',
  read: 'turnGroupDoneRead',
  search: 'turnGroupDoneSearch',
  edit: 'turnGroupDoneEdit',
  commands: 'turnGroupDoneCommands',
  web: 'turnGroupDoneWeb',
  tools: 'turnGroupDoneTools',
}

/** Reference-stable module-level icons for each process activity (D62). */
const PROCESS_ACTIVITY_ICONS: Readonly<Record<ProcessHeaderActivity, ReactNode>> = {
  thinking: <IconThinkOutlineRegular size={14} />,
  read: <IconBrowseOutlineRegular size={14} />,
  search: <IconSearchOutlineRegular size={14} />,
  edit: <IconEditOutlineRegular size={14} />,
  commands: <IconApiOutlineRegular size={14} />,
  web: <IconGlobeOutlineRegular size={14} />,
  tools: <IconSparkleRegular size={14} />,
}

/** A process block eligible to join a secondary process group (`thought` or `tool`). */
export type ProcessMemberBlock = Extract<ViewBlock, { kind: 'thought' | 'tool' }>

/** A block paired with its stable timeline identity and original index. */
export interface KeyedProcessMember {
  readonly key: string
  readonly block: ProcessMemberBlock
  readonly index: number
}

/** Segmented timeline entry: single block rendered directly, or ≥2 contiguous process steps in one group (1.4.0). */
export type TimelineSegment =
  | { readonly kind: 'single'; readonly key: string; readonly block: ViewBlock; readonly index: number }
  | { readonly kind: 'group'; readonly key: string; readonly members: readonly KeyedProcessMember[]; readonly closed: boolean }

function isProcessBlock(block: ViewBlock): block is ProcessMemberBlock {
  return block.kind === 'thought' || block.kind === 'tool'
}

/**
 * Segment timeline blocks by narrative boundaries (`text`, `compaction`, `content`) rather than tool category.
 * Contiguous thought/tool runs of length >= 2 become one secondary process group; single steps stay ungrouped (1.4.0).
 */
export function segmentTurnBlocks(blocks: readonly ViewBlock[], live: boolean): readonly TimelineSegment[] {
  const keys = blockKeys(blocks)
  const segments: TimelineSegment[] = []
  let run: KeyedProcessMember[] = []

  const flush = (closed: boolean): void => {
    if (run.length === 0) return
    if (run.length === 1) {
      const only = run[0]!
      segments.push({ kind: 'single', key: only.key, block: only.block, index: only.index })
    } else {
      segments.push({ kind: 'group', key: `group:${run[0]!.key}`, members: run, closed })
    }
    run = []
  }

  for (let i = 0; i < blocks.length; i += 1) {
    const block = blocks[i]!
    if (isProcessBlock(block)) {
      run.push({ key: keys[i]!, block, index: i })
    } else {
      // Narrative boundary (stage reply text, compaction, standalone content) closes the preceding process group.
      flush(true)
      segments.push({ kind: 'single', key: keys[i]!, block, index: i })
    }
  }
  flush(!live)
  return segments
}

export interface ProcessGroupTitle {
  readonly activity: ProcessHeaderActivity
  readonly title: string
  /** Optional live activity detail rendered beside the title after a shared 2x2 dot (D88). */
  readonly detail?: string
}

/**
 * Derive a DSH `ChatGroupSeat`-aligned title for a process group:
 * - In-flight (`!closed`): most recently started unfinished tool's activity + 1-line detail, else live thinking paragraph.
 * - Closed (`closed`): top 3 tool categories ranked by count descending (tie-broken by first appearance), with NO counts;
 *   failed calls still count toward recorded activity.
 */
export function summarizeProcessGroup(
  blocks: readonly ProcessMemberBlock[],
  closed: boolean,
  cwd: string | undefined,
  t: PanelTranslate,
): ProcessGroupTitle {
  if (!closed) {
    let activeTool: ViewTool | undefined
    let activeTime = -Infinity
    for (const block of blocks) {
      if (block.kind !== 'tool' || !unfinished(block.status)) continue
      const started = Number.isFinite(block.startedAt) ? block.startedAt : 0
      if (started >= activeTime) {
        activeTime = started
        activeTool = block
      }
    }
    if (activeTool !== undefined) {
      const activity = classifyToolActivity(activeTool)
      const verb = t(RUNNING_ACTIVITY_KEYS[activity])
      const detail = liveToolDetail(activeTool, cwd)
      return detail === '' ? { activity, title: verb } : { activity, title: verb, detail }
    }
    const detail = latestLiveThoughtDetail(blocks)
    const verb = t(RUNNING_ACTIVITY_KEYS.thinking)
    return detail === '' ? { activity: 'thinking', title: verb } : { activity: 'thinking', title: verb, detail }
  }

  const counts = new Map<ProcessActivityKind, number>()
  const firstOrder: ProcessActivityKind[] = []
  for (const block of blocks) {
    if (block.kind !== 'tool') continue
    const kind = classifyToolActivity(block)
    if (!counts.has(kind)) firstOrder.push(kind)
    counts.set(kind, (counts.get(kind) ?? 0) + 1)
  }
  if (firstOrder.length === 0) {
    return { activity: 'thinking', title: t(DONE_ACTIVITY_KEYS.thinking) }
  }
  const ranked = [...firstOrder].sort((a, b) => (counts.get(b) ?? 0) - (counts.get(a) ?? 0))
  const topActivity = ranked[0]!
  const labels = ranked.slice(0, 3).map(kind => t(DONE_ACTIVITY_KEYS[kind]))
  if (labels.length === 1) return { activity: topActivity, title: labels[0]! }
  const lowerContinue = (label: string): string => label.charAt(0).toLowerCase() + label.slice(1)
  if (labels.length === 2) {
    const shared = labels[0]!.startsWith('已') && labels[1]!.startsWith('已')
    const second = shared ? labels[1]!.slice(1) : lowerContinue(labels[1]!)
    return { activity: topActivity, title: t('turnGroupJoinTwo', { first: labels[0]!, second }) }
  }
  const joined = [labels[0]!, ...labels.slice(1).map(lowerContinue)].join(t('turnGroupComma'))
  return {
    activity: topActivity,
    title: ranked.length > 3 ? t('turnGroupMore', { title: joined }) : joined,
  }
}

/**
 * Dwell live process-group titles for at least `PROCESS_TITLE_MINIMUM_MS` (150ms) to avoid flicker while streaming.
 * Closed summaries apply immediately without waiting (matches DSH `ChatGroupSeat.tsx:60-83`).
 */
function useStableLiveGroupTitle(desired: ProcessGroupTitle, active: boolean): ProcessGroupTitle {
  const [displayed, setDisplayed] = useState(desired)
  const displayedRef = useRef(displayed)
  const desiredRef = useRef(desired)
  const displayedAtRef = useRef(Date.now())

  useEffect(() => {
    desiredRef.current = desired
    if (!active) {
      displayedRef.current = desired
      setDisplayed(desired)
      return
    }
    if (displayedRef.current.activity === desired.activity && displayedRef.current.title === desired.title && displayedRef.current.detail === desired.detail) return
    const remaining = PROCESS_TITLE_MINIMUM_MS - (Date.now() - displayedAtRef.current)
    const commit = (): void => {
      const next = desiredRef.current
      displayedRef.current = next
      displayedAtRef.current = Date.now()
      setDisplayed(next)
    }
    if (remaining <= 0) {
      commit()
      return
    }
    const timer = setTimeout(commit, remaining)
    return () => { clearTimeout(timer) }
  }, [active, desired.activity, desired.title, desired.detail])

  return active ? displayed : desired
}

/**
 * DSH `ChatGroupSeat`-aligned secondary process group (1.4.0):
 * - Collapses >= 2 contiguous thought/tool steps into one live/aggregated header row.
 * - Expands into a borderless bounded viewport (`min(400px, 50vh)`, static top/bottom fades,
 *   independent bottom-follow while in-flight, opens at top when closed, `overscroll-behavior-y: auto`, zero sticky D49).
 */
const ProcessGroupRow = memo(function ProcessGroupRow({
  members, closed, live, active, hasTail, cwd, initialOpenTools, onToolToggle, t,
}: {
  readonly members: readonly KeyedProcessMember[]
  readonly closed: boolean
  readonly live: boolean
  readonly active: boolean
  /** True only when no blocks follow this group in the timeline (D77: keeps closed groups memoized as later blocks arrive). */
  readonly hasTail: boolean
  readonly cwd?: string
  readonly initialOpenTools?: ReadonlySet<string>
  readonly onToolToggle?: (toolCallId: string, open: boolean) => void
  readonly t: PanelTranslate
}): ReactNode {
  const hasInspectedTool = initialOpenTools !== undefined && initialOpenTools.size > 0
    && members.some(m => m.block.kind === 'tool' && initialOpenTools.has(m.block.toolCallId))
  const [open, setOpen] = useState(hasInspectedTool)
  const bodyRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  // In-flight group opens pinned to bottom and follows growth; closed group opens at top with no follow.
  const pausedRef = useRef(closed)
  const [edges, setEdges] = useState<{ readonly canScrollUp: boolean; readonly canScrollDown: boolean }>({
    canScrollUp: false,
    canScrollDown: false,
  })

  const memberBlocks = useMemo(() => members.map(m => m.block), [members])
  const desired = useMemo(() => summarizeProcessGroup(memberBlocks, closed, cwd, t), [memberBlocks, closed, cwd, t])
  const shown = useStableLiveGroupTitle(desired, !closed)

  const toggle = useCallback(() => {
    setOpen(prev => {
      if (!prev) pausedRef.current = closed
      return !prev
    })
  }, [closed])

  const syncEdges = useCallback((el: HTMLDivElement) => {
    const canScrollUp = el.scrollTop > 1
    const canScrollDown = el.scrollHeight - el.scrollTop - el.clientHeight > 1
    setEdges(prev => (prev.canScrollUp === canScrollUp && prev.canScrollDown === canScrollDown
      ? prev
      : { canScrollUp, canScrollDown }))
  }, [])

  const followBottom = useCallback(() => {
    const el = bodyRef.current
    if (el === null) return
    if (!closed && !pausedRef.current) {
      el.scrollTop = Math.max(0, el.scrollHeight - el.clientHeight)
    }
    syncEdges(el)
  }, [closed, syncEdges])

  useLayoutEffect(() => {
    if (!open) {
      setEdges(prev => (!prev.canScrollUp && !prev.canScrollDown ? prev : { canScrollUp: false, canScrollDown: false }))
      return
    }
    followBottom()
  }, [open, members, followBottom])

  useLayoutEffect(() => {
    if (!open || typeof ResizeObserver === 'undefined') return
    const body = bodyRef.current
    if (body === null) return
    const observer = new ResizeObserver(() => { followBottom() })
    observer.observe(body)
    if (contentRef.current !== null) observer.observe(contentRef.current)
    return () => { observer.disconnect() }
  }, [open, followBottom])

  const onBodyScroll = useCallback(() => {
    const el = bodyRef.current
    if (el === null) return
    if (!closed) {
      const distFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight
      pausedRef.current = distFromBottom > THOUGHT_FOLLOW_EPSILON
    }
    syncEdges(el)
  }, [closed, syncEdges])

  const bodyStyle = useMemo<CSSProperties>(() => {
    const mask = liveViewportMask(edges.canScrollUp, edges.canScrollDown)
    return mask === undefined ? styles.processGroupBody : { ...styles.processGroupBody, maskImage: mask }
  }, [edges.canScrollUp, edges.canScrollDown])

  const icon = PROCESS_ACTIVITY_ICONS[shown.activity]
  return (
    <div
      data-process-group=""
      data-process-group-closed={closed ? '' : undefined}
      data-process-activity={shown.activity}
      data-open={open || undefined}
    >
      <DisclosureRow
        icon={icon}
        title={shown.title}
        collapsedContent={shown.detail === undefined ? undefined : <>{' '}{ROW_SEP}<span style={styles.summary} data-process-group-detail="">{shown.detail}</span></>}
        keepContentWhenOpen
        open={open}
        expandable
        expandOnRowClick
        running={!closed && active}
        onToggle={toggle}
      />
      {open && (
        <div
          ref={bodyRef}
          style={bodyStyle}
          data-process-group-body=""
          data-scroll-up={edges.canScrollUp ? '' : undefined}
          data-scroll-down={edges.canScrollDown ? '' : undefined}
          onScroll={onBodyScroll}
        >
          <div ref={contentRef} style={styles.processGroupContent}>
            {members.map(({ key, block }, memberIndex) => {
              const tail = hasTail && memberIndex === members.length - 1
              return block.kind === 'thought' ? (
                <ThoughtView
                  key={key}
                  text={block.text}
                  part={keptPart(block.truncated)}
                  liveTail={live && tail}
                  shimmer={live && active && tail}
                  duration={thoughtDuration(block, t)}
                  t={t}
                />
              ) : (
                <ToolCard
                  key={key}
                  block={block}
                  live={live}
                  active={active}
                  cwd={cwd}
                  defaultOpen={initialOpenTools?.has(block.toolCallId) === true}
                  onToggleOpen={onToolToggle}
                  t={t}
                />
              )
            })}
          </div>
        </div>
      )}
    </div>
  )
})

/**
 * Stabilize group member arrays by reference (D62) so an unchanged process group
 * skips re-rendering when a sibling group or trailing text changes.
 */
function useStableSegments(blocks: readonly ViewBlock[], live: boolean): readonly TimelineSegment[] {
  const prevMembersRef = useRef<ReadonlyMap<string, readonly KeyedProcessMember[]>>(new Map())
  return useMemo(() => {
    const raw = segmentTurnBlocks(blocks, live)
    const nextMap = new Map<string, readonly KeyedProcessMember[]>()
    const stabilized = raw.map((seg): TimelineSegment => {
      if (seg.kind !== 'group') return seg
      const prev = prevMembersRef.current.get(seg.key)
      const same = prev !== undefined
        && prev.length === seg.members.length
        && prev.every((m, idx) => m.key === seg.members[idx]!.key && m.block === seg.members[idx]!.block && m.index === seg.members[idx]!.index)
      const members = same ? prev : seg.members
      nextMap.set(seg.key, members)
      return same ? { ...seg, members } : seg
    })
    prevMembersRef.current = nextMap
    return stabilized
  }, [blocks, live])
}

/** Mid-turn user steering narrative marker (D85 / D18 2026-12-08); stays outside process groups. */
const SteerRow = memo(function SteerRow({ text, part, t }: {
  readonly text: string
  readonly part?: 'head' | 'tail'
  readonly t: PanelTranslate
}): ReactNode {
  return (
    <div style={styles.steerRow} data-block="steer">
      <span style={styles.steerLabel}>{t('turnBlockSteerLabel')}</span>
      <p style={styles.steerText}>{text}</p>
      {part !== undefined && <OmittedNote part={part} t={t} />}
    </div>
  )
})

/**
 * Render a turn's blocks in order, automatically grouping >= 2 contiguous
 * thought/tool steps into a DSH `ChatGroupSeat`-aligned secondary process group
 * while keeping single steps ungrouped and stage-reply text visible outside groups (1.4.0).
 */
export const TurnBlocks = memo(function TurnBlocks({ blocks: incoming, live = false, active = live, cwd, initialOpenTools, onToolToggle, t }: {
  readonly blocks: readonly ViewBlock[]
  readonly live?: boolean
  readonly active?: boolean
  /** Active workspace directory used to relativize displayed paths in folded tool rows (1.2.2). */
  readonly cwd?: string
  /** Tool call ids expanded by the user during live streaming that stay expanded after handoff (1.3.1). */
  readonly initialOpenTools?: ReadonlySet<string>
  /** Notifies parent when a user manually expands/collapses a tool card (1.3.1). */
  readonly onToolToggle?: (toolCallId: string, open: boolean) => void
  readonly t: PanelTranslate
}): ReactNode {
  const blocks = useStableBlocks(incoming)
  const segments = useStableSegments(blocks, live)
  return (
    <div style={styles.root} data-turn-blocks="">
      {segments.map((segment, segmentIndex) => {
        if (segment.kind === 'group') {
          return (
            <ProcessGroupRow
              key={segment.key}
              members={segment.members}
              closed={segment.closed}
              live={live}
              active={active}
              hasTail={segmentIndex === segments.length - 1}
              cwd={cwd}
              initialOpenTools={initialOpenTools}
              onToolToggle={onToolToggle}
              t={t}
            />
          )
        }
        const { key, block, index } = segment
        const tail = index === blocks.length - 1
        const prev = index > 0 ? blocks[index - 1] : undefined
        const next = index < blocks.length - 1 ? blocks[index + 1] : undefined
        switch (block.kind) {
          case 'text':
            return (
              <TextView
                key={key}
                text={block.text}
                part={keptPart(block.truncated)}
                streaming={live && tail}
                padTop={prev !== undefined && prev.kind !== 'text'}
                padBottom={next !== undefined && next.kind !== 'text'}
                t={t}
              />
            )
          case 'thought':
            return (
              <ThoughtView key={key} text={block.text} part={keptPart(block.truncated)}
                liveTail={live && tail} shimmer={live && active && tail} duration={thoughtDuration(block, t)} t={t} />
            )
          case 'content':
            return <div key={key} data-block="content" data-source={block.source}><ContentItem block={block.block} t={t} /></div>
          case 'tool':
            return (
              <ToolCard
                key={key}
                block={block}
                live={live}
                active={active}
                cwd={cwd}
                defaultOpen={initialOpenTools?.has(block.toolCallId) === true}
                onToggleOpen={onToolToggle}
                t={t}
              />
            )
          case 'compaction':
            return <Compaction key={key} summary={block.summary} status={block.status} error={block.error} t={t} />
          case 'steer':
            return <SteerRow key={key} text={block.text} part={keptPart(block.truncated)} t={t} />
        }
      })}
    </div>
  )
})
