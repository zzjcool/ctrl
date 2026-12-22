import { closeSync, openSync, readSync, statSync } from "node:fs"
import type { Stats } from "node:fs"
import {
  type EventRowData,
  type EventsDb,
  beginEventsTransaction,
  clearEventChunkRows,
  commitEventsTransaction,
  countEventChunkRows,
  countEventRows,
  countEventsFtsRows,
  countIndexableEventRows,
  createEventsFts,
  deleteEventChunkRows,
  deleteEventFtsRow,
  deleteIndexedEventRow,
  dropEventsFts,
  insertEventChunkRow,
  insertEventFtsRow,
  listEventChunkRows,
  listEventChunkRowsForSeqs,
  listEventRows,
  listEventRowsForSeqs,
  listIndexedEventRowsAfter,
  listLatestEventRows,
  openEventsFtsSavepoint,
  readEventsFtsColumns,
  readIndexEventRow,
  readIndexedEventRow,
  releaseEventsFtsSavepoint,
  rollbackEventsFtsSavepoint,
  rollbackEventsTransaction,
  searchEventFtsRows,
  upsertIndexedEventRow,
} from "./store-events.ts"
import {
  META_LAST_INDEXED_SEQ,
  lastIndexedSeq,
  memoryDbPath,
  openMemoryDb,
  writeMeta,
} from "./db.ts"
import { memoryArchiveWatermark } from "./events-archive.ts"
import { readEventAtSeq } from "./event-file.ts"
import { normaliseSearchOptions, searchFtsAdvanced, searchSubstringAdvanced } from "./search-advanced.ts"
import { timed } from "../shared/slow-op.ts"
import { asInteger, asNumber, asString } from "./values.ts"
import { clampLimit as clampLimitTo, errorMessage, isRecord } from "../shared/strings.ts"
import {
  TRIGRAM_MIN_CHARS,
  chunkRowid,
  codePointLength,
  eventBody,
  eventChunks,
  ftsTerms,
  quoteFtsTerm,
  rowidSeq,
  snippet,
} from "./index-text.ts"

export {
  INDEX_BODY_LIMIT,
  INDEX_BODY_TOTAL,
  INDEX_CHUNK_OVERLAP,
  SNIPPET_LEAD,
  SNIPPET_LIMIT,
  TRIGRAM_MIN_CHARS,
  chunkRowid,
  eventBody,
  eventChunks,
  ftsTerms,
  quoteFtsTerm,
  rowidSeq,
  snippet,
} from "./index-text.ts"
export const DEFAULT_SEARCH_LIMIT = 8
export const MAX_SEARCH_LIMIT = 20
export interface MemoryHit {
  seq: number
  ts: string
  type: string
  body: string
  score: number
}
export interface SearchOptions {
  limit?: number
  beforeSeq?: number
  types?: readonly string[]
  since?: number
  until?: number
  offset?: number
  sort?: "relevant" | "recent"
  snippetChars?: number
}
export interface ImportResult {
  scanned: number
  added: number
  updated: number

  unchanged: number

  skipped: number

  lastSeq: number
}

interface MemoryIndexOptions {

  agentHome: string

  eventsFile: string

  dbPath?: string

  warn?: (message: string) => void
}

interface RawEvent {
  seq: number
  ts: string
  type: string
  data: Record<string, unknown>
}

interface FileCursor {
  mtimeMs: number
  ino: number
  offset: number
  slot: number
  known: number
  lastSeq: number
}

export const importEventsStats = { skipped: 0, incremental: 0, rebuilt: 0 }

export function resetImportEventsStats(): void {
  importEventsStats.skipped = 0
  importEventsStats.incremental = 0
  importEventsStats.rebuilt = 0
}

export class MemoryIndex {
  readonly dbPath: string
  readonly eventsFile: string
  private readonly warn: (message: string) => void
  private db: EventsDb | undefined

  private failure: string | undefined

  private failureAt = 0

  private failureAttempts = 0

  private closed = false

  private eventsIndexChecked = false

  private readonly warned = new Set<string>()

  private readonly cursors = new Map<string, FileCursor>()

  constructor(opts: MemoryIndexOptions) {
    this.dbPath = opts.dbPath ?? memoryDbPath(opts.agentHome)
    this.eventsFile = opts.eventsFile
    this.warn = opts.warn ?? ((message) => process.stderr.write(`${message}\n`))
    try {
      this.db = openMemoryDb(this.dbPath)
    } catch (error) {
      this.degrade(`memory index disabled (${this.dbPath}): ${errorMessage(error)}`)
    }
  }

  get available(): boolean {
    return this.recover() !== undefined
  }

  get error(): string | undefined {
    return this.failure
  }

  importEvents(): ImportResult | undefined {
    const db = this.recover()
    if (db === undefined) return undefined

    const result: ImportResult = { scanned: 0, added: 0, updated: 0, unchanged: 0, skipped: 0, lastSeq: -1 }
    try {
      const info = statFile(this.eventsFile)
      if (info === undefined) {
        this.cursors.delete(this.eventsFile)
        return result
      }

      this.ensureEventsIndex(db)

      const cached = this.cursors.get(this.eventsFile)
      if (cached !== undefined && cached.offset === info.size && cached.mtimeMs === info.mtimeMs && cached.ino === info.ino) {
        importEventsStats.skipped += 1
        result.unchanged = cached.known
        result.lastSeq = cached.lastSeq
        return result
      }

      const rebuild =
        cached === undefined ||
        cached.ino !== info.ino ||
        cached.offset > info.size ||
        (cached.offset === info.size && cached.mtimeMs !== info.mtimeMs)
      const from = rebuild ? 0 : cached.offset
      const startSlot = rebuild ? 0 : cached.slot

      let raw: Buffer
      try {
        raw = readRangeBuffer(this.eventsFile, from, info.size)
      } catch {
        this.cursors.delete(this.eventsFile)
        return result
      }

      const completeBytes = raw.lastIndexOf(0x0a) + 1
      const watermark = memoryArchiveWatermark(db)
      const parsed = parseEventsText(raw.subarray(0, completeBytes).toString("utf8"), startSlot)
      const torn = raw.subarray(completeBytes).toString("utf8")
      const offset = from + completeBytes

      result.unchanged = rebuild ? 0 : cached.known
      result.scanned = parsed.scanned
      result.skipped = parsed.skipped
      if (torn.trim() !== "") {
        result.scanned += 1
        result.skipped += 1
      }

      const previous = lastIndexedSeq(db)
      let maxSeq = rebuild ? -1 : previous
      let begun = false
      const begin = (): void => {
        if (begun) return
        beginEventsTransaction(db)
        begun = true
      }

      try {
        for (const event of parsed.events) {
          if (event.seq <= watermark) { result.skipped += 1; maxSeq = Math.max(maxSeq, event.seq); continue }
          const data = JSON.stringify(event.data)
          const existing = readIndexedEventRow(db, event.seq)
          if (
            existing !== undefined &&
            asString(existing.ts) === event.ts &&
            asString(existing.type) === event.type &&
            asString(existing.data) === data
          ) {
            result.unchanged += 1
            if (event.seq > maxSeq) maxSeq = event.seq
            continue
          }

          begin()
          if (existing !== undefined) {
            this.unindexEvent(db, event.seq)
            result.updated += 1
          } else {
            result.added += 1
          }

          upsertIndexedEventRow(db, event.seq, event.ts, event.type, data)
          const body = eventBody(event.type, event.data)
          if (body !== undefined) this.indexEvent(db, event.seq, body)
          if (event.seq > maxSeq) maxSeq = event.seq
        }

        if (rebuild) {
          for (const row of listIndexedEventRowsAfter(db, maxSeq)) {
            const seq = asInteger(row.seq)
            if (seq === undefined) continue
            begin()
            this.unindexEvent(db, seq)
            deleteIndexedEventRow(db, seq)
          }
        }

        if (maxSeq !== previous) {
          begin()
          writeMeta(db, META_LAST_INDEXED_SEQ, String(maxSeq))
        }

        if (begun) commitEventsTransaction(db)
      } catch (error) {
        if (begun) {
          try {
            rollbackEventsTransaction(db)
          } catch {

          }
        }
        throw error
      }

      if (rebuild) importEventsStats.rebuilt += 1
      else importEventsStats.incremental += 1

      this.cursors.set(this.eventsFile, {
        mtimeMs: info.mtimeMs,
        ino: info.ino,
        offset,
        slot: parsed.slot,
        known: result.unchanged + result.added + result.updated,
        lastSeq: maxSeq,
      })

      result.lastSeq = maxSeq
      return result
    } catch (error) {
      this.degrade(`memory import failed (${this.eventsFile}): ${errorMessage(error)}`)
      return undefined
    }
  }

  private ensureEventsIndex(db: EventsDb): boolean {
    if (this.eventsIndexChecked) return true
    try {
      const columns = readEventsFtsColumns(db)
      const bodyOnly = columns.length === 1 && String(columns[0]?.name ?? "") === "body"
      const indexed = countEventsFtsRows(db)
      const chunks = countEventChunkRows(db)
      const indexable = countIndexableEventRows(db)
      if (indexable === 0) {
        const ok = bodyOnly ? true : this.rebuildEventIndex(db)
        if (ok) this.eventsIndexChecked = true
        return ok
      }
      if (bodyOnly && indexed > 0 && chunks > 0 && indexed === chunks) {
        this.eventsIndexChecked = true
        return true
      }
      const rebuilt = this.rebuildEventIndex(db)
      if (rebuilt) this.eventsIndexChecked = true
      return rebuilt
    } catch {
      return false
    }
  }

  private rebuildEventIndex(db: EventsDb): boolean {
    let begun = false
    try {
      openEventsFtsSavepoint(db)
      begun = true
      dropEventsFts(db)
      createEventsFts(db)
      clearEventChunkRows(db)
      for (const row of listEventRows(db)) {
        const seq = asInteger(row.seq)
        if (seq === undefined) continue
        const body = eventBody(asString(row.type) ?? "", parseJson(asString(row.data)))
        if (body === undefined) continue
        const chunks = eventChunks(body)
        for (let index = 0; index < chunks.length; index += 1) {
          const chunk = chunks[index] as string
          insertEventChunkRow(db, seq, index, chunk)
          insertEventFtsRow(db, chunkRowid(seq, index), chunk)
        }
      }
      releaseEventsFtsSavepoint(db)
      return true
    } catch {
      if (begun) {
        try {
          rollbackEventsFtsSavepoint(db)
        } catch {

        }
      }
      return false
    }
  }

  private indexEvent(db: EventsDb, seq: number, body: string): void {
    const chunks = eventChunks(body)
    for (let index = 0; index < chunks.length; index += 1) {
      const chunk = chunks[index] as string
      insertEventChunkRow(db, seq, index, chunk)
      insertEventFtsRow(db, chunkRowid(seq, index), chunk)
    }
  }

  private unindexEvent(db: EventsDb, seq: number): void {
    for (const row of listEventChunkRows(db, seq)) {
      const chunk = asInteger(row.chunk)
      const body = asString(row.body)
      if (chunk === undefined || body === undefined) continue
      deleteEventFtsRow(db, chunkRowid(seq, chunk), body)
    }
    deleteEventChunkRows(db, seq)
  }

  search(query: string, opts: SearchOptions = {}): MemoryHit[] {
    const q = query.trim()
    if (q === "") return []

    const db = this.recover()
    if (db === undefined) return []
    this.ensureEventsIndex(db)
    const spec = normaliseSearchOptions(opts, clampLimit(opts.limit), normaliseBefore(opts.beforeSeq))
    try {
      if (!spec.advanced) {
        return codePointLength(q) >= TRIGRAM_MIN_CHARS
          ? this.searchFts(db, q, spec.limit, spec.beforeSeq)
          : this.searchSubstring(db, q, spec.limit, spec.beforeSeq)
      }
      return codePointLength(q) >= TRIGRAM_MIN_CHARS
        ? searchFtsAdvanced(db, q, spec)
        : searchSubstringAdvanced(db, q, spec)
    } catch (error) {

      this.warnOnce(`search:${q}`, `memory search fell back to substring for ${JSON.stringify(q)}: ${errorMessage(error)}`)
      try {
        return spec.advanced
          ? searchSubstringAdvanced(db, q, spec)
          : this.searchSubstring(db, q, spec.limit, spec.beforeSeq)
      } catch (fallbackError) {
        this.warnOnce("search:fallback", `memory search failed: ${errorMessage(fallbackError)}`)
        return []
      }
    }
  }

  eventAt(seq: number): MemoryHit | undefined {
    if (!Number.isInteger(seq) || seq < 0) return undefined
    const db = this.recover()
    if (db !== undefined) {
      try {
        const row = readIndexEventRow(db, seq)
        if (row !== undefined) {
          const type = asString(row.type) ?? ""
          const body = eventBody(type, parseJson(asString(row.data)))
          if (body === undefined) return undefined
          return { seq, ts: asString(row.ts) ?? "", type, body, score: 0 }
        }
      } catch {
        return undefined
      }
    }
    const event = readEventAtSeq(this.eventsFile, seq)
    if (event === undefined) return undefined
    const body = eventBody(event.type, event.data)
    return body === undefined ? undefined : { seq, ts: event.ts, type: event.type, body, score: 0 }
  }

  stats(): { available: boolean; events: number; indexed: number; lastSeq: number; error?: string } {
    const db = this.recover()
    const reason = this.failure !== undefined ? { error: this.failure } : {}
    if (db === undefined) return { available: false, events: 0, indexed: 0, lastSeq: -1, ...reason }
    try {
      const events = countEventRows(db)
      const indexed = countEventsFtsRows(db)
      return { available: this.db !== undefined, events, indexed, lastSeq: lastIndexedSeq(db), ...reason }
    } catch (error) {
      return { available: false, events: 0, indexed: 0, lastSeq: -1, error: errorMessage(error) }
    }
  }

  handle(): EventsDb | undefined {
    return this.recover()
  }

  close(): void {
    this.closed = true
    this.eventsIndexChecked = false
    const db = this.db
    this.db = undefined
    this.cursors.clear()
    if (db === undefined) return
    try {
      db.close()
    } catch {

    }
  }

  private searchFts(db: EventsDb, query: string, limit: number, before: number | undefined): MemoryHit[] {
    const terms = ftsTerms(query)
    if (terms.length === 0) return []
    const longTerms = terms.filter((term) => codePointLength(term) >= TRIGRAM_MIN_CHARS)
    const shortTerms = terms.filter((term) => codePointLength(term) < TRIGRAM_MIN_CHARS).map((term) => term.toLowerCase())
    if (longTerms.length === 0) return this.searchSubstring(db, query, limit, before)
    const scanLimit = Math.min(limit * 8, 200)
    const phrases = longTerms.map(quoteFtsTerm)
    const conjunctive = this.runFts(db, phrases.join(" "), scanLimit, before)
    const conjunctiveRanked = rankFtsRows(conjunctive)
    const ranked =
      conjunctiveRanked.length >= limit || phrases.length === 1
        ? conjunctiveRanked
        : rankFtsRows([...conjunctive, ...this.runFts(db, phrases.join(" OR "), scanLimit, before)])
    if (shortTerms.length === 0) return this.hydrate(db, ranked.slice(0, limit), query)
    const hydrated = this.hydrate(db, ranked.slice(0, scanLimit), query)
    const matched = hydrated.filter((hit) => {
      const lower = hit.body.toLowerCase()
      return shortTerms.every((term) => lower.includes(term))
    })
    return (matched.length > 0 ? matched : hydrated).slice(0, limit)
  }

  private runFts(
    db: EventsDb,
    match: string,
    limit: number,
    before: number | undefined,
  ): Array<{ seq: number; chunk: number; score: number }> {
    const rows = timed("recall.select", () =>
      searchEventFtsRows(db, match, limit, before === undefined ? undefined : chunkRowid(before, 0)),
    )
    const hits: Array<{ seq: number; chunk: number; score: number }> = []
    for (const row of rows) {
      const rid = asInteger(row.rid)
      if (rid === undefined) continue
      const { seq, chunk } = rowidSeq(rid)
      hits.push({ seq, chunk, score: asNumber(row.score) ?? 0 })
    }
    return hits
  }

  private searchSubstring(db: EventsDb, query: string, limit: number, before: number | undefined): MemoryHit[] {
    const needle = query.toLowerCase()
    const terms = ftsTerms(query).map((term) => term.toLowerCase())
    const hits: MemoryHit[] = []
    let cursor = before
    let scanned = 0
    for (;;) {
      const rows = timed("recall.scan", () => listLatestEventRows(db, cursor, SUBSTRING_CHUNK))
      if (rows.length === 0) return hits
      for (const row of rows) {
        scanned += 1
        const seq = asInteger(row.seq)
        if (seq === undefined) continue
        const type = asString(row.type) ?? ""
        const body = eventBody(type, parseJson(asString(row.data)))
        cursor = seq
        if (body === undefined) continue
        const lowered = body.toLowerCase()
        const matched = lowered.includes(needle) || (terms.length > 1 && terms.every((term) => lowered.includes(term)))
        if (!matched) continue
        hits.push({ seq, ts: asString(row.ts) ?? "", type, body: snippet(body, query), score: 0 })
        if (hits.length >= limit) return hits
      }
      if (scanned >= SUBSTRING_MAX_SCAN) return hits
    }
  }

  private hydrate(db: EventsDb, ranked: Array<{ seq: number; chunk: number; score: number }>, query: string): MemoryHit[] {
    if (ranked.length === 0) return []
    const seqs = [...new Set(ranked.map((row) => row.seq))]
    const chunkRows = timed("recall.hydrate", () => listEventChunkRowsForSeqs(db, seqs) as unknown[])
    const bodies = new Map<string, string>()
    for (const raw of chunkRows) {
      const row = isRecord(raw) ? raw : {}
      const seq = asInteger(row.seq)
      const chunk = asInteger(row.chunk)
      const body = asString(row.body)
      if (seq === undefined || chunk === undefined || body === undefined) continue
      bodies.set(`${seq}:${chunk}`, body)
    }
    const eventRows = timed("recall.hydrate", () => listEventRowsForSeqs(db, seqs) as unknown[])
    const events = new Map<number, EventRowData>()
    for (const raw of eventRows) {
      const row = isRecord(raw) ? raw : {}
      const seq = asInteger(row.seq)
      if (seq !== undefined) events.set(seq, row as EventRowData)
    }
    const hits: MemoryHit[] = []
    for (const { seq, chunk, score } of ranked) {
      const row = events.get(seq)
      if (row === undefined) continue
      const type = asString(row.type) ?? ""
      const body =
        bodies.get(`${seq}:${chunk}`) ?? eventBody(type, parseJson(asString(row.data))) ?? undefined
      if (body === undefined) continue
      hits.push({ seq, ts: asString(row.ts) ?? "", type, body: snippet(body, query), score })
    }
    return hits
  }

  private degrade(reason: string): void {
    this.failure = reason
    this.failureAt = Date.now()
    this.failureAttempts += 1
    this.warnOnce("degrade", reason)
  }

  private recover(): EventsDb | undefined {
    if (this.closed) return undefined
    if (this.failure === undefined) return this.db
    if (Date.now() - this.failureAt < this.cooldownMs()) return undefined
    this.failure = undefined
    try {
      this.db?.close()
    } catch {

    }
    this.db = undefined
    this.cursors.clear()
    this.eventsIndexChecked = false
    try {
      this.db = openMemoryDb(this.dbPath)
      this.failureAttempts = 0
      this.warned.delete("degrade")
      return this.db
    } catch (error) {
      this.degrade(`memory index disabled (${this.dbPath}): ${errorMessage(error)}`)
      return undefined
    }
  }

  private cooldownMs(): number {
    return Math.min(60_000, 250 * 2 ** Math.min(Math.max(0, this.failureAttempts - 1), 8))
  }

  private warnOnce(key: string, message: string): void {
    if (this.warned.has(key)) return
    this.warned.add(key)
    this.warn(message)
  }
}

export function createMemoryIndex(opts: MemoryIndexOptions): MemoryIndex {
  return new MemoryIndex(opts)
}

const SUBSTRING_CHUNK = 500

const SUBSTRING_MAX_SCAN = 50_000

function rankFtsRows(
  rows: Array<{ seq: number; chunk: number; score: number }>,
): Array<{ seq: number; chunk: number; score: number }> {
  const best = new Map<number, { seq: number; chunk: number; score: number }>()
  for (const row of rows) {
    const seen = best.get(row.seq)
    if (seen === undefined || row.score < seen.score) best.set(row.seq, row)
  }
  return [...best.values()].sort((a, b) => a.score - b.score || b.seq - a.seq)
}

interface ParsedEvents {
  events: RawEvent[]
  scanned: number
  skipped: number
  slot: number
}

function statFile(file: string): Stats | undefined {
  try {
    const info = statSync(file)
    return info.isFile() ? info : undefined
  } catch {
    return undefined
  }
}

function readRangeBuffer(file: string, from: number, to: number): Buffer {
  const length = to - from
  if (length <= 0) return Buffer.alloc(0)
  const fd = openSync(file, "r")
  try {
    const buffer = Buffer.allocUnsafe(length)
    let read = 0
    while (read < length) {
      const size = readSync(fd, buffer, read, length - read, from + read)
      if (size <= 0) break
      read += size
    }
    return buffer.subarray(0, read)
  } finally {
    closeSync(fd)
  }
}

function parseEventsText(text: string, startSlot: number): ParsedEvents {
  const events: RawEvent[] = []
  let scanned = 0
  let skipped = 0
  let slot = startSlot
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue
    scanned += 1
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      skipped += 1
      slot += 1
      continue
    }
    const record = isRecord(parsed) ? parsed : undefined
    const type = record !== undefined && typeof record.type === "string" ? record.type : undefined
    const data = record !== undefined && isRecord(record.data) ? record.data : undefined
    const explicit = record !== undefined ? asInteger(record.seq) : undefined
    const seq = explicit !== undefined && explicit >= 0 ? explicit : slot
    slot += 1
    if (type === undefined || data === undefined) {
      skipped += 1
      continue
    }
    events.push({ seq, ts: typeof record?.ts === "string" ? record.ts : "", type, data })
  }
  return { events, scanned, skipped, slot }
}

function parseJson(text: string | undefined): unknown {
  if (text === undefined) return undefined
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

export function clampLimit(value: unknown): number {
  return clampLimitTo(value, DEFAULT_SEARCH_LIMIT, MAX_SEARCH_LIMIT)
}

function normaliseBefore(value: unknown): number | undefined {
  const parsed = asNumber(value)
  return parsed !== undefined && parsed >= 0 ? Math.trunc(parsed) : undefined
}
