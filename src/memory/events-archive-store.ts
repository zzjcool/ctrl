import { existsSync } from "node:fs"
import { dirname, join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { gzipSync } from "node:zlib"
import { storeArchiveMarks, writeStoreArchiveMarks } from "../engine/event-rows.ts"
import {
  type ArchiveChunk,
  type ArchiveCut,
  type EventsArchiveManifest,
  type EventsArchivePlan,
  type EventsArchivePolicy,
  type EventPoint,
  EMPTY_CUT,
  archiveFileName,
  buildArchivePayload,
  memoryArchiveWatermark,
  planArchiveCut,
  readEventsArchive,
  resolveEventsArchivePolicy,
  searchArchivedEvents,
  writeEventsArchive,
  writeMemoryArchiveWatermark,
} from "./events-archive.ts"
import { DEFAULT_SEARCH_LIMIT, chunkRowid, eventBody, eventChunks, type MemoryHit, type MemoryIndex } from "./index.ts"

export const EVENTS_STORE_FILENAME = "store.sqlite"

export const EVENTS_INDEXED_SESSION = "main"

export interface StoreSession {
  sessionId: string
  events: number
}

export interface EventsArchiveReport {
  ok: boolean
  dryRun: boolean
  agentHome: string
  sessionId: string
  cut: ArchiveCut
  events: number
  chunks: number
  bytes: number
  fileBytes: number
  storeRows: number
  memoryRows: number
  ftRows: number
  archivePath: string
  manifestPath: string
  checksum: string
  error: string
}

export interface EventsArchiveRequest {
  agentHome: string
  sessionId?: string
  policy?: Partial<EventsArchivePolicy>
  store?: DatabaseSync | undefined
  memory?: DatabaseSync | undefined
  apply?: boolean
}

export function openEventsStore(agentHome: string, readOnly = false): DatabaseSync | undefined {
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

export function readStoreSessions(store: DatabaseSync): StoreSession[] {
  try {
    const rows = store
      .prepare("SELECT session_id AS id, count(*) AS n FROM events GROUP BY session_id ORDER BY n DESC")
      .all() as Array<Record<string, unknown>>
    return rows.map((row) => ({ sessionId: String(row.id ?? ""), events: Math.trunc(Number(row.n) || 0) }))
  } catch {
    return []
  }
}

function readPoints(store: DatabaseSync, sessionId: string): EventPoint[] {
  const rows = store
    .prepare("SELECT seq, ts FROM events WHERE session_id = ? ORDER BY seq")
    .all(sessionId) as Array<Record<string, unknown>>
  return rows.map((row) => ({ seq: Math.trunc(Number(row.seq) || 0), ts: String(row.ts ?? "") }))
}

function readStoreEvents(store: DatabaseSync, sessionId: string, upTo: number): EventsArchivePlan["events"] {
  const rows = store
    .prepare("SELECT id, seq, ts, type, data_json FROM events WHERE session_id = ? AND seq <= ? ORDER BY seq")
    .all(sessionId, upTo) as Array<Record<string, unknown>>
  return rows.map((row) => ({
    sessionId,
    seq: Math.trunc(Number(row.seq) || 0),
    id: String(row.id ?? ""),
    ts: String(row.ts ?? ""),
    type: String(row.type ?? ""),
    dataJson: String(row.data_json ?? ""),
  }))
}

export function chunksOfEvents(events: readonly EventsArchivePlan["events"][number][]): ArchiveChunk[] {
  const chunks: ArchiveChunk[] = []
  for (const event of events) {
    const body = eventBody(event.type, parseJsonText(event.dataJson))
    if (body === undefined) continue
    eventChunks(body).forEach((text, index) => {
      chunks.push({ sessionId: event.sessionId, seq: event.seq, chunk: index, body: text })
    })
  }
  return chunks
}

function parseJsonText(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

export function countRange(db: DatabaseSync, table: string, upTo: number): number {
  try {
    const row = db.prepare(`SELECT count(*) AS n FROM ${table} WHERE seq <= ?`).get(upTo)
    return Math.trunc(Number(row?.n) || 0)
  } catch {
    return 0
  }
}

function emptyReport(agentHome: string, sessionId: string, dryRun: boolean): EventsArchiveReport {
  return {
    ok: true,
    dryRun,
    agentHome,
    sessionId,
    cut: { ...EMPTY_CUT },
    events: 0,
    chunks: 0,
    bytes: 0,
    fileBytes: 0,
    storeRows: 0,
    memoryRows: 0,
    ftRows: 0,
    archivePath: "",
    manifestPath: "",
    checksum: "",
    error: "",
  }
}

export function planEventsArchive(request: EventsArchiveRequest): { report: EventsArchiveReport; plan: EventsArchivePlan; chunks: ArchiveChunk[] } {
  const { agentHome } = request
  const dryRun = request.apply !== true
  const policy = resolveEventsArchivePolicy(request.policy ?? {})
  const store = request.store ?? openEventsStore(agentHome, dryRun)
  const memory = request.memory ?? openMemoryDbOwned(agentHome, dryRun)
  try {
    const sessionId = pickSession(store, request.sessionId)
    const report = emptyReport(agentHome, sessionId, dryRun)
    if (store === undefined || sessionId === "") {
      report.error = "no events store to archive"
      return { report, plan: { sessionId, cut: { ...EMPTY_CUT }, events: [] }, chunks: [] }
    }
    const cut = planArchiveCut(readPoints(store, sessionId), policy)
    const plan: EventsArchivePlan = { sessionId, cut, events: [] }
    if (cut.seqTo < 0) return { report, plan, chunks: [] }
    plan.events = readStoreEvents(store, sessionId, cut.seqTo)
    const chunks = chunksOfEvents(plan.events)
    report.cut = cut
    report.events = plan.events.length
    report.chunks = chunks.length
    const payload = buildArchivePayload(plan, chunks, new Date().toISOString()).payload
    report.bytes = payload.length
    report.fileBytes = dryRun ? gzipSync(payload, { level: 9 }).length : 0
    report.storeRows = plan.events.length
    report.memoryRows = sessionId === EVENTS_INDEXED_SESSION && memory !== undefined ? countRange(memory, "events", cut.seqTo) : 0
    report.ftRows = report.memoryRows === 0 || memory === undefined ? 0 : countRange(memory, "event_chunks", cut.seqTo)
    report.archivePath = join("events-archive", archiveFileName(cut.seqFrom, cut.seqTo))
    return { report, plan, chunks }
  } finally {
    if (request.store === undefined) store?.close()
    if (request.memory === undefined) memory?.close()
  }
}

function openMemoryDbOwned(agentHome: string, readOnly = false): DatabaseSync | undefined {
  const file = join(agentHome, "memory.db")
  if (!existsSync(file)) return undefined
  return readOnly ? new DatabaseSync(file, { readOnly: true }) : new DatabaseSync(file)
}

function pickSession(store: DatabaseSync | undefined, wanted: string | undefined): string {
  if (wanted !== undefined && wanted !== "") return wanted
  const sessions = store === undefined ? [] : readStoreSessions(store)
  const main = sessions.find((session) => session.sessionId === EVENTS_INDEXED_SESSION)
  return main?.sessionId ?? sessions[0]?.sessionId ?? ""
}

export function applyEventsArchive(request: EventsArchiveRequest): EventsArchiveReport {
  const open = request.store ?? openEventsStore(request.agentHome, false)
  const memory = request.memory ?? openMemoryDbOwned(request.agentHome)
  const planned = planEventsArchive({ ...request, store: open, memory, apply: true })
  const report = planned.report
  if (planned.plan.cut.seqTo < 0 || open === undefined) {
    if (request.store === undefined) open?.close()
    if (request.memory === undefined) memory?.close()
    return { ...report, ok: true, dryRun: false }
  }
  const policy = resolveEventsArchivePolicy(request.policy ?? {})
  try {
    const written = writeEventsArchive(request.agentHome, planned.plan, planned.chunks, policy)
    report.archivePath = written.manifest.archivePath
    report.manifestPath = written.manifest.manifestPath
    report.checksum = written.manifest.sha256
    report.bytes = written.manifest.bytes
    report.fileBytes = written.manifest.fileBytes
    report.storeRows = removeStoreRows(open, planned.plan.sessionId, planned.plan.cut.seqTo)
    const removed = removeIndexRows(memory, planned.plan.sessionId, planned.plan.cut.seqTo)
    report.memoryRows = removed.events
    report.ftRows = removed.chunks
    return { ...report, ok: true, dryRun: false }
  } catch (error) {
    return { ...report, ok: false, dryRun: false, error: error instanceof Error ? error.message : String(error) }
  } finally {
    if (request.store === undefined) open?.close()
    if (request.memory === undefined) memory?.close()
  }
}

function removeStoreRows(store: DatabaseSync, sessionId: string, upTo: number): number {
  const marks = storeArchiveMarks(store)
  const next = { ...marks, [sessionId]: Math.max(marks[sessionId] ?? -1, upTo) }
  store.exec("BEGIN IMMEDIATE")
  try {
    const row = store.prepare("DELETE FROM events WHERE session_id = ? AND seq <= ?").run(sessionId, upTo)
    writeStoreArchiveMarks(store, next)
    store.exec("COMMIT")
    return Math.trunc(Number(row.changes) || 0)
  } catch (error) {
    try {
      store.exec("ROLLBACK")
    } catch {

    }
    throw error
  }
}

export function removeIndexRows(
  memory: DatabaseSync | undefined,
  sessionId: string,
  upTo: number,
): { events: number; chunks: number } {
  if (memory === undefined || sessionId !== EVENTS_INDEXED_SESSION) return { events: 0, chunks: 0 }
  const chunks = memory.prepare("SELECT seq, chunk, body FROM event_chunks WHERE seq <= ?").all(upTo) as Array<
    Record<string, unknown>
  >
  memory.exec("BEGIN IMMEDIATE")
  try {
    const drop = memory.prepare("INSERT INTO events_fts(events_fts, rowid, body) VALUES ('delete', ?, ?)")
    for (const row of chunks) {
      const seq = Math.trunc(Number(row.seq) || 0)
      const chunk = Math.trunc(Number(row.chunk) || 0)
      drop.run(chunkRowid(seq, chunk), String(row.body ?? ""))
    }
    const chunked = memory.prepare("DELETE FROM event_chunks WHERE seq <= ?").run(upTo)
    const events = memory.prepare("DELETE FROM events WHERE seq <= ?").run(upTo)
    memory.exec("INSERT INTO events_fts(events_fts) VALUES('optimize')")
    writeMemoryArchiveWatermark(memory, upTo)
    memory.exec("COMMIT")
    return { events: Math.trunc(Number(events.changes) || 0), chunks: Math.trunc(Number(chunked.changes) || 0) }
  } catch (error) {
    try {
      memory.exec("ROLLBACK")
    } catch {

    }
    throw error
  }
}

export interface RestoreReport {
  ok: boolean
  archivePath: string
  events: number
  chunks: number
  storeRows: number
  memoryRows: number
  watermark: number
  error: string
}

export function restoreEvents(agentHome: string, archiveName: string): RestoreReport {
  const report: RestoreReport = {
    ok: false,
    archivePath: archiveName,
    events: 0,
    chunks: 0,
    storeRows: 0,
    memoryRows: 0,
    watermark: -1,
    error: "",
  }
  try {
    const content = readEventsArchive(agentHome, archiveName)
    report.events = content.events.length
    report.chunks = content.chunks.length
    report.watermark = content.manifest.seqFrom - 1
    const store = openEventsStore(agentHome, false)
    if (store !== undefined) {
      try {
        report.storeRows = restoreStoreRows(store, content.events, content.manifest)
      } finally {
        store.close()
      }
    }
    const memory = openMemoryDbOwned(agentHome)
    if (memory !== undefined) {
      try {
        report.memoryRows = restoreIndexRows(memory, content.events, content.chunks, report.watermark)
      } finally {
        memory.close()
      }
    }
    return { ...report, ok: true }
  } catch (error) {
    return { ...report, ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

function restoreStoreRows(store: DatabaseSync, events: readonly EventsArchivePlan["events"][number][], manifest: EventsArchiveManifest): number {
  store.exec("BEGIN IMMEDIATE")
  try {
    const insert = store.prepare(
      "INSERT OR REPLACE INTO events(session_id, seq, id, ts, type, data_json) VALUES (?, ?, ?, ?, ?, ?)",
    )
    for (const event of events) insert.run(event.sessionId, event.seq, event.id, event.ts, event.type, event.dataJson)
    const marks = storeArchiveMarks(store)
    const next = { ...marks }
    const floor = manifest.seqFrom - 1
    if (floor < 0) delete next[manifest.sessionId]
    else next[manifest.sessionId] = Math.min(next[manifest.sessionId] ?? floor, floor)
    writeStoreArchiveMarks(store, next)
    store.exec("COMMIT")
    return events.length
  } catch (error) {
    try {
      store.exec("ROLLBACK")
    } catch {

    }
    throw error
  }
}

function restoreIndexRows(
  memory: DatabaseSync,
  events: readonly EventsArchivePlan["events"][number][],
  chunks: readonly ArchiveChunk[],
  watermark: number,
): number {
  if (events.length === 0) return 0
  memory.exec("BEGIN IMMEDIATE")
  try {
    const insert = memory.prepare("INSERT OR REPLACE INTO events(seq, ts, type, data) VALUES (?, ?, ?, ?)")
    for (const event of events) insert.run(event.seq, event.ts, event.type, event.dataJson)
    const drop = memory.prepare("DELETE FROM event_chunks WHERE seq = ?")
    const insertChunk = memory.prepare("INSERT OR REPLACE INTO event_chunks(seq, chunk, body) VALUES (?, ?, ?)")
    const insertFts = memory.prepare("INSERT INTO events_fts(rowid, body) VALUES (?, ?)")
    const cleared = new Set<number>()
    const dropFts = memory.prepare("SELECT rowid, body FROM events_fts WHERE rowid >= ? AND rowid < ?")
    for (const chunk of chunks) {
      if (!cleared.has(chunk.seq)) {
        const rows = dropFts.all(chunkRowid(chunk.seq, 0), chunkRowid(chunk.seq + 1, 0)) as Array<Record<string, unknown>>
        const remove = memory.prepare("INSERT INTO events_fts(events_fts, rowid, body) VALUES ('delete', ?, ?)")
        for (const row of rows) remove.run(Math.trunc(Number(row.rowid) || 0), String(row.body ?? ""))
        drop.run(chunk.seq)
        cleared.add(chunk.seq)
      }
      insertChunk.run(chunk.seq, chunk.chunk, chunk.body)
      insertFts.run(chunkRowid(chunk.seq, chunk.chunk), chunk.body)
    }
    writeMemoryArchiveWatermark(memory, Math.max(-1, watermark))
    memory.exec("COMMIT")
    return events.length
  } catch (error) {
    try {
      memory.exec("ROLLBACK")
    } catch {

    }
    throw error
  }
}

export function searchWithArchives(
  index: MemoryIndex,
  query: string,
  opts: { limit?: number; beforeSeq?: number } = {},
): MemoryHit[] {
  const limit = Math.max(1, opts.limit ?? DEFAULT_SEARCH_LIMIT)
  const direct = index.search(query, opts)
  if (direct.length >= limit) return direct
  const agentHome = dirname(index.dbPath)
  const archived = searchArchivedEvents(agentHome, query, {
    limit: limit - direct.length,
    ...(opts.beforeSeq !== undefined ? { beforeSeq: opts.beforeSeq } : {}),
  })
  if (archived.length === 0) return direct
  const seen = new Set(direct.map((hit) => hit.seq))
  const merged = [...direct]
  for (const hit of archived) {
    if (seen.has(hit.seq)) continue
    seen.add(hit.seq)
    merged.push({ seq: hit.seq, ts: hit.ts, type: hit.type, body: hit.body, score: hit.score })
  }
  return merged
}

