import { existsSync } from "node:fs"
import { join } from "node:path"
import { DatabaseSync, type StatementSync } from "node:sqlite"
import { storeArchiveMarks, writeStoreArchiveMarks } from "../engine/event-rows.ts"

export type EventsDb = DatabaseSync

export type EventRowData = Record<string, unknown>

export const EVENTS_STORE_FILENAME = "store.sqlite"

export const MEMORY_STORE_FILENAME = "memory.db"

export const EVENTS_FTS_DDL = "CREATE VIRTUAL TABLE events_fts USING fts5(body, tokenize='trigram', content='')"

export const EVENTS_FTS_REBUILD_SAVEPOINT = "events_fts_rebuild"

const INDEXABLE_TYPES =
  "('user_message','assistant_message','tool_call','tool_result','error','memory_write','compaction','focus_notice')"

export function openEventsStore(agentHome: string, readOnly = false): EventsDb | undefined {
  const file = join(agentHome, EVENTS_STORE_FILENAME)
  if (!existsSync(file)) return undefined
  const db = readOnly ? new DatabaseSync(file, { readOnly: true }) : new DatabaseSync(file)
  try {
    db.exec("PRAGMA busy_timeout = 4000")
    return db
  } catch {
    db.close()
    return undefined
  }
}

export function openArchiveMemoryStore(agentHome: string, readOnly = false): EventsDb | undefined {
  const file = join(agentHome, MEMORY_STORE_FILENAME)
  if (!existsSync(file)) return undefined
  return readOnly ? new DatabaseSync(file, { readOnly: true }) : new DatabaseSync(file)
}

interface IndexStatements {
  read: StatementSync
  upsert: StatementSync
  after: StatementSync
  remove: StatementSync
}

const INDEX_STATEMENTS = new WeakMap<EventsDb, IndexStatements>()

function indexStatements(db: EventsDb): IndexStatements {
  const cached = INDEX_STATEMENTS.get(db)
  if (cached !== undefined) return cached
  const made: IndexStatements = {
    read: db.prepare("SELECT ts, type, data FROM events WHERE seq = ?"),
    upsert: db.prepare("INSERT OR REPLACE INTO events(seq, ts, type, data) VALUES (?, ?, ?, ?)"),
    after: db.prepare("SELECT seq, type, data FROM events WHERE seq > ?"),
    remove: db.prepare("DELETE FROM events WHERE seq = ?"),
  }
  INDEX_STATEMENTS.set(db, made)
  return made
}

export function beginEventsTransaction(db: EventsDb): void {
  db.exec("BEGIN")
}

export function commitEventsTransaction(db: EventsDb): void {
  db.exec("COMMIT")
}

export function rollbackEventsTransaction(db: EventsDb): void {
  db.exec("ROLLBACK")
}

export function beginImmediateTransaction(db: EventsDb): void {
  db.exec("BEGIN IMMEDIATE")
}

export function openEventsFtsSavepoint(db: EventsDb): void {
  db.exec(`SAVEPOINT ${EVENTS_FTS_REBUILD_SAVEPOINT}`)
}

export function releaseEventsFtsSavepoint(db: EventsDb): void {
  db.exec(`RELEASE ${EVENTS_FTS_REBUILD_SAVEPOINT}`)
}

export function rollbackEventsFtsSavepoint(db: EventsDb): void {
  db.exec(`ROLLBACK TO ${EVENTS_FTS_REBUILD_SAVEPOINT}`)
  db.exec(`RELEASE ${EVENTS_FTS_REBUILD_SAVEPOINT}`)
}

export function readEventsFtsColumns(db: EventsDb): EventRowData[] {
  return db.prepare("PRAGMA table_info(events_fts)").all() as EventRowData[]
}

export function countEventsFtsRows(db: EventsDb): number {
  const row = db.prepare("SELECT count(*) AS n FROM events_fts").get()
  return Number(row?.n ?? 0)
}

export function countEventChunkRows(db: EventsDb): number {
  const row = db.prepare("SELECT count(*) AS n FROM event_chunks").get()
  return Number(row?.n ?? 0)
}

export function countIndexableEventRows(db: EventsDb): number {
  const row = db.prepare(`SELECT count(*) AS n FROM events WHERE type IN ${INDEXABLE_TYPES}`).get()
  return Number(row?.n ?? 0)
}

export function countEventRows(db: EventsDb): number {
  const row = db.prepare("SELECT count(*) AS n FROM events").get()
  return Number(row?.n ?? 0)
}

export function dropEventsFts(db: EventsDb): void {
  db.exec("DROP TABLE IF EXISTS events_fts")
}

export function createEventsFts(db: EventsDb): void {
  db.exec(EVENTS_FTS_DDL)
}

export function clearEventChunkRows(db: EventsDb): void {
  db.exec("DELETE FROM event_chunks")
}

export function listEventRows(db: EventsDb): EventRowData[] {
  return db.prepare("SELECT seq, type, data FROM events ORDER BY seq").all() as EventRowData[]
}

export function listIndexedEventRowsAfter(db: EventsDb, seq: number): EventRowData[] {
  return indexStatements(db).after.all(seq) as EventRowData[]
}

export function readIndexedEventRow(db: EventsDb, seq: number): EventRowData | undefined {
  return indexStatements(db).read.get(seq) as EventRowData | undefined
}

export function readIndexEventRow(db: EventsDb, seq: number): EventRowData | undefined {
  return db.prepare("SELECT seq, ts, type, data FROM events WHERE seq = ?").get(seq) as EventRowData | undefined
}

export function upsertIndexedEventRow(db: EventsDb, seq: number, ts: string, type: string, data: string): void {
  indexStatements(db).upsert.run(seq, ts, type, data)
}

export function deleteIndexedEventRow(db: EventsDb, seq: number): void {
  indexStatements(db).remove.run(seq)
}

interface ChunkStatements {
  putChunk: StatementSync
  putFts: StatementSync
  dropFts: StatementSync
  dropChunks: StatementSync
}

const CHUNK_STATEMENTS = new WeakMap<EventsDb, ChunkStatements>()

function chunkStatements(db: EventsDb): ChunkStatements {
  const cached = CHUNK_STATEMENTS.get(db)
  if (cached !== undefined) return cached
  const made: ChunkStatements = {
    putChunk: db.prepare("INSERT OR REPLACE INTO event_chunks(seq, chunk, body) VALUES (?, ?, ?)"),
    putFts: db.prepare("INSERT INTO events_fts(rowid, body) VALUES (?, ?)"),
    dropFts: db.prepare("INSERT INTO events_fts(events_fts, rowid, body) VALUES ('delete', ?, ?)"),
    dropChunks: db.prepare("DELETE FROM event_chunks WHERE seq = ?"),
  }
  CHUNK_STATEMENTS.set(db, made)
  return made
}

export function insertEventChunkRow(db: EventsDb, seq: number, chunk: number, body: string): void {
  chunkStatements(db).putChunk.run(seq, chunk, body)
}

export function insertEventFtsRow(db: EventsDb, rowid: number, body: string): void {
  chunkStatements(db).putFts.run(rowid, body)
}

export function deleteEventFtsRow(db: EventsDb, rowid: number, body: string): void {
  chunkStatements(db).dropFts.run(rowid, body)
}

export function optimizeEventsFts(db: EventsDb): void {
  db.exec("INSERT INTO events_fts(events_fts) VALUES('optimize')")
}

export function listEventChunkRows(db: EventsDb, seq: number): EventRowData[] {
  return db.prepare("SELECT chunk, body FROM event_chunks WHERE seq = ?").all(seq) as EventRowData[]
}

export function listEventChunkRowsUpTo(db: EventsDb, seq: number): EventRowData[] {
  return db.prepare("SELECT seq, chunk, body FROM event_chunks WHERE seq <= ?").all(seq) as EventRowData[]
}

export function listEventChunkRowsForSeqs(db: EventsDb, seqs: readonly number[]): EventRowData[] {
  if (seqs.length === 0) return []
  const placeholders = seqs.map(() => "?").join(", ")
  return db
    .prepare(`SELECT seq, chunk, body FROM event_chunks WHERE seq IN (${placeholders})`)
    .all(...seqs) as EventRowData[]
}

export function deleteEventChunkRows(db: EventsDb, seq: number): void {
  chunkStatements(db).dropChunks.run(seq)
}

export function deleteEventChunkRowsUpTo(db: EventsDb, seq: number): number {
  const row = db.prepare("DELETE FROM event_chunks WHERE seq <= ?").run(seq)
  return Number(row.changes ?? 0)
}

export function deleteIndexEventsUpTo(db: EventsDb, seq: number): number {
  const row = db.prepare("DELETE FROM events WHERE seq <= ?").run(seq)
  return Number(row.changes ?? 0)
}

export function listEventRowsForSeqs(db: EventsDb, seqs: readonly number[]): EventRowData[] {
  if (seqs.length === 0) return []
  const placeholders = seqs.map(() => "?").join(", ")
  return db
    .prepare(`SELECT seq, ts, type, data FROM events WHERE seq IN (${placeholders})`)
    .all(...seqs) as EventRowData[]
}

export function listLatestEventRows(db: EventsDb, before: number | undefined, limit: number): EventRowData[] {
  return (
    before === undefined
      ? db.prepare("SELECT seq, ts, type, data FROM events ORDER BY seq DESC LIMIT ?").all(limit)
      : db.prepare("SELECT seq, ts, type, data FROM events WHERE seq < ? ORDER BY seq DESC LIMIT ?").all(before, limit)
  ) as EventRowData[]
}

export function searchEventFtsRows(
  db: EventsDb,
  match: string,
  limit: number,
  beforeRowid: number | undefined,
): EventRowData[] {
  return (
    beforeRowid === undefined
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
          .all(match, beforeRowid, limit)
  ) as EventRowData[]
}

export function listEventFtsRowsBetween(db: EventsDb, from: number, to: number): EventRowData[] {
  return db.prepare("SELECT rowid, body FROM events_fts WHERE rowid >= ? AND rowid < ?").all(from, to) as EventRowData[]
}

export function readEventSessionRows(store: EventsDb): EventRowData[] {
  return store
    .prepare("SELECT session_id AS id, count(*) AS n FROM events GROUP BY session_id ORDER BY n DESC")
    .all() as EventRowData[]
}

export function readEventPointRows(store: EventsDb, sessionId: string): EventRowData[] {
  return store.prepare("SELECT seq, ts FROM events WHERE session_id = ? ORDER BY seq").all(sessionId) as EventRowData[]
}

export function readArchivedEventRows(store: EventsDb, sessionId: string, upTo: number): EventRowData[] {
  return store
    .prepare("SELECT id, seq, ts, type, data_json FROM events WHERE session_id = ? AND seq <= ? ORDER BY seq")
    .all(sessionId, upTo) as EventRowData[]
}

export function countIndexRowsUpTo(db: EventsDb, table: string, upTo: number): number {
  const row = db.prepare(`SELECT count(*) AS n FROM ${table} WHERE seq <= ?`).get(upTo)
  return Number(row?.n ?? 0)
}

export function insertStoreEventRow(
  store: EventsDb,
  event: { sessionId: string; seq: number; id: string; ts: string; type: string; dataJson: string },
): void {
  store
    .prepare("INSERT OR REPLACE INTO events(session_id, seq, id, ts, type, data_json) VALUES (?, ?, ?, ?, ?, ?)")
    .run(event.sessionId, event.seq, event.id, event.ts, event.type, event.dataJson)
}

export function insertIndexEventRow(
  memory: EventsDb,
  event: { seq: number; ts: string; type: string; dataJson: string },
): void {
  memory.prepare("INSERT OR REPLACE INTO events(seq, ts, type, data) VALUES (?, ?, ?, ?)").run(event.seq, event.ts, event.type, event.dataJson)
}

export function deleteStoreEventRowsUpTo(store: EventsDb, sessionId: string, upTo: number): number {
  const row = store.prepare("DELETE FROM events WHERE session_id = ? AND seq <= ?").run(sessionId, upTo)
  return Number(row.changes ?? 0)
}

export function readArchiveMarks(db: EventsDb): Record<string, number> {
  return storeArchiveMarks(db)
}

export function writeArchiveMarks(db: EventsDb, marks: Record<string, number>): void {
  writeStoreArchiveMarks(db, marks)
}
