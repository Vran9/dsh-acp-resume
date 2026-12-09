/** Safe Markdown bodies and plain-text excerpts for the ACP detail tab. @module */
import { MarkdownText, MARKDOWN_COMPACT_CLASS, cleanPreviewResult, useMarkdownLabels } from './panel-chrome.tsx'
import type { PanelTranslate } from './locales.ts'

/** Extract readable lines before applying the narrow sidebar's excerpt limits. */
export function detailPreview(text: string, maxLines: number) {
  return cleanPreviewResult(text, { maxLines, maxChars: 200 })
}

/** Stable labels retain the official streaming renderer's block cache; `compact` matches DSH ReasoningContent. */
export function DetailMarkdown({ text, t, streaming = false, variant = 'body' }: {
  text: string
  t: PanelTranslate
  streaming?: boolean
  variant?: 'body' | 'compact'
}) {
  const labels = useMarkdownLabels(t)
  return <div className={MARKDOWN_COMPACT_CLASS}>
    <MarkdownText text={text} variant={variant} streaming={streaming} omitHtml={true} labels={labels} />
  </div>
}
