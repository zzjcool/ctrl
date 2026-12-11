import type { SessionEvent } from "./types.ts"

export interface EventSqlStatement {
  all(...values: Array<string | number>): unknown
  get(...values: Array<string | number>): Record<string, unknown> | undefined
}

export interface EventQueryDb {
  prepare(sql: string): EventSqlStatement
}

export const EVENT_BODY_BATCH = 256

const VERSION_FALLBACK = 1

export const LAZY_EVENT_DATA = "lazyEventData"

export const EVENTS_ARCHIVE_MARKS_KEY = "events_archive_marks"

export interface EventMetaRow {
  id: string
  seq: number
  ts: string
  type: string
  v: number
  bytes: number
}

export function readEventMetaRows(db: EventQueryDb, sessionId: string, afterSeq?: number): EventMetaRow[] {
  const filter = afterSeq === undefined ? "session_id = ?" : "session_id = ? AND seq > ?"
  const args: Array<string | number> = afterSeq === undefined ? [sessionId] : [sessionId, afterSeq]
  try {
    const measured = db
      .prepare(`SELECT id, seq, ts, type, v, octet_length(data_json) AS bytes FROM events WHERE ${filter} ORDER BY seq`)
      .all(...args)
    return asRows(measured).map(metaRow)
  } catch {
    const bare = db.prepare(`SELECT id, seq, ts, type, v FROM events WHERE ${filter} ORDER BY seq`).all(...args)
    return asRows(bare).map(metaRow)
  }
}

function asRows(rows: unknown): Record<string, unknown>[] {
  return Array.isArray(rows) ? (rows as Record<string, unknown>[]) : []
}

function metaRow(raw: Record<string, unknown>): EventMetaRow {
  const seq = Number(raw.seq)
  const bytes = Number(raw.bytes)
  const v = Number(raw.v)
  return {
    id: String(raw.id ?? ""),
    seq: Number.isFinite(seq) ? Math.trunc(seq) : -1,
    ts: String(raw.ts ?? ""),
    type: String(raw.type ?? ""),
    v: raw.v === undefined || !Number.isFinite(v) ? VERSION_FALLBACK : Math.trunc(v),
    bytes: Number.isFinite(bytes) && bytes > 0 ? bytes : 0,
  }
}

export function metaBytes(rows: EventMetaRow[]): number {
  let total = 0
  for (const row of rows) total += row.bytes
  return total
}

export type EventDbOpener = () => EventQueryDb | undefined

export class EventBodies {
  private readonly open: EventDbOpener
  private readonly sessionId: string
  private readonly known = new Map<number, Record<string, unknown>>()
  private db: EventQueryDb | undefined

  constructor(open: EventDbOpener, sessionId: string) {
    this.open = open
    this.sessionId = sessionId
  }

  read(seq: number): Record<string, unknown> {
    const hit = this.known.get(seq)
    if (hit !== undefined) return hit
    this.load(seq)
    return this.known.get(seq) ?? {}
  }

  write(seq: number, data: Record<string, unknown>): void {
    this.known.set(seq, data)
  }

  private load(seq: number): void {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const db = this.db ?? this.open()
      if (db === undefined) return
      this.db = db
      try {
        this.fill(db, seq)
        return
      } catch {
        this.db = undefined
      }
    }
  }

  private fill(db: EventQueryDb, seq: number): void {
    const from = seq - (seq % EVENT_BODY_BATCH)
    const rows = db
      .prepare("SELECT seq, data_json FROM events WHERE session_id = ? AND seq >= ? AND seq < ?")
      .all(this.sessionId, from, from + EVENT_BODY_BATCH)
    for (const raw of Array.isArray(rows) ? rows : []) {
      const row = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {}
      const at = Number(row.seq)
      if (!Number.isFinite(at)) continue
      this.known.set(Math.trunc(at), parseBody(row.data_json))
    }
  }
}

function parseBody(value: unknown): Record<string, unknown> {
  if (typeof value !== "string") return {}
  try {
    const parsed: unknown = JSON.parse(value)
    return typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

export function isLazyEvent(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false
  return (value as Record<string, unknown>)[LAZY_EVENT_DATA] === true
}

export function lazySessionEvent(row: EventMetaRow, slot: number, bodies: EventBodies): SessionEvent {
  const seq = row.seq >= 0 ? row.seq : slot
  const event = { id: row.id, seq, ts: row.ts, type: row.type, v: row.v } as Record<string, unknown>
  Object.defineProperty(event, "data", {
    enumerable: true,
    configurable: true,
    get: () => bodies.read(seq),
    set: (value: Record<string, unknown>) => bodies.write(seq, value),
  })
  Object.defineProperty(event, LAZY_EVENT_DATA, { value: true, enumerable: false })
  return event as unknown as SessionEvent
}

export function storeArchiveMarks(db: EventQueryDb): Record<string, number> {
  const marks: Record<string, number> = {}
  let raw: unknown
  try {
    raw = db.prepare("SELECT value FROM store_state WHERE key = ?").get(EVENTS_ARCHIVE_MARKS_KEY)?.value
  } catch {
    return marks
  }
  if (typeof raw !== "string") return marks
  try {
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== "object" || parsed === null) return marks
    for (const [sessionId, seq] of Object.entries(parsed as Record<string, unknown>)) {
      const value = Number(seq)
      if (Number.isFinite(value) && value >= 0) marks[sessionId] = Math.trunc(value)
    }
  } catch {
    return marks
  }
  return marks
}

export interface EventWriteDb extends EventQueryDb {
  prepare(sql: string): EventSqlStatement & { run(...values: Array<string | number>): unknown }
}

export function writeStoreArchiveMarks(db: EventWriteDb, marks: Record<string, number>): void {
  db.prepare(
    "INSERT INTO store_state(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  ).run(EVENTS_ARCHIVE_MARKS_KEY, JSON.stringify(marks))
}

export function archivedAway(marks: Record<string, number>, sessionId: string, seq: number): boolean {
  const mark = marks[sessionId]
  return mark !== undefined && seq <= mark
}
