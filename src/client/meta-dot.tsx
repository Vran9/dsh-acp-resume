/**
 * Zero-dependency DSH 2×2 circular separator dot (D76 / D86 / D88 / D90).
 * Split out of `panel-chrome.tsx` so lightweight client surfaces like
 * `tool-view.tsx` can render the exact same `MetaDot` without pulling in the
 * sidebar's full primitive barrel.
 * @module dsh-acp-resume/client/meta-dot
 */

import type { CSSProperties, HTMLAttributes, ReactNode } from 'react'

/** Shared DSH 2×2 circular dot separator style (D76 / D86 / D88): aligns with ReasoningRow / ToolRow. */
export const META_DOT_STYLE: CSSProperties = {
  flex: 'none',
  width: 2,
  height: 2,
  borderRadius: 1,
  margin: '0 8px',
  background: 'var(--dsw-alias-label-caption)',
}

/** Inline-block variant of {@link META_DOT_STYLE} for wrapping multi-line inline prose (help text, event rows). */
export const META_DOT_INLINE_STYLE: CSSProperties = {
  ...META_DOT_STYLE,
  display: 'inline-block',
  verticalAlign: 'middle',
}

/** Compact inline-block dot separator for tight name pairs like `role · instance` (D90). */
export const META_DOT_COMPACT_STYLE: CSSProperties = {
  ...META_DOT_INLINE_STYLE,
  margin: '0 6px',
}

/** Shared DSH 2×2 circular separator dot carrying `data-shimmer-decoration` (D76 / D86). */
export function MetaDot({ style, ...rest }: HTMLAttributes<HTMLSpanElement>): ReactNode {
  return (
    <span
      {...rest}
      style={style === undefined ? META_DOT_STYLE : { ...META_DOT_STYLE, ...style }}
      data-shimmer-decoration=""
      aria-hidden="true"
    />
  )
}
