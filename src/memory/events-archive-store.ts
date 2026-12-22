import { dirname, join } from "node:path"
import { gzipSync } from "node:zlib"
import {
  type EventsDb,
  beginImmediateTransaction,
  commitEventsTransaction,
  countIndexRowsUpTo,
  deleteEventChunkRows,
  deleteEventChunkRowsUpTo,
  deleteEventFtsRow,
  deleteIndexEventsUpTo,
  deleteStoreEventRowsUpTo,
  insertEventChunkRow,
  insertEventFtsRow,
  insertIndexEventRow,
  insertStoreEventRow,
  listEventChunkRowsUpTo,
  listEventFtsRowsBetween,
  openArchiveMemoryStore,
  openEventsStore,
  optimizeEventsFts,
  readArchiveMarks,
  readArchivedEventRows,
  readEventPointRows,
  readEventSessionRows,
  rollbackEventsTransaction,
  writeArchiveMarks,
} from "./store-events.ts"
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
  listEventsArchives,
  memoryArchiveWatermark,
  planArchiveCut,
  readEventsArchive,
  resolveEventsArchivePolicy,
  searchArchivedEvents,
  writeEventsArchive,
  writeMemoryArchiveWatermark,
} from "./events-archive.ts"
import {
  DEFAULT_SEARCH_LIMIT,
  chunkRowid,
  eventBody,
  eventChunks,
  snippet,
  type MemoryHit,
  type MemoryIndex,
  type SearchOptions,
} from "./index.ts"
import { eventMatchesTypes, eventTimeInRange, normaliseEventTypes } from "./events.ts"
import { errorMessage } from "../shared/strings.ts"

export { openEventsStore } from "./store-events.ts"

const EVENTS_INDEXED_SESSION = "main"

interface StoreSession {
  sessionId: string
  events: number
}

interface EventsArchiveReport {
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

interface EventsArchiveRequest {
  agentHome: string
  sessionId?: string
  policy?: Partial<EventsArchivePolicy>
  store?: EventsDb | undefined
  memory?: EventsDb | undefined
  apply?: boolean
}

function openMemoryDbOwned(agentHome: string, readOnly = false): EventsDb | undefined {
  return openArchiveMemoryStore(agentHome, readOnly)
}

function readStoreSessions(store: EventsDb): StoreSession[] {
  try {
    return readEventSessionRows(store).map((row) => ({
      sessionId: String(row.id ?? ""),
      events: Math.trunc(Number(row.n) || 0),
    }))
  } catch {
    return []
  }
}

function readPoints(store: EventsDb, sessionId: string): EventPoint[] {
  return readEventPointRows(store, sessionId).map((row) => ({
    seq: Math.trunc(Number(row.seq) || 0),
    ts: String(row.ts ?? ""),
  }))
}

function readStoreEvents(store: EventsDb, sessionId: string, upTo: number): EventsArchivePlan["events"] {
  return readArchivedEventRows(store, sessionId, upTo).map((row) => ({
    sessionId,
    seq: Math.trunc(Number(row.seq) || 0),
    id: String(row.id ?? ""),
    ts: String(row.ts ?? ""),
    type: String(row.type ?? ""),
    dataJson: String(row.data_json ?? ""),
  }))
}

function chunksOfEvents(events: readonly EventsArchivePlan["events"][number][]): ArchiveChunk[] {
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

function countRange(db: EventsDb, table: string, upTo: number): number {
  try {
    return countIndexRowsUpTo(db, table, upTo)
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

function pickSession(store: EventsDb | undefined, wanted: string | undefined): string {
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
    return { ...report, ok: false, dryRun: false, error: errorMessage(error) }
  } finally {
    if (request.store === undefined) open?.close()
    if (request.memory === undefined) memory?.close()
  }
}

function removeStoreRows(store: EventsDb, sessionId: string, upTo: number): number {
  const marks = readArchiveMarks(store)
  const next = { ...marks, [sessionId]: Math.max(marks[sessionId] ?? -1, upTo) }
  beginImmediateTransaction(store)
  try {
    const removed = deleteStoreEventRowsUpTo(store, sessionId, upTo)
    writeArchiveMarks(store, next)
    commitEventsTransaction(store)
    return removed
  } catch (error) {
    try {
      rollbackEventsTransaction(store)
    } catch {

    }
    throw error
  }
}

function removeIndexRows(
  memory: EventsDb | undefined,
  sessionId: string,
  upTo: number,
): { events: number; chunks: number } {
  if (memory === undefined || sessionId !== EVENTS_INDEXED_SESSION) return { events: 0, chunks: 0 }
  beginImmediateTransaction(memory)
  try {
    for (const row of listEventChunkRowsUpTo(memory, upTo)) {
      const seq = Math.trunc(Number(row.seq) || 0)
      const chunk = Math.trunc(Number(row.chunk) || 0)
      deleteEventFtsRow(memory, chunkRowid(seq, chunk), String(row.body ?? ""))
    }
    const chunked = deleteEventChunkRowsUpTo(memory, upTo)
    const events = deleteIndexEventsUpTo(memory, upTo)
    optimizeEventsFts(memory)
    writeMemoryArchiveWatermark(memory, upTo)
    commitEventsTransaction(memory)
    return { events, chunks: chunked }
  } catch (error) {
    try {
      rollbackEventsTransaction(memory)
    } catch {

    }
    throw error
  }
}

interface RestoreReport {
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
    return { ...report, ok: false, error: errorMessage(error) }
  }
}

function restoreStoreRows(store: EventsDb, events: readonly EventsArchivePlan["events"][number][], manifest: EventsArchiveManifest): number {
  beginImmediateTransaction(store)
  try {
    for (const event of events) insertStoreEventRow(store, event)
    const marks = readArchiveMarks(store)
    const next = { ...marks }
    const floor = manifest.seqFrom - 1
    if (floor < 0) delete next[manifest.sessionId]
    else next[manifest.sessionId] = Math.min(next[manifest.sessionId] ?? floor, floor)
    writeArchiveMarks(store, next)
    commitEventsTransaction(store)
    return events.length
  } catch (error) {
    try {
      rollbackEventsTransaction(store)
    } catch {

    }
    throw error
  }
}

function restoreIndexRows(
  memory: EventsDb,
  events: readonly EventsArchivePlan["events"][number][],
  chunks: readonly ArchiveChunk[],
  watermark: number,
): number {
  if (events.length === 0) return 0
  beginImmediateTransaction(memory)
  try {
    for (const event of events) insertIndexEventRow(memory, event)
    const cleared = new Set<number>()
    for (const chunk of chunks) {
      if (!cleared.has(chunk.seq)) {
        for (const row of listEventFtsRowsBetween(memory, chunkRowid(chunk.seq, 0), chunkRowid(chunk.seq + 1, 0))) {
          deleteEventFtsRow(memory, Math.trunc(Number(row.rowid) || 0), String(row.body ?? ""))
        }
        deleteEventChunkRows(memory, chunk.seq)
        cleared.add(chunk.seq)
      }
      insertEventChunkRow(memory, chunk.seq, chunk.chunk, chunk.body)
      insertEventFtsRow(memory, chunkRowid(chunk.seq, chunk.chunk), chunk.body)
    }
    writeMemoryArchiveWatermark(memory, Math.max(-1, watermark))
    commitEventsTransaction(memory)
    return events.length
  } catch (error) {
    try {
      rollbackEventsTransaction(memory)
    } catch {

    }
    throw error
  }
}

export function searchWithArchives(
  index: MemoryIndex,
  query: string,
  opts: SearchOptions = {},
): MemoryHit[] {
  if (hasAdvancedSearchOptions(opts)) return searchWithArchivesAdvanced(index, query, opts)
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

function finiteMs(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return Math.trunc(value)
  return undefined
}

function positiveInteger(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return Math.trunc(value)
  return undefined
}

function hasAdvancedSearchOptions(opts: SearchOptions): boolean {
  if (normaliseEventTypes(opts.types) !== undefined) return true
  if (finiteMs(opts.since) !== undefined || finiteMs(opts.until) !== undefined) return true
  if (positiveInteger(opts.offset) !== undefined) return true
  if (opts.sort === "recent") return true
  return positiveInteger(opts.snippetChars) !== undefined
}

function compareArchiveRecent(left: MemoryHit, right: MemoryHit): number {
  const leftAt = Date.parse(left.ts)
  const rightAt = Date.parse(right.ts)
  const leftValid = Number.isFinite(leftAt)
  const rightValid = Number.isFinite(rightAt)
  if (leftValid && rightValid && leftAt !== rightAt) return rightAt - leftAt
  if (leftValid !== rightValid) return leftValid ? -1 : 1
  return right.seq - left.seq
}

function searchWithArchivesAdvanced(index: MemoryIndex, query: string, opts: SearchOptions): MemoryHit[] {
  const rawLimit = opts.limit ?? DEFAULT_SEARCH_LIMIT
  const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.trunc(rawLimit)) : DEFAULT_SEARCH_LIMIT
  const offset = positiveInteger(opts.offset) ?? 0
  const target = limit + offset
  const sort = opts.sort === "recent" ? "recent" : "relevant"
  const direct = index.search(query, { ...opts, offset: 0, limit: target, sort })
  if (sort === "relevant" && direct.length >= target) return direct.slice(offset, offset + limit)
  const agentHome = dirname(index.dbPath)
  const archiveLimit = sort === "recent" ? target : Math.max(1, target - direct.length)
  const archived = searchArchivesFiltered(agentHome, query, { ...opts, offset: 0, limit: archiveLimit, sort }, archiveLimit)
  if (archived.length === 0) return direct.slice(offset, offset + limit)
  const seen = new Set(direct.map((hit) => hit.seq))
  const merged = [...direct]
  for (const hit of archived) {
    if (seen.has(hit.seq)) continue
    seen.add(hit.seq)
    merged.push({ seq: hit.seq, ts: hit.ts, type: hit.type, body: hit.body, score: hit.score })
  }
  if (sort === "recent") merged.sort(compareArchiveRecent)
  return merged.slice(offset, offset + limit)
}

function searchArchivesFiltered(
  agentHome: string,
  query: string,
  opts: SearchOptions,
  limit: number,
): MemoryHit[] {
  const needle = query.trim().toLowerCase()
  if (needle === "") return []
  const terms = needle.split(/\s+/).filter((term) => term !== "")
  const types = normaliseEventTypes(opts.types)
  const since = finiteMs(opts.since)
  const until = finiteMs(opts.until)
  const sort = opts.sort === "recent" ? "recent" : "relevant"
  const snippetLimit = positiveInteger(opts.snippetChars) ?? 400
  const beforeSeq =
    typeof opts.beforeSeq === "number" && Number.isFinite(opts.beforeSeq) && opts.beforeSeq >= 0
      ? Math.trunc(opts.beforeSeq)
      : undefined
  const target = Math.max(1, Math.trunc(limit))
  const collectAll = sort === "recent"
  const hits: MemoryHit[] = []
  for (const manifest of listEventsArchives(agentHome)) {
    const name = manifest.archivePath.split("/").pop() ?? ""
    let content: ReturnType<typeof readEventsArchive>
    try {
      content = readEventsArchive(agentHome, name)
    } catch {
      continue
    }
    const events = new Map<number, { ts: string; type: string; dataJson: string }>()
    for (const event of content.events) {
      events.set(event.seq, { ts: event.ts, type: event.type, dataJson: event.dataJson })
    }
    const seen = new Set<number>()
    for (let index = content.chunks.length - 1; index >= 0; index -= 1) {
      const chunk = content.chunks[index]
      if (chunk === undefined) continue
      if (!collectAll && hits.length >= target) break
      if (beforeSeq !== undefined && chunk.seq >= beforeSeq) continue
      if (seen.has(chunk.seq)) continue
      const event = events.get(chunk.seq)
      const type = event?.type ?? ""
      const ts = event?.ts ?? ""
      const data = parseJsonText(event?.dataJson ?? "")
      if (!eventMatchesTypes(type, data, types)) continue
      if (!eventTimeInRange(ts, since, until)) continue
      const lowered = chunk.body.toLowerCase()
      if (!lowered.includes(needle) && !(terms.length > 1 && terms.every((term) => lowered.includes(term)))) continue
      seen.add(chunk.seq)
      hits.push({
        seq: chunk.seq,
        ts,
        type,
        body: snippet(chunk.body, query, { limit: snippetLimit }),
        score: 1_000_000,
      })
    }
    if (!collectAll && hits.length >= target) break
  }
  const ordered = sort === "recent" ? [...hits].sort(compareArchiveRecent) : hits
  return ordered.slice(0, target)
}

