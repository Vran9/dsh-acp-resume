/** ACP resource detail tab: fixed header, isolated scrollport, live-to-log handoff and grouped Markdown history (D18/D30/D46/D47/D49).
 * A turn that carries structured blocks (D58) renders them as an editor-style timeline — live from the frame's `blocks`, settled
 * from the full log entry, fetched when its row opens — and falls back to plain text for older hosts and records.
 * @module dsh-acp-resume/client/ChatDetail
 */
import { Fragment, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type ReactNode, type RefObject } from 'react'
import { IconChevronDownOutlineRegular, IconChevronUpOutlineRegular, Button, Menu, Modal, Tag, type MenuEntry, type TagTone } from '@deepseek-ai/dsh-client-ui-primitives'
import { DetailMarkdown } from './detail-markdown.tsx'
import { DisclosureRow, FONT_SIZE_MICRO, FONT_SIZE_SECONDARY, FONT_SIZE_SMALL, IconSparkleRegular, IconStopFillRegular, IconThinkOutlineRegular, META_DOT_COMPACT_STYLE, META_DOT_INLINE_STYLE, MetaDot, SECONDARY_INLINE_TEXT_STYLE, SECONDARY_ROW_TEXT_STYLE, TextShimmer, Pill, MarkdownCompactStyle, cleanPreview, shortOwner, useClipboardCopy } from './panel-chrome.tsx'
import { PromptBrief } from './prompt-brief.tsx'
import { formatDayHeader, formatTimeRange, formatTurnTime, formatTurnTimeTitle } from './panel-time.ts'
import type { FollowTurn } from './live-source.ts'
import type { FailureKind } from '../failure-class.ts'
import type { LiveFrame } from '../live-buffer.ts'
import { panelActionError, panelChatActionError } from './chats-source.ts'
import { PanelFeatureGate } from './PanelFeatureGate.tsx'
import { parseChatAddress } from './chat-address.ts'
import { ChatStateDot, chatDotState, LiveElapsed, shortChatId } from './ChatsPanel.tsx'
import { ChatSettings } from './ChatSettings.tsx'
import { TurnBlocks, keptPart, omittedNotice, type ViewBlock } from './turn-blocks.tsx'
import { PlanPanel, UsageBar, planVisible, usageVisible } from './turn-status.tsx'
import type { ChatDetailInjected, ChatSettingsActions, DetailSource, EventItem, FullEntry, PanelChat, RunningItem, TabInfoHook, TurnItem } from './face.ts'
import type { PanelCopyKey, PanelTranslate } from './locales.ts'

/** The detail body's props: the injected face plus the framework's tab-info hook and the locale seat. */
export type ChatDetailProps = ChatDetailInjected & {
  readonly useTabInfo: TabInfoHook
  readonly t: PanelTranslate
}

const styles = {
  // D79: match DSH main chat & right-sidebar dockkit surface (`bg-base`) in both light and dark themes.
  root: { display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0, overflow: 'hidden', boxSizing: 'border-box', background: 'var(--dsw-alias-bg-base)' },

  // Fixed header above the scrollport: avoids sticky + padding top bleed and scroll-layer compositing conflicts (D49).
  headerBar: { flex: 'none', padding: '16px 16px 8px', background: 'var(--dsw-alias-bg-base)' },
  header: { display: 'flex', alignItems: 'center', gap: 8 },
  headerActions: { display: 'flex', alignItems: 'center', gap: 4, flex: 'none' },
  stopArmed: { color: 'var(--dsw-alias-state-error-primary)', borderColor: 'var(--dsw-alias-state-error-primary)' },
  identity: { flex: 1, minWidth: 0, display: 'flex', alignItems: 'center', gap: 8 },
  heading: { minWidth: 0, margin: 0, fontSize: 'calc(var(--dsh-content-font-size, 14px) + 2px)', fontWeight: 600, color: 'var(--dsw-alias-label-primary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  headingInstance: { fontWeight: 400, color: 'var(--dsw-alias-label-secondary)' },
  // D76: meta row shares the secondary 13px tier and 2x2 dot separator with ChatSettings and process rows.
  meta: {
    display: 'flex',
    alignItems: 'center',
    flexWrap: 'wrap',
    rowGap: 2,
    margin: '2px 0 0',
    ...SECONDARY_INLINE_TEXT_STYLE,
    color: 'var(--dsw-alias-label-tertiary)',
  },
  metaItem: {
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  liveHead: {
    display: 'flex',
    alignItems: 'center',
    gap: 6,
    minWidth: 0,
    ...SECONDARY_INLINE_TEXT_STYLE,
    color: 'var(--dsw-alias-label-secondary)',
  },
  liveWaitingRow: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 6,
    minWidth: 0,
    height: 'calc(24px + var(--dsh-content-font-delta, 0px))',
    ...SECONDARY_ROW_TEXT_STYLE,
    color: 'var(--dsw-alias-label-tertiary)',
  },
  liveStatusNote: {
    margin: 0,
    ...SECONDARY_INLINE_TEXT_STYLE,
    color: 'var(--dsw-alias-label-tertiary)',
  },

  // Dedicated isolated scrollport below the header: single vertical scrollport for the whole tab (D49 / D58 1.0.1).
  bodyWrap: { flex: 1, minHeight: 0, position: 'relative', display: 'flex', flexDirection: 'column' },
  scrollBody: { flex: 1, minHeight: 0, overflowY: 'auto', isolation: 'isolate', display: 'flex', flexDirection: 'column', gap: 12, padding: '4px 16px 16px', boxSizing: 'border-box' },
  bottomPill: { position: 'absolute', right: 16, bottom: 12, zIndex: 1 },
  liveSection: { contain: 'layout paint' },
  liveSectionFocused: { contain: 'layout paint', flex: '1 0 auto', display: 'flex', flexDirection: 'column' },
  focalSection: { flex: '1 0 auto', display: 'flex', flexDirection: 'column' },
  livePlan: { marginBottom: 6 },

  error: { margin: 0, fontSize: FONT_SIZE_SMALL, color: 'var(--dsw-alias-state-error-primary)' },
  notice: { margin: 0, fontSize: FONT_SIZE_SECONDARY, color: 'var(--dsw-alias-label-secondary)' },
  empty: { margin: 0, fontSize: FONT_SIZE_SECONDARY, color: 'var(--dsw-alias-label-tertiary)' },
  subheading: { margin: 0, fontSize: FONT_SIZE_SECONDARY, fontWeight: 600, color: 'var(--dsw-alias-label-primary)' },
  sectionCount: { fontSize: FONT_SIZE_SMALL, fontWeight: 400, color: 'var(--dsw-alias-label-tertiary)' },

  list: { display: 'flex', flexDirection: 'column', gap: 0, margin: 0, padding: 0, listStyle: 'none' },
  // D79 / D84: de-boxed focal & running flows directly on `bg-base` (matching DSH `ui-subagent` ChatView), zero 3px left status rail.
  focalBody: { display: 'flex', flexDirection: 'column', gap: 10, flex: '1 0 auto', padding: '2px 0', background: 'transparent' },
  liveBody: { display: 'flex', flexDirection: 'column', gap: 8, padding: '2px 0', background: 'transparent' },
  liveBodyFocused: { display: 'flex', flexDirection: 'column', gap: 8, flex: '1 0 auto', padding: '2px 0', background: 'transparent' },
  earlierSection: { paddingBottom: 8, borderBottom: '0.5px solid var(--dsw-alias-border-l2)' },
  historyRow: { display: 'flex', flexDirection: 'column', gap: 6, padding: '8px 2px', borderBottom: '0.5px solid var(--dsw-alias-border-l1)', background: 'transparent' },
  eventRow: { display: 'flex', alignItems: 'center', gap: 6, minWidth: 0, padding: '6px 2px', borderBottom: '0.5px solid var(--dsw-alias-border-l1)', background: 'transparent' },
  rowHead: { display: 'flex', flexDirection: 'column', gap: 4, cursor: 'pointer', borderRadius: 6, padding: '2px 4px', margin: '-2px -4px' },
  // Slim collapsed history lines (1.3.1): 1-line prompt + 1-line answer preview, no nested PromptBrief box.
  historyQuestion: { margin: 0, fontSize: FONT_SIZE_SMALL, lineHeight: 1.4, color: 'var(--dsw-alias-label-tertiary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  historyAnswer: { margin: 0, fontSize: FONT_SIZE_SECONDARY, lineHeight: 1.45, color: 'var(--dsw-alias-label-secondary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  // DSH-aligned process disclosure row (1.3.1): 24px single line above the final answer, zero card chrome.
  processWrap: { display: 'flex', flexDirection: 'column', gap: 6, minWidth: 0 },
  processToggle: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 6,
    maxWidth: '100%',
    height: 'calc(24px + var(--dsh-content-font-delta, 0px))',
    padding: 0,
    border: 'none',
    background: 'transparent',
    color: 'var(--dsw-alias-label-tertiary)',
    font: 'inherit',
    ...SECONDARY_ROW_TEXT_STYLE,
    textAlign: 'left',
    cursor: 'pointer',
  },
  processIcon: { flex: 'none', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: 16, height: 16 },
  processLabel: { display: 'inline-flex', alignItems: 'center', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  line: { display: 'flex', alignItems: 'flex-start', gap: 6, minWidth: 0 },
  aside: { flex: 'none', fontSize: FONT_SIZE_MICRO, color: 'var(--dsw-alias-label-tertiary)' },
  asideRow: { margin: 0, display: 'flex', alignItems: 'center', flexWrap: 'wrap', fontSize: FONT_SIZE_MICRO, color: 'var(--dsw-alias-label-tertiary)' },

  diag: { margin: 0, padding: 8, borderRadius: 6, fontSize: FONT_SIZE_MICRO, lineHeight: 1.5, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', background: 'color-mix(in srgb, var(--dsw-alias-state-error-primary) 8%, transparent)', color: 'var(--dsw-alias-state-error-primary)' },
  // DSH MessageItem.module.css `.turnErrorRow` & AssistantMarkdown.module.css `.stopped` (1.4.0).
  turnErrorRow: {
    display: 'grid',
    gridTemplateColumns: '10px minmax(0, 1fr) auto',
    gap: 8,
    alignItems: 'start',
    padding: '2px 0',
    ...SECONDARY_INLINE_TEXT_STYLE,
  },
  turnErrorDot: { marginTop: 5, display: 'inline-flex' },
  turnErrorCopy: { minWidth: 0, overflowWrap: 'anywhere' },
  turnErrorTitle: { marginRight: 6, color: 'var(--dsw-alias-state-error-primary)', fontWeight: 600 },
  turnWarnTitle: { marginRight: 6, color: 'var(--dsw-alias-state-warn-primary)', fontWeight: 600 },
  turnErrorMessage: { color: 'var(--dsw-alias-label-secondary)' },
  turnErrorCode: { color: 'var(--dsw-alias-label-tertiary)', fontFamily: 'var(--ds-font-family-code, var(--dsw-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace))', fontSize: FONT_SIZE_MICRO },
  stoppedTag: {
    alignSelf: 'flex-start',
    display: 'inline-block',
    padding: '0 6px',
    borderRadius: 4,
    background: 'var(--dsw-alias-interactive-bg-hover)',
    color: 'var(--dsw-alias-label-tertiary)',
    fontSize: FONT_SIZE_MICRO,
    lineHeight: '18px',
  },

  eventText: { flex: 1, minWidth: 0, margin: 0, fontSize: FONT_SIZE_SMALL, color: 'var(--dsw-alias-label-secondary)', overflowWrap: 'anywhere' },

  loadMoreWrap: { display: 'flex', flexDirection: 'column', gap: 4, alignItems: 'flex-start' },
  centered: { display: 'flex', flexDirection: 'column', gap: 8, padding: '32px 8px', textAlign: 'center', alignItems: 'center' },
  // D85: fixed bottom dock outside the single vertical scrollport (D49 zero sticky, D79 semantic tokens).
  composerDock: {
    flex: 'none',
    display: 'flex',
    flexDirection: 'column',
    gap: 6,
    padding: '10px 16px 12px',
    borderTop: '0.5px solid var(--dsw-alias-border-l2)',
    background: 'var(--dsw-alias-bg-base)',
  },
  composerErrorRow: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    flexWrap: 'wrap',
  },
  composerBox: {
    display: 'flex',
    alignItems: 'flex-end',
    gap: 8,
    padding: '8px 8px 8px 12px',
    borderRadius: 'var(--dsw-radius-panel, 14px)',
    border: '0.5px solid var(--dsw-alias-border-l2)',
    background: 'var(--dsw-specific-input-major, var(--dsw-alias-bg-base))',
    boxShadow: 'var(--dsw-elevation-soft)',
  },
  composerBoxDisabled: {
    opacity: 0.72,
  },
  // Aligned 1:1 with DSH ui-conversation InputBar `.primary` (figma 34:10465): round info-fill circle + white upward arrow.
  composerSubmit: {
    display: 'grid',
    placeItems: 'center',
    flex: 'none',
    width: 28,
    height: 28,
    padding: 0,
    border: 'none',
    borderRadius: 999,
    background: 'var(--dsw-alias-button-info-fill, #3964FE)',
    color: 'var(--dsw-alias-label-on-color, #ffffff)',
    cursor: 'pointer',
  },
  composerSubmitDisabled: {
    opacity: 0.4,
    cursor: 'default',
  },
  composerInput: {
    flex: 1,
    minWidth: 0,
    resize: 'none',
    border: 'none',
    outline: 'none',
    background: 'transparent',
    color: 'var(--dsw-alias-label-primary)',
    font: 'inherit',
    fontSize: FONT_SIZE_SECONDARY,
    lineHeight: '20px',
    padding: 0,
    maxHeight: 120,
    overflowY: 'auto',
  },
  composerHint: {
    margin: 0,
    fontSize: FONT_SIZE_MICRO,
    lineHeight: '16px',
    color: 'var(--dsw-alias-label-tertiary)',
  },
  composerFooterRow: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    flexWrap: 'wrap',
  },
  composerSyncToggle: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 5,
    fontSize: FONT_SIZE_MICRO,
    lineHeight: '16px',
    color: 'var(--dsw-alias-label-tertiary)',
    cursor: 'pointer',
    userSelect: 'none',
  },
  composerSyncToggleActive: {
    color: 'var(--dsw-alias-label-secondary)',
  },
  composerSyncCheckbox: {
    margin: 0,
    width: 13,
    height: 13,
    accentColor: 'var(--dsw-alias-button-info-fill, #3964FE)',
    cursor: 'pointer',
  },
} satisfies Record<string, CSSProperties>

function failure(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Severity bucket for summary counts in EarlierHistory: error for generic failure, warn for quota/upstream/non-completed/fresh-session. */
function turnSeverity(item: TurnItem): 'error' | 'warn' | undefined {
  if (item.stopReason === 'error') {
    return item.failureKind === 'quota' || item.failureKind === 'upstream-unavailable' ? 'warn' : 'error'
  }
  if (item.stopReason !== 'completed' || item.freshSession) return 'warn'
  return undefined
}

/** Static dot state for a settled turn header (1.3.1: matches RunningWorkspace dot continuity). */
function turnDotState(item: TurnItem): 'done' | 'error' | 'warning' {
  if (item.stopReason === 'error') {
    return item.failureKind === 'quota' || item.failureKind === 'upstream-unavailable' ? 'warning' : 'error'
  }
  return item.stopReason === 'completed' ? 'done' : 'warning'
}

/** Last path segment of a cwd (`/a/b/repo` → `repo`); the root stays `/`. */
export function cwdName(cwd: string): string {
  const parts = cwd.split(/[\\/]/).filter(part => part !== '')
  return parts.at(-1) ?? cwd
}

/** The stop reason's localized label and tag tone, for a turn that did not end `completed`. */
function stopTag(stopReason: string, failureKind?: FailureKind): { key: PanelCopyKey; tone: TagTone } | undefined {
  if (stopReason === 'error' && failureKind === 'quota') return { key: 'stopQuota', tone: 'warning' }
  if (stopReason === 'error' && failureKind === 'upstream-unavailable') return { key: 'stopUpstream', tone: 'warning' }
  switch (stopReason) {
    case 'aborted': return { key: 'stopAborted', tone: 'neutral' }
    case 'error': return { key: 'stopError', tone: 'danger' }
    case 'max-tokens': return { key: 'stopMaxTokens', tone: 'warning' }
    case 'refusal': return { key: 'stopRefusal', tone: 'warning' }
    default: return undefined
  }
}

/** The chat's display name: label, else first-turn title, else short id (as the list row). */
function chatName(chat: PanelChat | undefined, chatId: string): string {
  return chat?.label ?? chat?.title ?? shortChatId(chatId)
}

/**
 * The name's hover text: full chat id, the opening session's short id (when
 * recorded; tells apart two sessions' same-named chats, D20), cwd, full remote
 * session id, and state.
 */
function identityHint(t: PanelTranslate, chat: PanelChat | undefined, chatId: string): string {
  if (chat === undefined) return chatId
  const owner = shortOwner(chat.ownerSessionId)
  return [
    chatId,
    ...(owner === undefined ? [] : [t('owner', { id: owner })]),
    t('cwd', { cwd: chat.cwd }),
    t('remote', { id: chat.remoteSessionId }),
    chat.active ? t('active') : t('released'),
  ].join('\n')
}

/** Toggle on click, Enter, or Space: the row-as-button contract. */
function pressable(onPress: () => void) {
  return {
    role: 'button',
    tabIndex: 0,
    onClick: onPress,
    onKeyDown: (event: { key: string; preventDefault(): void }) => {
      if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); onPress() }
    },
  } as const
}

type FullState = { readonly status: 'loading' } | { readonly status: 'ready'; readonly entry: FullEntry } | { readonly status: 'error'; readonly message: string }
type TextFrame = Extract<LiveFrame, { kind: 'snapshot' }>

interface LiveHandoff {
  readonly startedAt: number
  readonly promptOpen: boolean
  readonly frame?: TextFrame
  /** Tool call ids the user explicitly expanded while the turn was running (1.3.1). */
  readonly expandedTools?: ReadonlySet<string>
}

type NarrativeSegment =
  | { readonly kind: 'process'; readonly blocks: readonly ViewBlock[] }
  | { readonly kind: 'reply'; readonly blocks: readonly ViewBlock[] }

/**
 * Partition settled turn blocks into alternating narrative segments (1.4.0, matching DSH
 * `TurnProcessNodeView` + `foldedReplies: 'all'`):
 * - Every `text` block (both intermediate stage replies and the final answer) stays in a
 *   `reply` segment that remains visible even when the whole-turn process is folded.
 * - Contiguous non-text blocks (`thought` / `tool` / `compaction` / `content`) form `process`
 *   segments controlled together by the single whole-turn process toggle.
 */
function partitionTurnTimeline(blocks: readonly ViewBlock[]): readonly NarrativeSegment[] {
  const segments: NarrativeSegment[] = []
  let current: { kind: 'process' | 'reply'; blocks: ViewBlock[] } | undefined
  for (const block of blocks) {
    const kind: 'process' | 'reply' = block.kind === 'text' || block.kind === 'steer' ? 'reply' : 'process'
    if (current !== undefined && current.kind === kind) {
      current.blocks.push(block)
    } else {
      current = { kind, blocks: [block] }
      segments.push(current)
    }
  }
  return segments
}

/**
 * DSH-aligned whole-turn collapsible process controller (`✦ 已调用工具 · N 次工具调用` / `已思考`, 1.3.1/1.4.0):
 * folds every `process` segment across the turn while keeping intermediate stage replies and the final answer visible.
 * Expanding reveals each process segment in its original narrative position (each >=2-step segment renders as one `ProcessGroupRow`).
 */
const TurnProcessTimeline = memo(function TurnProcessTimeline({ segments, defaultOpen, initialOpenTools, cwd, t }: {
  readonly segments: readonly NarrativeSegment[]
  readonly defaultOpen: boolean
  readonly initialOpenTools?: ReadonlySet<string>
  readonly cwd?: string
  readonly t: PanelTranslate
}): ReactNode {
  const [open, setOpen] = useState(defaultOpen)
  let toolCount = 0
  let thoughtCount = 0
  for (const seg of segments) {
    if (seg.kind !== 'process') continue
    for (const block of seg.blocks) {
      if (block.kind === 'tool') toolCount += 1
      else if (block.kind === 'thought') thoughtCount += 1
    }
  }
  const label = toolCount > 0
    ? <><span>{t('turnProcessTools')}</span><MetaDot data-process-sep="" /><span>{t('turnProcessToolCount', { count: toolCount })}</span></>
    : thoughtCount > 0
      ? t('turnProcessThought')
      : t('turnProcessSteps')
  return (
    <div style={styles.processWrap} data-turn-process="" data-open={open ? '' : undefined}>
      <button
        type="button"
        style={styles.processToggle}
        aria-expanded={open}
        data-turn-process-toggle=""
        onClick={() => { setOpen(prev => !prev) }}
      >
        <span style={styles.processIcon} aria-hidden="true">
          {toolCount > 0 ? <IconSparkleRegular size={14} /> : <IconThinkOutlineRegular size={14} />}
        </span>
        <span style={styles.processLabel}>{label}</span>
        <span aria-hidden="true">{open ? <IconChevronUpOutlineRegular size={12} /> : <IconChevronDownOutlineRegular size={12} />}</span>
      </button>
      {segments.map((seg, idx) => seg.kind === 'reply'
        ? <div key={`reply-${idx}`} data-stage-reply=""><TurnBlocks blocks={seg.blocks} cwd={cwd} t={t} /></div>
        : open
          ? <div key={`proc-${idx}`} data-turn-process-segment=""><TurnBlocks blocks={seg.blocks} initialOpenTools={initialOpenTools} cwd={cwd} t={t} /></div>
          : null)}
    </div>
  )
})

interface TurnExpandedBodyProps {
  readonly item: TurnItem
  readonly full: FullState | undefined
  /** Last live frame held in memory across running → settled handoff until `loadFull` resolves (1.3.1). */
  readonly fallbackFrame?: TextFrame
  /** Tool call ids expanded by the user during live streaming (keeps process open & those tools open, 1.3.1). */
  readonly initialOpenTools?: ReadonlySet<string>
  readonly promptOpen: boolean
  readonly onTogglePrompt: () => void
  readonly cwd?: string
  readonly t: PanelTranslate
}

/**
 * Shared expanded turn body used by both the focal settled turn and expanded
 * history turns (1.3.1): same skeleton as `RunningWorkspace` (`PromptBrief` →
 * `PlanPanel` → DSH-style folded process + visible final answer → `UsageBar` →
 * diagnostics), with zero redundant "Reply [Copy]" bar or bottom collapse button.
 */
/**
 * DSH `TurnErrorItem` / `TurnMaxTokensItem`-aligned inline turn failure row (1.4.0):
 * static status dot (`data-dot-still`, D56) + colored title + human reason + mono code.
 */
function TurnErrorRow({ item, t }: { readonly item: TurnItem; readonly t: PanelTranslate }): ReactNode {
  if (item.stopReason !== 'error' && item.stopReason !== 'max-tokens' && item.stopReason !== 'refusal') return null
  const isWarn = item.stopReason === 'max-tokens'
    || item.stopReason === 'refusal'
    || item.failureKind === 'quota'
    || item.failureKind === 'upstream-unavailable'
  const titleKey: PanelCopyKey = item.stopReason === 'max-tokens'
    ? 'turnMaxTokensTitle'
    : item.stopReason === 'refusal'
      ? 'turnRefusalTitle'
      : item.failureKind === 'quota'
        ? 'stopQuota'
        : item.failureKind === 'upstream-unavailable'
          ? 'stopUpstream'
          : 'turnErrorTitle'
  const rawMessage = item.diagnostic !== undefined && item.diagnostic.trim() !== ''
    ? cleanPreview(item.diagnostic, { maxLines: 2, maxChars: 240 })
    : item.stopReason === 'max-tokens'
      ? t('turnMaxTokensHint')
      : undefined
  const code = item.failureKind ?? item.stopReason
  return (
    <div style={styles.turnErrorRow} role="status" data-turn-error-row="" data-error-tone={isWarn ? 'warning' : 'error'}>
      <span style={styles.turnErrorDot}><ChatStateDot state={isWarn ? 'warning' : 'error'} still /></span>
      <div style={styles.turnErrorCopy}>
        <span style={isWarn ? styles.turnWarnTitle : styles.turnErrorTitle} data-turn-error-title="">{t(titleKey)}</span>
        {rawMessage !== undefined && <span style={styles.turnErrorMessage} data-turn-error-message="">{rawMessage}</span>}
      </div>
      <code style={styles.turnErrorCode} data-turn-error-code="">{code}</code>
    </div>
  )
}

function TurnExpandedBody({ item, full, fallbackFrame, initialOpenTools, promptOpen, onTogglePrompt, cwd, t }: TurnExpandedBodyProps): ReactNode {
  const [diagOpen, setDiagOpen] = useState(false)
  const fullEntry = full?.status === 'ready' && full.entry.kind === 'turn' ? full.entry : undefined
  const message = fullEntry?.message ?? item.message
  const output = fullEntry?.output ?? item.output
  // Hold the last live frame's blocks/plan/usage until the persisted full entry lands so settling never flashes back to plain text.
  const useFallback = fullEntry === undefined && fallbackFrame !== undefined
  const rawBlocks = fullEntry?.blocks !== undefined && fullEntry.blocks.length > 0
    ? fullEntry.blocks
    : useFallback && fallbackFrame.blocks !== undefined && fallbackFrame.blocks.length > 0
      ? fallbackFrame.blocks
      : undefined
  const plan = fullEntry?.plan ?? (useFallback ? fallbackFrame.plan : undefined)
  const usage = fullEntry?.usage ?? (useFallback ? fallbackFrame.usage : undefined)
  const blocksTruncated = fullEntry?.blocksTruncated === true || (useFallback && fallbackFrame.blocksTruncated === true)
  const notice = omittedNotice(blocksTruncated, fullEntry !== undefined ? fullEntry.blocksOmitted : useFallback ? fallbackFrame.blocksOmitted : undefined, t)
  // The timeline stands in for the answer when it ends on a whole text block, or on a head-kept text block
  // that follows earlier text blocks (appending full `output` would repeat those earlier blocks). When no
  // prior text exists, drop the truncated tail block and let the full `output` render once below (D58 fix #1).
  const lastBlock = rawBlocks?.at(-1)
  const lastTextPart = lastBlock?.kind === 'text' ? keptPart(lastBlock.truncated) : undefined
  const hasPriorText = rawBlocks !== undefined && rawBlocks.slice(0, -1).some(block => block.kind === 'text')
  const replaceTailAnswer = lastBlock?.kind === 'text' && lastTextPart === 'head' && !hasPriorText && output !== ''
  const answerInBlocks = lastBlock?.kind === 'text' && (lastTextPart === undefined || (lastTextPart === 'head' && hasPriorText))
  const effectiveBlocks = useMemo(
    () => (rawBlocks === undefined ? undefined : (replaceTailAnswer ? rawBlocks.slice(0, -1) : rawBlocks)),
    [rawBlocks, replaceTailAnswer],
  )
  const segments = useMemo(
    () => (effectiveBlocks === undefined ? undefined : partitionTurnTimeline(effectiveBlocks)),
    [effectiveBlocks],
  )
  const hasProcessSegments = segments !== undefined && segments.some(seg => seg.kind === 'process')
  const hasReplyVisible = (segments !== undefined && segments.some(seg => seg.kind === 'reply')) || (!answerInBlocks && output !== '')
  // DSH TurnProcess rule: auto-fold process on settled completed turns with a visible answer (keeping stage replies outside),
  // unless the user manually expanded a tool card while watching the live run (never override user action).
  const userInspectedTools = initialOpenTools !== undefined && initialOpenTools.size > 0
  const foldableProcess = segments !== undefined && hasProcessSegments && item.stopReason === 'completed' && hasReplyVisible
  const fallbackText = useFallback && rawBlocks === undefined && fallbackFrame.text !== '' ? fallbackFrame.text : undefined
  return (
    <>
      <PromptBrief
        text={message}
        open={promptOpen}
        collapsible
        onToggle={onTogglePrompt}
        copyable={promptOpen}
        copyDisabled={item.messageMore && !fullEntry}
        mode="history"
        t={t}
      />
      {/* D75: what the bounds left out is about the whole turn, so it heads the turn rather than sitting by one block. */}
      {notice !== undefined && <p style={styles.aside} data-blocks-truncated="" data-blocks-omitted="">{notice}</p>}
      {/* Plan, usage and the cut flag belong to the record, with or without stored blocks (D58 review #6). */}
      <PlanPanel plan={plan} t={t} />
      {effectiveBlocks === undefined
        ? <div data-full="output"><DetailMarkdown text={output || fallbackText || t('noAnswer')} t={t} /></div>
        : (
          <div data-full="blocks">
            {foldableProcess && segments !== undefined ? (
              <TurnProcessTimeline
                segments={segments}
                defaultOpen={userInspectedTools}
                initialOpenTools={initialOpenTools}
                cwd={cwd}
                t={t}
              />
            ) : (
              <TurnBlocks blocks={effectiveBlocks} initialOpenTools={initialOpenTools} cwd={cwd} t={t} />
            )}
            {answerInBlocks ? null : <div data-full="output"><DetailMarkdown text={output || t('noAnswer')} t={t} /></div>}
          </div>
        )}
      {item.stopReason === 'aborted' && (hasReplyVisible || output !== '' || fallbackText !== undefined) && (
        <span style={styles.stoppedTag} data-turn-stopped-tag="">{t('turnStoppedTag')}</span>
      )}
      <TurnErrorRow item={item} t={t} />
      <UsageBar usage={usage} t={t} />
      {full?.status === 'loading' && !useFallback && <p style={styles.notice}>{t('loadingFull')}</p>}
      {full?.status === 'error' && <p role="alert" style={styles.error}>{t('fullFailed', { message: full.message })}</p>}
      {item.diagnostic !== undefined && (
        <DisclosureRow icon={<IconChevronDownOutlineRegular size={12} />} expandable expandOnRowClick open={diagOpen}
          title={t(diagOpen ? 'hideDiagnostic' : 'showDiagnostic')} onToggle={() => setDiagOpen(v => !v)}>
          <p style={styles.diag} data-diagnostic>{item.diagnostic}</p>
        </DisclosureRow>
      )}
    </>
  )
}

interface FocalTurnCardProps {
  readonly item: TurnItem
  readonly now: number
  readonly full: FullState | undefined
  readonly initialPromptOpen: boolean
  readonly fallbackFrame?: TextFrame
  readonly initialOpenTools?: ReadonlySet<string>
  readonly cwd?: string
  readonly t: PanelTranslate
}

/**
 * Latest settled turn displayed in-place in the focal zone below the top
 * `EarlierHistory` row (1.3.1): shares the exact visual shell and prompt/block
 * continuity of `RunningWorkspace` so settling never jumps or explodes open.
 */
function FocalTurnCard({ item, now, full, initialPromptOpen, fallbackFrame, initialOpenTools, cwd, t }: FocalTurnCardProps): ReactNode {
  const [promptOpen, setPromptOpen] = useState(initialPromptOpen)
  const togglePrompt = useCallback(() => { setPromptOpen(open => !open) }, [])
  const fullEntry = full?.status === 'ready' && full.entry.kind === 'turn' ? full.entry : undefined
  const output = fullEntry?.output ?? item.output
  const tag = item.stopReason === 'completed' ? undefined : stopTag(item.stopReason, item.failureKind)
  const replyCopy = useClipboardCopy(output)
  return (
    <section data-focal-turn="" data-seq={item.seq} data-open="" style={styles.focalSection}>
      <div style={styles.focalBody} data-focal-body="">
        <div style={{ ...styles.line, alignItems: 'center' }} data-turn-head="">
          <ChatStateDot state={turnDotState(item)} still />
          <strong>#{item.seq}</strong>
          {tag ? <Tag tone={tag.tone}>{t(tag.key)}</Tag> : item.stopReason !== 'completed' && <Tag tone="neutral">{item.stopReason}</Tag>}
          {item.freshSession && <Tag tone="info">{t('freshBadge')}</Tag>}
          <span style={{ ...styles.aside, marginLeft: 'auto' }} title={formatTurnTimeTitle(t, item, now)}>{formatTurnTime(t, item, now)}</span>
          <Button variant="ghost" size="sm" disabled={item.outputMore && !fullEntry} onClick={replyCopy.onCopy}>
            {t(replyCopy.copied ? 'copiedText' : 'copyText')}
          </Button>
        </div>
        <TurnExpandedBody
          item={item}
          full={full}
          fallbackFrame={fallbackFrame}
          initialOpenTools={initialOpenTools}
          promptOpen={promptOpen}
          onTogglePrompt={togglePrompt}
          cwd={cwd}
          t={t}
        />
      </div>
    </section>
  )
}

interface TurnRowProps {
  readonly item: TurnItem
  readonly now: number
  readonly open: boolean
  readonly full: FullState | undefined
  readonly cwd?: string
  readonly onToggle: (item: TurnItem) => void
  readonly t: PanelTranslate
}

function TurnRow({ item, now, open, full, cwd, onToggle, t }: TurnRowProps): ReactNode {
  const [promptOpen, setPromptOpen] = useState(false)
  const togglePrompt = useCallback(() => { setPromptOpen(v => !v) }, [])
  const fullEntry = full?.status === 'ready' && full.entry.kind === 'turn' ? full.entry : undefined
  const output = fullEntry?.output ?? item.output
  const tag = item.stopReason === 'completed' ? undefined : stopTag(item.stopReason, item.failureKind)
  const questionLine = cleanPreview(item.message, { maxLines: 1, maxChars: 120 })
  const answerLine = item.output === '' ? t('noAnswer') : cleanPreview(item.output, { maxLines: 1, maxChars: 140 })
  const replyCopy = useClipboardCopy(output)
  const toggle = (): void => { onToggle(item) }
  return (
    <li data-seq={item.seq} data-open={open ? '' : undefined}>
      <div style={styles.historyRow} data-history-row="">
        <div style={styles.rowHead} {...pressable(toggle)} aria-expanded={open} aria-label={t('turnToggle', { seq: item.seq })} data-turn-head="">
          <div style={{ ...styles.line, alignItems: 'center' }}>
            <ChatStateDot state={turnDotState(item)} still />
            <strong>#{item.seq}</strong>
            {tag ? <Tag tone={tag.tone}>{t(tag.key)}</Tag> : item.stopReason !== 'completed' && <Tag tone="neutral">{item.stopReason}</Tag>}
            {item.freshSession && <Tag tone="info">{t('freshBadge')}</Tag>}
            <span style={{ ...styles.aside, marginLeft: 'auto' }} title={formatTurnTimeTitle(t, item, now)}>{formatTurnTime(t, item, now)}</span>
            {open && (
              <Button variant="ghost" size="sm" disabled={item.outputMore && !fullEntry}
                onClick={event => { event.stopPropagation(); replyCopy.onCopy() }}>
                {t(replyCopy.copied ? 'copiedText' : 'copyText')}
              </Button>
            )}
            <span aria-hidden="true">{open ? <IconChevronUpOutlineRegular size={12} /> : <IconChevronDownOutlineRegular size={12} />}</span>
          </div>
          {!open && <>
            {questionLine !== '' && <p style={styles.historyQuestion} data-question="">↗ {questionLine}</p>}
            <p style={styles.historyAnswer} data-answer="">{answerLine}</p>
          </>}
        </div>
        {open && (
          <TurnExpandedBody
            item={item}
            full={full}
            promptOpen={promptOpen}
            onTogglePrompt={togglePrompt}
            cwd={cwd}
            t={t}
          />
        )}
      </div>
    </li>
  )
}

/** Stabilize small JSON-shaped live frame fields (`plan` / `usage`) across Gateway frames so memoized widgets skip unchanged ticks (D77). */
function useStableJsonValue<T>(value: T): T {
  const ref = useRef<{ readonly key: string | undefined; readonly value: T }>({ key: undefined, value })
  const key = value === undefined ? undefined : JSON.stringify(value)
  if (key === ref.current.key) return ref.current.value
  ref.current = { key, value }
  return value
}

function LiveViewport({ frame, settling, active, scrollRootRef, paused, cwd, onToolToggle, t }: {
  frame?: TextFrame
  settling: boolean
  active: boolean
  scrollRootRef: RefObject<HTMLDivElement>
  paused: boolean
  cwd?: string
  onToolToggle?: (toolCallId: string, open: boolean) => void
  t: PanelTranslate
}) {
  useLayoutEffect(() => {
    const el = scrollRootRef.current
    if (active && !paused && el) el.scrollTop = el.scrollHeight
  }, [active, paused, frame, settling, scrollRootRef])
  // Hosts older than D58 send only `text`: keep the plain-text view for them.
  const blocks = frame?.blocks
  // D76: empty-window running state uses process-row secondary typography + thinking icon + active-gated shimmer (D55/D56).
  const waiting = !settling && (
    <div style={styles.liveWaitingRow} data-live-waiting="">
      <span style={styles.processIcon} aria-hidden="true"><IconThinkOutlineRegular size={14} /></span>
      <TextShimmer active={active}>{t('liveWaiting')}</TextShimmer>
    </div>
  )
  // Plan above and usage below the live output in normal document flow (D58 1.0.1: single vertical scrollport).
  const plan = useStableJsonValue(blocks === undefined ? undefined : frame?.plan)
  const usage = useStableJsonValue(blocks === undefined ? undefined : frame?.usage)
  const notice = blocks === undefined ? undefined : omittedNotice(frame?.blocksTruncated === true, frame?.blocksOmitted, t)
  return <div>
    {/* D75: the turn-level notice heads the live turn, above the plan, not beside its first block. */}
    {notice !== undefined && <p style={styles.aside} data-blocks-truncated="" data-blocks-omitted="">{notice}</p>}
    {planVisible(plan) && <div style={styles.livePlan} data-live-plan=""><PlanPanel plan={plan} t={t} /></div>}
    {blocks === undefined && frame?.truncated && <p style={styles.asideRow} data-live-truncated=""><span>{t('liveOutput')}</span><MetaDot data-live-sep="" /><span>{t('liveTail')}</span></p>}
    <div data-live-output style={{ minHeight: 72, overflowWrap: 'anywhere' }}>
      {blocks !== undefined
        ? blocks.length > 0 ? <TurnBlocks blocks={blocks} live={!settling} active={active} cwd={cwd} onToolToggle={onToolToggle} t={t} /> : waiting
        : frame?.text ? <DetailMarkdown text={frame.text} streaming={!settling} t={t} /> : waiting}
    </div>
    {usageVisible(usage) && <div data-live-usage=""><UsageBar usage={usage} t={t} /></div>}
  </div>
}

function RunningWorkspace({ item, now, t, chatId, follow, signal, scrollRootRef, scrollPaused, tabVisible, focused = false, cwd, noLongerRunning, onHandoffState }: {
  item: RunningItem; now: number; t: PanelTranslate; chatId: string; follow?: FollowTurn; signal?: AbortSignal
  scrollRootRef: RefObject<HTMLDivElement>; scrollPaused: boolean; tabVisible: boolean
  focused?: boolean; cwd?: string; noLongerRunning: boolean
  onHandoffState?: (state: LiveHandoff) => void
}) {
  const sectionRef = useRef<HTMLElement>(null)
  const [inView, setInView] = useState(true)
  const [promptOpen, setPromptOpen] = useState(false)
  const [frame, setFrame] = useState<TextFrame>()
  const promptOpenRef = useRef(promptOpen)
  const frameRef = useRef<TextFrame | undefined>(frame)
  const expandedToolsRef = useRef<Set<string>>(new Set())
  const onHandoffRef = useRef(onHandoffState)
  onHandoffRef.current = onHandoffState
  const publishHandoff = useCallback(() => {
    onHandoffRef.current?.({
      startedAt: item.startedAt,
      promptOpen: promptOpenRef.current,
      frame: frameRef.current,
      expandedTools: expandedToolsRef.current.size > 0 ? new Set(expandedToolsRef.current) : undefined,
    })
  }, [item.startedAt])
  const [stage, setStage] = useState<'watching' | 'settled' | 'error'>('watching')
  const [missing, setMissing] = useState(false)
  const settling = noLongerRunning || stage === 'settled'
  const liveVisible = tabVisible && inView
  const togglePrompt = useCallback(() => {
    setPromptOpen(prev => {
      const next = !prev
      promptOpenRef.current = next
      publishHandoff()
      return next
    })
  }, [publishHandoff])
  const handleToolToggle = useCallback((toolCallId: string, open: boolean) => {
    if (open) expandedToolsRef.current.add(toolCallId)
    else expandedToolsRef.current.delete(toolCallId)
    publishHandoff()
  }, [publishHandoff])
  useEffect(() => { publishHandoff() }, [publishHandoff])
  useEffect(() => {
    if (typeof IntersectionObserver === 'undefined') return
    const target = sectionRef.current
    if (!target) return
    const observer = new IntersectionObserver(
      entries => {
        const latest = entries.at(-1)
        if (latest) setInView(latest.isIntersecting)
      },
      { root: scrollRootRef.current },
    )
    observer.observe(target)
    return () => { observer.disconnect() }
  }, [scrollRootRef])
  useEffect(() => {
    // D46 stream cancellation defenses: tab hidden, unmount, or abort signal all immediately unsubscribe.
    if (!tabVisible || !follow || settling || signal?.aborted) return
    let active = true
    const unsubscribe = follow(chatId, item.startedAt, next => {
      if (!active) return
      if (next.kind === 'snapshot') {
        frameRef.current = next
        publishHandoff()
        setFrame(next)
        setStage('watching')
      }
      else setStage(next.kind)
    })
    const stop = () => {
      if (!active) return
      active = false
      unsubscribe()
    }
    signal?.addEventListener('abort', stop, { once: true })
    return () => { signal?.removeEventListener('abort', stop); stop() }
  }, [tabVisible, follow, chatId, item.startedAt, signal, settling, publishHandoff])
  useEffect(() => {
    if (!settling) return
    const timer = setTimeout(() => setMissing(true), 3000)
    return () => clearTimeout(timer)
  }, [settling])
  return <section ref={sectionRef} style={focused ? styles.liveSectionFocused : styles.liveSection} data-live-section="" data-running="" data-detail-offscreen={!liveVisible ? '' : undefined} aria-label={t('liveOutput')}>
    <div style={focused ? styles.liveBodyFocused : styles.liveBody} data-live-body="">
      <div style={styles.liveHead}>
        <ChatStateDot state="ongoing" still={!liveVisible || settling} />
        {missing ? <span role="status" style={styles.liveStatusNote}>{t('liveMissing')}</span> : <TextShimmer active={liveVisible}>{t(settling ? 'liveSettling' : 'liveRunning')}</TextShimmer>}
        {!settling && <span style={{ marginLeft: 'auto' }} title={formatTurnTimeTitle(t, item, now)}><LiveElapsed startedAt={item.startedAt} now={now} t={t} /></span>}
      </div>
      <PromptBrief
        text={item.message}
        open={promptOpen}
        collapsible
        onToggle={togglePrompt}
        copyable={promptOpen}
        mode="running"
        t={t}
      />
      {stage === 'error' && <p role="status" style={styles.liveStatusNote} data-live-error="">{t('liveError')}</p>}
      {(follow || settling) && (stage !== 'error' || frame) && <LiveViewport frame={frame} settling={settling} active={liveVisible} scrollRootRef={scrollRootRef} paused={scrollPaused} cwd={cwd} onToolToggle={handleToolToggle} t={t} />}
    </div>
  </section>
}

function EventRow({ item, now, t }: { readonly item: EventItem; readonly now: number; readonly t: PanelTranslate }): ReactNode {
  const content: ReactNode = item.event === 'session-lost'
    ? t('eventSessionLost')
    : item.event === 'session-reset-after-errors'
      ? t('eventSessionResetAfterErrors')
      : (
        <>
          <span>{t('eventReconnectFailed', { error: item.error ?? '' })}</span>
          {item.message === undefined ? null : (
            <>
              <MetaDot style={META_DOT_INLINE_STYLE} data-event-sep="" />
              <span>{t('failedMessage', { message: cleanPreview(item.message, { maxLines: 2 }) })}</span>
            </>
          )}
        </>
      )
  return (
    <li data-seq={item.seq} data-event={item.event}>
      <div style={styles.eventRow} data-event-row="">
        <ChatStateDot state={item.event === 'reconnect-failed' ? 'error' : 'warning'} still />
        <p style={styles.eventText}>{content}</p>
        <span style={styles.aside} title={formatTurnTimeTitle(t, item, now)}>{formatTurnTime(t, item, now)}</span>
      </div>
    </li>
  )
}

/** How long the header's two-step stop button stays armed before resetting (matches official JobListAction). */
const STOP_ARM_MS = 3_000

/**
 * Two-step inline stop button in the detail header (D63-B, matching official JobListAction):
 * first press arms with a 3s timeout and inline confirm copy; second press stops directly without a modal.
 */
function StopTurnButton({ disabled, onStop, t }: {
  readonly disabled: boolean
  readonly onStop: () => void
  readonly t: PanelTranslate
}): ReactNode {
  const [armed, setArmed] = useState(false)
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  useEffect(() => () => {
    if (timerRef.current !== undefined) clearTimeout(timerRef.current)
  }, [])
  const label = t(armed ? 'stopTurnConfirm' : 'stopTurn')
  const handleClick = (): void => {
    if (disabled) return
    if (!armed) {
      setArmed(true)
      if (timerRef.current !== undefined) clearTimeout(timerRef.current)
      timerRef.current = setTimeout(() => {
        timerRef.current = undefined
        setArmed(false)
      }, STOP_ARM_MS)
      return
    }
    if (timerRef.current !== undefined) {
      clearTimeout(timerRef.current)
      timerRef.current = undefined
    }
    setArmed(false)
    onStop()
  }
  return (
    <Button
      size="sm"
      variant={armed ? 'outline' : 'ghost'}
      style={armed ? styles.stopArmed : undefined}
      disabled={disabled}
      icon={<IconStopFillRegular size={10} />}
      data-stop-turn={armed ? 'armed' : 'idle'}
      aria-label={label}
      title={label}
      onClick={handleClick}
    >
      {label}
    </Button>
  )
}

/** The header's "⋯" menu: stop turn / release process, then (after a separator) delete the record. */
function ActionsMenu({ canRelease, inFlight, canDeleteRemote, disabled, onRelease, onDelete, onDeleteRemote, t }: {
  readonly canRelease: boolean
  /** A turn is currently running; switches the menu label from "Release process" to "Stop turn" (D63-B). */
  readonly inFlight: boolean
  /** The backend declared `session/delete` (D54); the item is hidden otherwise. */
  readonly canDeleteRemote: boolean
  readonly disabled: boolean
  readonly onRelease: () => void
  readonly onDelete: () => void
  readonly onDeleteRemote: () => void
  readonly t: PanelTranslate
}): ReactNode {
  const [open, setOpen] = useState(false)
  const items: MenuEntry[] = [
    { id: 'release', label: t(inFlight ? 'stopTurn' : 'releaseProcess'), disabled: !canRelease },
    { type: 'separator', id: 'sep' },
    { id: 'delete', label: t('deleteRecord'), danger: true },
    ...(canDeleteRemote ? [{ id: 'delete-remote', label: t('remoteDeleteMenu'), danger: true }] : []),
  ]
  return (
    <Menu open={open} onClose={() => { setOpen(false) }} align="end" items={items}
      onSelect={(id) => {
        setOpen(false)
        if (id === 'release') onRelease()
        else if (id === 'delete') onDelete()
        else if (id === 'delete-remote') onDeleteRemote()
      }}
      anchor={(
        <Button size="sm" variant="ghost" disabled={disabled} aria-label={t('moreActions')} aria-haspopup="menu" aria-expanded={open}
          onClick={() => { setOpen(value => !value) }}>⋯</Button>
      )} />
  )
}

type HistoryItem = TurnItem | EventItem

function EarlierHistory({ items, unloaded, footer, renderItem, open, toggle, now, t }: {
  open: boolean; toggle(): void
  items: HistoryItem[]; unloaded: number; footer: ReactNode; renderItem: (item: HistoryItem) => ReactNode; now: number; t: PanelTranslate
}) {
  const groups = new Map<string, HistoryItem[]>()
  let errors = 0, events = 0, warnings = 0
  for (const item of items) {
    if (item.kind === 'event') events++
    else {
      const severity = turnSeverity(item)
      if (severity === 'error') errors++
      else if (severity === 'warn') warnings++
    }
    if (open) {
      const day = formatDayHeader(t, item.at, now)
      const group = groups.get(day)
      if (group) group.push(item)
      else groups.set(day, [item])
    }
  }
  const times = items.map(item => item.at)
  return <section data-earlier style={styles.earlierSection}>
    <DisclosureRow icon={<IconChevronDownOutlineRegular size={12} />} expandable expandOnRowClick title={t('detailEarlier', { count: items.length })} open={open} onToggle={toggle}
      collapsedContent={<span style={styles.aside}>{formatTimeRange(t, Math.min(...times), Math.max(...times), now)}</span>}
      headerAccessory={<div style={styles.line}>
        {errors > 0 && <Tag tone="danger">{t('detailErrors', { count: errors })}</Tag>}
        {warnings > 0 && <Tag tone="warning">{t('detailWarnings', { count: warnings })}</Tag>}
        {events > 0 && <Tag tone="warning">{t('detailEvents', { count: events })}</Tag>}
        {unloaded > 0 && <span style={styles.aside}>{t('detailUnloaded', { count: unloaded })}</span>}
      </div>}>
      {open && (
        <>
          {[...groups].map(([day, rows]) => <section key={day}><h4 style={styles.subheading}>{day}</h4><ul style={styles.list}>{rows.map(renderItem)}</ul></section>)}
          {footer}
        </>
      )}
    </DisclosureRow>
  </section>
}

/** DSH InputBar upward send arrow (ui-conversation InputBar.tsx). */
const COMPOSER_SEND_ARROW = (
  <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
    <path d="M8.3125 0.980183C8.66767 1.0531 8.97902 1.20418 9.2627 1.43233C9.48724 1.61297 9.73029 1.85793 9.97949 2.10714L14.707 6.83468L13.293 8.24874L9 3.95577V15.0417H7V3.95577L2.70703 8.24874L1.29297 6.83468L6.02051 2.10714C6.26971 1.85793 6.51277 1.61297 6.7373 1.43233C6.97662 1.23986 7.28445 1.04402 7.6875 0.980183C7.8973 0.947006 8.1031 0.95516 8.3125 0.980183Z" fill="currentColor" />
  </svg>
)

type ComposerMode = 'send' | 'resume' | 'steer' | 'steer-unsupported'

function DetailComposer({
  chatId,
  chat,
  inFlight,
  sendMessage,
  steerTurn,
  openSession,
  onSubmitted,
  t,
}: {
  readonly chatId: string
  readonly chat: PanelChat
  readonly inFlight: boolean
  readonly sendMessage?: (chatId: string, message: string, notifyOwner?: boolean) => Promise<{ readonly jobId?: string; readonly direct?: true }>
  readonly steerTurn?: (chatId: string, message: string) => Promise<{ readonly queued: boolean; readonly messageId?: string }>
  readonly openSession?: (sessionId: string) => void
  readonly onSubmitted: () => void
  readonly t: PanelTranslate
}): ReactNode {
  const [draft, setDraft] = useState('')
  const [syncOwner, setSyncOwner] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<{ readonly message: string; readonly showOpenOwner?: true } | undefined>(undefined)
  const submittingRef = useRef(false)

  useEffect(() => {
    setSyncOwner(false)
  }, [chatId])

  const mode: ComposerMode = inFlight
    ? (chat.steer === 'unsupported' || steerTurn === undefined ? 'steer-unsupported' : 'steer')
    : (chat.active ? 'send' : 'resume')
  const actionAvailable = mode === 'steer' ? steerTurn !== undefined : (mode === 'send' || mode === 'resume') ? sendMessage !== undefined : false
  const inputDisabled = submitting || mode === 'steer-unsupported' || !actionAvailable
  const canSubmit = !inputDisabled && draft.trim() !== ''
  const showSyncToggle = chat.direct !== true && (mode === 'send' || mode === 'resume')

  const submit = useCallback(async () => {
    if (submittingRef.current || inputDisabled) return
    const text = draft.trim()
    if (text === '') return
    submittingRef.current = true
    setSubmitting(true)
    setError(undefined)
    try {
      if (mode === 'steer') {
        if (steerTurn === undefined) return
        await steerTurn(chatId, text)
      } else {
        if (sendMessage === undefined) return
        const shouldNotify = chat.direct !== true && syncOwner
        await sendMessage(chatId, text, shouldNotify)
        setSyncOwner(false)
      }
      setDraft('')
      onSubmitted()
    } catch (err: unknown) {
      setError(panelChatActionError(err, t))
    } finally {
      submittingRef.current = false
      setSubmitting(false)
    }
  }, [chat.direct, chatId, draft, inputDisabled, mode, onSubmitted, sendMessage, steerTurn, syncOwner, t])

  const placeholder = mode === 'steer' || mode === 'steer-unsupported'
    ? t('composerPlaceholderSteer')
    : mode === 'resume'
      ? t('composerPlaceholderReleased')
      : t('composerPlaceholderIdle')

  return (
    <div
      style={styles.composerDock}
      data-detail-composer=""
      data-composer-mode={mode}
      data-submitting={submitting ? '' : undefined}
    >
      {error !== undefined ? (
        <div style={styles.composerErrorRow} role="alert" data-composer-error="">
          <p style={styles.error}>{error.message}</p>
          {error.showOpenOwner === true && openSession !== undefined && chat.ownerSessionId !== undefined ? (
            <Button
              size="sm"
              variant="ghost"
              style={{ height: 22, padding: '0 4px', fontSize: FONT_SIZE_SMALL, border: 'none', boxShadow: 'none', color: 'var(--dsw-alias-link, var(--dsw-alias-label-secondary))' }}
              data-composer-open-owner=""
              onClick={() => { openSession(chat.ownerSessionId!) }}
            >
              {t('monitorBackToSession')}
            </Button>
          ) : null}
        </div>
      ) : null}
      <div style={{ ...styles.composerBox, ...(inputDisabled ? styles.composerBoxDisabled : {}) }}>
        <textarea
          style={styles.composerInput}
          data-composer-input=""
          aria-label={t('composerLabel')}
          rows={2}
          value={draft}
          disabled={inputDisabled}
          placeholder={placeholder}
          onChange={event => {
            setDraft(event.target.value)
            if (error !== undefined) setError(undefined)
          }}
          onKeyDown={event => {
            if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault()
              void submit()
            }
          }}
        />
        <button
          type="button"
          style={{ ...styles.composerSubmit, ...(!canSubmit ? styles.composerSubmitDisabled : {}) }}
          data-composer-submit=""
          aria-label={mode === 'steer' || mode === 'steer-unsupported' ? t('composerSteer') : t('composerSend')}
          title={mode === 'steer' || mode === 'steer-unsupported' ? t('composerSteer') : t('composerSend')}
          disabled={!canSubmit}
          onClick={() => { void submit() }}
        >
          {COMPOSER_SEND_ARROW}
        </button>
      </div>
      {mode === 'steer-unsupported' ? (
        <p style={styles.composerHint} data-composer-unsupported="">{t('composerSteerUnsupported')}</p>
      ) : (
        <div style={styles.composerFooterRow}>
          <p style={styles.composerHint} data-composer-hint="">
            {t(mode === 'steer'
              ? 'composerHintSteer'
              : chat.direct === true
                ? 'composerHintSendDirect'
                : syncOwner
                  ? 'composerHintSendSync'
                  : 'composerHintSend')}
          </p>
          {showSyncToggle ? (
            <label
              style={{ ...styles.composerSyncToggle, ...(syncOwner ? styles.composerSyncToggleActive : {}) }}
              title={t('composerSyncOwnerTitle')}
              data-composer-sync-owner=""
              data-sync-checked={syncOwner ? '' : undefined}
            >
              <input
                type="checkbox"
                style={styles.composerSyncCheckbox}
                data-composer-sync-checkbox=""
                checked={syncOwner}
                disabled={submitting}
                onChange={event => {
                  setSyncOwner(event.target.checked)
                  if (error !== undefined) setError(undefined)
                }}
              />
              <span>{t('composerSyncOwnerLabel')}</span>
            </label>
          ) : null}
        </div>
      )}
    </div>
  )
}

export interface ChatDetailBodyProps {
  readonly tabSignal?: AbortSignal
  readonly tabVisible: boolean
  readonly follow?: FollowTurn
  readonly chatId: string
  readonly source: DetailSource
  /** Omit all write controls (`StopTurnButton`, `ActionsMenu`, confirmation modal, composer) for read-only hosts like `main` (D44/D65/D85). */
  readonly readOnly?: boolean
  /** Optional header action rendered beside the title (e.g. "Back to session" in `MainMonitor`). */
  readonly headerAction?: ReactNode
  /** Per-chat model/effort selector actions (1.3.0: moved from list cards into detail header). */
  readonly settings?: ChatSettingsActions
  /** The right-sidebar seat's DSH session id (D44/D85); composer mounts only when equal to `chat.ownerSessionId`. */
  readonly currentSessionId?: string
  readonly sendMessage?: (chatId: string, message: string, notifyOwner?: boolean) => Promise<{ readonly jobId?: string; readonly direct?: true }>
  readonly steerTurn?: (chatId: string, message: string) => Promise<{ readonly queued: boolean; readonly messageId?: string }>
  readonly openSession?: (sessionId: string) => void
  readonly close?: (chatId: string) => Promise<void>
  readonly purge?: (chatId: string, remote?: boolean) => Promise<{ readonly remote?: 'deleted' | 'already-gone' }>
  readonly closeTab?: () => void
  readonly t: PanelTranslate
}

/**
 * Shared chat detail body (D18/D58/D65/D85): used by the right-sidebar detail tab
 * (with write actions and direct composer when `seat === ownerSessionId`) and the
 * `main` full-width monitor (`readOnly: true`, zero write controls).
 */
export function ChatDetailBody({
  chatId, source, readOnly = false, headerAction, settings, currentSessionId, sendMessage, steerTurn, openSession, close, purge, closeTab, follow, tabSignal, tabVisible, t,
}: ChatDetailBodyProps): ReactNode {
  const snapshot = useSyncExternalStore(source.subscribe, source.getSnapshot)
  const scrollRef = useRef<HTMLDivElement>(null)
  // One open history turn at a time inside EarlierHistory.
  const [openSeq, setOpenSeq] = useState<number | undefined>(undefined)
  const [fulls, setFulls] = useState<Readonly<Record<number, FullState>>>({})
  const [pending, setPending] = useState(false)
  const [confirming, setConfirming] = useState<'delete' | 'delete-remote' | 'release' | undefined>(undefined)
  const [actionError, setActionError] = useState<string | undefined>(undefined)
  const short = shortChatId(chatId)

  // Running turns open by default on entry to the detail tab (D46 2026-12-04; live toggle removed in 1.2.2).
  const running = snapshot.entries.find((item): item is RunningItem => item.kind === 'running')
  const [viewed, setViewed] = useState<RunningItem | undefined>(() => running)
  const [scrollPaused, setScrollPaused] = useState(false)
  const liveHandoffRef = useRef<LiveHandoff | undefined>(undefined)
  const [settledHandoff, setSettledHandoff] = useState<{ readonly seq: number; readonly promptOpen: boolean; readonly frame?: TextFrame; readonly expandedTools?: ReadonlySet<string> } | undefined>(undefined)
  const handleHandoffState = useCallback((state: LiveHandoff) => { liveHandoffRef.current = state }, [])
  const requested = useRef(new Set<number>())
  const loadFull = useCallback((item: TurnItem) => {
    if (requested.current.has(item.seq) || (!item.messageMore && !item.outputMore && (item.blockCount ?? 0) === 0 && item.hasMeta !== true)) return
    requested.current.add(item.seq)
    setFulls(current => ({ ...current, [item.seq]: { status: 'loading' } }))
    source.loadEntry(item.seq).then(
      entry => setFulls(current => ({ ...current, [item.seq]: { status: 'ready', entry } })),
      (error: unknown) => setFulls(current => ({ ...current, [item.seq]: { status: 'error', message: failure(error) } })),
    )
  }, [source])
  // Shared across running and settled modes so the top EarlierHistory row never jumps or resets on settle (1.3.1).
  const [earlierOpen, setEarlierOpen] = useState(false)
  const toggleEarlier = useCallback(() => setEarlierOpen(v => !v), [])
  const newestFirst = snapshot.entries.filter((item): item is HistoryItem => item.kind !== 'running').reverse()
  const matched = viewed && newestFirst.find((item): item is TurnItem => item.kind === 'turn' && item.startedAt === viewed.startedAt)
  const workspaces: RunningItem[] = []
  if (viewed && !matched && viewed.startedAt !== running?.startedAt) workspaces.push(viewed)
  if (running && running.startedAt !== matched?.startedAt) workspaces.push(running)
  const liveFocused = workspaces.length > 0
  const focalIndex = !liveFocused ? newestFirst.findIndex((item): item is TurnItem => item.kind === 'turn') : -1
  const focalTurn = focalIndex >= 0 ? newestFirst[focalIndex] as TurnItem : undefined
  const newerEvents = focalIndex > 0 ? newestFirst.slice(0, focalIndex) : []
  const earlierItems = liveFocused ? newestFirst : (focalIndex >= 0 ? newestFirst.slice(focalIndex + 1) : newestFirst)

  // Open newly observed running turns (after initial loading fetch or when a new turn begins).
  useLayoutEffect(() => {
    if (running === undefined || snapshot.status === 'gone') return
    if (viewed?.startedAt === running.startedAt) return
    if (viewed !== undefined && !matched) return
    setViewed(running)
  }, [running, viewed, matched, snapshot.status])
  // Hand off live workspace into the focal turn card seamlessly, preserving promptOpen, expandedTools, and last frame (1.3.1).
  useLayoutEffect(() => {
    if (!matched || snapshot.status === 'gone') return
    const carried = liveHandoffRef.current?.startedAt === matched.startedAt ? liveHandoffRef.current : undefined
    setSettledHandoff({
      seq: matched.seq,
      promptOpen: carried?.promptOpen ?? false,
      frame: carried?.frame,
      expandedTools: carried?.expandedTools,
    })
    setViewed(undefined)
    setScrollPaused(false)
    loadFull(matched)
  }, [matched, snapshot.status, loadFull])
  // Auto-load full blocks/meta for the focal settled turn on idle entry too.
  useEffect(() => {
    if (focalTurn === undefined || snapshot.status === 'gone') return
    loadFull(focalTurn)
  }, [focalTurn, snapshot.status, loadFull])
  useEffect(() => {
    if (viewed === undefined) setScrollPaused(false)
  }, [viewed?.startedAt, viewed === undefined])

  if (snapshot.status === 'gone') {
    return (
      <section style={styles.root} aria-label={short}>
        <div style={styles.scrollBody} data-detail-scroll="">
          <div style={styles.centered}>
            <p style={styles.subheading}>{t('goneTitle')}</p>
            <p style={styles.notice}>{t('goneBody')}</p>
            {closeTab !== undefined && <Button size="sm" variant="outline" onClick={closeTab}>{t('closeTab')}</Button>}
          </div>
        </div>
      </section>
    )
  }

  const toggle = (item: TurnItem) => {
    const opening = item.seq !== openSeq
    setOpenSeq(opening ? item.seq : undefined)
    if (opening) loadFull(item)
  }

  const run = (action: (id: string) => Promise<void>, afterwards?: () => void): void => {
    setPending(true)
    setActionError(undefined)
    action(chatId).then(
      () => { void source.refresh(); afterwards?.() },
      (error: unknown) => { setActionError(panelActionError(error, t)) },
    ).finally(() => { setPending(false) })
  }

  const chat = snapshot.chat
  const now = snapshot.fetchedAt ?? 0
  const renderItem = (item: HistoryItem) => item.kind === 'event'
    ? <EventRow key={item.seq} item={item} now={now} t={t} />
    : <TurnRow key={item.seq} item={item} now={now} open={openSeq === item.seq} full={fulls[item.seq]} cwd={chat?.cwd} onToggle={toggle} t={t} />
  const unloaded = snapshot.total - newestFirst.length
  const footer = unloaded > 0 && <div style={styles.loadMoreWrap}>
    <span style={styles.sectionCount}>{t('shownOf', { shown: newestFirst.length, total: snapshot.total })}</span>
    <Button size="sm" variant="ghost" onClick={() => { void source.loadMore() }}>{t('loadMore')}</Button>
  </div>
  const focalHandoff = focalTurn === undefined
    ? undefined
    : settledHandoff?.seq === focalTurn.seq
      ? settledHandoff
      : liveHandoffRef.current?.startedAt === focalTurn.startedAt
        ? liveHandoffRef.current
        : undefined
  const inFlightSince = running?.startedAt ?? chat?.inFlight?.startedAt
  const backend = chat !== undefined && (chat.backendCount ?? 1) > 1 && chat.backend !== undefined ? (chat.backendDisplay ?? chat.backend) : undefined
  const turns = chat?.turnCount === undefined ? t('noValue') : String(chat.turnCount)
  const metaItems: readonly ReactNode[] = chat === undefined
    ? []
    : inFlightSince === undefined
      ? [
        ...(backend === undefined ? [] : [backend]),
        t('turns', { count: turns }),
        formatTurnTime(t, { at: chat.lastActive }, now),
        cwdName(chat.cwd),
      ]
      : [
        ...(backend === undefined ? [] : [backend]),
        <LiveElapsed key="elapsed" startedAt={inFlightSince} now={now} t={t} label="inFlightFor" />,
        cwdName(chat.cwd),
      ]
  return (
    <section style={styles.root} aria-label={t('viewDetail', { chatId: short })} data-chat-id={chatId}>
      <MarkdownCompactStyle />
      <header style={styles.headerBar} data-detail-offscreen={!tabVisible ? '' : undefined}>
        <div style={styles.header}>
          <div style={styles.identity}>
            {chat === undefined ? null : <ChatStateDot state={chatDotState(chat, running !== undefined)} still={!tabVisible} />}
            <h2 style={styles.heading} title={identityHint(t, chat, chatId)}>
              {chat?.role !== undefined && chat.role !== '' && chat.instance !== undefined && chat.instance !== '' ? (
                <>
                  {chat.role}
                  <MetaDot style={META_DOT_COMPACT_STYLE} data-detail-instance-sep="" />
                  <span style={styles.headingInstance} data-detail-instance={chat.instance}>{chat.instance}</span>
                </>
              ) : chatName(chat, chatId)}
            </h2>
            {chat?.direct === true ? <Tag tone="neutral"><span data-direct-badge="" title={t('directChatBadgeTitle')}>{t('directChatBadge')}</span></Tag> : null}
          </div>
          <div style={styles.headerActions}>
            {headerAction}
            {!readOnly && close !== undefined && inFlightSince !== undefined && chat?.active === true ? (
              <StopTurnButton key={inFlightSince} disabled={pending} onStop={() => { run(close) }} t={t} />
            ) : null}
            {!readOnly && close !== undefined && purge !== undefined ? (
              <ActionsMenu t={t} disabled={pending || chat === undefined} canRelease={chat?.active === true} inFlight={inFlightSince !== undefined}
                onRelease={() => {
                  // Releasing cancels an in-flight turn: ask first. An idle chat releases at once.
                  if (inFlightSince === undefined) run(close)
                  else setConfirming('release')
                }}
                onDelete={() => { setConfirming('delete') }}
                canDeleteRemote={chat?.remoteDelete === 'supported'} onDeleteRemote={() => { setConfirming('delete-remote') }} />
            ) : null}
          </div>
        </div>
        {chat === undefined
          ? (snapshot.status === 'loading' ? <p style={styles.notice}>{t('loading')}</p> : null)
          : (
            <>
              <p style={styles.meta} title={formatTurnTimeTitle(t, inFlightSince === undefined ? { at: chat.lastActive } : { startedAt: inFlightSince }, now)} data-meta>
                {metaItems.map((entry, idx) => (
                  <Fragment key={idx}>
                    {idx > 0 && <MetaDot data-meta-sep="" />}
                    <span style={styles.metaItem} data-meta-item="">{entry}</span>
                  </Fragment>
                ))}
              </p>
              {!readOnly && settings !== undefined ? (
                <ChatSettings key={chat.connectionId ?? 'released'} chat={chat} actions={settings} t={t} />
              ) : null}
            </>
          )}
      </header>
      <div style={styles.bodyWrap}>
        <div
          ref={scrollRef}
          style={styles.scrollBody}
          data-detail-scroll=""
          onScroll={event => {
            const el = event.currentTarget
            setScrollPaused(el.scrollHeight - el.scrollTop - el.clientHeight > 24)
          }}
        >
          {snapshot.status === 'error' && snapshot.error !== undefined
            ? <p role="alert" style={styles.error}>{t('loadFailed', { message: snapshot.error })}</p>
            : null}
          {actionError === undefined ? null : <p role="alert" style={styles.error}>{actionError}</p>}
          {/* Two-part invariant layout (1.3.1): top EarlierHistory never moves when a turn settles; focal turn sits below. */}
          {(liveFocused || focalTurn !== undefined) && earlierItems.length > 0 && (
            <EarlierHistory open={earlierOpen} toggle={toggleEarlier} items={earlierItems} unloaded={unloaded} footer={footer} renderItem={renderItem} now={now} t={t} />
          )}
          {(liveFocused || focalTurn !== undefined) && earlierItems.length === 0 && footer}
          {workspaces.map(item =>
            <RunningWorkspace key={item.startedAt} item={item} t={t} now={now} chatId={chatId} follow={follow} signal={tabSignal}
              scrollRootRef={scrollRef} scrollPaused={scrollPaused} tabVisible={tabVisible}
              noLongerRunning={item.startedAt !== running?.startedAt}
              focused={liveFocused && item.startedAt === (viewed?.startedAt ?? running?.startedAt)}
              cwd={chat?.cwd}
              onHandoffState={handleHandoffState} />)}
          {!liveFocused && focalTurn !== undefined && (
            <FocalTurnCard
              key={focalTurn.seq}
              item={focalTurn}
              now={now}
              full={fulls[focalTurn.seq]}
              initialPromptOpen={focalHandoff?.promptOpen ?? false}
              fallbackFrame={focalHandoff?.frame}
              initialOpenTools={focalHandoff?.expandedTools}
              cwd={chat?.cwd}
              t={t}
            />
          )}
          {!liveFocused && newerEvents.length > 0 && (
            <ul style={styles.list}>{newerEvents.map(renderItem)}</ul>
          )}
          {!liveFocused && focalTurn === undefined && (
            <>
              {snapshot.status !== 'loading' && newestFirst.length === 0 ? <p style={styles.empty}>{t('noTurns')}</p> : null}
              {newestFirst.length > 0 && (
                <ul style={styles.list}>{newestFirst.map(renderItem)}</ul>
              )}
              {footer}
            </>
          )}
        </div>
        {viewed !== undefined && scrollPaused && (
          <Pill
            style={styles.bottomPill}
            onClick={() => {
              setScrollPaused(false)
              const el = scrollRef.current
              if (el) el.scrollTop = el.scrollHeight
            }}
          >
            {t('liveBottom')}
          </Pill>
        )}
      </div>
      {!readOnly && chat !== undefined && currentSessionId !== undefined && chat.ownerSessionId === currentSessionId
        && (sendMessage !== undefined || steerTurn !== undefined) ? (
        <DetailComposer
          chatId={chatId}
          chat={chat}
          inFlight={inFlightSince !== undefined}
          sendMessage={sendMessage}
          steerTurn={steerTurn}
          openSession={openSession}
          onSubmitted={() => { void source.refresh() }}
          t={t}
        />
      ) : null}
      {!readOnly && close !== undefined && purge !== undefined && (
        <Modal open={confirming !== undefined} onClose={() => { setConfirming(undefined) }} closeLabel={t('dismiss')}
          title={t(confirming === 'release' ? 'stopTurnConfirmTitle' : confirming === 'delete-remote' ? 'remoteDeleteTitle' : 'confirmTitle', { chatId: short, backend: chat?.backendDisplay ?? chat?.backend ?? '' })}
          description={t(confirming === 'release' ? 'releaseConfirmBody' : confirming === 'delete-remote' ? 'remoteDeleteBody' : 'confirmBody', { backend: chat?.backendDisplay ?? chat?.backend ?? '' })}
          footer={(
            <>
              <Button variant="outline" data-modal-autofocus onClick={() => { setConfirming(undefined) }}>{t('cancel')}</Button>
              <Button variant="primary" onClick={() => {
                const kind = confirming
                setConfirming(undefined)
                if (kind === 'release') run(close)
                else if (kind === 'delete-remote') run(async id => { await purge(id, true) }, closeTab)
                else run(async id => { await purge(id) }, closeTab)
              }}>{t(confirming === 'release' ? 'stopTurn' : confirming === 'delete-remote' ? 'remoteDeleteMenu' : 'delete')}</Button>
            </>
          )} />
      )}
    </section>
  )
}

/**
 * Render the detail tab of the chat its address names.
 * @param props - the data-source factory, commands, the tab-info hook, and copy.
 * @returns the detail body.
 */
export function ChatDetail({ useTabInfo, features, sourceFor, settings, currentSessionId, sendMessage, steerTurn, openSession, close, purge, followTurn, t }: ChatDetailProps): ReactNode {
  const { tab } = useTabInfo()
  const chatId = parseChatAddress(tab.contentId)
  if (chatId === undefined) {
    return <section style={styles.root}><div style={styles.scrollBody} data-detail-scroll=""><p role="alert" style={styles.error}>{t('goneTitle')}</p></div></section>
  }
  const tabVisible = tab.visible !== false
  return <PanelFeatureGate source={features} t={t}>{() =>
    <ChatDetailBody key={chatId} chatId={chatId} source={sourceFor(chatId)} tabSignal={tab.signal} tabVisible={tabVisible} follow={tabVisible ? followTurn : undefined} settings={settings}
      currentSessionId={currentSessionId} sendMessage={sendMessage} steerTurn={steerTurn} openSession={openSession} close={close} purge={purge}
      closeTab={() => { tab.actions.close() }} t={t} />
  }</PanelFeatureGate>
}

/** No-op subscription used by {@link ChatDetailTitleText} while its tab is hidden, avoiding background polling (D77). */
const NOOP_SUBSCRIBE = (): (() => void) => () => {}

/**
 * Chip title of a detail tab: the chat's label, else its short id.
 * @param props - the data-source factory and the tab-info hook.
 * @returns the title text.
 */
export function ChatDetailTitle({ useTabInfo, sourceFor, features }: Pick<ChatDetailProps, 'useTabInfo' | 'sourceFor' | 'features'>): ReactNode {
  const { tab } = useTabInfo()
  const chatId = parseChatAddress(tab.contentId)
  if (chatId === undefined) return tab.contentId
  const visible = tab.visible !== false
  return <PanelFeatureGate source={features} fallback={shortChatId(chatId)}>{() =>
    <ChatDetailTitleText chatId={chatId} source={sourceFor(chatId)} visible={visible} />
  }</PanelFeatureGate>
}

function ChatDetailTitleText({ chatId, source, visible }: { readonly chatId: string; readonly source: DetailSource; readonly visible: boolean }): ReactNode {
  const subscribe = visible ? source.subscribe : NOOP_SUBSCRIBE
  const label = useSyncExternalStore(subscribe, () => source.getSnapshot().chat?.label)
  return label ?? shortChatId(chatId)
}
