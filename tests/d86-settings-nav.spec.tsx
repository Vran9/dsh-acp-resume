// @vitest-environment jsdom
/**
 * D86 tests:
 * - MainMonitor top-bar "插件设置 ↗" and "回所属对话 ↗" use flat borderless ghost link styling
 * - Navigating via `openPluginBundleSettings` sets one-shot focus intent so `BundleConfig`
 *   auto-expands "ACP 会话配置" and scrolls into view (both on fresh mount and when already mounted)
 * - Opening `BundleConfig` directly from the Plugins sidebar keeps both sections collapsed (1.3.2)
 *
 * @module dsh-acp-resume/tests/d86-settings-nav.spec
 */
import type { ReactNode } from 'react'
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('@deepseek-ai/dsh-client-ui-primitives', () => ({
  Button: ({ children, variant, size: _size, icon, ...rest }: Record<string, unknown> & { children?: ReactNode; icon?: ReactNode; variant?: string }) =>
    <button type="button" data-variant={variant ?? 'ghost'} {...rest}>{icon}{children}</button>,
  CodeBlock: ({ code }: { code: string }) => <pre>{code}</pre>,
  CommandText: ({ text }: { text: string }) => <code>{text}</code>,
  DEFAULT_DIFF_MAX_LINES: 16,
  DEFAULT_TERMINAL_MAX_LINES: 16,
  DiffBlock: () => null,
  DisclosureRow: ({ icon, title, open, collapsedContent, onToggle, children }: {
    icon?: ReactNode; title: string; open: boolean; collapsedContent?: ReactNode; onToggle?: () => void; children?: ReactNode
  }) => (
    <div data-disclosure="" data-open={open ? '' : undefined}>
      <button type="button" onClick={onToggle}>{icon}<span>{title}</span>{collapsedContent}</button>
      {open ? children : null}
    </div>
  ),
  FileTypeIcon: () => null,
  IconApiOutlineRegular: () => <svg aria-hidden="true" />,
  IconArchiveOutlineRegular: () => <svg aria-hidden="true" />,
  IconBranchOutlineRegular: () => <svg aria-hidden="true" />,
  IconBrowseOutlineRegular: () => <svg aria-hidden="true" />,
  IconChevronDownOutlineRegular: () => <svg aria-hidden="true" />,
  IconChevronUpOutlineRegular: () => <svg aria-hidden="true" />,
  IconEditOutlineRegular: () => <svg aria-hidden="true" />,
  IconEllipsisOutlineRegular: () => <svg aria-hidden="true" />,
  IconGlobeOutlineRegular: () => <svg aria-hidden="true" />,
  IconLayersOutlineRegular: () => <svg aria-hidden="true" />,
  IconRefreshOutlineRegular: () => <svg aria-hidden="true" />,
  IconSearchOutlineRegular: () => <svg aria-hidden="true" />,
  IconSendOutlineRegular: () => <svg aria-hidden="true" />,
  IconSettingsOutlineRegular: () => <svg aria-hidden="true" />,
  IconSlidersTwoOutlineRegular: () => <svg aria-hidden="true" />,
  IconSparkleRegular: () => <svg aria-hidden="true" />,
  IconStopFillRegular: () => <svg aria-hidden="true" />,
  IconThinkOutlineRegular: () => <svg aria-hidden="true" />,
  IconWarningOutlineRegular: () => <svg aria-hidden="true" />,
  ImageLightbox: () => null,
  Input: ({ icon: _icon, ...rest }: Record<string, unknown> & { icon?: ReactNode }) => <span><input {...rest} /></span>,
  JsonTree: () => null,
  MarkdownText: ({ text }: { text: string }) => <div>{text}</div>,
  Menu: () => null,
  Modal: () => null,
  PathLabel: ({ path }: { path: string }) => <span>{path}</span>,
  Pill: ({ children, onClick }: { children?: ReactNode; onClick?: () => void }) => <button type="button" onClick={onClick}>{children}</button>,
  StateDot: ({ state }: { state: string }) => <span data-state-dot={state} />,
  Switch: ({ checked, onChange, disabled }: { checked?: boolean; onChange?: (v: boolean) => void; disabled?: boolean }) =>
    <input type="checkbox" checked={checked} disabled={disabled} onChange={e => onChange?.(e.target.checked)} />,
  Tag: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  TerminalBlock: () => null,
  TextShimmer: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  UserMessageBubble: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  extractMarkdownPlainText: (text: string) => text,
  languageForPath: () => 'typescript',
  useClipboardCopy: () => ({ copied: false, onCopy: () => {} }),
}))

import { MainMonitor } from '../src/client/MainMonitor.tsx'
import {
  BundleConfig,
  PLUGINS_BUNDLE_NAME,
  SETTINGS_FOCUS_KEY,
  consumeSettingsFocus,
  openPluginBundleSettings,
  type ProfileForms,
  type SettingsForm,
} from '../src/client/ProfileSettings.tsx'
import { zh, type PanelCopyKey, type PanelTranslate } from '../src/client/locales.ts'
import type { ChatsSnapshot, DetailSource, FeatureStore, PanelChat } from '../src/client/face.ts'

afterEach(() => {
  cleanup()
  consumeSettingsFocus()
  vi.restoreAllMocks()
})

const t: PanelTranslate = (key: PanelCopyKey, params?: Record<string, string | number>) => {
  let text = zh[key]
  if (params) for (const [name, value] of Object.entries(params)) text = text.replaceAll(`{${name}}`, String(value))
  return text
}

function makeForm(value: Record<string, unknown>): SettingsForm {
  const snap = { status: 'ready', writable: true, revision: 1, value }
  return {
    getSnapshot: () => snap,
    subscribe: () => () => {},
    mutate: async () => true,
  }
}

function makeForms(): ProfileForms {
  return {
    main: makeForm({ roles: true, workflow: false, defaultBackend: 'kiro' }),
    dispatcher: makeForm({ dispatcherTools: { readOnlyFs: true }, dispatcherPrompt: {} }),
  }
}

const readyFeaturesSnapshot = { status: 'ready' as const, features: { chatToolsEnabled: true, rolesEnabled: true, workflowEnabled: true, startToolName: 'acp_chat_start' } }
const readyFeatures: FeatureStore = { getSnapshot: () => readyFeaturesSnapshot, subscribe: () => () => {} }

describe('D86 monitor header ghost link & settings auto-expand/scroll', () => {
  it('renders MainMonitor header actions ("插件设置 ↗" and "回所属对话 ↗") as borderless ghost text links', () => {
    const chat: PanelChat = {
      chatId: 'chat-d86-1',
      remoteSessionId: 'r1',
      cwd: '/repo',
      active: true,
      lastActive: 1_760_000_000_000,
      ownerSessionId: 'session-aaaa1111-1111-4111-8111-111111111111',
    }
    const snapshot: ChatsSnapshot = { status: 'ready', chats: [chat], fetchedAt: 1_760_000_000_000 }
    const detailSnapshot = { status: 'ready' as const, chat, entries: [], total: 0, fetchedAt: 1_760_000_000_000 }
    const detail: DetailSource = {
      getSnapshot: () => detailSnapshot,
      subscribe: () => () => {},
      refresh: async () => {},
      loadMore: async () => {},
      loadEntry: async seq => ({ seq, kind: 'turn', message: 'm', output: 'o' }),
    }
    const { container } = render(
      <MainMonitor
        useChats={sel => sel(snapshot)}
        features={readyFeatures}
        sourceFor={() => detail}
        openSettings={vi.fn()}
        openSession={vi.fn()}
        t={t}
      />,
    )
    const settingsBtn = container.querySelector('[data-open-plugin-settings]') as HTMLElement
    const backBtn = container.querySelector('[data-open-owner-session]') as HTMLElement
    // Both controls use official `<Button variant="ghost">` + inline `styles.headerLink` (`border: 'none'`, `boxShadow: 'none'`).
    // Official Button styles live in CSS modules (not loaded in jsdom), and jsdom's `cssstyle` expands inline
    // `border: 'none'` to `borderWidth: 'medium'` + `borderStyle: 'none'`. Assert variant + reliable inline intent
    // here; visual `borderTopWidth: 0px` / `boxShadow: none` is verified in real Chromium (`04-monitor-ghost-header.png`).
    expect(settingsBtn.getAttribute('data-variant')).toBe('ghost')
    expect(backBtn.getAttribute('data-variant')).toBe('ghost')
    expect(settingsBtn.style.borderStyle).toBe('none')
    expect(backBtn.style.borderStyle).toBe('none')
    expect(settingsBtn.style.boxShadow).toBe('none')
    expect(backBtn.style.boxShadow).toBe('none')
  })

  it('keeps both sections collapsed when opened directly via Plugins sidebar (1.3.2), without scrolling', () => {
    const scrollSpy = vi.fn()
    HTMLElement.prototype.scrollIntoView = scrollSpy
    const { container } = render(<BundleConfig profileForms={makeForms} t={t} />)
    const mainDisclosure = container.querySelector('[data-config-section="main"] [data-disclosure]') as HTMLElement
    const dispDisclosure = container.querySelector('[data-config-section="dispatcher"] [data-disclosure]') as HTMLElement
    expect(mainDisclosure.hasAttribute('data-open')).toBe(false)
    expect(dispDisclosure.hasAttribute('data-open')).toBe(false)
    expect(scrollSpy).not.toHaveBeenCalled()
  })

  it('auto-expands main settings and scrolls into view once when navigated via openPluginBundleSettings, then clears intent', () => {
    const openBundle = vi.fn()
    const scrollSpy = vi.fn()
    HTMLElement.prototype.scrollIntoView = scrollSpy

    const openSettings = openPluginBundleSettings({ get: name => name === 'pluginNavigation' ? { openBundle } : undefined })
    expect(openSettings).toBeDefined()
    openSettings!()
    expect(openBundle).toHaveBeenCalledWith(PLUGINS_BUNDLE_NAME)
    expect(sessionStorage.getItem(SETTINGS_FOCUS_KEY)).toBe('1')

    // Mounting BundleConfig consumes the one-shot intent, auto-expands main section, and scrolls into view.
    const view1 = render(<BundleConfig profileForms={makeForms} t={t} />)
    expect(view1.container.querySelector('[data-config-section="main"] [data-disclosure]')?.hasAttribute('data-open')).toBe(true)
    expect(view1.container.querySelector('[data-config-section="dispatcher"] [data-disclosure]')?.hasAttribute('data-open')).toBe(false)
    expect(scrollSpy).toHaveBeenCalledWith({ block: 'start', behavior: 'auto' })
    expect(sessionStorage.getItem(SETTINGS_FOCUS_KEY)).toBeNull()
    view1.unmount()

    // Subsequent direct mount (as if user opened Plugins sidebar) stays collapsed again.
    scrollSpy.mockClear()
    const view2 = render(<BundleConfig profileForms={makeForms} t={t} />)
    expect(view2.container.querySelector('[data-config-section="main"] [data-disclosure]')?.hasAttribute('data-open')).toBe(false)
    expect(scrollSpy).not.toHaveBeenCalled()

    // Clicking "Plugin settings ↗" while BundleConfig is already mounted also expands & scrolls via event!
    act(() => { openSettings!() })
    expect(view2.container.querySelector('[data-config-section="main"] [data-disclosure]')?.hasAttribute('data-open')).toBe(true)
    expect(scrollSpy).toHaveBeenCalledWith({ block: 'start', behavior: 'auto' })
  })
})
