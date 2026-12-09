/**
 * Static client-UI style guard (D88):
 * 1. `no-middle-dot-join`: forbids `' · '` / `" · "` / template / JSX middle-dot joins in `src/client/**`
 *    (excluding `locales.ts`). Rendered UI must use the shared `<MetaDot />` component from `panel-chrome.tsx`.
 *    Plain-string-only contexts (native HTML `title`, `aria-label`, pure string time formatters) may opt out
 *    explicitly with `// lint-allow: plain-text-dot`.
 * 2. `no-raw-font-size`: forbids bare numeric `fontSize: <number>` in `src/client/**\/*.tsx` so typography
 *    stays on the shared DSH token ladder (`FONT_SIZE_*` / `SECONDARY_*` in `panel-chrome.tsx`).
 *    Explicit opt-out: `// lint-allow: raw-font-size`.
 *
 * Run via `pnpm check:client-style` (also executed in CI and `prepack`).
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { extname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ALLOW_DOT = 'lint-allow: plain-text-dot'
const ALLOW_FONT = 'lint-allow: raw-font-size'

// Matches `' · '`, `" · "`, template literals containing ` · `, or JSX text ` · ` between nodes.
const MIDDLE_DOT_PATTERNS = [
  /['"`]\s*·\s*['"`]/,
  /['"`][^'"`\n]*\s·\s[^'"`\n]*['"`]/,
  /[}>]\s*·\s*[{<\S]/,
]

const RAW_FONT_SIZE_PATTERN = /\bfontSize\s*:\s*\d+(?:\.\d+)?\b/

/**
 * Strip JS/TS comments while preserving line numbers so doc comments never trigger false positives.
 * Respects single-, double-, and template-quoted strings (not full JS lexer, but handles standard TSX safely).
 */
function stripCommentsPreservingLines(source) {
  let out = ''
  let i = 0
  const n = source.length
  let quote = ''
  while (i < n) {
    const ch = source[i]
    const next = source[i + 1]
    if (quote !== '') {
      out += ch
      if (ch === '\\' && i + 1 < n) {
        out += next
        i += 2
        continue
      }
      if (ch === quote) quote = ''
      i += 1
      continue
    }
    if (ch === '/' && next === '/') {
      while (i < n && source[i] !== '\n') i += 1
      continue
    }
    if (ch === '/' && next === '*') {
      i += 2
      while (i < n && !(source[i] === '*' && source[i + 1] === '/')) {
        if (source[i] === '\n') out += '\n'
        i += 1
      }
      i += 2
      continue
    }
    if (ch === '\'' || ch === '"' || ch === '`') {
      quote = ch
      out += ch
      i += 1
      continue
    }
    out += ch
    i += 1
  }
  return out
}

/**
 * Lint one client source file and return structured violations.
 * @param {string} source - UTF-8 source contents.
 * @param {string} filePath - Repo-relative or display path.
 * @returns {Array<{ file: string; line: number; rule: 'no-middle-dot-join' | 'no-raw-font-size'; snippet: string; message: string }>}
 */
export function lintClientSource(source, filePath) {
  const normalized = filePath.replaceAll('\\', '/')
  const isLocales = normalized.endsWith('/locales.ts') || normalized === 'locales.ts'
  const isTsx = normalized.endsWith('.tsx')
  const rawLines = source.split(/\r?\n/)
  const strippedLines = stripCommentsPreservingLines(source).split(/\r?\n/)
  const violations = []

  for (let index = 0; index < strippedLines.length; index += 1) {
    const rawLine = rawLines[index] ?? ''
    const codeLine = strippedLines[index] ?? ''
    const lineNo = index + 1

    if (!isLocales && !rawLine.includes(ALLOW_DOT)) {
      if (MIDDLE_DOT_PATTERNS.some(pattern => pattern.test(codeLine))) {
        violations.push({
          file: normalized,
          line: lineNo,
          rule: 'no-middle-dot-join',
          snippet: rawLine.trim(),
          message: 'Use shared <MetaDot /> from src/client/panel-chrome.tsx instead of literal " · " separators (or add // lint-allow: plain-text-dot for native HTML title/aria-label strings).',
        })
      }
    }

    if (isTsx && !rawLine.includes(ALLOW_FONT) && RAW_FONT_SIZE_PATTERN.test(codeLine)) {
      violations.push({
        file: normalized,
        line: lineNo,
        rule: 'no-raw-font-size',
        snippet: rawLine.trim(),
        message: 'Use shared FONT_SIZE_* / SECONDARY_* tokens from src/client/panel-chrome.tsx instead of bare numeric fontSize.',
      })
    }
  }

  return violations
}

function collectClientFiles(dir) {
  const files = []
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    const st = statSync(full)
    if (st.isDirectory()) {
      files.push(...collectClientFiles(full))
    } else {
      const ext = extname(full)
      if (ext === '.ts' || ext === '.tsx') files.push(full)
    }
  }
  return files.sort()
}

/**
 * Scan every `.ts` / `.tsx` file under `src/client/` and return all violations.
 * @param {string} [rootDir] - Repository root directory.
 */
export function checkClientStyle(rootDir = resolve(fileURLToPath(new URL('..', import.meta.url)))) {
  const clientDir = join(rootDir, 'src', 'client')
  const violations = []
  for (const absPath of collectClientFiles(clientDir)) {
    const relPath = relative(rootDir, absPath)
    const source = readFileSync(absPath, 'utf8')
    violations.push(...lintClientSource(source, relPath))
  }
  return violations
}

const isMain = process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  const violations = checkClientStyle()
  if (violations.length > 0) {
    for (const v of violations) {
      console.error(`${v.file}:${v.line} [${v.rule}] ${v.message}\n  ${v.snippet}`)
    }
    console.error(`\nFound ${violations.length} client style violation(s).`)
    process.exitCode = 1
  }
}
