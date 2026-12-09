/**
 * Turn log unit tests (D18): append/read round trip with seq, caps on message
 * and answer text, tolerance of garbage and cut-off lines (and a clean new
 * line after one), seq continuity across instances and trims, the trim to the
 * newest 200 entries, removal, and the never-throw guarantee of a failing
 * write (warned, contained, even from a throwing sink). Structured turns
 * (D58): older lines read without `blocks`, binary content is written as
 * references only, oversized blocks are dropped from the back within 128 KiB,
 * and text-only turns store no blocks. Keyless; no model.
 *
 * @module dsh-acp-resume/tests/turn-log.spec
 */

import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { FINAL_TEXT_RESERVE_BYTES, MESSAGE_MAX_CHARS, OUTPUT_MAX_CHARS, RECORD_MAX_BYTES, RETAINED_ENTRIES, TurnLog, type LogEntryInput, type LoggedBlock, type TurnRecord } from '../src/turn-log.ts'
import { ERROR_NOTE_MAX, TOOL_CONTENT_MAX, TurnTimeline, type TurnBlock } from '../src/turn-events.ts'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function setup(): { dir: string; log: TurnLog; warnings: string[] } {
  const root = mkdtempSync(join(tmpdir(), 'acp-resume-turnlog-'))
  dirs.push(root)
  const dir = join(root, 'turns')
  const warnings: string[] = []
  return { dir, log: new TurnLog(dir, m => warnings.push(m)), warnings }
}

const turn = (message = 'm', over: Partial<Extract<LogEntryInput, { kind: 'turn' }>> = {}): LogEntryInput => ({
  kind: 'turn', startedAt: 1000, at: 2000, message, output: `a:${message}`, stopReason: 'completed', freshSession: false, ...over,
})

describe('TurnLog', () => {
  it('reads nothing for a chat without a log, and creates the directory only on the first append', () => {
    const { dir, log } = setup()
    expect(log.read('chat-a')).toEqual([])
    expect(existsSync(dir)).toBe(false)
    log.append('chat-a', turn())
    expect(existsSync(join(dir, 'chat-a.jsonl'))).toBe(true)
  })

  it('round-trips turns and events oldest first with consecutive seq per chat', () => {
    const { log } = setup()
    log.append('chat-a', turn('one'))
    log.append('chat-a', { kind: 'event', event: 'session-lost', at: 3000, error: 'gone' })
    log.append('chat-a', turn('two', { freshSession: true, diagnostic: 'stage: prompt' }))
    log.append('chat-b', turn('other'))
    expect(log.read('chat-a')).toEqual([
      { v: 1, seq: 1, kind: 'turn', startedAt: 1000, at: 2000, message: 'one', output: 'a:one', stopReason: 'completed', freshSession: false },
      { v: 1, seq: 2, kind: 'event', event: 'session-lost', at: 3000, error: 'gone' },
      { v: 1, seq: 3, kind: 'turn', startedAt: 1000, at: 2000, message: 'two', output: 'a:two', stopReason: 'completed', freshSession: true, diagnostic: 'stage: prompt' },
    ])
    expect(log.read('chat-b').map(e => e.seq)).toEqual([1])
  })

  it('writes one JSON object per line', () => {
    const { dir, log } = setup()
    log.append('chat-a', turn('x\ny'))
    const raw = readFileSync(join(dir, 'chat-a.jsonl'), 'utf8')
    expect(raw.endsWith('\n')).toBe(true)
    expect(raw.trimEnd().split('\n')).toHaveLength(1)
    expect(JSON.parse(raw).message).toBe('x\ny')
  })

  it('caps message and answer text and says so; text within the cap carries no flag', () => {
    const { log } = setup()
    log.append('chat-a', turn('m'.repeat(MESSAGE_MAX_CHARS + 5), { output: 'o'.repeat(OUTPUT_MAX_CHARS + 9) }))
    log.append('chat-a', turn('m'.repeat(MESSAGE_MAX_CHARS), { output: 'o'.repeat(OUTPUT_MAX_CHARS) }))
    const [cut, whole] = log.read('chat-a') as [Extract<ReturnType<TurnLog['read']>[number], { kind: 'turn' }>, Extract<ReturnType<TurnLog['read']>[number], { kind: 'turn' }>]
    expect(cut.message).toHaveLength(MESSAGE_MAX_CHARS)
    expect(cut.output).toHaveLength(OUTPUT_MAX_CHARS)
    expect(cut.messageTruncated).toBe(true)
    expect(cut.outputTruncated).toBe(true)
    expect(whole.message).toHaveLength(MESSAGE_MAX_CHARS)
    expect(whole).not.toHaveProperty('messageTruncated')
    expect(whole).not.toHaveProperty('outputTruncated')
  })

  it('never splits a surrogate pair when it cuts', () => {
    const { log } = setup()
    log.append('chat-a', turn('😀'.repeat(MESSAGE_MAX_CHARS)))
    const [entry] = log.read('chat-a')
    const message = (entry as { message: string }).message
    expect(Array.from(message)).toHaveLength(MESSAGE_MAX_CHARS)
    expect(message.endsWith('😀')).toBe(true)
  })

  it('caps a reconnect-failed event message and its error line', () => {
    const { log } = setup()
    log.append('chat-a', { kind: 'event', event: 'reconnect-failed', at: 1, message: 'm'.repeat(MESSAGE_MAX_CHARS + 1), error: 'e'.repeat(5000) })
    const [entry] = log.read('chat-a') as [{ message: string; messageTruncated?: true; error: string }]
    expect(entry.message).toHaveLength(MESSAGE_MAX_CHARS)
    expect(entry.messageTruncated).toBe(true)
    expect(entry.error).toHaveLength(2000)
  })

  it('skips lines that are not entries and keeps the rest', () => {
    const { dir, log } = setup()
    log.append('chat-a', turn('keep1'))
    appendFileSync(join(dir, 'chat-a.jsonl'), 'not json\n{"v":2,"seq":9,"kind":"turn","at":1}\n[1,2]\n\n{"v":1,"seq":"x","kind":"turn","at":1}\n')
    appendFileSync(join(dir, 'chat-a.jsonl'), `${JSON.stringify({ v: 1, seq: 7, kind: 'event', event: 'session-lost', at: 5 })}\n`)
    expect(log.read('chat-a').map(e => e.seq)).toEqual([1, 7])
  })

  it('survives a cut-off last line: the next append starts a new line and seq continues after the highest readable one', () => {
    const { dir } = setup()
    mkdirSync(dir, { recursive: true })
    const file = join(dir, 'chat-a.jsonl')
    writeFileSync(file, `${JSON.stringify({ v: 1, seq: 4, kind: 'event', event: 'session-lost', at: 1 })}\n{"v":1,"seq":5,"ki`)
    const log = new TurnLog(dir)
    log.append('chat-a', turn('after the crash'))
    const entries = log.read('chat-a')
    expect(entries.map(e => e.seq)).toEqual([4, 5])
    expect((entries[1] as { message: string }).message).toBe('after the crash')
  })

  it('continues seq across instances over the same directory', () => {
    const { dir, log } = setup()
    log.append('chat-a', turn('1'))
    log.append('chat-a', turn('2'))
    const next = new TurnLog(dir)
    next.append('chat-a', turn('3'))
    expect(next.read('chat-a').map(e => e.seq)).toEqual([1, 2, 3])
  })

  it('trims to the newest 200 entries once past 400, keeping seq monotonic', () => {
    const { dir, log } = setup()
    for (let i = 1; i <= 400; i += 1) log.append('chat-a', turn(`t${i}`))
    expect(log.read('chat-a')).toHaveLength(400)
    log.append('chat-a', turn('t401'))
    const kept = log.read('chat-a')
    expect(kept).toHaveLength(RETAINED_ENTRIES)
    expect(kept[0]?.seq).toBe(202)
    expect(kept.at(-1)?.seq).toBe(401)
    expect(existsSync(join(dir, 'chat-a.jsonl.tmp'))).toBe(false)
    log.append('chat-a', turn('t402'))
    expect(log.read('chat-a').at(-1)?.seq).toBe(402)
    expect(log.read('chat-a')).toHaveLength(RETAINED_ENTRIES + 1)
  })

  it('remove deletes the file, restarts numbering, and tolerates a missing log without a warning', () => {
    const { dir, log, warnings } = setup()
    log.append('chat-a', turn('1'))
    log.append('chat-b', turn('1'))
    log.remove('chat-a')
    expect(existsSync(join(dir, 'chat-a.jsonl'))).toBe(false)
    expect(existsSync(join(dir, 'chat-b.jsonl'))).toBe(true)
    log.remove('chat-a')
    log.remove('chat-never')
    expect(warnings).toEqual([])
    log.append('chat-a', turn('again'))
    expect(log.read('chat-a').map(e => e.seq)).toEqual([1])
  })

  it('warns instead of throwing when a write fails, and a throwing sink does not escape either', () => {
    const root = mkdtempSync(join(tmpdir(), 'acp-resume-turnlog-blocked-'))
    dirs.push(root)
    const blocked = join(root, 'turns')
    writeFileSync(blocked, 'a file where the directory should be')
    const warnings: string[] = []
    const log = new TurnLog(blocked, m => warnings.push(m))
    expect(() => { log.append('chat-a', turn()) }).not.toThrow()
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toMatch(/turn log for chat-a could not be written/)
    const loud = new TurnLog(blocked, () => { throw new Error('sink exploded') })
    expect(() => { loud.append('chat-a', turn()) }).not.toThrow()
  })

  it('refuses an id that could leave the directory, writing nothing', () => {
    const { dir, log, warnings } = setup()
    for (const id of ['../escape', 'a/b', '', '.hidden/..', 'x\0y']) {
      expect(() => { log.append(id, turn()) }).not.toThrow()
      expect(log.read(id)).toEqual([])
    }
    expect(warnings.length).toBeGreaterThanOrEqual(5)
    expect(existsSync(join(dir, '..', 'escape.jsonl'))).toBe(false)
  })

  it('warns and reads empty when the log cannot be read', () => {
    const { dir, log, warnings } = setup()
    mkdirSync(join(dir, 'chat-a.jsonl'), { recursive: true })
    expect(log.read('chat-a')).toEqual([])
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toMatch(/could not be read/)
  })

  it('read caches against the file stamp: an unchanged file returns the SAME array reference (D21)', () => {
    const { log } = setup()
    log.append('chat-a', turn('one'))
    const a = log.read('chat-a')
    const b = log.read('chat-a')
    expect(b).toBe(a)
    expect(a.map(e => (e as { message: string }).message)).toEqual(['one'])
  })

  it('an own append invalidates the cache: the next read returns a new array with the new entry', () => {
    const { log } = setup()
    log.append('chat-a', turn('one'))
    const before = log.read('chat-a')
    log.append('chat-a', turn('two'))
    const after = log.read('chat-a')
    expect(after).not.toBe(before)
    expect(after.map(e => (e as { message: string }).message)).toEqual(['one', 'two'])
  })

  it('a file changed on disk out from under the cache is re-read (stamp mismatch)', () => {
    const { dir, log } = setup()
    log.append('chat-a', turn('one'))
    const before = log.read('chat-a')
    // Append a line directly to the file, bypassing the log: mtime/size move.
    appendFileSync(join(dir, 'chat-a.jsonl'), `${JSON.stringify({ v: 1, seq: 2, kind: 'event', event: 'session-lost', at: 1 })}\n`)
    const after = log.read('chat-a')
    expect(after).not.toBe(before)
    expect(after.map(e => e.seq)).toEqual([1, 2])
  })

  it('remove invalidates the cache: a re-created log is read fresh, not from the stale cache', () => {
    const { log } = setup()
    log.append('chat-a', turn('one'))
    log.read('chat-a')
    log.remove('chat-a')
    expect(log.read('chat-a')).toEqual([])
    log.append('chat-a', turn('again'))
    expect(log.read('chat-a').map(e => (e as { message: string }).message)).toEqual(['again'])
  })
})

describe('TurnLog structured turns (D58)', () => {
  /** A base64 payload of `bytes` decoded bytes (a multiple of 3, so no padding). */
  const base64 = (bytes: number): string => Buffer.alloc(bytes, 7).toString('base64')
  const only = (log: TurnLog): TurnRecord => log.read('chat-a')[0] as TurnRecord

  it('reads a line written before D58 with blocks, plan and usage all undefined', () => {
    const { dir, log } = setup()
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'chat-a.jsonl'), `${JSON.stringify({ v: 1, seq: 1, kind: 'turn', startedAt: 1, at: 2, message: 'm', output: 'o', stopReason: 'completed', freshSession: false })}\n`)
    const record = only(log)
    expect(record.output).toBe('o')
    expect(record.blocks).toBeUndefined()
    expect(record.blocksTruncated).toBeUndefined()
    expect(record.plan).toBeUndefined()
    expect(record.usage).toBeUndefined()
  })

  it('writes images, audio and blobs as references holding MIME type, decoded size and URI, never the base64', () => {
    const { dir, log } = setup()
    const image = base64(3000), audio = base64(300), blob = base64(30)
    const blocks: TurnBlock[] = [
      { kind: 'thought', text: '截个图' },
      { kind: 'tool', toolCallId: 't1', status: 'completed', startedAt: 1, endedAt: 2, title: 'Screenshot', content: [
        { type: 'content', block: { type: 'image', mimeType: 'image/png', data: image, uri: 'file:///shot.png' } },
        { type: 'content', block: { type: 'resource', uri: 'mem://b', mimeType: 'application/octet-stream', blob } },
        { type: 'content', block: { type: 'resource', uri: 'mem://t', text: '正文' } },
        { type: 'diff', path: '/w/a.ts', oldText: null, newText: 'x' },
      ] },
      { kind: 'content', source: 'agent', block: { type: 'audio', mimeType: 'audio/wav', data: audio } },
      { kind: 'text', text: '好了' },
    ]
    log.append('chat-a', turn('m', { output: '好了', blocks, plan: { type: 'items', entries: [{ content: 'a', status: 'completed' }] }, usage: { used: 1, size: 2 } }))
    const raw = readFileSync(join(dir, 'chat-a.jsonl'), 'utf8')
    for (const payload of [image, audio, blob]) expect(raw).not.toContain(payload)
    const record = only(log)
    expect(record.blocks).toEqual([
      { kind: 'thought', text: '截个图' },
      { kind: 'tool', toolCallId: 't1', status: 'completed', startedAt: 1, endedAt: 2, title: 'Screenshot', content: [
        { type: 'content', block: { type: 'image-ref', mimeType: 'image/png', size: 3000, uri: 'file:///shot.png' } },
        { type: 'content', block: { type: 'resource-ref', uri: 'mem://b', mimeType: 'application/octet-stream', size: 30 } },
        { type: 'content', block: { type: 'resource', uri: 'mem://t', text: '正文' } },
        { type: 'diff', path: '/w/a.ts', oldText: null, newText: 'x' },
      ] },
      { kind: 'content', source: 'agent', block: { type: 'audio-ref', mimeType: 'audio/wav', size: 300 } },
      { kind: 'text', text: '好了' },
    ])
    expect(record.plan).toEqual({ type: 'items', entries: [{ content: 'a', status: 'completed' }] })
    expect(record.usage).toEqual({ used: 1, size: 2 })
    expect(record.blocksTruncated).toBeUndefined()
  })

  it('keeps the line within 128 KiB by eliding the oldest outputs first, listing every call, and counts it (D75)', () => {
    const { dir, log } = setup()
    const chunk = (id: string): TurnBlock => ({ kind: 'tool', toolCallId: id, status: 'completed', startedAt: 1, title: `Run ${id}`, rawOutput: 'r'.repeat(40 * 1024) })
    const blocks: TurnBlock[] = [{ kind: 'text', text: '前' }, chunk('t1'), chunk('t2'), chunk('t3'), chunk('t4'), { kind: 'text', text: '后' }]
    log.append('chat-a', turn('m', { output: '前后', blocks }))
    const line = readFileSync(join(dir, 'chat-a.jsonl'), 'utf8').trimEnd()
    expect(Buffer.byteLength(line)).toBeLessThanOrEqual(RECORD_MAX_BYTES)
    const record = only(log)
    // Before D75 t4 was dropped whole; now every call is listed and the oldest give up their output.
    expect(record.blocks?.map(block => block.kind === 'tool' ? block.toolCallId : block.kind)).toEqual(['text', 't1', 't2', 't3', 't4', 'text'])
    const tools = record.blocks!.filter((block): block is Extract<LoggedBlock, { kind: 'tool' }> => block.kind === 'tool')
    // Eliding t1 alone frees enough room: only the oldest gives way.
    expect(tools.map(tool => tool.elided === true)).toEqual([true, false, false, false])
    expect(tools[0]).toEqual({ kind: 'tool', toolCallId: 't1', status: 'completed', startedAt: 1, title: 'Run t1', elided: true })
    expect(record.blocks?.at(-1)).toEqual({ kind: 'text', text: '后' })
    expect(record.blocksTruncated).toBe(true)
    expect(record.blocksOmitted).toEqual({ dropped: 0, elided: 1 })
    expect(record.output).toBe('前后')
    expect(record.message).toBe('m')
  })

  it('holds room for the final answer: after many 20 KB tool blocks the answer block is still the last block', () => {
    const { dir, log } = setup()
    const tool = (id: string): TurnBlock => ({ kind: 'tool', toolCallId: id, status: 'completed', startedAt: 1, rawOutput: 'r'.repeat(20 * 1024) })
    const ids = ['t1', 't2', 't3', 't4', 't5', 't6', 't7']
    log.append('chat-a', turn('m', { output: '前最终答复', blocks: [{ kind: 'text', text: '前' }, ...ids.map(tool), { kind: 'text', text: '最终答复' }] }))
    expect(Buffer.byteLength(readFileSync(join(dir, 'chat-a.jsonl'), 'utf8').trimEnd())).toBeLessThanOrEqual(RECORD_MAX_BYTES)
    const record = only(log)
    expect(record.blocks?.at(-1)).toEqual({ kind: 'text', text: '最终答复' })
    expect(record.blocks?.[0]).toEqual({ kind: 'text', text: '前' })
    // D75: all seven calls listed; the oldest lost their output to make the room.
    const tools = record.blocks!.filter((block): block is Extract<LoggedBlock, { kind: 'tool' }> => block.kind === 'tool')
    expect(tools).toHaveLength(ids.length)
    expect(tools.filter(tool => tool.elided === true).length).toBeGreaterThan(0)
    expect(tools.at(-1)!.elided).toBeUndefined()
    expect(record.blocksTruncated).toBe(true)
  })

  it('cuts an oversized final answer to its head when crowded, keeping at least the reserve for it (D58 A5)', () => {
    const { dir, log } = setup()
    const tool = (id: string): TurnBlock => ({ kind: 'tool', toolCallId: id, status: 'completed', startedAt: 1, rawOutput: 'r'.repeat(20 * 1024) })
    const answer = `START${'答'.repeat(30_000)}END`
    log.append('chat-a', turn('m', { output: 'o', blocks: ['t1', 't2', 't3', 't4', 't5', 't6', 't7'].map(tool).concat([{ kind: 'text', text: answer }]) }))
    expect(Buffer.byteLength(readFileSync(join(dir, 'chat-a.jsonl'), 'utf8').trimEnd())).toBeLessThanOrEqual(RECORD_MAX_BYTES)
    const final = only(log).blocks?.at(-1) as Extract<TurnBlock, { kind: 'text' }>
    expect(final.kind).toBe('text')
    expect(final.truncated).toBe('head')
    expect(final.text.startsWith('START')).toBe(true)
    expect(answer.startsWith(final.text)).toBe(true)
    expect(Buffer.byteLength(JSON.stringify(final))).toBeGreaterThanOrEqual(FINAL_TEXT_RESERVE_BYTES - 8)
    expect(only(log).blocksTruncated).toBe(true)
  })

  it('elides an oversized call instead of dropping it, and never marks a call that had no output (D75)', () => {
    const { dir, log } = setup()
    const huge: TurnBlock = { kind: 'tool', toolCallId: 'huge', status: 'completed', startedAt: 1, rawOutput: 'h'.repeat(130 * 1024) }
    const smallBefore: TurnBlock = { kind: 'tool', toolCallId: 'before', status: 'completed', startedAt: 1, title: 'Read a.ts' }
    const smallAfter: TurnBlock = { kind: 'tool', toolCallId: 'after', status: 'completed', startedAt: 2, title: 'Read b.ts' }
    log.append('chat-a', turn('m', { output: 'done', blocks: [smallBefore, huge, smallAfter, { kind: 'text', text: 'done' }] }))
    expect(Buffer.byteLength(readFileSync(join(dir, 'chat-a.jsonl'), 'utf8').trimEnd())).toBeLessThanOrEqual(RECORD_MAX_BYTES)
    const record = only(log)
    expect(record.blocks?.map(b => b.kind === 'tool' ? b.toolCallId : b.kind)).toEqual(['before', 'huge', 'after', 'text'])
    expect(record.blocks?.map(b => b.kind === 'tool' ? b.elided === true : undefined)).toEqual([false, true, false, undefined])
    expect(record.blocksTruncated).toBe(true)
    expect(record.blocksOmitted).toEqual({ dropped: 0, elided: 1 })
  })

  it('strips image/blob base64 inside rawOutput and caps compaction.error at 1K on disk (D58 A3/A8)', () => {
    const { dir, log } = setup()
    const png = base64(3000)
    const blob = base64(120)
    const longErr = `COMP_ERR_${'e'.repeat(ERROR_NOTE_MAX + 300)}TAIL`
    log.append('chat-a', turn('m', {
      output: 'ok',
      blocks: [
        {
          kind: 'tool', toolCallId: 'mcp-1', status: 'completed', startedAt: 1,
          rawOutput: { content: [{ type: 'image', mimeType: 'image/png', data: png }], nested: { mimeType: 'application/octet-stream', blob } },
        },
        { kind: 'compaction', compactionId: 'c1', status: 'failed', summary: '', error: longErr },
        { kind: 'text', text: 'ok' },
      ],
    }))
    const raw = readFileSync(join(dir, 'chat-a.jsonl'), 'utf8')
    expect(raw).not.toContain(png)
    expect(raw).not.toContain(blob)
    const record = only(log)
    const tool = record.blocks?.[0] as Extract<TurnBlock, { kind: 'tool' }>
    expect(tool.rawOutput).toEqual({
      content: [{ 'image-ref': true, mimeType: 'image/png', size: 3000 }],
      nested: { mimeType: 'application/octet-stream', blob: { 'image-ref': true, mimeType: 'application/octet-stream', size: 120 } },
    })
    const compaction = record.blocks?.[1] as Extract<TurnBlock, { kind: 'compaction' }>
    expect(compaction.error).toHaveLength(ERROR_NOTE_MAX)
    expect(compaction.error?.startsWith('COMP_ERR_')).toBe(true)
  })

  it('writes a thought block\'s start and end times; a thought without them (written before D59) reads them undefined', () => {
    const { log } = setup()
    log.append('chat-a', turn('m', { output: '', blocks: [
      { kind: 'thought', text: '想', startedAt: 1_700_000_000_000, endedAt: 1_700_000_003_500 },
      { kind: 'thought', text: '还在想', startedAt: 1_700_000_004_000 },
    ] }))
    expect(only(log).blocks).toEqual([
      { kind: 'thought', text: '想', startedAt: 1_700_000_000_000, endedAt: 1_700_000_003_500 },
      { kind: 'thought', text: '还在想', startedAt: 1_700_000_004_000 },
    ])
    const legacy = setup()
    mkdirSync(legacy.dir, { recursive: true })
    writeFileSync(join(legacy.dir, 'chat-a.jsonl'), `${JSON.stringify({ v: 1, seq: 1, kind: 'turn', startedAt: 1, at: 2, message: 'm', output: '', stopReason: 'completed', freshSession: false, blocks: [{ kind: 'thought', text: '旧' }] })}\n`)
    const thought = only(legacy.log).blocks?.[0] as Extract<TurnBlock, { kind: 'thought' }>
    expect(thought.text).toBe('旧')
    expect(thought.startedAt).toBeUndefined()
    expect(thought.endedAt).toBeUndefined()
  })

  it('writes a tool call\'s start and end times and its content cut flag', () => {
    const { log } = setup()
    log.append('chat-a', turn('m', { output: '', blocks: [
      { kind: 'tool', toolCallId: 'run', status: 'completed', startedAt: 1_700_000_000_000, endedAt: 1_700_000_004_200, truncated: true },
      { kind: 'tool', toolCallId: 'wait', status: 'in_progress', startedAt: 1_700_000_005_000 },
    ] }))
    expect(only(log).blocks).toEqual([
      { kind: 'tool', toolCallId: 'run', status: 'completed', startedAt: 1_700_000_000_000, endedAt: 1_700_000_004_200, truncated: true },
      { kind: 'tool', toolCallId: 'wait', status: 'in_progress', startedAt: 1_700_000_005_000 },
    ])
  })

  it('keeps the final answer block in the record after a huge early tool output, because the content is capped as it enters', () => {
    const { dir, log } = setup()
    const timeline = new TurnTimeline(() => 5)
    timeline.apply({ kind: 'tool_call', seq: 1, toolCallId: 'read', status: 'completed', title: 'Read big.log',
      content: [{ type: 'content', block: { type: 'text', text: `${'x'.repeat(300_000)}END` } }] })
    timeline.apply({ kind: 'text', seq: 2, text: '最终答复' })
    const { blocks, truncated } = timeline.snapshot()
    log.append('chat-a', turn('m', { output: '最终答复', blocks, ...(truncated ? { blocksTruncated: true as const } : {}) }))
    expect(Buffer.byteLength(readFileSync(join(dir, 'chat-a.jsonl'), 'utf8').trimEnd())).toBeLessThanOrEqual(RECORD_MAX_BYTES)
    const record = only(log)
    expect(record.blocks?.at(-1)).toEqual({ kind: 'text', text: '最终答复' })
    const tool = record.blocks?.[0] as Extract<TurnBlock, { kind: 'tool' }>
    const kept = tool.content?.[0]
    expect(kept?.type === 'content' && kept.block.type === 'text' ? kept.block.text : '').toHaveLength(TOOL_CONTENT_MAX)
    expect(tool.truncated).toBe(true)
    expect(record.blocksTruncated).toBe(true)
  })

  it('drops elided inputs next, oldest first, when the headers alone overflow; adds memory drops to the counts; writes zeros for a text-only cut (D75)', () => {
    const { dir, log } = setup()
    // ~410 bytes per elided header with its shortened input: 400 of them overflow 128 KiB, 400 bare headers do not.
    const calls = 400
    const blocks: TurnBlock[] = Array.from({ length: calls }, (_, i): TurnBlock => ({
      kind: 'tool', toolCallId: `c${i}`, status: 'completed', startedAt: 1, title: `Run ${i}`, toolKind: 'execute',
      rawInput: { command: `${'c'.repeat(240)} ${'a'.repeat(240)} ${'b'.repeat(240)}` }, rawOutput: 'o'.repeat(2048),
    }))
    log.append('chat-a', turn('m', { output: 'o', blocks, blocksTruncated: true, blocksOmitted: { dropped: 7, elided: 0 } }))
    expect(Buffer.byteLength(readFileSync(join(dir, 'chat-a.jsonl'), 'utf8').trimEnd())).toBeLessThanOrEqual(RECORD_MAX_BYTES)
    const record = only(log)
    const tools = record.blocks!.filter((block): block is Extract<LoggedBlock, { kind: 'tool' }> => block.kind === 'tool')
    // Every header made it; the oldest lost their input as well, the newest kept it.
    expect(tools).toHaveLength(calls)
    expect(tools.every(tool => tool.elided === true && tool.rawOutput === undefined)).toBe(true)
    expect(tools[0]!.rawInput).toBeUndefined()
    expect(tools.at(-1)!.rawInput).toBeDefined()
    const firstWithInput = tools.findIndex(tool => tool.rawInput !== undefined)
    expect(tools.slice(firstWithInput).every(tool => tool.rawInput !== undefined)).toBe(true)
    expect(record.blocksOmitted).toEqual({ dropped: 7, elided: calls })
    // A turn whose only cut was a text head: the flag with zero counts.
    log.append('chat-a', turn('n', { output: 'x', blocks: [{ kind: 'thought', text: '想', truncated: 'tail' }, { kind: 'text', text: 'x' }], blocksTruncated: true }))
    const second = log.read('chat-a')[1] as TurnRecord
    expect(second.blocksTruncated).toBe(true)
    expect(second.blocksOmitted).toEqual({ dropped: 0, elided: 0 })
  })

  it('carries an in-memory drop as blocksTruncated, and stores no blocks for a text-only turn equal to its output', () => {
    const { log } = setup()
    log.append('chat-a', turn('one', { output: '答案', blocks: [{ kind: 'text', text: '答' }, { kind: 'text', text: '案' }] }))
    log.append('chat-a', turn('two', { output: '答案', blocks: [{ kind: 'text', text: '答案' }], blocksTruncated: true }))
    const [first, second] = log.read('chat-a') as TurnRecord[]
    expect(first?.blocks).toBeUndefined()
    expect(first?.blocksTruncated).toBeUndefined()
    expect(second?.blocks).toEqual([{ kind: 'text', text: '答案' }])
    expect(second?.blocksTruncated).toBe(true)
  })
})
