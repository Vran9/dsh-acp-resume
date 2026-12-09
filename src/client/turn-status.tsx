/**
 * Standalone turn-status widgets (D58 Step 4): `<PlanPanel>`, `<UsageBar>`, and
 * `<CompactionDivider>`. Kept independent from `turn-blocks.tsx` and
 * `ChatDetail.tsx` so they can be wired in cleanly after parallel branches merge.
 * Plan entries keep the agent's order — it is the execution order; priority is
 * only a tag (D58 review #9) — and a markdown plan renders as Markdown.
 * {@link planVisible} / {@link usageVisible} say whether a widget would draw
 * anything, so a caller never mounts an empty frame around it.
 * Every status dot is wrapped in `data-dot-still` (D56 `animation: none`) and no
 * control defines CSS transitions or animations (D55).
 * @module dsh-acp-resume/client/turn-status
 */

import { Fragment, memo, useState, type CSSProperties, type ReactNode } from 'react'
import type { PlanEntryPriority, PlanEntryStatus, TurnPlan, TurnUsage } from '../turn-events.ts'
import { DetailMarkdown } from './detail-markdown.tsx'
import type { PanelTranslate } from './locales.ts'
import {
  FONT_SIZE_SECONDARY,
  FONT_SIZE_SMALL,
  IconChevronDownOutlineRegular,
  IconChevronUpOutlineRegular,
  MetaDot,
  SECONDARY_INLINE_TEXT_STYLE,
  StateDot,
  Tag,
  type StateDotState,
} from './panel-chrome.tsx'

/** Props for {@link PlanPanel}. */
export interface PlanPanelProps {
  readonly plan: TurnPlan | undefined
  /** Initial expanded state (1.4.0: defaults to `false`, collapsed to one progress row matching DSH `TodoPanel`). */
  readonly defaultOpen?: boolean
  readonly t: PanelTranslate
}

/** Props for {@link UsageBar}. */
export interface UsageBarProps {
  readonly usage: TurnUsage | undefined
  readonly t: PanelTranslate
}

/** Props for {@link CompactionDivider}. */
export interface CompactionDividerProps {
  readonly summary: string
  readonly status?: string
  readonly error?: string
  readonly defaultOpen?: boolean
  readonly t: PanelTranslate
}

/** Whether {@link PlanPanel} would draw anything for this plan (absent, removed and empty plans draw nothing). */
export function planVisible(plan: TurnPlan | undefined): plan is Exclude<TurnPlan, { type: 'removed' }> {
  if (plan === undefined || plan.type === 'removed') return false
  if (plan.type === 'markdown') return plan.content.trim() !== ''
  if (plan.type === 'file') return plan.uri.trim() !== ''
  return plan.entries.length > 0
}

/** Whether {@link UsageBar} would draw anything (finite percentage, or finite token counts with positive window; D87). */
export function usageVisible(usage: TurnUsage | undefined): usage is TurnUsage {
  if (usage === undefined) return false
  if (usage.kind === 'percent') {
    return Number.isFinite(usage.usedPercent) && usage.usedPercent >= 0
  }
  return Number.isFinite(usage.used) && usage.used >= 0 && Number.isFinite(usage.size) && usage.size > 0
}

/** Map a plan entry status to an official {@link StateDot} state. */
export function planStatusDot(status: PlanEntryStatus | undefined): StateDotState {
  if (status === 'completed') return 'done'
  if (status === 'in_progress') return 'ongoing'
  return 'idle'
}

function priorityLabel(priority: PlanEntryPriority, t: PanelTranslate): string {
  if (priority === 'high') return t('turnPlanPriorityHigh')
  if (priority === 'medium') return t('turnPlanPriorityMedium')
  return t('turnPlanPriorityLow')
}

function formatRawCount(value: number): string {
  return Math.round(value).toLocaleString('en-US')
}

const styles = {
  // Lightweight de-boxed plan strip (1.3.0/1.4.0): subtle left hairline, default-collapsed to one row (matching DSH TodoPanel).
  planCard: {
    display: 'flex',
    flexDirection: 'column',
    gap: 4,
    padding: '2px 0 2px 10px',
    border: 'none',
    borderLeft: '2px solid var(--dsw-alias-border-l2)',
    background: 'transparent',
    minWidth: 0,
  },
  planToggle: {
    display: 'flex',
    alignItems: 'center',
    gap: 6,
    width: '100%',
    minWidth: 0,
    padding: '2px 0',
    border: 'none',
    background: 'transparent',
    color: 'var(--dsw-alias-label-tertiary)',
    ...SECONDARY_INLINE_TEXT_STYLE,
    textAlign: 'left',
    cursor: 'pointer',
  },
  planTitle: {
    flex: 'none',
    fontWeight: 500,
    color: 'var(--dsw-alias-label-secondary)',
  },
  planDotTight: {
    margin: 0,
  },
  planCount: {
    flex: 'none',
    display: 'inline-flex',
    alignItems: 'center',
    fontSize: FONT_SIZE_SECONDARY,
    fontVariantNumeric: 'tabular-nums',
    color: 'var(--dsw-alias-label-tertiary)',
    whiteSpace: 'nowrap',
  },
  planActive: {
    flex: '1 1 auto',
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontSize: FONT_SIZE_SECONDARY,
    color: 'var(--dsw-alias-label-tertiary)',
  },
  planChevron: {
    flex: 'none',
    marginLeft: 'auto',
    display: 'inline-flex',
    alignItems: 'center',
    color: 'var(--dsw-alias-label-tertiary)',
  },
  planList: {
    listStyle: 'none',
    margin: 0,
    padding: 0,
    display: 'flex',
    flexDirection: 'column',
    gap: 3,
  },
  planRow: {
    display: 'flex',
    alignItems: 'flex-start',
    gap: 6,
    fontSize: FONT_SIZE_SMALL,
    lineHeight: 1.45,
    color: 'var(--dsw-alias-label-secondary)',
  },
  dotWrap: {
    display: 'inline-flex',
    alignItems: 'center',
    height: 17,
    flex: 'none',
  },
  entryText: {
    flex: '1 1 auto',
    minWidth: 0,
    wordBreak: 'break-word',
  },
  entryDone: {
    flex: '1 1 auto',
    minWidth: 0,
    wordBreak: 'break-word',
    color: 'var(--dsw-alias-label-tertiary)',
    textDecoration: 'line-through',
  },
  planMarkdown: {
    fontSize: FONT_SIZE_SMALL,
    minWidth: 0,
    color: 'var(--dsw-alias-label-secondary)',
  },
  planFile: {
    fontSize: FONT_SIZE_SMALL,
    color: 'var(--dsw-alias-label-tertiary)',
    wordBreak: 'break-all',
  },
  // Aligned with DSH ContextMeter (1.3.0 / D87): borderless transparent quiet tail row, 4px rounded bar filled by used%.
  usageRow: {
    display: 'inline-flex',
    alignItems: 'center',
    flexWrap: 'nowrap',
    gap: 6,
    maxWidth: '100%',
    padding: '2px 0',
    border: 'none',
    background: 'transparent',
    fontSize: FONT_SIZE_SMALL,
    lineHeight: 1.4,
    color: 'var(--dsw-alias-label-tertiary)',
    fontVariantNumeric: 'tabular-nums',
    whiteSpace: 'nowrap',
  },
  usageTrack: {
    position: 'relative',
    width: 56,
    height: 4,
    borderRadius: 999,
    background: 'var(--dsw-alias-interactive-bg-hover)',
    flex: 'none',
  },
  usageTrackClip: {
    position: 'absolute',
    inset: 0,
    borderRadius: 999,
    overflow: 'hidden',
  },
  usageFillNormal: {
    display: 'block',
    height: '100%',
    borderRadius: 999,
    background: 'var(--dsw-alias-label-tertiary)',
  },
  usageFillWarn: {
    display: 'block',
    height: '100%',
    borderRadius: 999,
    background: 'var(--dsw-alias-state-warn-primary)',
  },
  usageThreshold: {
    position: 'absolute',
    top: -1,
    bottom: -1,
    width: 1.5,
    marginLeft: -0.75,
    borderRadius: 1,
    background: 'var(--dsw-alias-label-secondary)',
  },
  usageText: {
    color: 'var(--dsw-alias-label-tertiary)',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
  },
  // Aligned with DSH MessageItem.module.css `.compactionRow` (1.3.0): 24px single row + 22px indented body.
  compactionWrap: {
    display: 'flex',
    flexDirection: 'column',
    padding: '2px 0',
  },
  compactionToggle: {
    display: 'flex',
    alignItems: 'center',
    width: '100%',
    minWidth: 0,
    height: 'calc(24px + var(--dsh-content-font-delta, 0px))',
    padding: 0,
    border: 'none',
    background: 'transparent',
    color: 'var(--dsw-alias-label-tertiary)',
    fontSize: 'var(--dsh-content-font-size-secondary, 13px)',
    lineHeight: 'calc(24px + var(--dsh-content-font-delta, 0px))',
    textAlign: 'left',
    cursor: 'pointer',
  },
  compactionLeading: {
    flex: 'none',
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: 'calc(16px + var(--dsh-content-font-delta, 0px))',
    height: 'calc(16px + var(--dsh-content-font-delta, 0px))',
    marginRight: 6,
    color: 'inherit',
  },
  compactionTitle: {
    flex: 'none',
    color: 'inherit',
  },
  compactionBody: {
    padding: '4px 0 4px calc(22px + var(--dsh-content-font-delta, 0px))',
    fontSize: 'var(--dsh-content-font-size-secondary, 13px)',
    lineHeight: 1.5,
    color: 'var(--dsw-alias-label-tertiary)',
    whiteSpace: 'pre-wrap',
    wordBreak: 'break-word',
  },
  compactionError: {
    margin: 0,
    color: 'var(--dsw-alias-state-error-primary)',
  },
  compactionEmpty: {
    margin: 0,
    color: 'var(--dsw-alias-label-tertiary)',
  },
} satisfies Record<string, CSSProperties>

/** Zero-omitting progress summary segments aligned with DSH `TodoPanel.progressLabel` (1.4.0 / D88). */
function planProgressParts(entries: readonly { readonly status?: PlanEntryStatus }[], t: PanelTranslate): readonly string[] {
  let done = 0
  let active = 0
  let pending = 0
  for (const entry of entries) {
    if (entry.status === 'completed') done += 1
    else if (entry.status === 'in_progress') active += 1
    else pending += 1
  }
  return [
    ...(done > 0 ? [t('turnPlanProgressDone', { count: done })] : []),
    ...(active > 0 ? [t('turnPlanProgressActive', { count: active })] : []),
    ...(pending > 0 ? [t('turnPlanProgressPending', { count: pending })] : []),
  ]
}

function firstNonEmptyPreview(text: string): string {
  for (const raw of text.split(/\r?\n/)) {
    const trimmed = raw.trim()
    if (trimmed !== '') return trimmed
  }
  return ''
}

/**
 * Agent plan checklist (or markdown/file plan), collapsed by default to one
 * progress row matching DSH `TodoPanel` (`计划 · N 已完成 · M 进行中 · K 待办`,
 * omitting zero segments and showing the active in-progress item while collapsed).
 * Expanding shows entries in the agent's order with static official {@link StateDot}
 * indicators and a priority tag. Renders nothing when {@link planVisible} says so.
 */
export const PlanPanel = memo(function PlanPanel({ plan, defaultOpen = false, t }: PlanPanelProps): ReactNode {
  const [open, setOpen] = useState(defaultOpen)
  if (!planVisible(plan)) return null
  if (plan.type === 'markdown') {
    const preview = firstNonEmptyPreview(plan.content)
    return (
      <section data-turn-plan="" data-plan-type="markdown" data-open={open ? '' : undefined} style={styles.planCard}>
        <button
          type="button"
          data-plan-toggle=""
          aria-expanded={open}
          onClick={() => { setOpen(v => !v) }}
          style={styles.planToggle}
        >
          <span style={styles.planTitle}>{t('turnPlanHeading')}</span>
          {!open && preview !== '' && (
            <>
              <MetaDot style={styles.planDotTight} data-plan-sep="" />
              <span style={styles.planActive} title={preview}>{preview}</span>
            </>
          )}
          <span style={styles.planChevron} aria-hidden="true">
            {open ? <IconChevronUpOutlineRegular size={12} /> : <IconChevronDownOutlineRegular size={12} />}
          </span>
        </button>
        {open && (
          <div style={styles.planMarkdown} data-plan-markdown=""><DetailMarkdown text={plan.content} t={t} /></div>
        )}
      </section>
    )
  }
  if (plan.type === 'file') {
    return (
      <section data-turn-plan="" data-plan-type="file" data-open={open ? '' : undefined} style={styles.planCard}>
        <button
          type="button"
          data-plan-toggle=""
          aria-expanded={open}
          onClick={() => { setOpen(v => !v) }}
          style={styles.planToggle}
        >
          <span style={styles.planTitle}>{t('turnPlanHeading')}</span>
          {!open && (
            <>
              <MetaDot style={styles.planDotTight} data-plan-sep="" />
              <span style={styles.planActive} title={plan.uri}>{plan.uri}</span>
            </>
          )}
          <span style={styles.planChevron} aria-hidden="true">
            {open ? <IconChevronUpOutlineRegular size={12} /> : <IconChevronDownOutlineRegular size={12} />}
          </span>
        </button>
        {open && <code style={styles.planFile}>{plan.uri}</code>}
      </section>
    )
  }
  const ordered = plan.entries
  const progressParts = planProgressParts(ordered, t)
  const activeEntry = ordered.find(entry => entry.status === 'in_progress')
  return (
    <section data-turn-plan="" data-plan-type="items" data-open={open ? '' : undefined} style={styles.planCard}>
      <button
        type="button"
        data-plan-toggle=""
        aria-expanded={open}
        onClick={() => { setOpen(v => !v) }}
        style={styles.planToggle}
      >
        <span style={styles.planTitle}>{t('turnPlanHeading')}</span>
        <MetaDot style={styles.planDotTight} data-plan-sep="" />
        <span style={styles.planCount} data-plan-progress="">
          {progressParts.map((part, idx) => (
            <Fragment key={idx}>
              {idx > 0 && <MetaDot data-plan-progress-sep="" />}
              <span data-plan-progress-part="">{part}</span>
            </Fragment>
          ))}
        </span>
        {!open && activeEntry !== undefined && (
          <>
            <MetaDot style={styles.planDotTight} data-plan-sep="" />
            <span style={styles.planActive} data-plan-active="" title={activeEntry.content}>{activeEntry.content}</span>
          </>
        )}
        <span style={styles.planChevron} aria-hidden="true">
          {open ? <IconChevronUpOutlineRegular size={12} /> : <IconChevronDownOutlineRegular size={12} />}
        </span>
      </button>
      {open && (
        <ul style={styles.planList}>
          {ordered.map((entry, index) => (
            <li
              key={`${index}:${entry.content}`}
              data-plan-entry=""
              data-status={entry.status ?? 'pending'}
              data-priority={entry.priority}
              style={styles.planRow}
            >
              <span data-dot-still="" style={styles.dotWrap}>
                <StateDot state={planStatusDot(entry.status)} />
              </span>
              <span style={entry.status === 'completed' ? styles.entryDone : styles.entryText}>
                {entry.content}
              </span>
              {entry.priority === undefined ? null : (
                <Tag tone={entry.priority === 'high' ? 'warning' : 'neutral'}>
                  {priorityLabel(entry.priority, t)}
                </Tag>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  )
})

/** Format a 0–100 used percentage: clean integer at `0` or `>= 10%` (matching DSH `ContextMeter`), 1 decimal for `0 < p < 10` so early 1M-window turns stay legible. */
function formatUsedPercent(raw: number): string {
  const clamped = Math.min(100, Math.max(0, raw))
  if (clamped === 0) return '0'
  if (clamped < 10) {
    const rounded = Math.round(clamped * 10) / 10
    return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1)
  }
  return String(Math.round(clamped))
}

/**
 * Single-line context-window usage meter aligned with DSH `ContextMeter` (D87):
 * left-to-right 4px bar filled by used%, single used-percentage readout
 * (`上下文已用 48%` / `48% of context used`), optional auto-compaction threshold
 * tick (kiro `summarizationThreshold`), and raw token counts / threshold / cost
 * in hover `title`. Supports both `tokens` (agy, codex, pre-D87 logs) and
 * `percent` (kiro) records without fabricating token numbers.
 */
export const UsageBar = memo(function UsageBar({ usage, t }: UsageBarProps): ReactNode {
  if (!usageVisible(usage)) return null
  const isPercent = usage.kind === 'percent'
  const rawPercent = isPercent
    ? Math.min(100, Math.max(0, usage.usedPercent))
    : Math.min(100, Math.max(0, (usage.used / usage.size) * 100))
  const fillPercent = Math.round(rawPercent * 10) / 10
  const percentLabel = formatUsedPercent(rawPercent)
  const threshold = isPercent && usage.threshold !== undefined && Number.isFinite(usage.threshold) && usage.threshold > 0 && usage.threshold < 100
    ? usage.threshold
    : undefined
  const warnAt = threshold ?? 85
  const highUsage = rawPercent >= warnAt
  const summary = t('turnUsageLabel', { percent: percentLabel })
  const thresholdLabel = threshold === undefined ? undefined : t('turnUsageThreshold', { percent: formatUsedPercent(threshold) })
  const countsLabel = isPercent ? undefined : `${formatRawCount(usage.used)} / ${formatRawCount(usage.size)}`
  const costLabel = usage.cost === undefined
    ? undefined
    : t('turnUsageCost', { amount: usage.cost.amount, currency: usage.cost.currency })
  const tooltip = [summary, countsLabel, thresholdLabel, costLabel].filter((part): part is string => part !== undefined).join(' · ') // lint-allow: plain-text-dot (native HTML title tooltip)

  return (
    <div
      data-turn-usage=""
      data-usage-kind={isPercent ? 'percent' : 'tokens'}
      data-usage-warn={highUsage ? '' : undefined}
      title={tooltip}
      style={styles.usageRow}
    >
      <span style={styles.usageTrack}>
        <span style={styles.usageTrackClip} aria-hidden="true">
          <span
            data-usage-fill=""
            style={{
              width: `${fillPercent}%`,
              ...(highUsage ? styles.usageFillWarn : styles.usageFillNormal),
            }}
          />
        </span>
        {threshold !== undefined && (
          <span
            data-usage-threshold={String(threshold)}
            title={thresholdLabel}
            style={{ ...styles.usageThreshold, left: `${threshold}%` }}
          />
        )}
      </span>
      <span style={styles.usageText} data-usage-used="">{summary}</span>
    </div>
  )
})

/**
 * Centered timeline divider for context compaction. Collapsed by default;
 * clicking toggles the compaction summary (or error message).
 */
export function CompactionDivider({ summary, status, error, defaultOpen = false, t }: CompactionDividerProps): ReactNode {
  const [open, setOpen] = useState(defaultOpen)
  const label = status === 'in_progress'
    ? t('turnCompactionInProgress')
    : status === 'failed'
      ? t('turnCompactionFailed')
      : t('turnCompactionTitle')
  const trimmed = summary.trim()

  return (
    <div data-turn-compaction="" data-open={open ? '' : undefined} data-status={status} style={styles.compactionWrap}>
      <button
        type="button"
        aria-expanded={open}
        aria-label={label}
        onClick={() => setOpen(prev => !prev)}
        style={styles.compactionToggle}
      >
        <span style={styles.compactionLeading} aria-hidden="true">
          {open ? <IconChevronUpOutlineRegular size={14} /> : <IconChevronDownOutlineRegular size={14} />}
        </span>
        <span style={styles.compactionTitle}>{label}</span>
      </button>
      {open ? (
        <div data-turn-compaction-body="" style={styles.compactionBody}>
          {error !== undefined && error !== '' ? <p style={styles.compactionError}>{error}</p> : null}
          {trimmed !== '' ? (
            <div>{summary}</div>
          ) : (error === undefined || error === '' ? <p style={styles.compactionEmpty}>{t('turnCompactionEmpty')}</p> : null)}
        </div>
      ) : null}
    </div>
  )
}
