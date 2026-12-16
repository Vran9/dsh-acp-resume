/**
 * Per-chat turn log (D18): an append-only JSONL file `<dir>/<chatId>.jsonl`
 * holding what the side panel's detail page shows. One line per settled turn
 * (message, answer text, stop reason, timestamps, fresh-session flag) and one
 * per reconnect event (`session-lost`, `session-reset-after-errors`,
 * `reconnect-failed`). Accepted mid-turn steers (both panel and tool paths) are
 * logged inside their turn's `blocks` as `steer` narrative blocks (D18 2026-12-08
 * revision, D85). The log is a diagnostic mirror, not state: a
 * write that fails is reported through `onWarn` and never throws, so it can
 * never change a turn's outcome; the registry stays the source of truth for
 * the chat itself. Text fields are capped per record, the file is trimmed to
 * the newest {@link RETAINED_ENTRIES} entries once it grows past twice that,
 * and reads skip lines that do not parse (a crash can leave a partial last
 * line). Single writer: the owning pool.
 *
 * A turn record may also carry the turn's structured state (D58 Step 1):
 * ordered `blocks`, the last `plan`, the last `usage`. Binary content is
 * never written — images, audio and resource blobs become `*-ref` items
 * holding only MIME type, decoded size and URI. The turn's last `text`
 * block (its final answer) gets up to {@link FINAL_TEXT_RESERVE_BYTES} held
 * back first. When the rest does not fit in {@link RECORD_MAX_BYTES}, the
 * oldest bodies give way first (D75): tool calls keep their header without
 * outputs, then without input; content blocks go. Only then are blocks
 * admitted front to back while the line fits, and the final block takes
 * what is left, cut to its head when it does not fit. Anything left out or
 * cut, or already dropped in memory, sets `blocksTruncated`, and
 * `blocksOmitted` counts the dropped blocks and the elided calls.
 * A turn whose blocks are text only and add up to its `output` stores no
 * `blocks` (the answer is already there); older records have none either,
 * and readers fall back to `output` in both cases.
 *
 * @module dsh-acp-resume/turn-log
 */

import { appendFileSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { redactDeep } from './redact.js'
import type { FailureKind } from './failure-class.js'
import { base64Size, elidedTool, ERROR_NOTE_MAX, hasElidableBody, head, stripRawBinary, type BlocksOmitted, type ToolContent, type TurnBlock, type TurnContentBlock, type TurnPlan, type TurnUsage } from './turn-events.js'

/** Entries kept after a trim; reads never return more than the file holds. */
export const RETAINED_ENTRIES = 200
/** The file is trimmed when it holds more than this many entries. */
const TRIM_ABOVE = RETAINED_ENTRIES * 2
/** Cap on a logged message, in characters. */
export const MESSAGE_MAX_CHARS = 8192
/** Cap on a logged answer, in characters. */
export const OUTPUT_MAX_CHARS = 32768
/** Cap on a logged diagnostic or error line, in characters. */
const NOTE_MAX_CHARS = 2000
/** Blocks are admitted only while a turn line stays within this many UTF-8 bytes (the line's other fields keep their own caps). */
export const RECORD_MAX_BYTES = 128 * 1024
/**
 * Bytes held back for the final answer block (the turn's last `text` block)
 * before the other blocks are admitted: its whole size when smaller. Earlier
 * tool blocks can therefore never crowd the answer out of the record's timeline.
 */
export const FINAL_TEXT_RESERVE_BYTES = 8 * 1024

/** A content item as logged: binary payloads replaced by references (`size` = decoded bytes). */
export type LoggedContentBlock =
  | Exclude<TurnContentBlock, { type: 'image' | 'audio' | 'resource' }>
  | { readonly type: 'resource'; readonly uri: string; readonly mimeType?: string; readonly text: string }
  | { readonly type: 'image-ref'; readonly mimeType: string; readonly size: number; readonly uri?: string }
  | { readonly type: 'audio-ref'; readonly mimeType: string; readonly size: number }
  | { readonly type: 'resource-ref'; readonly uri: string; readonly mimeType?: string; readonly size: number }

/** A logged block: the in-memory {@link TurnBlock} shape with binary-free content items. */
export type LoggedBlock = TurnBlock<LoggedContentBlock>

/** One settled turn (any stop reason). */
export interface TurnRecord {
  readonly v: 1
  /** Position in this chat's log, from 1; not reused after a trim. */
  readonly seq: number
  readonly kind: 'turn'
  /** Epoch ms the prompt went out. */
  readonly startedAt: number
  /** Epoch ms the turn settled. */
  readonly at: number
  readonly message: string
  readonly output: string
  readonly stopReason: string
  /** The saved remote session was replaced and a fresh one answered. */
  readonly freshSession: boolean
  readonly diagnostic?: string
  /** Host-classified failure reason for an `error` turn (D50); absent on older records or generic errors. */
  readonly failureKind?: FailureKind
  readonly messageTruncated?: true
  readonly outputTruncated?: true
  /** The turn's ordered blocks (D58); absent on older records and on text-only turns, whose `output` says it all. */
  readonly blocks?: readonly LoggedBlock[]
  /** Some blocks were dropped: in memory during the turn, or to keep the line within {@link RECORD_MAX_BYTES}. */
  readonly blocksTruncated?: true
  /**
   * Written with `blocksTruncated` since D75: blocks dropped in memory or for
   * the line's size, and tool calls in `blocks` kept without outputs. Zeros
   * when only text was cut; absent on older records.
   */
  readonly blocksOmitted?: BlocksOmitted
  /** The agent's plan as last reported in this turn. */
  readonly plan?: TurnPlan
  /** Context usage as last reported in this turn. */
  readonly usage?: TurnUsage
  /** Validated structured result from the final response `_meta` (managed agents). */
  readonly structuredResult?: unknown
}

/** A reconnect that did not go the plain way. */
export interface EventRecord {
  readonly v: 1
  readonly seq: number
  readonly kind: 'event'
  /** `session-lost`: `session/load` was rejected and a fresh session replaced it; `session-reset-after-errors`: three settled error turns made the next send start fresh; `reconnect-failed`: the send failed before its prompt went out. */
  readonly event: 'session-lost' | 'session-reset-after-errors' | 'reconnect-failed'
  readonly at: number
  /** The message the failed send carried (`reconnect-failed` only). */
  readonly message?: string
  readonly error?: string
  readonly messageTruncated?: true
}

/** A log line. */
export type LogEntry = TurnRecord | EventRecord

/** A settled turn as the pool supplies it: in-memory blocks (binary content included), stripped on write. */
export type TurnRecordInput = Omit<TurnRecord, 'v' | 'seq' | 'blocks'> & { readonly blocks?: readonly TurnBlock[] }

/** What a caller supplies; the log adds `v` and `seq`. */
export type LogEntryInput = TurnRecordInput | Omit<EventRecord, 'v' | 'seq'>

function cap(text: string, max: number): { text: string; truncated: boolean } {
  if (text.length <= max) return { text, truncated: false }
  // Code points, so a surrogate pair is never split.
  return { text: Array.from(text).slice(0, max).join(''), truncated: true }
}

/** Replace a content item's binary payload with a reference. */
function logContent(block: TurnContentBlock): LoggedContentBlock {
  switch (block.type) {
    case 'image': return { type: 'image-ref', mimeType: block.mimeType, size: base64Size(block.data), ...(block.uri === undefined ? {} : { uri: block.uri }) }
    case 'audio': return { type: 'audio-ref', mimeType: block.mimeType, size: base64Size(block.data) }
    case 'resource':
      if (block.blob !== undefined || block.text === undefined) {
        return { type: 'resource-ref', uri: block.uri, ...(block.mimeType === undefined ? {} : { mimeType: block.mimeType }), size: base64Size(block.blob ?? '') }
      }
      return { type: 'resource', uri: block.uri, ...(block.mimeType === undefined ? {} : { mimeType: block.mimeType }), text: block.text }
    default: return block
  }
}

function logToolContent(item: ToolContent): ToolContent<LoggedContentBlock> {
  return item.type === 'content' ? { type: 'content', block: logContent(item.block) } : item
}

/** A block without binary payloads (and with compaction errors bounded to {@link ERROR_NOTE_MAX}). */
export function logBlock(block: TurnBlock): LoggedBlock {
  switch (block.kind) {
    case 'content': return { ...block, block: logContent(block.block) }
    case 'tool': {
      const { content, rawInput, rawOutput, ...rest } = block
      const cleanIn = rawInput === undefined ? undefined : stripRawBinary(rawInput).value
      const cleanOut = rawOutput === undefined ? undefined : stripRawBinary(rawOutput).value
      return {
        ...rest,
        ...(cleanIn === undefined ? {} : { rawInput: cleanIn }),
        ...(cleanOut === undefined ? {} : { rawOutput: cleanOut }),
        ...(content === undefined ? {} : { content: content.map(logToolContent) }),
      }
    }
    case 'compaction':
      return block.error !== undefined && block.error.length > ERROR_NOTE_MAX
        ? { ...block, error: head(block.error, ERROR_NOTE_MAX) }
        : block
    case 'steer':
      return block.text.length > MESSAGE_MAX_CHARS
        ? { ...block, text: head(block.text, MESSAGE_MAX_CHARS), truncated: 'head' }
        : block
    default: return block
  }
}

/** The widest `blocksOmitted` a line can carry, for measuring the line before the counts are known. */
const OMITTED_PLACEHOLDER: BlocksOmitted = { dropped: 99_999, elided: 99_999 }

/** Serialized UTF-8 size of a block as it sits in the `blocks` array. */
function blockBytes(block: LoggedBlock): number {
  return Buffer.byteLength(JSON.stringify(block))
}

/**
 * A text block cut to its longest head that serializes within `room` bytes,
 * flagged `truncated: 'head'` (matching `record.output`'s head-preserving cap);
 * `undefined` when not even an empty one fits.
 */
function fitTextHead(block: Extract<LoggedBlock, { kind: 'text' }>, room: number): LoggedBlock | undefined {
  const sized = (keep: number): LoggedBlock => ({ kind: 'text', text: head(block.text, keep), truncated: 'head' })
  if (blockBytes(sized(0)) > room) return undefined
  let low = 0
  let high = block.text.length
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    if (blockBytes(sized(mid)) <= room) low = mid
    else high = mid - 1
  }
  return sized(low)
}

/** Text-only blocks that add up to the answer carry nothing `output` does not. */
function redundantBlocks(blocks: readonly TurnBlock[], output: string): boolean {
  let joined = ''
  for (const block of blocks) {
    if (block.kind !== 'text' || block.truncated !== undefined) return false
    joined += block.text
  }
  return joined === output
}

function toError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value))
}

function isEntry(value: unknown): value is LogEntry {
  if (typeof value !== 'object' || value === null) return false
  const kind = Reflect.get(value, 'kind')
  return Reflect.get(value, 'v') === 1
    && typeof Reflect.get(value, 'seq') === 'number'
    && typeof Reflect.get(value, 'at') === 'number'
    && (kind === 'turn' || kind === 'event')
}

/** Safe file stem: minted ids are `chat-<uuid>`; anything that could leave the directory is refused. */
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

interface Counter {
  next: number
  count: number
  /** The file's last line was cut off by a crash: the next append starts a new line first. */
  needsNewline: boolean
}

/** One chat's parsed log held against the file state it was parsed from. */
interface CacheEntry {
  /** `mtimeMs:size` of the file when parsed; a changed file misses the cache. */
  readonly stamp: string
  /** The parsed entries; the SAME array reference is returned on a cache hit (D21 snapshot stability). */
  readonly entries: LogEntry[]
}

/** The per-chat logs of one pool, under one directory. */
export class TurnLog {
  private readonly counters = new Map<string, Counter>()
  /** Parsed-read cache keyed by chatId; the panel polls `read` every few seconds and the file rarely changes. */
  private readonly cache = new Map<string, CacheEntry>()

  /**
   * @param dir - directory holding `<chatId>.jsonl`; created on first append.
   * @param onWarn - receives write/read problems; a throwing sink is contained.
   */
  constructor(private readonly dir: string, private readonly onWarn?: (message: string) => void) {}

  /** Append one entry. Never throws. */
  append(chatId: string, input: LogEntryInput): void {
    try {
      const file = this.fileFor(chatId)
      const counter = this.counterFor(chatId, file)
      const record = redactDeep(this.shape(counter.next, input))
      mkdirSync(this.dir, { recursive: true })
      appendFileSync(file, `${counter.needsNewline ? '\n' : ''}${JSON.stringify(record)}\n`)
      counter.needsNewline = false
      counter.next += 1
      counter.count += 1
      this.cache.delete(chatId)
      if (counter.count > TRIM_ABOVE) this.trim(file, counter)
    } catch (error: unknown) {
      this.warn(`acp-resume: turn log for ${chatId} could not be written: ${toError(error).message}`)
    }
  }

  /**
   * Every retained entry, oldest first; unparsable lines are skipped; an
   * unreadable file reads as empty. Cached against the file's `mtimeMs:size`:
   * when the file has not changed since the last read, the SAME array is
   * returned (D21), so the panel's periodic `turns` poll neither re-reads the
   * file nor hands the client a fresh reference for identical content.
   */
  read(chatId: string): LogEntry[] {
    try {
      const file = this.fileFor(chatId)
      const stat = statSync(file)
      const stamp = `${stat.mtimeMs}:${stat.size}`
      const cached = this.cache.get(chatId)
      if (cached !== undefined && cached.stamp === stamp) return cached.entries
      const entries = this.parse(readFileSync(file, 'utf8')).entries
      this.cache.set(chatId, { stamp, entries })
      return entries
    } catch (error: unknown) {
      if (Reflect.get(toError(error), 'code') !== 'ENOENT') {
        this.warn(`acp-resume: turn log for ${chatId} could not be read: ${toError(error).message}`)
      }
      this.cache.delete(chatId)
      return []
    }
  }

  /** Delete the chat's log; a missing file is fine, any other failure is a warning. */
  remove(chatId: string): void {
    this.counters.delete(chatId)
    this.cache.delete(chatId)
    try {
      unlinkSync(this.fileFor(chatId))
    } catch (error: unknown) {
      if (Reflect.get(toError(error), 'code') !== 'ENOENT') {
        this.warn(`acp-resume: turn log for ${chatId} could not be deleted: ${toError(error).message}`)
      }
    }
  }

  private fileFor(chatId: string): string {
    if (!SAFE_ID.test(chatId)) throw new Error(`chat id ${JSON.stringify(chatId)} is not a safe file name`)
    return join(this.dir, `${chatId}.jsonl`)
  }

  private shape(seq: number, input: LogEntryInput): LogEntry {
    if (input.kind === 'event') {
      const message = input.message === undefined ? undefined : cap(input.message, MESSAGE_MAX_CHARS)
      const error = input.error === undefined ? undefined : cap(input.error, NOTE_MAX_CHARS).text
      return {
        v: 1, seq, kind: 'event', event: input.event, at: input.at,
        ...(message === undefined ? {} : { message: message.text }),
        ...(message?.truncated === true ? { messageTruncated: true as const } : {}),
        ...(error === undefined ? {} : { error }),
      }
    }
    const message = cap(input.message, MESSAGE_MAX_CHARS)
    const output = cap(input.output, OUTPUT_MAX_CHARS)
    const diagnostic = input.diagnostic === undefined ? undefined : cap(input.diagnostic, NOTE_MAX_CHARS).text
    const record: TurnRecord = {
      v: 1, seq, kind: 'turn', startedAt: input.startedAt, at: input.at,
      message: message.text, output: output.text, stopReason: input.stopReason, freshSession: input.freshSession,
      ...(diagnostic === undefined ? {} : { diagnostic }),
      ...(input.failureKind === undefined ? {} : { failureKind: input.failureKind }),
      ...(message.truncated ? { messageTruncated: true as const } : {}),
      ...(output.truncated ? { outputTruncated: true as const } : {}),
      ...(input.plan === undefined ? {} : { plan: input.plan }),
      ...(input.usage === undefined ? {} : { usage: input.usage }),
      ...(input.structuredResult === undefined ? {} : { structuredResult: input.structuredResult }),
    }
    const blocks = input.blocks
    if (blocks === undefined || (input.blocksTruncated !== true && redundantBlocks(blocks, input.output))) return record
    return this.fitBlocks(record, blocks.map(logBlock), input.blocksTruncated === true, input.blocksOmitted?.dropped ?? 0)
  }

  /**
   * D75: make room before anything is dropped. While the non-final blocks
   * exceed the room the final answer leaves, walk them oldest first: a tool
   * call loses its outputs ({@link elidedTool}), a content block goes; if that
   * is not enough, a second pass removes the elided calls' input too.
   */
  private elideToFit(record: TurnRecord, blocks: readonly LoggedBlock[]): { blocks: LoggedBlock[]; dropped: number } {
    const base = Buffer.byteLength(JSON.stringify({ ...record, blocks: [], blocksTruncated: true, blocksOmitted: OMITTED_PLACEHOLDER }))
    const finalIndex = blocks.findLastIndex(block => block.kind === 'text')
    const reserve = finalIndex < 0 ? 0 : Math.min(blockBytes(blocks[finalIndex]!) + 1, FINAL_TEXT_RESERVE_BYTES)
    const room = RECORD_MAX_BYTES - base - reserve
    const working: (LoggedBlock | undefined)[] = [...blocks]
    const sizes = working.map(block => (block === undefined ? 0 : blockBytes(block) + 1))
    let total = sizes.reduce((sum, size, index) => (index === finalIndex ? sum : sum + size), 0)
    let dropped = 0
    const replace = (index: number, next: LoggedBlock | undefined): void => {
      const size = next === undefined ? 0 : blockBytes(next) + 1
      total += size - sizes[index]!
      sizes[index] = size
      working[index] = next
    }
    for (let index = 0; index < working.length && total > room; index += 1) {
      const block = working[index]
      if (index === finalIndex || block === undefined) continue
      if (block.kind === 'tool' && hasElidableBody(block)) replace(index, elidedTool(block))
      else if (block.kind === 'content') { replace(index, undefined); dropped += 1 }
    }
    for (let index = 0; index < working.length && total > room; index += 1) {
      const block = working[index]
      if (block?.kind !== 'tool' || block.elided !== true || block.rawInput === undefined) continue
      const { rawInput: _rawInput, ...header } = block
      replace(index, header)
    }
    return { blocks: working.filter((block): block is LoggedBlock => block !== undefined), dropped }
  }

  /**
   * Keep the line within {@link RECORD_MAX_BYTES}: hold back room for the
   * final answer block (up to {@link FINAL_TEXT_RESERVE_BYTES}), admit every
   * other block front to back that still fits (skipping oversized ones rather
   * than stopping at the first miss), then place the final block — whole when
   * it fits, else its head. Order is preserved; anything dropped or cut is
   * flagged.
   */
  private fitBlocks(record: TurnRecord, input: readonly LoggedBlock[], alreadyTruncated: boolean, droppedInMemory: number): TurnRecord {
    const { blocks, dropped: elisionDropped } = this.elideToFit(record, input)
    // Measured with both flags present, so the budget holds whether or not they are set.
    let used = Buffer.byteLength(JSON.stringify({ ...record, blocks: [], blocksTruncated: true, blocksOmitted: OMITTED_PLACEHOLDER }))
    const finalIndex = blocks.findLastIndex(block => block.kind === 'text')
    const finalBlock = finalIndex < 0 ? undefined : blocks[finalIndex] as Extract<LoggedBlock, { kind: 'text' }>
    // One comma byte for the final block is part of its reservation.
    const reserve = finalBlock === undefined ? 0 : Math.min(blockBytes(finalBlock) + 1, FINAL_TEXT_RESERVE_BYTES)
    const kept = new Map<number, LoggedBlock>()
    for (let index = 0; index < blocks.length; index += 1) {
      if (index === finalIndex) continue
      const block = blocks[index]!
      const size = blockBytes(block) + (kept.size === 0 ? 0 : 1)
      if (used + size + reserve > RECORD_MAX_BYTES) continue
      used += size
      kept.set(index, block)
    }
    let cut = false
    if (finalBlock !== undefined) {
      const room = RECORD_MAX_BYTES - used - (kept.size === 0 ? 0 : 1)
      const placed = blockBytes(finalBlock) <= room ? finalBlock : fitTextHead(finalBlock, room)
      if (placed !== finalBlock) cut = true
      if (placed !== undefined) kept.set(finalIndex, placed)
    }
    const ordered = [...kept].sort(([a], [b]) => a - b).map(([, block]) => block)
    const dropped = droppedInMemory + elisionDropped + (blocks.length - ordered.length)
    let elided = 0
    for (const block of ordered) if (block.kind === 'tool' && block.elided === true) elided += 1
    const truncated = alreadyTruncated || cut || dropped > 0 || elided > 0
    return { ...record, blocks: ordered, ...(truncated ? { blocksTruncated: true as const, blocksOmitted: { dropped, elided } } : {}) }
  }

  /** The chat's next seq and entry count, loaded from the file once per process. */
  private counterFor(chatId: string, file: string): Counter {
    const known = this.counters.get(chatId)
    if (known !== undefined) return known
    let raw = ''
    try {
      raw = readFileSync(file, 'utf8')
    } catch (error: unknown) {
      if (Reflect.get(toError(error), 'code') !== 'ENOENT') throw error
    }
    const { entries } = this.parse(raw)
    const counter: Counter = {
      next: entries.reduce((max, entry) => Math.max(max, entry.seq), 0) + 1,
      count: entries.length,
      needsNewline: raw !== '' && !raw.endsWith('\n'),
    }
    this.counters.set(chatId, counter)
    return counter
  }

  private parse(raw: string): { entries: LogEntry[]; skipped: number } {
    const entries: LogEntry[] = []
    let skipped = 0
    for (const line of raw.split('\n')) {
      if (line.trim() === '') continue
      try {
        const value: unknown = JSON.parse(line)
        if (isEntry(value)) entries.push(value)
        else skipped += 1
      } catch {
        skipped += 1
      }
    }
    return { entries, skipped }
  }

  /** Rewrite the file with the newest entries (temporary file + atomic rename). */
  private trim(file: string, counter: Counter): void {
    const kept = this.parse(readFileSync(file, 'utf8')).entries.slice(-RETAINED_ENTRIES)
    const tmp = `${file}.tmp`
    writeFileSync(tmp, kept.map(entry => `${JSON.stringify(entry)}\n`).join(''))
    renameSync(tmp, file)
    counter.count = kept.length
  }

  private warn(message: string): void {
    try { this.onWarn?.(message) } catch { /* a sink cannot replace the failure */ }
  }
}
