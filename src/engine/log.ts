import { randomBytes } from "node:crypto"
import {
  appendFileSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  statSync,
  truncateSync,
  writeFileSync,
} from "node:fs"
import type { Stats } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { resolveDataDir } from "../shared/data-dirs.ts"
import type {
  EventEnvelope,
  EventOf,
  PromptTailNote,
  SessionEvent,
  SessionEventType,
  SessionMeta,
  ToolCall,
} from "./types.ts"
import type { FocusNoticeData } from "../kernel/events/notice.ts"
import { zeroPromptTailNote } from "./types.ts"
import { lazySessionEvent, metaBytes } from "./event-rows.ts"
import { EVENT_VERSION, eventVersionOf, versionedEvent } from "./event-version.ts"
import {
  configureRebuildSource,
  eventsFileOf,
  eventBodies,
  listSessionIndexRows,
  readContextEventRows,
  readEventWindow,
  readLastEventOfType,
  readPrefixCheck,
  readSessionIndexRow,
  readSessionSummaryRows,
  readStateValue,
  readStoreEventMetaRows,
  rebuildEpochOf,
  sessionDirNames,
  storeDataVersion,
  storeEpochOf,
  syncStoreEvent,
  writeStateValue,
  type RebuildSource,
  type StorePaths,
} from "./log-store.ts"
import type { EventMetaRow } from "./event-rows.ts"
import { NEWLINE, maxTableSeqOf, parseRegion, recordLine } from "../kernel/events/rows.ts"
import type { RegionParse } from "../kernel/events/rows.ts"
import { isSessionEventShape } from "../kernel/events/schema.ts"
import { resumePointOf } from "../kernel/events/repair.ts"
import { timed } from "../shared/slow-op.ts"
export { EVENT_VERSION, EventVersionError, eventVersionOf } from "./event-version.ts"
export { closeStore, openStore, storeFile, storeIdentity } from "./log-store.ts"
const ALPHABET = "0123456789abcdefghijklmnopqrstuvwxyz"
export function newId(size = 12): string {
  const limit = 256 - (256 % ALPHABET.length)
  let out = ""
  while (out.length < size) {
    const bytes = randomBytes(size * 2)
    for (const b of bytes) {
      if (b >= limit) continue
      out += ALPHABET[b % ALPHABET.length]
      if (out.length >= size) break
    }
  }
  return out
}
function newSessionId(now: Date = new Date()): string {
  const ts = [
    now.getUTCFullYear(),
    pad(now.getUTCMonth() + 1),
    pad(now.getUTCDate()),
  ].join("")
  const hms = [pad(now.getUTCHours()), pad(now.getUTCMinutes()), pad(now.getUTCSeconds())].join("")
  return `${ts}T${hms}Z-${newId(8)}`
}
function pad(n: number): string {
  return n < 10 ? `0${n}` : String(n)
}
export interface DurablePaths {
  home: string
  sessions: string
  sessionDir: (sessionId: string) => string
  eventsFile: (sessionId: string) => string
  metaFile: (sessionId: string) => string
}
export function resolvePaths(home?: string): DurablePaths {
  const root = home ?? nonEmptyHome(process.env.PI_DURABLE_HOME) ?? resolveDataDir({ env: process.env }).root
  const sessions = join(root, "sessions")
  return {
    home: root,
    sessions,
    sessionDir: (sessionId) => join(sessions, sessionId),
    eventsFile: (sessionId) => join(sessions, sessionId, "events.jsonl"),
    metaFile: (sessionId) => join(sessions, sessionId, "meta.json"),
  }
}
export function defaultHome(): string {
  return resolvePaths().home
}
export interface ReadResult<T> {
  records: T[]
  repaired: boolean
  skipped: number
  bytes: number
}
export function appendRecord(file: string, record: unknown): void {
  mkdirSync(dirname(file), { recursive: true })
  const line = recordLine(record)
  appendFileSync(file, endsWithNewline(file) ? line : `\n${line}`, { flag: "a" })
  fsyncFile(file)
}
function nonEmptyHome(value: string | undefined): string | undefined {
  const trimmed = value?.trim()
  return trimmed === undefined || trimmed === "" ? undefined : trimmed
}

function endsWithNewline(file: string): boolean {
  let size: number
  try {
    size = statSync(file).size
  } catch {
    return true
  }
  if (size === 0) return true
  try {
    const fd = openSync(file, "r")
    try {
      const byte = Buffer.allocUnsafe(1)
      return readSync(fd, byte, 0, 1, size - 1) === 1 && byte[0] === NEWLINE
    } finally {
      closeSync(fd)
    }
  } catch {
    return true
  }
}
function fsyncFile(file: string): void {
  if (!existsSync(file)) return
  try {
    const fd = openSync(file, "r")
    try {
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
  } catch {

  }
}
interface LogCacheEntry {
  offset: number
  lineCount: number
  records: unknown[]
  skipped: number
  mtimeMs: number
  size: number
  ino: number
}
interface LogRead<T> extends ReadResult<T> {
  lineCount: number
  hasTornTail: boolean
}
const LOG_CACHE_FILES = 4
const LOG_CACHE_BYTES = 32 * 1024 * 1024
const logCache = new Map<string, LogCacheEntry>()
let logCacheBytes = 0
export function readRecordsWithStats<T = unknown>(file: string): ReadResult<T> {
  const read = readLog<T>(file)
  return {
    records: read.records.slice(),
    repaired: read.repaired,
    skipped: read.skipped,
    bytes: read.bytes,
  }
}
export function readRecords<T = unknown>(file: string): T[] {
  return readRecordsWithStats<T>(file).records
}
function emptyLog<T>(): LogRead<T> {
  return { records: [], repaired: false, skipped: 0, bytes: 0, lineCount: 0, hasTornTail: false }
}
function forgetLog(key: string): void {
  const entry = logCache.get(key)
  if (entry === undefined) return
  logCache.delete(key)
  logCacheBytes -= entry.size
}
function rememberLog(key: string, entry: LogCacheEntry): void {
  forgetLog(key)
  logCache.set(key, entry)
  logCacheBytes += entry.size
  while (logCache.size > LOG_CACHE_FILES || (logCacheBytes > LOG_CACHE_BYTES && logCache.size > 1)) {
    const oldest = logCache.keys().next()
    if (oldest.done === true) break
    forgetLog(oldest.value)
  }
}
function readRange(file: string, start: number, length: number): Buffer {
  const buffer = Buffer.allocUnsafe(length)
  const fd = openSync(file, "r")
  try {
    let filled = 0
    while (filled < length) {
      const read = readSync(fd, buffer, filled, length - filled, start + filled)
      if (read <= 0) break
      filled += read
    }
    return filled === length ? buffer : buffer.subarray(0, filled)
  } finally {
    closeSync(fd)
  }
}
function truncateTo(file: string, bytes: number): void {
  try {
    truncateSync(file, bytes)
    fsyncFile(file)
  } catch {

  }
}
function statOr(file: string, fallbackSize: number): { size: number; mtimeMs: number; ino: number } {
  try {
    const stats = statSync(file)
    return { size: stats.size, mtimeMs: stats.mtimeMs, ino: stats.ino }
  } catch {
    return { size: fallbackSize, mtimeMs: 0, ino: -1 }
  }
}
function assembleLog<T>(
  file: string,
  key: string,
  parsed: RegionParse,
  records: unknown[],
  skipped: number,
  offset: number,
  bytes: number,
  repaired: boolean,
): LogRead<T> {
  const lineCount = records.length + skipped
  const all = parsed.hasTail ? records.concat(parsed.tailRecord) : records
  const stats = statOr(file, bytes)
  rememberLog(key, {
    offset,
    lineCount,
    records,
    skipped,
    mtimeMs: stats.mtimeMs,
    size: stats.size,
    ino: stats.ino,
  })
  return { records: all as T[], repaired, skipped, bytes, lineCount: all.length + skipped, hasTornTail: parsed.hasTornTail }
}
function loadLog<T = unknown>(file: string, key: string): LogRead<T> {
  const buffer = readFileSync(file)
  const parsed = parseRegion(buffer)
  const repaired = parsed.keepBytes >= 0
  if (repaired) truncateTo(file, parsed.keepBytes)
  const offset = repaired ? parsed.keepBytes : parsed.bodyBytes
  return assembleLog<T>(file, key, parsed, parsed.records, parsed.skipped, offset, buffer.length, repaired)
}
function extendLog<T = unknown>(file: string, key: string, cached: LogCacheEntry, size: number): LogRead<T> {
  const chunk = readRange(file, cached.offset, size - cached.offset)
  const parsed = parseRegion(chunk)
  const repaired = parsed.keepBytes >= 0
  if (repaired) truncateTo(file, cached.offset + parsed.keepBytes)
  const offset = cached.offset + (repaired ? parsed.keepBytes : parsed.bodyBytes)
  const records = cached.records.concat(parsed.records)
  return assembleLog<T>(file, key, parsed, records, cached.skipped + parsed.skipped, offset, size, repaired)
}
function readLog<T = unknown>(file: string): LogRead<T> {
  const key = resolve(file)
  const cached = logCache.get(key)
  let stats: Stats
  try {
    stats = statSync(file)
  } catch (error) {
    forgetLog(key)
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return emptyLog<T>()
    throw error
  }
  if (cached !== undefined && cached.ino === stats.ino) {
    if (stats.size === cached.offset && stats.mtimeMs === cached.mtimeMs) {
      return {
        records: cached.records as T[],
        repaired: false,
        skipped: cached.skipped,
        bytes: stats.size,
        lineCount: cached.lineCount,
        hasTornTail: false,
      }
    }
    if (stats.size > cached.offset) return extendLog<T>(file, key, cached, stats.size)
  }
  return loadLog<T>(file, key)
}
export type EventDraft<T extends SessionEventType = SessionEventType> = {
  [K in T]: Omit<EventOf<K>, keyof EventEnvelope> & { id?: string }
}[T]
export function draft<T extends SessionEventType>(type: T, data: EventOf<T>["data"]): EventDraft<T> {

  return {
    id: newId(),
    ts: new Date().toISOString(),
    v: EVENT_VERSION,
    type,
    data,
  } as unknown as EventDraft<T>
}
function makeSessionCreated(input: { cwd: string; model: string }): EventDraft<"session_created"> {
  return draft("session_created", input)
}
export function makeUserMessage(text: string, promptTail: PromptTailNote = zeroPromptTailNote(), kind?: string): EventDraft<"user_message"> {
  const data = { text, promptTail: { ...promptTail, ids: [...promptTail.ids] }, ...(kind === undefined ? {} : { kind }) }
  return draft("user_message", data)
}
export function makeAssistantMessage(input: { text: string; toolCalls?: ToolCall[]; thinking?: string }): EventDraft<"assistant_message"> {
  return draft("assistant_message", input)
}
export function makeToolCall(input: { callId: string; name: string; args: unknown }): EventDraft<"tool_call"> {
  return draft("tool_call", input)
}
export function makeToolResult(input: {
  callId: string; name: string; ok: boolean; output: string; durationMs?: number; startedAt?: string; endedAt?: string
}): EventDraft<"tool_result"> {
  const data = {
    callId: input.callId, name: input.name, ok: input.ok, output: input.output,
    ...(typeof input.durationMs === "number" && Number.isFinite(input.durationMs) && input.durationMs >= 0 ? { durationMs: Math.round(input.durationMs) } : {}),
    ...(typeof input.startedAt === "string" && input.startedAt !== "" ? { startedAt: input.startedAt } : {}),
    ...(typeof input.endedAt === "string" && input.endedAt !== "" ? { endedAt: input.endedAt } : {}),
  }
  return draft("tool_result", data)
}
function makeMemoryWrite(input: { memoryId: string; kind: string; text: string }): EventDraft<"memory_write"> {
  return draft("memory_write", input)
}
export function makeCompaction(input: { summary: string; firstKeptSeq: number }): EventDraft<"compaction"> {
  return draft("compaction", input)
}
export function makeError(input: { message: string; fatal: boolean }): EventDraft<"error"> {
  return draft("error", input)
}
export function makeFocusNotice(input: FocusNoticeData): EventDraft<"focus_notice"> {
  return draft("focus_notice", { ...input, ...(input.evidence === undefined ? {} : { evidence: [...input.evidence] }) })
}

export function isSessionEvent(value: unknown): value is SessionEvent {
  return isSessionEventShape(value)
}

function makeAssistantPending(input: { model: string; step: number }): EventDraft<"assistant_pending"> {
  return draft("assistant_pending", input)
}

function sourceSignature(file: string): string {
  try {
    const info = statSync(file)
    return `${info.size}:${info.mtimeMs}:${info.ino}`
  } catch {
    return "absent"
  }
}

type EventsCacheLabel = "hit" | "miss" | "grow" | "n/a"

const EVENTS_INCREMENTAL_ENV = "CTRL_EVENTS_INCREMENTAL"

const EVENTS_REPAIR_MIN_MS = 1000

let eventsIncremental = process.env[EVENTS_INCREMENTAL_ENV] !== "0"

export function eventsIncrementalEnabled(): boolean {
  return eventsIncremental
}

export function __setEventsIncrementalForTests(value: boolean): void {
  eventsIncremental = value
}

interface SessionEventsRead {
  events: SessionEvent[]
  maxTableSeq: number | undefined
}

export interface SessionEventWindow {
  events: SessionEvent[]
  total: number
  read: EventsReadKind
}

interface SessionEventsReadNamed {
  events: SessionEvent[]
  read: EventsReadKind
}

export type EventsReadKind = "hit" | "full" | "incr" | "window"

export interface EventsReadBucket {
  reads: number
  rows: number
  ms: number
  sqlMs: number
}

export interface EventsReadStats {
  uptimeMs: number
  incremental: boolean
  hit: EventsReadBucket
  full: EventsReadBucket
  incr: EventsReadBucket
  window: EventsReadBucket
}

const READ_KINDS: EventsReadKind[] = ["hit", "full", "incr", "window"]

function emptyBucket(): EventsReadBucket {
  return { reads: 0, rows: 0, ms: 0, sqlMs: 0 }
}

const readStats: Record<EventsReadKind, EventsReadBucket> = {
  hit: emptyBucket(),
  full: emptyBucket(),
  incr: emptyBucket(),
  window: emptyBucket(),
}

const readStatsStartedAt = Date.now()

function countRead(kind: EventsReadKind, rows: number, ms: number, sqlMs: number): void {
  const bucket = readStats[kind]
  bucket.reads += 1
  bucket.rows += rows
  bucket.ms += ms
  bucket.sqlMs += sqlMs
}

export function eventsReadStats(): EventsReadStats {
  const snapshot = {} as EventsReadStats
  snapshot.uptimeMs = Date.now() - readStatsStartedAt
  snapshot.incremental = eventsIncremental
  for (const kind of READ_KINDS) {
    const bucket = readStats[kind]
    snapshot[kind] = { reads: bucket.reads, rows: bucket.rows, ms: round2(bucket.ms), sqlMs: round2(bucket.sqlMs) }
  }
  return snapshot
}

export function __resetEventsReadStatsForTests(): void {
  for (const kind of READ_KINDS) {
    const bucket = readStats[kind]
    bucket.reads = 0
    bucket.rows = 0
    bucket.ms = 0
    bucket.sqlMs = 0
  }
}

function round2(value: number): number {
  return Math.round(value * 100) / 100
}

export function readSessionEvents(
  paths: DurablePaths,
  sessionId: string,
  cache: EventsCacheLabel = "n/a",
  afterSeq?: number,
): SessionEventsRead | undefined {
  const readStarted = performance.now()
  try {
    let rows: EventMetaRow[] = []
    let sqlMs = 0
    let missing = false
    const op = afterSeq === undefined ? "events.read" : "events.read.incr"
    const parsed = timed(
      op,
      () => {
        const started = performance.now()
        const read = readStoreEventMetaRows(paths, sessionId, afterSeq)
        sqlMs = performance.now() - started
        missing = read === undefined
        rows = read ?? []
        return rows
      },
      () => ({
        afterSeq: afterSeq === undefined ? "none" : afterSeq,
        rows: rows.length,
        bytes: metaBytes(rows),
        sqlMs: Math.round(sqlMs * 10) / 10,
        cache,
      }),
    )
    if (missing) return undefined
    const bodies = eventBodies(paths, sessionId)
    countRead(afterSeq === undefined ? "full" : "incr", parsed.length, performance.now() - readStarted, sqlMs)
    return {
      events: parsed.map((row, slot) => lazySessionEvent(row, slot, bodies)),
      maxTableSeq: maxTableSeqOf(rows, afterSeq),
    }
  } catch {
    return undefined
  }
}

interface CompactionPointer {
  seq: number
  firstKeptSeq: number
  summary: string
  ts: string
}

const COMPACTION_POINTER_KEY = "compaction_boundary"

export function readCompactionPointer(paths: DurablePaths): CompactionPointer | undefined {
  const value = readStateValue(paths, COMPACTION_POINTER_KEY)
  if (value === undefined) return undefined
  return parseCompactionPointer(value)
}

function parseCompactionPointer(value: unknown): CompactionPointer | undefined {
  try {
    const parsed: unknown = JSON.parse(String(value))
    if (parsed === null || typeof parsed !== "object") return undefined
    const record = parsed as Record<string, unknown>
    const seq = Number(record.seq)
    const firstKeptSeq = Number(record.firstKeptSeq)
    if (!Number.isFinite(seq) || !Number.isFinite(firstKeptSeq)) return undefined
    return {
      seq: Math.trunc(seq),
      firstKeptSeq: Math.max(0, Math.trunc(firstKeptSeq)),
      summary: typeof record.summary === "string" ? record.summary : "",
      ts: typeof record.ts === "string" ? record.ts : "",
    }
  } catch {
    return undefined
  }
}

function readTrailingCompactionPointer(paths: DurablePaths, sessionId: string): CompactionPointer | undefined {
  const row = readLastEventOfType(paths, sessionId, "compaction")
  if (row === undefined) return undefined
  try {
    const data: unknown = JSON.parse(String(row.data_json))
    if (data === null || typeof data !== "object") return undefined
    const first = Number((data as Record<string, unknown>).firstKeptSeq)
    const seq = Number(row.seq)
    if (!Number.isFinite(first) || !Number.isFinite(seq)) return undefined
    const summary = (data as Record<string, unknown>).summary
    return {
      seq: Math.trunc(seq),
      firstKeptSeq: Math.max(0, Math.min(Math.trunc(first), Math.trunc(seq) + 1)),
      summary: typeof summary === "string" ? summary : "",
      ts: typeof row.ts === "string" ? row.ts : "",
    }
  } catch {
    return undefined
  }
}

function ensureCompactionPointer(paths: DurablePaths, sessionId: string): CompactionPointer | undefined {
  const stored = readCompactionPointer(paths)
  if (stored !== undefined) return stored
  const derived = readTrailingCompactionPointer(paths, sessionId)
  if (derived === undefined) return undefined
  writeCompactionPointer(paths, derived)
  return derived
}

function writeCompactionPointer(paths: DurablePaths, pointer: CompactionPointer): boolean {
  return writeStateValue(paths, COMPACTION_POINTER_KEY, JSON.stringify(pointer))
}

function readSessionEventsSince(
  paths: DurablePaths,
  sessionId: string,
  fromSeq: number,
  cache: EventsCacheLabel = "n/a",
): SessionEventsRead | undefined {
  const readStarted = performance.now()
  try {
    let rows: Record<string, unknown>[] = []
    let sqlMs = 0
    let missing = false
    const parsed = timed(
      "events.read.context",
      () => {
        const started = performance.now()
        const read = readContextEventRows(paths, sessionId, Math.max(0, fromSeq))
        sqlMs = performance.now() - started
        missing = read === undefined
        rows = read ?? []
        return rows
      },
      () => ({
        from: fromSeq,
        rows: rows.length,
        bytes: dataBytes(rows),
        sqlMs: Math.round(sqlMs * 10) / 10,
        cache,
      }),
    )
    if (missing) return undefined
    countRead("window", parsed.length, performance.now() - readStarted, sqlMs)
    return {
      events: parsed.map((row, index) => toSessionEvent(row, Math.max(0, fromSeq) + index)),
      maxTableSeq: maxTableSeqOf(rows, Math.max(0, fromSeq) - 1),
    }
  } catch {
    return undefined
  }
}

export function readSessionEventsWindow(
  paths: DurablePaths,
  sessionId: string,
  from: number,
  limit: number,
): SessionEventWindow | undefined {
  const readStarted = performance.now()
  try {
    let rows: Record<string, unknown>[] = []
    let total = 0
    let sqlMs = 0
    let missing = false
    const parsed = timed(
      "events.read.incr",
      () => {
        const started = performance.now()
        const read = readEventWindow(paths, sessionId, from, limit)
        sqlMs = performance.now() - started
        missing = read === undefined
        rows = read?.rows ?? []
        total = read?.total ?? 0
        return rows
      },
      () => ({
        cache: "window",
        afterSeq: from,
        rows: rows.length,
        bytes: dataBytes(rows),
        sqlMs: Math.round(sqlMs * 10) / 10,
      }),
    )
    if (missing) return undefined
    countRead("window", parsed.length, performance.now() - readStarted, sqlMs)
    return {
      events: parsed.map((row, index) => toSessionEvent(row, from + index)),
      total: Number.isFinite(total) ? total : parsed.length,
      read: "window",
    }
  } catch {
    return undefined
  }
}

function toSessionEvent(row: Record<string, unknown>, seq: number): SessionEvent {
  const stored = Number(row.seq)
  const at = Number.isFinite(stored) && stored >= 0 ? Math.trunc(stored) : seq
  return { id: String(row.id), seq: at, ts: String(row.ts), v: eventVersionOf(row), type: String(row.type), data: JSON.parse(String(row.data_json)) } as SessionEvent
}

function dataBytes(rows: Record<string, unknown>[]): number {
  let total = 0
  for (const row of rows) total += Buffer.byteLength(String(row.data_json))
  return total
}

function fallbackModel(): string {
  return process.env.PI_DURABLE_MODEL ?? "workbuddy/hy4-preview-ioa"
}

function parseJsonRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "string") return undefined
  try {
    const parsed: unknown = JSON.parse(value)
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined
  } catch {
    return undefined
  }
}

function readSessionSummary(paths: DurablePaths, sessionId: string): SessionMeta | undefined {
  return timed("session.meta", () => readSessionSummaryOnce(paths, sessionId))
}

function readSessionSummaryOnce(paths: DurablePaths, sessionId: string): SessionMeta | undefined {
  const rows = readSessionSummaryRows(paths, sessionId)
  if (rows === undefined) return undefined
  const eventCount = rows.count
  if (!Number.isFinite(eventCount) || eventCount <= 0) return undefined
  const first = rows.first
  const created = rows.created
  const last = rows.last
  const data = parseJsonRecord(created?.data_json)
  const firstTs = typeof first?.ts === "string" ? first.ts : new Date(0).toISOString()
  const lastTs = typeof last?.ts === "string" ? last.ts : firstTs
  const lastSeq = typeof last?.seq === "number" && Number.isFinite(last.seq) ? Math.trunc(last.seq) : eventCount - 1
  return {
    sessionId,
    createdAt: typeof created?.ts === "string" ? created.ts : firstTs,
    updatedAt: lastTs,
    cwd: typeof data?.cwd === "string" ? data.cwd : process.cwd(),
    model: typeof data?.model === "string" ? data.model : fallbackModel(),
    eventCount,
    lastSeq,
  }
}

function syncEvent(paths: DurablePaths, sessionId: string, event: SessionEvent): void {
  timed("session.append", () => syncStoreEvent(paths, sessionId, event))
}

function readSource(paths: StorePaths): RebuildSource {
  const sessions: { sessionId: string; events: SessionEvent[] }[] = []
  let eventCount = 0
  for (const sessionId of sessionDirNames(paths)) {
    const raw = readRecordsWithStats<unknown>(eventsFileOf(paths, sessionId)).records
    const events = raw.filter(isSessionEvent).map(versionedEvent)
    if (events.length === 0) continue
    sessions.push({ sessionId, events })
    eventCount += events.length
  }
  return { sessions, events: eventCount }
}

configureRebuildSource(readSource)

const META_WRITE_INTERVAL_MS = 1_000

export interface SessionOptions {
  cwd?: string
  model?: string
  home?: string
}

export interface CreateSessionOptions extends SessionOptions {
  sessionId?: string
}

interface EventsCache {
  events: readonly SessionEvent[]
  store: number
  rebuild: number
  source: string
  dataVersion: number | undefined
  maxTableSeq: number | undefined
}

interface ContextCache {
  events: readonly SessionEvent[]
  from: number
  store: number
  rebuild: number
  maxTableSeq: number | undefined
}

interface SessionContextRead {
  events: SessionEvent[]
  boundary: number
  read: EventsReadKind
}

export class Session {
  readonly sessionId: string
  readonly eventsFile: string
  readonly dir: string
  private readonly metaFile: string
  private readonly paths: ReturnType<typeof resolvePaths>
  private eventsCache: EventsCache | undefined
  private contextCache: ContextCache | undefined
  private pagedCold = false
  private repairedAt = 0
  private metaState: SessionMeta | undefined
  private metaStamp: { store: number; rebuild: number; source: string; dataVersion: number | undefined } | undefined
  private metaDirty = false
  private metaFlushedAt = 0
  private metaFlushTimer: ReturnType<typeof setTimeout> | undefined
  private closed = false
  private metaDirReady = false
  private lastMetaText = ""

  constructor(sessionId: string, home?: string) {
    this.sessionId = sessionId
    const paths = resolvePaths(home)
    this.paths = paths
    this.eventsFile = paths.eventsFile(sessionId)
    this.metaFile = paths.metaFile(sessionId)
    this.dir = paths.sessionDir(sessionId)
  }

  append(event: EventDraft): SessionEvent {
    return timed("turn.append", () => this.appendOnce(event), () => ({ type: event.type }))
  }

  private appendOnce(event: EventDraft): SessionEvent {
    const read = readLog<Record<string, unknown>>(this.eventsFile)
    let maxSeq = -1
    for (const raw of read.records) {
      const candidate = Number(raw?.seq)
      if (Number.isFinite(candidate) && candidate > maxSeq) maxSeq = Math.trunc(candidate)
    }
    const seq = Math.max(read.lineCount + (read.hasTornTail ? 1 : 0), maxSeq + 1)
    const record = { ...event, seq, v: EVENT_VERSION } as SessionEvent
    appendRecord(this.eventsFile, record)
    syncEvent(this.paths, this.sessionId, record)

    const keep = this.eventsCache
    const watermark = keep?.maxTableSeq
    this.eventsCache = keep !== undefined && watermark !== undefined && record.seq > watermark ? keep : undefined
    this.touchMeta(record)
    return record
  }

  appendUserMessage(text: string, promptTail?: PromptTailNote): SessionEvent {
    return this.append(makeUserMessage(text, promptTail))
  }

  appendAssistantMessage(input: { text: string; toolCalls?: ToolCall[]; thinking?: string }): SessionEvent {
    return this.append(makeAssistantMessage(input))
  }

  appendAssistantPending(input: { model: string; step: number }): SessionEvent {
    return this.append(makeAssistantPending(input))
  }

  appendToolCall(input: { callId: string; name: string; args: unknown }): SessionEvent {
    return this.append(makeToolCall(input))
  }

  appendToolResult(input: Parameters<typeof makeToolResult>[0]): SessionEvent {
    return this.append(makeToolResult(input))
  }

  appendMemoryWrite(input: { memoryId: string; kind: string; text: string }): SessionEvent {
    return this.append(makeMemoryWrite(input))
  }

  appendCompaction(input: { summary: string; firstKeptSeq: number }): SessionEvent {
    const event = this.append(makeCompaction(input))
    writeCompactionPointer(this.paths, {
      seq: event.seq,
      firstKeptSeq: Math.max(0, Math.trunc(input.firstKeptSeq)),
      summary: input.summary,
      ts: event.ts,
    })
    this.contextCache = undefined
    return event
  }

  appendError(input: { message: string; fatal: boolean }): SessionEvent {
    return this.append(makeError(input))
  }

  appendFocusNotice(input: FocusNoticeData): SessionEvent {
    return this.append(makeFocusNotice(input))
  }

  lastSeq(): number {
    const row = this.sessionRow()
    if (row === undefined) return this.events().length
    const value = Number(row.last_seq)
    return Number.isFinite(value) ? Math.trunc(value) : this.events().length
  }

  eventCount(): number {
    const row = this.sessionRow()
    if (row === undefined) return this.events().length
    const value = Number(row.event_count)
    return Number.isFinite(value) ? Math.trunc(value) : this.events().length
  }

  lastEventTs(): string | undefined {
    const row = this.sessionRow()
    return typeof row?.updated_at === "string" && row.updated_at !== "" ? row.updated_at : undefined
  }

  private sessionRow(): Record<string, unknown> | undefined {
    return readSessionIndexRow(this.paths, this.sessionId)
  }

  events(): SessionEvent[] {
    return this.eventsRead().events
  }

  eventsRead(): SessionEventsReadNamed {
    const cached = this.liveEventsCache()
    if (cached !== undefined) return { events: cached.slice(), read: "hit" }
    const grown = this.growEventsCache()
    if (grown !== undefined) return { events: grown.slice(), read: "incr" }
    return { events: this.refillEventsCache().slice(), read: "full" }
  }

  contextEvents(): SessionContextRead {
    const pointer = ensureCompactionPointer(this.paths, this.sessionId)
    const from = pointer === undefined ? 0 : Math.min(pointer.firstKeptSeq, pointer.seq)
    if (from <= 0) {
      const full = this.eventsRead()
      return { events: full.events, boundary: 0, read: full.read }
    }
    const boundary = pointer === undefined ? 0 : pointer.firstKeptSeq
    const cache = this.contextCache
    if (
      cache !== undefined &&
      cache.from === from &&
      cache.store === storeEpochOf() &&
      cache.rebuild === rebuildEpochOf() &&
      cache.maxTableSeq !== undefined
    ) {
      const grown = readSessionEventsSince(this.paths, this.sessionId, cache.maxTableSeq + 1, "grow")
      if (grown !== undefined) {
        const fresh = grown.events.filter(isSessionEvent)
        if (fresh.length === 0) {
          this.contextCache = { ...cache, store: storeEpochOf(), rebuild: rebuildEpochOf() }
          return { events: cache.events.slice(), boundary, read: "hit" }
        }
        const events = Object.freeze([...cache.events, ...fresh])
        this.contextCache = {
          events,
          from,
          store: storeEpochOf(),
          rebuild: rebuildEpochOf(),
          maxTableSeq: grown.maxTableSeq ?? cache.maxTableSeq,
        }
        return { events: events.slice(), boundary, read: "incr" }
      }
    }
    const read = readSessionEventsSince(this.paths, this.sessionId, from, "miss")
    if (read !== undefined) {
      const events = Object.freeze(read.events.filter(isSessionEvent))
      this.contextCache = { events, from, store: storeEpochOf(), rebuild: rebuildEpochOf(), maxTableSeq: read.maxTableSeq }
      return { events: events.slice(), boundary, read: "window" }
    }
    const full = this.eventsRead()
    return { events: full.events, boundary, read: full.read }
  }

  eventsPage(from: number, limit: number): SessionEventWindow | undefined {
    if (!eventsIncremental) return undefined
    if (!Number.isInteger(from) || from < 0) return undefined
    if (!Number.isInteger(limit) || limit <= 0) return undefined
    const cached = this.liveEventsCache()
    if (cached !== undefined) {
      const events = sliceEventsFromSeq(cached, from, limit)
      countRead("hit", events.length, 0, 0)
      return { events, total: cached.length, read: "hit" }
    }
    const grown = this.growEventsCache()
    if (grown !== undefined) return { events: sliceEventsFromSeq(grown, from, limit), total: grown.length, read: "incr" }
    const repaired = this.repairEventsCache()
    if (repaired !== undefined) return { events: sliceEventsFromSeq(repaired, from, limit), total: repaired.length, read: "full" }
    return readSessionEventsWindow(this.paths, this.sessionId, from, limit)
  }

  private repairEventsCache(): readonly SessionEvent[] | undefined {
    if (this.eventsCache === undefined && !this.pagedCold) {
      this.pagedCold = true
      return undefined
    }
    const now = Date.now()
    if (now - this.repairedAt < EVENTS_REPAIR_MIN_MS) return undefined
    this.repairedAt = now
    return this.refillEventsCache()
  }

  private liveEventsCache(): readonly SessionEvent[] | undefined {
    const cache = this.eventsCache
    if (cache === undefined) return undefined
    if (cache.store !== storeEpochOf()) return undefined
    if (cache.rebuild !== rebuildEpochOf()) return undefined
    if (cache.source !== sourceSignature(this.eventsFile)) return undefined
    if (cache.dataVersion !== storeDataVersion(this.paths)) return undefined
    return cache.events
  }

  private refillEventsCache(): readonly SessionEvent[] {
    const source = sourceSignature(this.eventsFile)
    const dataVersion = storeDataVersion(this.paths)
    const read = this.replayWithMaxSeq("miss")
    const store = storeEpochOf()
    const rebuild = rebuildEpochOf()
    const events = Object.freeze(read.events)
    this.eventsCache = { events, store, rebuild, source, dataVersion, maxTableSeq: read.maxTableSeq }
    return events
  }

  private growEventsCache(): readonly SessionEvent[] | undefined {
    if (!eventsIncremental) return undefined
    const cache = this.eventsCache
    if (cache === undefined) return undefined
    if (cache.maxTableSeq === undefined) return undefined
    if (cache.events.length === 0) return undefined
    if (cache.store !== storeEpochOf()) return undefined
    if (cache.rebuild !== rebuildEpochOf()) return undefined
    const store = storeEpochOf()
    const rebuild = rebuildEpochOf()
    const dataVersion = storeDataVersion(this.paths)
    if (!this.prefixIntact(cache)) return undefined
    const source = sourceSignature(this.eventsFile)
    const read = readSessionEvents(this.paths, this.sessionId, "grow", cache.maxTableSeq)
    if (read === undefined) return undefined
    const maxTableSeq = read.maxTableSeq
    if (maxTableSeq === undefined) return undefined
    const fresh = read.events.filter(isSessionEvent)
    if (fresh.length === 0) {
      this.eventsCache = { ...cache, store, rebuild, source, dataVersion }
      return cache.events
    }
    const events = Object.freeze([...cache.events, ...fresh])
    this.eventsCache = { events, store, rebuild, source, dataVersion, maxTableSeq }
    return events
  }

  private prefixIntact(cache: EventsCache): boolean {
    const watermark = cache.maxTableSeq
    if (watermark === undefined) return false
    const last = cache.events[cache.events.length - 1]
    if (last === undefined) return false
    const read = readPrefixCheck(this.paths, this.sessionId, watermark)
    if (read === undefined) return false
    if (read.count !== cache.events.length) return false
    const row = read.row
    if (row === undefined) return false
    return String(row.id) === last.id && String(row.ts) === last.ts && String(row.type) === last.type
  }

  replay(cache: EventsCacheLabel = "n/a"): SessionEvent[] {
    return this.replayWithMaxSeq(cache).events
  }

  private replayWithMaxSeq(cache: EventsCacheLabel): SessionEventsRead {
    const indexed = readSessionEvents(this.paths, this.sessionId, cache)
    if (indexed !== undefined) {
      return {
        events: indexed.events.filter(isSessionEvent),
        maxTableSeq: indexed.maxTableSeq,
      }
    }
    const records = readRecordsWithStats<unknown>(this.eventsFile).records
    return {
      events: records.filter(isSessionEvent).map(versionedEvent),
      maxTableSeq: undefined,
    }
  }

  writeMeta(events: SessionEvent[]): SessionMeta {
    const created = events.find((event) => event.type === "session_created")
    const meta: SessionMeta = {
      sessionId: this.sessionId,
      createdAt: created?.ts ?? events[0]?.ts ?? new Date(0).toISOString(),
      updatedAt: events.at(-1)?.ts ?? created?.ts ?? new Date(0).toISOString(),
      cwd: created?.data.cwd ?? process.cwd(),
      model: created?.data.model ?? fallbackModel(),
      eventCount: events.length,
      lastSeq: events.at(-1)?.seq ?? -1,
    }
    this.metaState = meta
    this.metaStamp = this.currentMetaStamp()
    this.metaDirty = false
    this.metaFlushedAt = Date.now()
    this.clearMetaFlushTimer()
    return this.storeMeta(meta)
  }

  meta(): SessionMeta {
    const meta = this.readMetaState()
    this.metaDirty = true
    this.flushMeta(true)
    return meta
  }

  close(): void {
    if (this.closed) return
    this.flushMeta(true)
    this.closed = true
    this.clearMetaFlushTimer()
  }

  private currentMetaStamp(): { store: number; rebuild: number; source: string; dataVersion: number | undefined } {
    return {
      store: storeEpochOf(),
      rebuild: rebuildEpochOf(),
      source: sourceSignature(this.eventsFile),
      dataVersion: storeDataVersion(this.paths),
    }
  }

  private metaStampValid(): boolean {
    const stamp = this.metaStamp
    if (stamp === undefined) return false
    if (stamp.store !== storeEpochOf() || stamp.rebuild !== rebuildEpochOf()) return false
    if (stamp.source !== sourceSignature(this.eventsFile)) return false
    if (stamp.dataVersion !== storeDataVersion(this.paths)) return false
    return true
  }

  private readMetaState(assumeFresh = false): SessionMeta {
    const known = this.metaState
    if (known !== undefined && (assumeFresh || this.metaStampValid())) return known
    const summary = readSessionSummary(this.paths, this.sessionId) ?? this.replayMeta()
    this.metaState = summary
    this.metaStamp = this.currentMetaStamp()
    return summary
  }

  private replayMeta(): SessionMeta {
    const events = this.replay()
    const created = events.find((event) => event.type === "session_created")
    return {
      sessionId: this.sessionId,
      createdAt: created?.ts ?? events[0]?.ts ?? new Date(0).toISOString(),
      updatedAt: events.at(-1)?.ts ?? created?.ts ?? new Date(0).toISOString(),
      cwd: created?.data.cwd ?? process.cwd(),
      model: created?.data.model ?? fallbackModel(),
      eventCount: events.length,
      lastSeq: events.at(-1)?.seq ?? -1,
    }
  }

  private touchMeta(event: SessionEvent): void {
    const hadKnown = this.metaState !== undefined
    const current = this.readMetaState(hadKnown)
    const newest = event.seq >= current.lastSeq
    const created = event.type === "session_created" ? event : undefined
    const next: SessionMeta = {
      ...current,
      createdAt: created?.ts ?? (current.eventCount === 0 ? event.ts : current.createdAt),
      updatedAt: newest ? event.ts : current.updatedAt,
      cwd: created?.data.cwd ?? current.cwd,
      model: created?.data.model ?? current.model,
      eventCount: Math.max(current.eventCount, event.seq + 1),
      lastSeq: Math.max(current.lastSeq, event.seq),
    }
    this.metaState = next
    this.metaStamp = this.currentMetaStamp()
    this.metaDirty = true
    this.flushMeta(false)
  }

  private clearMetaFlushTimer(): void {
    if (this.metaFlushTimer === undefined) return
    clearTimeout(this.metaFlushTimer)
    this.metaFlushTimer = undefined
  }

  private flushMeta(force: boolean): void {
    if (this.closed) return
    if (!this.metaDirty) return
    const now = Date.now()
    const wait = META_WRITE_INTERVAL_MS - (now - this.metaFlushedAt)
    if (!force && wait > 0) {
      if (this.metaFlushTimer === undefined) {
        const timer = setTimeout(() => {
          this.metaFlushTimer = undefined
          this.flushMeta(true)
        }, wait)
        timer.unref()
        this.metaFlushTimer = timer
      }
      return
    }
    const meta = this.metaState
    if (meta === undefined) return
    this.clearMetaFlushTimer()
    this.metaDirty = false
    this.metaFlushedAt = now
    this.storeMeta(meta)
  }

  private storeMeta(meta: SessionMeta): SessionMeta {
    if (this.closed) return meta
    const text = `${JSON.stringify(meta, null, 2)}\n`
    if (text === this.lastMetaText) return meta
    try {
      if (!this.metaDirReady) {
        mkdirSync(dirname(this.metaFile), { recursive: true })
        this.metaDirReady = true
      }
      writeFileSync(this.metaFile, text)
      this.lastMetaText = text
    } catch {

    }
    return meta
  }

}

export function createSession(opts: CreateSessionOptions = {}): Session {
  const sessionId = opts.sessionId ?? newSessionId()
  const session = new Session(sessionId, opts.home)
  mkdirSync(session.dir, { recursive: true })
  if (session.replay().length === 0) {
    session.append(makeSessionCreated({
      cwd: opts.cwd ?? process.cwd(),
      model: opts.model ?? process.env.PI_DURABLE_MODEL ?? "workbuddy/hy4-preview-ioa",
    }))
  }
  return session
}

export function openSession(sessionId: string, opts: SessionOptions = {}): Session {
  const session = new Session(sessionId, opts.home)
  if (!existsSync(session.eventsFile)) throw new Error(`Session not found: ${sessionId}`)
  session.meta()
  return session
}

export function listSessions(opts: SessionOptions = {}): SessionMeta[] {
  const paths = resolvePaths(opts.home)
  if (!existsSync(paths.sessions)) return []
  const indexed = indexedSessionMeta(paths)
  const out: SessionMeta[] = []
  for (const id of sessionDirNames(paths)) {
    const file = paths.eventsFile(id)
    if (!existsSync(file)) continue
    const meta =
      indexed.get(id) ??
      readStoredSessionMeta(paths, id) ??
      replaySessionMetaReadOnly(paths, id)
    if (meta !== undefined) out.push(meta)
  }
  return out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.sessionId.localeCompare(a.sessionId))
}

function replaySessionMetaReadOnly(paths: DurablePaths, sessionId: string): SessionMeta | undefined {
  const records = readRecordsWithStats<unknown>(paths.eventsFile(sessionId)).records
  const events = records.filter(isSessionEvent).map(versionedEvent)
  const created = events.find((event) => event.type === "session_created")
  return {
    sessionId,
    createdAt: created?.ts ?? events[0]?.ts ?? new Date(0).toISOString(),
    updatedAt: events.at(-1)?.ts ?? created?.ts ?? new Date(0).toISOString(),
    cwd: created?.data.cwd ?? process.cwd(),
    model: created?.data.model ?? fallbackModel(),
    eventCount: events.length,
    lastSeq: events.at(-1)?.seq ?? -1,
  }
}

function indexedSessionMeta(paths: DurablePaths): Map<string, SessionMeta> {
  const out = new Map<string, SessionMeta>()
  const rows = listSessionIndexRows(paths)
  if (rows === undefined) return out
  for (const row of rows) {
      const sessionId = String(row.session_id ?? "")
      if (sessionId === "") continue
      const eventCount = Number(row.event_count ?? 0)
      const lastSeq = Number(row.last_seq ?? -1)
      out.set(sessionId, {
        sessionId,
        createdAt: String(row.created_at ?? new Date(0).toISOString()),
        updatedAt: String(row.updated_at ?? new Date(0).toISOString()),
        cwd: String(row.cwd ?? process.cwd()),
        model: String(row.model ?? fallbackModel()),
        eventCount: Number.isFinite(eventCount) ? Math.trunc(eventCount) : 0,
        lastSeq: Number.isFinite(lastSeq) ? Math.trunc(lastSeq) : -1,
      })
    }
  return out
}

function readStoredSessionMeta(paths: DurablePaths, sessionId: string): SessionMeta | undefined {
  let text: string
  try {
    text = readFileSync(paths.metaFile(sessionId), "utf8")
  } catch {
    return undefined
  }
  try {
    const parsed: unknown = JSON.parse(text)
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return undefined
    const meta = parsed as Partial<SessionMeta>
    if (typeof meta.eventCount !== "number" || typeof meta.lastSeq !== "number") return undefined
    return {
      sessionId,
      createdAt: typeof meta.createdAt === "string" ? meta.createdAt : new Date(0).toISOString(),
      updatedAt: typeof meta.updatedAt === "string" ? meta.updatedAt : new Date(0).toISOString(),
      cwd: typeof meta.cwd === "string" ? meta.cwd : process.cwd(),
      model: typeof meta.model === "string" ? meta.model : fallbackModel(),
      eventCount: Math.trunc(meta.eventCount),
      lastSeq: Math.trunc(meta.lastSeq),
    }
  } catch {
    return undefined
  }
}

export function continueRecentSession(opts: SessionOptions = {}): Session {
  const recent = listSessions(opts)[0]
  return recent ? openSession(recent.sessionId, opts) : createSession(opts)
}

function sliceEventsFromSeq(events: readonly SessionEvent[], from: number, limit: number): SessionEvent[] {
  let lo = 0
  let hi = events.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (events[mid]!.seq < from) lo = mid + 1
    else hi = mid
  }
  return events.slice(lo, lo + limit)
}

export function physicalLineCount(file: string): number {
  return readLog<unknown>(file).lineCount
}

export type ResumePoint =
  | { kind: "clean" }
  | { kind: "dangling_tool_call"; toolCall: Extract<SessionEvent, { type: "tool_call" }> }
  | { kind: "interrupted_turn"; pending?: SessionEvent }
  | { kind: "empty" }

export function detectResumePoint(events: SessionEvent[]): ResumePoint {
  const point = resumePointOf(events)
  if (point.kind === "dangling_tool_call") {
    return { kind: "dangling_tool_call", toolCall: point.toolCall as Extract<SessionEvent, { type: "tool_call" }> }
  }
  if (point.kind === "interrupted_turn") {
    return { kind: "interrupted_turn", pending: point.pending as SessionEvent }
  }
  return point
}

export function needsResume(events: SessionEvent[]): boolean {
  const point = detectResumePoint(events)
  return point.kind === "dangling_tool_call" || point.kind === "interrupted_turn"
}

export function repairSession(
  sessionId: string,
  opts: SessionOptions = {},
): { repaired: boolean; skipped: number } {
  const file = resolvePaths(opts.home).eventsFile(sessionId)
  const result = readRecordsWithStats<unknown>(file)

  return { repaired: result.repaired, skipped: result.skipped }
}
