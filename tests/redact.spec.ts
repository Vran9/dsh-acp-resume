import { describe, expect, it } from 'vitest'
import { redactDeep, redactSecrets, truncateUtf8 } from '../src/redact.js'

describe('redactSecrets', () => {
  it('masks bearer, sk, AK and key=value credentials', () => {
    const text = 'Authorization: Bearer abcdefghijklmnop password="p@ssw0rd-123456" sk-abcdefghijklmnop api_key=abc123456789'
    const safe = redactSecrets(text)
    expect(safe).not.toContain('abcdefghijklmnop')
    expect(safe).not.toContain('p@ssw0rd-123456')
    expect(safe).not.toContain('abc123456789')
  })

  it('leaves ordinary prose untouched', () => {
    expect(redactSecrets('token 数量为 35，password 字段需要复核')).toBe('token 数量为 35，password 字段需要复核')
  })

  it('redacts nested payloads without changing shape', () => {
    const safe = redactDeep({ role: 'p2r', output: 'Bearer abcdefghijklmnop', nested: [{ token: 'x'.repeat(20) }] })
    expect(safe.role).toBe('p2r')
    expect(JSON.stringify(safe)).not.toContain('abcdefghijklmnop')
  })
})

describe('truncateUtf8', () => {
  it('never splits a multi-byte character past the byte cap', () => {
    const result = truncateUtf8('中文中文中文', 7)
    expect(result.truncated).toBe(true)
    expect(Buffer.byteLength(result.text, 'utf8')).toBeLessThanOrEqual(7)
    expect(result.text).toBe('中文')
  })
})
