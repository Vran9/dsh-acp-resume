// @vitest-environment jsdom
/**
 * Standalone D58 Step 4 turn-status widgets (`PlanPanel`, `UsageBar`,
 * `CompactionDivider`): agent order kept (priority only tagged, D58 review #9),
 * markdown plans through the official Markdown renderer, static `StateDot` wrapping
 * (`data-dot-still`, D56), raw context-window counts + remaining percentage,
 * collapsible centered compaction divider, and zh/en `turn*` locale parity.
 * @module dsh-acp-resume/tests/turn-status.spec
 */

import { type ReactNode } from 'react'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { en, zh, type PanelCopyKey, type PanelTranslate } from '../src/client/locales.ts'
import { CompactionDivider, PlanPanel, UsageBar, planStatusDot, planVisible, usageVisible } from '../src/client/turn-status.tsx'

vi.mock('@deepseek-ai/dsh-client-ui-primitives', () => ({
  Button: ({ children, ...rest }: Record<string, unknown> & { children?: ReactNode }) => <button type="button" {...rest}>{children}</button>,
  DisclosureRow: () => null,
  IconArchiveOutlineRegular: () => <svg data-icon="archive" aria-hidden="true" />,
  IconChevronDownOutlineRegular: () => <svg data-icon="chevron-down" aria-hidden="true" />,
  IconChevronUpOutlineRegular: () => <svg data-icon="chevron-up" aria-hidden="true" />,
  IconEllipsisOutlineRegular: () => <svg data-icon="ellipsis" aria-hidden="true" />,
  IconRefreshOutlineRegular: () => <svg data-icon="refresh" aria-hidden="true" />,
  IconSettingsOutlineRegular: () => <svg data-icon="settings" aria-hidden="true" />,
  IconSlidersTwoOutlineRegular: () => <svg data-icon="sliders" aria-hidden="true" />,
  IconStopFillRegular: () => <svg data-icon="stop" aria-hidden="true" />,
  IconWarningOutlineRegular: () => <svg data-icon="warning" aria-hidden="true" />,
  Input: () => null,
  MarkdownText: ({ text }: { text: string }) => <div data-md="">{text}</div>,
  Menu: () => null,
  Modal: () => null,
  Pill: () => null,
  StateDot: ({ state }: { state: string }) => <span data-state-dot="" data-state={state} aria-hidden="true" />,
  Switch: () => null,
  Tag: ({ children, tone }: { children?: ReactNode; tone?: string }) => <span data-tag="" data-tone={tone}>{children}</span>,
  TextShimmer: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  extractMarkdownPlainText: (text: string) => text,
  useClipboardCopy: () => ({ copied: false, onCopy: () => {} }),
}))

afterEach(() => {
  cleanup()
})

function makeTranslator(dict: Readonly<Record<PanelCopyKey, string>>): PanelTranslate {
  return (key, params) => {
    let text = dict[key]
    if (params !== undefined) {
      for (const [name, value] of Object.entries(params)) {
        text = text.replaceAll(`{${name}}`, String(value))
      }
    }
    return text
  }
}

const tZh = makeTranslator(zh)
const tEn = makeTranslator(en)

describe('PlanPanel (D58 Step 4)', () => {
  it('keeps the agent\'s step order (priority is only a tag), maps statuses to static StateDot wrapped in data-dot-still, and shows completion count', () => {
    const entries = [
      { content: '低优先级 A', status: 'pending' as const, priority: 'low' as const },
      { content: '未设优先级', priority: undefined },
      { content: '高优先级 1', status: 'completed' as const, priority: 'high' as const },
      { content: '中优先级', status: 'in_progress' as const, priority: 'medium' as const },
      { content: '高优先级 2', status: 'pending' as const, priority: 'high' as const },
    ]
    expect([planStatusDot('completed'), planStatusDot('in_progress'), planStatusDot('pending'), planStatusDot(undefined)])
      .toEqual(['done', 'ongoing', 'idle', 'idle'])

    const { container } = render(<PlanPanel plan={{ type: 'items', planId: 'p1', entries }} t={tZh} />)
    // 1.4.0: starts collapsed to 1 row with zero-omitting counts and active in-progress item snippet.
    const toggle = container.querySelector('[data-plan-toggle]') as HTMLElement
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    const progress = container.querySelector('[data-plan-progress]') as HTMLElement
    expect(progress.textContent).not.toContain('·')
    expect([...progress.querySelectorAll('[data-plan-progress-part]')].map(el => el.textContent)).toEqual(['1 已完成', '1 进行中', '3 待办'])
    expect(progress.querySelectorAll('[data-plan-progress-sep][data-shimmer-decoration]')).toHaveLength(2)
    expect(progress.style.fontSize).toBe('var(--dsh-content-font-size-secondary, 13px)')
    expect(container.querySelector('[data-plan-active]')?.textContent).toBe('中优先级')
    expect(container.querySelectorAll('[data-plan-entry]')).toHaveLength(0)

    // Clicking toggle expands full ordered list with static StateDot indicators.
    fireEvent.click(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    const rows = [...container.querySelectorAll('[data-plan-entry]')]
    expect(rows.map(row => row.textContent)).toEqual([
      '低优先级 A低',
      '未设优先级',
      '高优先级 1高',
      '中优先级中',
      '高优先级 2高',
    ])
    const dots = [...container.querySelectorAll('[data-state-dot]')]
    expect(dots.map(dot => dot.getAttribute('data-state'))).toEqual(['idle', 'idle', 'done', 'ongoing', 'idle'])
    // D56: every StateDot must sit inside data-dot-still so animations stay off.
    for (const dot of dots) {
      expect(dot.closest('[data-dot-still]')).not.toBeNull()
    }
  })

  it('renders nothing when plan is absent, removed, or empty, and renders markdown/file variants', () => {
    const { container, rerender } = render(<PlanPanel plan={undefined} t={tZh} />)
    expect(container.innerHTML).toBe('')

    rerender(<PlanPanel plan={{ type: 'removed', planId: 'p1' }} t={tZh} />)
    expect(container.innerHTML).toBe('')

    rerender(<PlanPanel plan={{ type: 'items', entries: [] }} t={tZh} />)
    expect(container.innerHTML).toBe('')

    rerender(<PlanPanel plan={{ type: 'markdown', planId: 'p2', content: '1. 读代码\n2. 写测试' }} t={tZh} />)
    expect(container.querySelector('[data-turn-plan]')?.getAttribute('data-plan-type')).toBe('markdown')
    expect(container.querySelector('[data-plan-markdown]')).toBeNull()
    fireEvent.click(container.querySelector('[data-plan-toggle]') as HTMLElement)
    // A markdown plan goes through the official Markdown renderer, not a <pre>.
    expect(container.querySelector('[data-plan-markdown] [data-md]')?.textContent).toBe('1. 读代码\n2. 写测试')
    expect(container.querySelector('pre')).toBeNull()

    rerender(<PlanPanel plan={{ type: 'markdown', planId: 'p2', content: '  ' }} t={tZh} />)
    expect(container.innerHTML).toBe('')

    rerender(<PlanPanel plan={{ type: 'file', planId: 'p3', uri: 'file:///repo/plan.md' }} t={tEn} />)
    expect(container.querySelector('[data-turn-plan]')?.getAttribute('data-plan-type')).toBe('file')
    expect(container.textContent).toContain('file:///repo/plan.md')
  })

  it('omits zero-count segments in the collapsed 1-row progress summary (1.4.0)', () => {
    const { container, rerender } = render(
      <PlanPanel plan={{ type: 'items', entries: [{ content: '完成步骤', status: 'completed' }] }} t={tZh} />,
    )
    expect(container.querySelector('[data-plan-progress]')?.textContent).toBe('1 已完成')
    expect(container.querySelector('[data-plan-active]')).toBeNull()

    rerender(
      <PlanPanel plan={{ type: 'items', entries: [{ content: 'Run tests', status: 'in_progress' }, { content: 'Ship', status: 'pending' }] }} t={tEn} />,
    )
    const enProgress = container.querySelector('[data-plan-progress]') as HTMLElement
    expect(enProgress.textContent).not.toContain('·')
    expect([...enProgress.querySelectorAll('[data-plan-progress-part]')].map(el => el.textContent)).toEqual(['1 in progress', '1 pending'])
    expect(enProgress.querySelectorAll('[data-plan-progress-sep][data-shimmer-decoration]')).toHaveLength(1)
    expect(container.querySelector('[data-plan-active]')?.textContent).toBe('Run tests')
  })
})

describe('visibility predicates (D58 review #7)', () => {
  it('say exactly when a widget draws something, so callers mount no empty frame', () => {
    expect([undefined, { type: 'removed', planId: 'p' }, { type: 'items', entries: [] }, { type: 'markdown', planId: 'p', content: ' ' }, { type: 'file', planId: 'p', uri: '' }]
      .map(plan => planVisible(plan as never))).toEqual([false, false, false, false, false])
    expect(planVisible({ type: 'items', entries: [{ content: 'a' }] })).toBe(true)
    expect([
      undefined,
      { used: 1, size: 0 },
      { used: Number.NaN, size: 10 },
      { used: 1, size: 10 },
      { kind: 'tokens', used: 1, size: 10 },
      { kind: 'percent', usedPercent: -1 },
      { kind: 'percent', usedPercent: Number.NaN },
      { kind: 'percent', usedPercent: 0 },
      { kind: 'percent', usedPercent: 1.4, threshold: 80 },
    ].map(usage => usageVisible(usage as never)))
      .toEqual([false, false, false, true, true, false, false, true, true])
  })
})

describe('UsageBar (D58 Step 4 / D87)', () => {
  it('aligns with DSH ContextMeter used-percentage copy, warning tone, and raw counts + cost in title (tokens & legacy)', () => {
    const { container, rerender } = render(
      <UsageBar usage={{ kind: 'tokens', used: 12_000, size: 200_000, cost: { amount: 0.12, currency: 'USD' } }} t={tZh} />,
    )
    const root = container.querySelector('[data-turn-usage]') as HTMLElement
    expect(root).not.toBeNull()
    expect(root.hasAttribute('data-usage-warn')).toBe(false)
    expect(container.querySelector('[data-usage-used]')?.textContent).toBe('上下文已用 6%')
    expect(container.querySelector('[data-usage-threshold]')).toBeNull()
    expect(root.getAttribute('title')).toBe('上下文已用 6% · 12,000 / 200,000 · 费用 0.12 USD')

    // Legacy tokens record without `kind`, >=85% used triggers warning tone and English ContextMeter copy.
    rerender(<UsageBar usage={{ used: 90_000, size: 100_000 }} t={tEn} />)
    const warnRoot = container.querySelector('[data-turn-usage]') as HTMLElement
    expect(warnRoot.hasAttribute('data-usage-warn')).toBe(true)
    expect(container.querySelector('[data-usage-used]')?.textContent).toBe('90% of context used')
    expect(warnRoot.getAttribute('title')).toBe('90% of context used · 90,000 / 100,000')
    expect(container.querySelector('[data-usage-threshold]')).toBeNull()
  })

  it('renders Kiro percent usage with one-decimal low values, threshold tick mark, and threshold-aware warning (D87)', () => {
    const { container, rerender } = render(
      <UsageBar usage={{ kind: 'percent', usedPercent: 1.3926, threshold: 80 }} t={tZh} />,
    )
    const root = container.querySelector('[data-turn-usage]') as HTMLElement
    expect(root.hasAttribute('data-usage-warn')).toBe(false)
    expect(container.querySelector('[data-usage-used]')?.textContent).toBe('上下文已用 1.4%')
    expect(root.getAttribute('title')).toBe('上下文已用 1.4% · 到 80% 自动压缩')
    const tick = container.querySelector('[data-usage-threshold="80"]') as HTMLElement
    expect(tick).not.toBeNull()
    expect(tick.style.left).toBe('80%')
    expect(tick.getAttribute('title')).toBe('到 80% 自动压缩')

    // Reaching threshold triggers warning tone even below 85%.
    rerender(<UsageBar usage={{ kind: 'percent', usedPercent: 80, threshold: 80 }} t={tEn} />)
    const warnRoot = container.querySelector('[data-turn-usage]') as HTMLElement
    expect(warnRoot.hasAttribute('data-usage-warn')).toBe(true)
    expect(container.querySelector('[data-usage-used]')?.textContent).toBe('80% of context used')
    expect(container.querySelector('[data-usage-threshold="80"]')?.getAttribute('title')).toBe('Auto-compacts at 80%')
  })

  it('renders nothing when usage is absent, size is non-positive, or percent is invalid', () => {
    const { container, rerender } = render(<UsageBar usage={undefined} t={tZh} />)
    expect(container.innerHTML).toBe('')
    rerender(<UsageBar usage={{ used: 10, size: 0 }} t={tZh} />)
    expect(container.innerHTML).toBe('')
    rerender(<UsageBar usage={{ kind: 'percent', usedPercent: -5 }} t={tZh} />)
    expect(container.innerHTML).toBe('')
  })
})

describe('CompactionDivider (D58 Step 4)', () => {
  it('renders a centered divider collapsed by default and toggles the summary body on click', () => {
    render(<CompactionDivider summary="保留了核心结论与修改文件清单。" status="completed" t={tZh} />)
    const toggle = screen.getByRole('button', { name: '已压缩上下文' })
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(screen.queryByText('保留了核心结论与修改文件清单。')).toBeNull()

    fireEvent.click(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect(screen.getByText('保留了核心结论与修改文件清单。')).not.toBeNull()

    fireEvent.click(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(screen.queryByText('保留了核心结论与修改文件清单。')).toBeNull()
  })

  it('shows in-progress / failed labels, error text, and empty-summary fallback', () => {
    const { rerender } = render(<CompactionDivider summary="" status="in_progress" t={tEn} />)
    const progressBtn = screen.getByRole('button', { name: 'Compacting context' })
    fireEvent.click(progressBtn)
    expect(screen.getByText('No compaction summary')).not.toBeNull()

    rerender(<CompactionDivider summary="" status="failed" error="context limit exceeded" defaultOpen t={tZh} />)
    expect(screen.getByRole('button', { name: '上下文压缩失败' })).not.toBeNull()
    expect(screen.getByText('context limit exceeded')).not.toBeNull()
  })
})

describe('turn* locales parity (D58 Step 4)', () => {
  it('defines matching non-empty zh and en strings for every turn* key', () => {
    const zhTurnKeys = Object.keys(zh).filter(k => k.startsWith('turn')).sort()
    const enTurnKeys = Object.keys(en).filter(k => k.startsWith('turn')).sort()
    expect(zhTurnKeys).toEqual(enTurnKeys)
    expect(zhTurnKeys.length).toBeGreaterThanOrEqual(11)
    for (const key of zhTurnKeys) {
      expect(zh[key as PanelCopyKey].trim().length).toBeGreaterThan(0)
      expect(en[key as PanelCopyKey].trim().length).toBeGreaterThan(0)
    }
  })
})

describe('1.3.0 lightweight status widgets', () => {
  it('renders borderless transparent UsageBar, de-boxed left-hairline PlanPanel, and 24px left-aligned CompactionDivider', () => {
    const { container: usageBox } = render(<UsageBar usage={{ used: 12_000, size: 100_000, remaining: 88_000 }} t={tZh} />)
    const usageEl = usageBox.querySelector('[data-turn-usage]') as HTMLElement
    expect(usageEl.style.background).toBe('transparent')
    expect(usageEl.style.borderStyle).toBe('none')

    const { container: planBox } = render(<PlanPanel plan={{ entries: [{ content: '核实状态', status: 'in_progress' }] }} t={tZh} />)
    const planEl = planBox.querySelector('[data-turn-plan]') as HTMLElement
    expect(planEl.style.background).toBe('transparent')
    expect(planEl.style.borderLeft).toContain('2px solid')

    const { container: compBox } = render(<CompactionDivider summary="已摘要" status="completed" defaultOpen t={tZh} />)
    const compEl = compBox.querySelector('[data-turn-compaction]') as HTMLElement
    const btn = compEl.querySelector('button') as HTMLElement
    expect(btn.style.height).toContain('24px')
    expect((compEl.querySelector('[data-turn-compaction-body]') as HTMLElement).style.padding).toContain('22px')
  })
})
