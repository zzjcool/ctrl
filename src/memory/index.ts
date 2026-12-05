import { closeSync, openSync, readSync, statSync } from "node:fs"
import type { Stats } from "node:fs"
import type { DatabaseSync, StatementSync } from "node:sqlite"
import {
  META_LAST_INDEXED_SEQ,
  lastIndexedSeq,
  memoryDbPath,
  openMemoryDb,
  writeMeta,
} from "./db.ts"
import { memoryArchiveWatermark } from "./events-archive.ts"
import { timed } from "../server/slow-op.ts"

export const DEFAULT_SEARCH_LIMIT = 8

export const MAX_SEARCH_LIMIT = 20

export const INDEX_BODY_LIMIT = 2_000

export const INDEX_BODY_TOTAL = 40_000

export const INDEX_CHUNK_OVERLAP = 200

const CHUNK_STRIDE = 1_024

const MAX_FTS_TERMS = 16

export const SNIPPET_LIMIT = 400
export const SNIPPET_LEAD = 120

export const TRIGRAM_MIN_CHARS = 3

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
}

export interface ImportResult {

  scanned: number

  added: number

  updated: number

  unchanged: number

  skipped: number

  lastSeq: number
}

export interface MemoryIndexOptions {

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

interface ImportStatements {
  select: StatementSync
  upsert: StatementSync
  stale: StatementSync
  remove: StatementSync
}

export const importEventsStats = { skipped: 0, incremental: 0, rebuilt: 0 }

export function resetImportEventsStats(): void {
  importEventsStats.skipped = 0
  importEventsStats.incremental = 0
  importEventsStats.rebuilt = 0
}

export function eventBody(type: string, data: unknown): string | undefined {
  const record = isRecord(data) ? data : {}
  const text = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined)

  let body: string | undefined
  switch (type) {
    case "user_message":
    case "assistant_message":
      body = text(record.text)
      break
    case "tool_call": {
      const name = text(record.name) ?? ""
      const args = record.args === undefined ? "" : safeJson(record.args)
      body = `${name} ${args}`.trim()
      break
    }
    case "tool_result":
      body = text(record.output)
      break
    case "error":
      body = text(record.message)
      break
    case "memory_write":

      body = text(record.text)
      break
    case "compaction":

      body = text(record.summary)
      break
    default:
      body = undefined
  }
  if (body === undefined) return undefined
  const clipped = clipChars(body, INDEX_BODY_TOTAL).trim()
  return clipped === "" ? undefined : clipped
}

export function eventChunks(body: string): string[] {
  const points = Array.from(body)
  if (points.length <= INDEX_BODY_LIMIT) return [body]
  const chunks: string[] = []
  const step = Math.max(1, INDEX_BODY_LIMIT - INDEX_CHUNK_OVERLAP)
  for (let start = 0; start < points.length; start += step) {
    chunks.push(points.slice(start, start + INDEX_BODY_LIMIT).join(""))
    if (start + INDEX_BODY_LIMIT >= points.length) break
  }
  return chunks.length === 0 ? [body] : chunks
}

export function ftsTerms(query: string): string[] {
  const terms: string[] = []
  for (const part of query.split(/[\s,;，。；、:：!?！？"'“”‘’()（）[\]【】{}]+/u)) {
    const term = part.trim()
    if (term === "" || terms.includes(term)) continue
    terms.push(term)
    if (terms.length >= MAX_FTS_TERMS) break
  }
  return terms
}

export function quoteFtsTerm(term: string): string {
  return `"${term.replace(/\0/g, "").replace(/"/g, '""')}"`
}

export function chunkRowid(seq: number, chunk: number): number {
  return seq * CHUNK_STRIDE + chunk
}

export function rowidSeq(rowid: number): { seq: number; chunk: number } {
  const chunk = rowid % CHUNK_STRIDE
  return { seq: (rowid - chunk) / CHUNK_STRIDE, chunk }
}

export function snippet(body: string, query: string, opts: { limit?: number; lead?: number } = {}): string {
  const limit = Math.max(1, Math.floor(opts.limit ?? SNIPPET_LIMIT))
  const lead = Math.max(0, Math.floor(opts.lead ?? SNIPPET_LEAD))
  const points = Array.from(body)
  if (points.length <= limit) return body

  const needle = query.trim()
  let at = -1
  if (needle !== "") {
    for (const candidate of [needle, ...needle.split(/\s+/).filter((word) => word !== "")]) {
      const index = body.toLowerCase().indexOf(candidate.toLowerCase())
      if (index >= 0) {
        at = Array.from(body.slice(0, index)).length
        break
      }
    }
  }

  const from = at < 0 ? 0 : Math.max(0, Math.min(at - lead, points.length - limit))
  const to = Math.min(points.length, from + limit)
  const head = from > 0 ? "…" : ""
  const tail = to < points.length ? "…" : ""

  const room = Math.max(0, limit - head.length - tail.length)
  const slice = points.slice(from, Math.min(to, from + room)).join("")
  return `${head}${slice}${tail}`
}

export class MemoryIndex {
  readonly dbPath: string
  readonly eventsFile: string
  private readonly warn: (message: string) => void
  private db: DatabaseSync | undefined

  private failure: string | undefined

  private failureAt = 0

  private failureAttempts = 0

  private closed = false

  private eventsIndexChecked = false

  private readonly warned = new Set<string>()

  private readonly cursors = new Map<string, FileCursor>()

  private statements: ImportStatements | undefined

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
      const statements = this.prepared(db)
      let begun = false
      const begin = (): void => {
        if (begun) return
        db.exec("BEGIN")
        begun = true
      }

      try {
        for (const event of parsed.events) {
          if (event.seq <= watermark) { result.skipped += 1; maxSeq = Math.max(maxSeq, event.seq); continue }
          const data = JSON.stringify(event.data)
          const existing = statements.select.get(event.seq)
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

          statements.upsert.run(event.seq, event.ts, event.type, data)
          const body = eventBody(event.type, event.data)
          if (body !== undefined) this.indexEvent(db, event.seq, body)
          if (event.seq > maxSeq) maxSeq = event.seq
        }

        if (rebuild) {
          for (const row of statements.stale.all(maxSeq) as Array<Record<string, SQLValue>>) {
            const seq = asInteger(row.seq)
            if (seq === undefined) continue
            begin()
            this.unindexEvent(db, seq)
            statements.remove.run(seq)
          }
        }

        if (maxSeq !== previous) {
          begin()
          writeMeta(db, META_LAST_INDEXED_SEQ, String(maxSeq))
        }

        if (begun) db.exec("COMMIT")
      } catch (error) {
        if (begun) {
          try {
            db.exec("ROLLBACK")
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

  private prepared(db: DatabaseSync): ImportStatements {
    const cached = this.statements
    if (cached !== undefined) return cached
    const statements: ImportStatements = {
      select: db.prepare("SELECT ts, type, data FROM events WHERE seq = ?"),
      upsert: db.prepare("INSERT OR REPLACE INTO events(seq, ts, type, data) VALUES (?, ?, ?, ?)"),
      stale: db.prepare("SELECT seq, type, data FROM events WHERE seq > ?"),
      remove: db.prepare("DELETE FROM events WHERE seq = ?"),
    }
    this.statements = statements
    return statements
  }

  private ensureEventsIndex(db: DatabaseSync): boolean {
    if (this.eventsIndexChecked) return true
    try {
      const columns = db.prepare("PRAGMA table_info(events_fts)").all() as Array<Record<string, unknown>>
      const bodyOnly = columns.length === 1 && String(columns[0]?.name ?? "") === "body"
      const indexed = asInteger(db.prepare("SELECT count(*) AS n FROM events_fts").get()?.n) ?? 0
      const chunks = asInteger(db.prepare("SELECT count(*) AS n FROM event_chunks").get()?.n) ?? 0
      const indexable = asInteger(
        db
          .prepare(
            "SELECT count(*) AS n FROM events WHERE type IN " +
              "('user_message','assistant_message','tool_call','tool_result','error','memory_write','compaction')",
          )
          .get()?.n,
      ) ?? 0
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

  private rebuildEventIndex(db: DatabaseSync): boolean {
    let begun = false
    try {
      db.exec("SAVEPOINT events_fts_rebuild")
      begun = true
      db.exec("DROP TABLE IF EXISTS events_fts")
      db.exec("CREATE VIRTUAL TABLE events_fts USING fts5(body, tokenize='trigram', content='')")
      db.exec("DELETE FROM event_chunks")
      const rows = db.prepare("SELECT seq, type, data FROM events ORDER BY seq").all() as Array<Record<string, SQLValue>>
      const insertChunk = db.prepare("INSERT OR REPLACE INTO event_chunks(seq, chunk, body) VALUES (?, ?, ?)")
      const insertFts = db.prepare("INSERT INTO events_fts(rowid, body) VALUES (?, ?)")
      for (const row of rows) {
        const seq = asInteger(row.seq)
        if (seq === undefined) continue
        const body = eventBody(asString(row.type) ?? "", parseJson(asString(row.data)))
        if (body === undefined) continue
        const chunks = eventChunks(body)
        for (let index = 0; index < chunks.length; index += 1) {
          const chunk = chunks[index] as string
          insertChunk.run(seq, index, chunk)
          insertFts.run(chunkRowid(seq, index), chunk)
        }
      }
      db.exec("RELEASE events_fts_rebuild")
      return true
    } catch {
      if (begun) {
        try {
          db.exec("ROLLBACK TO events_fts_rebuild")
          db.exec("RELEASE events_fts_rebuild")
        } catch {

        }
      }
      return false
    }
  }

  private indexEvent(db: DatabaseSync, seq: number, body: string): void {
    const chunks = eventChunks(body)
    const insertChunk = db.prepare("INSERT OR REPLACE INTO event_chunks(seq, chunk, body) VALUES (?, ?, ?)")
    const insertFts = db.prepare("INSERT INTO events_fts(rowid, body) VALUES (?, ?)")
    for (let index = 0; index < chunks.length; index += 1) {
      const chunk = chunks[index] as string
      insertChunk.run(seq, index, chunk)
      insertFts.run(chunkRowid(seq, index), chunk)
    }
  }

  private unindexEvent(db: DatabaseSync, seq: number): void {
    const rows = db.prepare("SELECT chunk, body FROM event_chunks WHERE seq = ?").all(seq) as Array<
      Record<string, SQLValue>
    >
    const remove = db.prepare("INSERT INTO events_fts(events_fts, rowid, body) VALUES ('delete', ?, ?)")
    for (const row of rows) {
      const chunk = asInteger(row.chunk)
      const body = asString(row.body)
      if (chunk === undefined || body === undefined) continue
      remove.run(chunkRowid(seq, chunk), body)
    }
    db.prepare("DELETE FROM event_chunks WHERE seq = ?").run(seq)
  }

  search(query: string, opts: SearchOptions = {}): MemoryHit[] {
    const q = query.trim()
    if (q === "") return []

    const db = this.recover()
    if (db === undefined) return []
    this.ensureEventsIndex(db)
    const limit = clampLimit(opts.limit)
    const before = normaliseBefore(opts.beforeSeq)
    try {
      return codePointLength(q) >= TRIGRAM_MIN_CHARS
        ? this.searchFts(db, q, limit, before)
        : this.searchSubstring(db, q, limit, before)
    } catch (error) {

      this.warnOnce(`search:${q}`, `memory search fell back to substring for ${JSON.stringify(q)}: ${errorMessage(error)}`)
      try {
        return this.searchSubstring(db, q, limit, before)
      } catch (fallbackError) {
        this.warnOnce("search:fallback", `memory search failed: ${errorMessage(fallbackError)}`)
        return []
      }
    }
  }

  eventAt(seq: number): MemoryHit | undefined {
    if (!Number.isInteger(seq) || seq < 0) return undefined
    const db = this.recover()
    if (db === undefined) return undefined
    try {
      const row = db.prepare("SELECT seq, ts, type, data FROM events WHERE seq = ?").get(seq)
      if (row === undefined) return undefined
      const type = asString(row.type) ?? ""
      const body = eventBody(type, parseJson(asString(row.data)))
      if (body === undefined) return undefined
      return { seq, ts: asString(row.ts) ?? "", type, body, score: 0 }
    } catch {
      return undefined
    }
  }

  stats(): { available: boolean; events: number; indexed: number; lastSeq: number; error?: string } {
    const db = this.recover()
    const reason = this.failure !== undefined ? { error: this.failure } : {}
    if (db === undefined) return { available: false, events: 0, indexed: 0, lastSeq: -1, ...reason }
    try {
      const events = asInteger(db.prepare("SELECT count(*) AS n FROM events").get()?.n) ?? 0
      const indexed = asInteger(db.prepare("SELECT count(*) AS n FROM events_fts").get()?.n) ?? 0
      return { available: this.db !== undefined, events, indexed, lastSeq: lastIndexedSeq(db), ...reason }
    } catch (error) {
      return { available: false, events: 0, indexed: 0, lastSeq: -1, error: errorMessage(error) }
    }
  }

  handle(): DatabaseSync | undefined {
    return this.recover()
  }

  close(): void {
    this.closed = true
    this.eventsIndexChecked = false
    const db = this.db
    this.db = undefined
    this.statements = undefined
    this.cursors.clear()
    if (db === undefined) return
    try {
      db.close()
    } catch {

    }
  }

  private searchFts(db: DatabaseSync, query: string, limit: number, before: number | undefined): MemoryHit[] {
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
    db: DatabaseSync,
    match: string,
    limit: number,
    before: number | undefined,
  ): Array<{ seq: number; chunk: number; score: number }> {
    const rows = timed("recall.select", () =>
      before === undefined
        ? db
            .prepare(
              "SELECT rowid AS rid, bm25(events_fts) AS score FROM events_fts " +
                "WHERE events_fts MATCH ? ORDER BY score ASC, rowid DESC LIMIT ?",
            )
            .all(match, limit)
        : db
            .prepare(
              "SELECT rowid AS rid, bm25(events_fts) AS score FROM events_fts " +
                "WHERE events_fts MATCH ? AND rowid < ? ORDER BY score ASC, rowid DESC LIMIT ?",
            )
            .all(match, chunkRowid(before, 0), limit),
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

  private searchSubstring(db: DatabaseSync, query: string, limit: number, before: number | undefined): MemoryHit[] {
    const needle = query.toLowerCase()
    const terms = ftsTerms(query).map((term) => term.toLowerCase())
    const hits: MemoryHit[] = []
    let cursor = before
    let scanned = 0
    for (;;) {
      const rows = timed("recall.scan", () =>
        cursor === undefined
          ? db
              .prepare("SELECT seq, ts, type, data FROM events ORDER BY seq DESC LIMIT ?")
              .all(SUBSTRING_CHUNK)
          : db
              .prepare("SELECT seq, ts, type, data FROM events WHERE seq < ? ORDER BY seq DESC LIMIT ?")
              .all(cursor, SUBSTRING_CHUNK),
      )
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

  private hydrate(db: DatabaseSync, ranked: Array<{ seq: number; chunk: number; score: number }>, query: string): MemoryHit[] {
    if (ranked.length === 0) return []
    const seqs = [...new Set(ranked.map((row) => row.seq))]
    const placeholders = seqs.map(() => "?").join(", ")
    const chunkRows = timed("recall.hydrate", () =>
      db
        .prepare(`SELECT seq, chunk, body FROM event_chunks WHERE seq IN (${placeholders})`)
        .all(...seqs) as unknown[],
    )
    const bodies = new Map<string, string>()
    for (const raw of chunkRows) {
      const row = isRecord(raw) ? raw : {}
      const seq = asInteger(row.seq)
      const chunk = asInteger(row.chunk)
      const body = asString(row.body)
      if (seq === undefined || chunk === undefined || body === undefined) continue
      bodies.set(`${seq}:${chunk}`, body)
    }
    const eventRows = timed("recall.hydrate", () =>
      db
        .prepare(`SELECT seq, ts, type, data FROM events WHERE seq IN (${placeholders})`)
        .all(...seqs) as unknown[],
    )
    const events = new Map<number, Record<string, SQLValue>>()
    for (const raw of eventRows) {
      const row = isRecord(raw) ? raw : {}
      const seq = asInteger(row.seq)
      if (seq !== undefined) events.set(seq, row as Record<string, SQLValue>)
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

  private recover(): DatabaseSync | undefined {
    if (this.closed) return undefined
    if (this.failure === undefined) return this.db
    if (Date.now() - this.failureAt < this.cooldownMs()) return undefined
    this.failure = undefined
    try {
      this.db?.close()
    } catch {

    }
    this.db = undefined
    this.statements = undefined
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

type SQLValue = null | number | bigint | string | Uint8Array | undefined

function asNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value
  if (typeof value === "bigint") return Number(value)
  if (typeof value === "string" && /^-?\d+(\.\d+)?$/.test(value)) return Number(value)
  return undefined
}

function asInteger(value: unknown): number | undefined {
  const parsed = asNumber(value)
  return parsed === undefined ? undefined : Math.trunc(parsed)
}

function asString(value: unknown): string | undefined {
  if (typeof value === "string") return value
  if (value === null || value === undefined) return undefined
  if (typeof value === "number" || typeof value === "bigint") return String(value)
  return undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function parseJson(text: string | undefined): unknown {
  if (text === undefined) return undefined
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? ""
  } catch {
    return String(value)
  }
}

function codePointLength(text: string): number {
  return Array.from(text).length
}

function clipChars(text: string, max: number): string {
  const points = Array.from(text)
  return points.length <= max ? text : points.slice(0, max).join("")
}

export function clampLimit(value: unknown): number {
  const parsed = asNumber(value)
  if (parsed === undefined) return DEFAULT_SEARCH_LIMIT
  return Math.max(1, Math.min(Math.trunc(parsed), MAX_SEARCH_LIMIT))
}

function normaliseBefore(value: unknown): number | undefined {
  const parsed = asNumber(value)
  return parsed !== undefined && parsed >= 0 ? Math.trunc(parsed) : undefined
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
