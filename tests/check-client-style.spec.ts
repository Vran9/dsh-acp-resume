/**
 * D88: verifies the static client-UI style guard (`scripts/check-client-style.mjs`)
 * catches literal `' · '` separators and bare numeric `fontSize` declarations across
 * `src/client/**`, respects explicit plain-text allowlists, and passes cleanly on
 * the current repository.
 * @module dsh-acp-resume/tests/check-client-style.spec
 */
import { describe, expect, it } from 'vitest'
import { checkClientStyle, lintClientSource } from '../scripts/check-client-style.mjs'

describe('check-client-style (D88)', () => {
  it('passes cleanly on the real src/client tree with zero violations', () => {
    expect(checkClientStyle()).toEqual([])
  })

  it('flags literal middle-dot joins in strings, templates, and JSX, while allowing comments, regexes, locales.ts, and explicit plain-text opt-outs', () => {
    const bad = [
      "const a = ['x', 'y'].join(' · ')",
      'const b = `${foo} · ${bar}`',
      'const c = <span>{x} · {y}</span>',
      'const d = <code>k</code> · help text',
    ].join('\n')
    const violations = lintClientSource(bad, 'src/client/Sample.tsx')
    expect(violations.map(v => [v.line, v.rule])).toEqual([
      [1, 'no-middle-dot-join'],
      [2, 'no-middle-dot-join'],
      [3, 'no-middle-dot-join'],
      [4, 'no-middle-dot-join'],
    ])

    const ok = [
      '// doc comment mentioning `foo · bar` is ignored',
      '/* block comment `a · b` is ignored */',
      'const re = /[\\s,，;；·|]/',
      "const title = [a, b].join(' · ') // lint-allow: plain-text-dot (native HTML title tooltip)",
      'const node = <><span>{a}</span><MetaDot /><span>{b}</span></>',
    ].join('\n')
    expect(lintClientSource(ok, 'src/client/Sample.tsx')).toEqual([])

    // `locales.ts` holds localized prose templates and is exempt from the JSX separator rule.
    expect(lintClientSource("export const zh = { hint: 'Enter · Shift+Enter' }", 'src/client/locales.ts')).toEqual([])
  })

  it('flags bare numeric fontSize in TSX while accepting shared tokens and explicit opt-outs', () => {
    const bad = [
      'const s = { a: { fontSize: 12 }, b: { fontSize: 13 } }',
    ].join('\n')
    expect(lintClientSource(bad, 'src/client/Sample.tsx').map(v => v.rule)).toEqual(['no-raw-font-size'])

    const ok = [
      'const s = { a: { fontSize: FONT_SIZE_SMALL }, b: { fontSize: FONT_SIZE_SECONDARY } }',
      'const opt = { fontSize: 12 } // lint-allow: raw-font-size',
    ].join('\n')
    expect(lintClientSource(ok, 'src/client/Sample.tsx')).toEqual([])
  })
})
