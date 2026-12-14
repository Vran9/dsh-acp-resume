/**
 * Conservative secret masking for anything that leaves the ACP boundary:
 * persisted turn/workflow logs, webhook payloads, and text returned to the
 * DSH main agent. Keep the patterns narrow so ordinary security prose is not
 * rewritten.
 */
const PATTERNS: readonly [RegExp, string][] = [
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [REDACTED]'],
  [/\bsk-[A-Za-z0-9_-]{12,}\b/g, 'sk-[REDACTED]'],
  [/\bAKIA[0-9A-Z]{16}\b/g, 'AKIA[REDACTED]'],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, '[REDACTED_JWT]'],
  [
    /\b(api[_-]?key|access[_-]?key|secret[_-]?key|client[_-]?secret|password|passwd|token)\b(\s*[:=]\s*)(["']?)[^\s"',}]{6,}\3/gi,
    '$1$2$3[REDACTED]$3',
  ],
]

export function redactSecrets(text: string): string {
  let value = text
  for (const [pattern, replacement] of PATTERNS) value = value.replace(pattern, replacement)
  return value
}

export function truncateUtf8(text: string, maxBytes: number): { text: string; truncated: boolean } {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return { text, truncated: false }
  let low = 0
  let high = text.length
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    if (Buffer.byteLength(text.slice(0, mid), 'utf8') <= maxBytes) low = mid
    else high = mid - 1
  }
  return { text: text.slice(0, low), truncated: true }
}

export function redactDeep<T>(value: T, seen = new WeakMap<object, unknown>()): T {
  if (typeof value === 'string') return redactSecrets(value) as T
  if (value === null || typeof value !== 'object') return value
  const object = value as unknown as object
  const prior = seen.get(object)
  if (prior !== undefined) return prior as T
  if (Array.isArray(value)) {
    const array: unknown[] = []
    seen.set(object, array)
    for (const item of value) array.push(redactDeep(item, seen))
    return array as T
  }
  const proto = Object.getPrototypeOf(object)
  // Preserve Date, Buffer/Uint8Array, class instances and other opaque values.
  if (proto !== Object.prototype && proto !== null) return value
  const result: Record<string, unknown> = {}
  seen.set(object, result)
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    result[key] = redactDeep(item, seen)
  }
  return result as T
}
