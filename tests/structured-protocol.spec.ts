import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  STRUCTURED_RESULT_CAPABILITY,
  extractStructuredResult,
  extractStructuredTask,
  structuredPromptMeta,
  validateStructuredResult,
  validateStructuredTask,
  type StructuredAgentResult,
  type StructuredTaskMeta,
} from '../src/structured-protocol.ts'

const dir = fileURLToPath(new URL('./fixtures/protocol', import.meta.url))
const task = JSON.parse(readFileSync(join(dir, 'task.json'), 'utf8')) as StructuredTaskMeta
const result = JSON.parse(readFileSync(join(dir, 'result.json'), 'utf8')) as StructuredAgentResult

describe('structured Task/Result protocol (shared fixtures)', () => {
  it('accepts the positive shared fixture and extracts from final response _meta', () => {
    expect(validateStructuredTask(task)).toEqual([])
    expect(validateStructuredResult(result, task)).toEqual([])
    const meta = { [STRUCTURED_RESULT_CAPABILITY]: { result } }
    expect(extractStructuredResult(meta)).toEqual(result)
    expect(extractStructuredTask(structuredPromptMeta(task))).toEqual(task)
  })

  it('rejects mismatched correlation, missing fields and non-success payloads', () => {
    expect(validateStructuredResult({ ...result, call_id: 'other' }, task)[0]).toMatchObject({ path: '$.correlation', keyword: 'const' })
    const blocked = { ...result, status: 'blocked', reason: '资料不足' }
    expect(validateStructuredResult(blocked, task)[0]).toMatchObject({ path: '$.output', keyword: 'const' })
    const failed = { ...result, status: 'failed', error: { kind: 'hard', code: 'x', message: 'bad' } }
    expect(validateStructuredResult(failed, task)[0]).toMatchObject({ path: '$.output', keyword: 'const' })
    const empty = { ...result, summary: '  ' }
    expect(validateStructuredResult(empty, task)[0]).toMatchObject({ path: '$.summary', keyword: 'minLength' })
    expect(validateStructuredResult({ ...result, status: 'weird' }, task)[0]).toMatchObject({ path: '$.status', keyword: 'enum' })
    expect(validateStructuredResult(result)).toEqual([])
  })

  it('validates task identity fields and input object', () => {
    expect(validateStructuredTask({ ...task, protocol_version: '0.9', input: null }).map(e => e.path))
      .toEqual(['$.protocol_version', '$.input'])
    expect(validateStructuredTask(null)[0]).toMatchObject({ path: '$', keyword: 'type' })
  })
})
