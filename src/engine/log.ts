import { randomBytes } from "node:crypto"
import {
  appendFileSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  statSync,
  truncateSync,
  writeFileSync,
} from "node:fs"
import type { Stats } from "node:fs"
import { createRequire } from "node:module"
import { homedir } from "node:os"
import { dirname, join, resolve } from "node:path"
import type {
  EventEnvelope,
  EventOf,
  MemoryEntry,
  PromptTailNote,
  SessionEvent,
  SessionEventType,
  SessionMeta,
  ToolCall,
} from "./types.ts"
import { zeroPromptTailNote } from "./types.ts"
import { timed } from "../server/slow-op.ts"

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

export function newSessionId(now: Date = new Date()): string {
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

  memory: string

  memoryLog: string

  memoryMeta: string
}

export function resolvePaths(home?: string): DurablePaths {
  const root = home ?? process.env.PI_DURABLE_HOME ?? join(homedir(), ".ctrl")
  const sessions = join(root, "sessions")
  const memory = join(root, "memory")

  return {
    home: root,
    sessions,
    sessionDir: (sessionId) => join(sessions, sessionId),
    eventsFile: (sessionId) => join(sessions, sessionId, "events.jsonl"),
    metaFile: (sessionId) => join(sessions, sessionId, "meta.json"),
    memory,
    memoryLog: join(memory, "index.jsonl"),
    memoryMeta: join(memory, "index.meta.json"),
  }
}

export function defaultHome(): string {
  return resolvePaths().home
}

export function storeFile(paths: DurablePaths): string {
  return join(paths.home, "store.sqlite")
}

export interface ReadResult<T> {
  records: T[]

  repaired: boolean

  skipped: number

  bytes: number
}

export function appendRecord(file: string, record: unknown): void {
  mkdirSync(dirname(file), { recursive: true })
  const line = `${JSON.stringify(record)}\n`
  appendFileSync(file, endsWithNewline(file) ? line : `\n${line}`, { flag: "a" })
  fsyncFile(file)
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

export function fsyncFile(file: string): void {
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

interface RegionParse {
  records: unknown[]
  skipped: number
  bodyBytes: number
  keepBytes: number
  tailRecord: unknown
  hasTail: boolean
  hasTornTail: boolean
}

const NEWLINE = 0x0a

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

function lineEndOffset(buffer: Buffer, lineIndex: number): number {
  if (lineIndex < 0) return 0
  let found = -1
  for (let index = 0; index <= lineIndex; index++) {
    found = buffer.indexOf(NEWLINE, found + 1)
    if (found < 0) return buffer.length
  }
  return found + 1
}

function parseRegion(buffer: Buffer): RegionParse {
  const bodyBytes = buffer.lastIndexOf(NEWLINE) + 1
  const bodyText = buffer.subarray(0, bodyBytes).toString("utf8")
  const lines = bodyBytes === 0 ? [] : bodyText.slice(0, -1).split("\n")
  const tailText = buffer.subarray(bodyBytes).toString("utf8")

  const values: unknown[] = new Array(lines.length)
  const kinds: number[] = new Array(lines.length).fill(0)
  let lastContent = -1
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!
    if (line.trim() === "") continue
    lastContent = index
    try {
      values[index] = JSON.parse(line)
      kinds[index] = 1
    } catch {
      kinds[index] = 2
    }
  }

  let tailRecord: unknown
  let hasTail = false
  const tailBlank = tailText.trim() === ""
  if (tailBlank === false) {
    try {
      tailRecord = JSON.parse(tailText)
      hasTail = true
    } catch {
      hasTail = false
    }
  }

  let lastGood = hasTail ? lines.length : -1
  if (hasTail === false) {
    for (let index = lastContent; index >= 0; index--) {
      if (kinds[index] === 1) {
        lastGood = index
        break
      }
    }
  }

  const records: unknown[] = []
  let skipped = 0
  let keepBytes = -1
  let lastGoodLine = -1
  for (let index = 0; index <= lastContent; index++) {
    const kind = kinds[index]
    if (kind === 0) continue
    if (kind === 1) {
      records.push(values[index])
      lastGoodLine = index
      continue
    }
    if (index > lastGood && tailBlank) {
      keepBytes = lineEndOffset(buffer, lastGoodLine)
      break
    }
    skipped++
  }

  return { records, skipped, bodyBytes, keepBytes, tailRecord, hasTail, hasTornTail: !tailBlank && !hasTail }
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
  [K in T]: Omit<EventOf<K>, keyof EventEnvelope>
}[T]

function draft<T extends SessionEventType>(type: T, data: EventOf<T>["data"]): EventDraft<T> {

  return {
    id: newId(),
    ts: new Date().toISOString(),
    type,
    data,
  } as unknown as EventDraft<T>
}

export function makeSessionCreated(input: { cwd: string; model: string }): EventDraft<"session_created"> {
  return draft("session_created", input)
}

export function makeUserMessage(
  text: string,
  promptTail: PromptTailNote = zeroPromptTailNote(),
): EventDraft<"user_message"> {
  return draft("user_message", {
    text,
    promptTail: { ...promptTail, ids: [...promptTail.ids] },
  })
}

export function makeAssistantMessage(input: {
  text: string
  toolCalls?: ToolCall[]
  thinking?: string
}): EventDraft<"assistant_message"> {
  return draft("assistant_message", input)
}

export function makeToolCall(input: { callId: string; name: string; args: unknown }): EventDraft<"tool_call"> {
  return draft("tool_call", input)
}

export function makeToolResult(input: {
  callId: string
  name: string
  ok: boolean
  output: string
}): EventDraft<"tool_result"> {
  return draft("tool_result", input)
}

export function makeMemoryWrite(input: {
  memoryId: string
  kind: string
  text: string
}): EventDraft<"memory_write"> {
  return draft("memory_write", input)
}

export function makeMemoryRecall(input: {
  memoryIds: string[]
  query: string
}): EventDraft<"memory_recall"> {
  return draft("memory_recall", input)
}

export function makeCompaction(input: {
  summary: string
  firstKeptSeq: number
}): EventDraft<"compaction"> {
  return draft("compaction", input)
}

export function makeError(input: { message: string; fatal: boolean }): EventDraft<"error"> {
  return draft("error", input)
}

function allEventTypes(): ReadonlySet<string> {
  const probe: Record<SessionEventType, true> = {
    session_created: true,
    user_message: true,
    assistant_message: true,
    assistant_pending: true,
    tool_call: true,
    tool_result: true,
    memory_write: true,
    memory_recall: true,
    compaction: true,
    error: true,
  }
  return new Set(Object.keys(probe))
}

const EVENT_TYPES: ReadonlySet<string> = allEventTypes()

export function isSessionEvent(value: unknown): value is SessionEvent {
  if (value === null || typeof value !== "object") return false
  const candidate = value as Record<string, unknown>
  if (
    typeof candidate.id !== "string" ||
    typeof candidate.seq !== "number" ||
    !Number.isFinite(candidate.seq) ||
    typeof candidate.ts !== "string" ||
    !EVENT_TYPES.has(String(candidate.type)) ||
    candidate.data === null ||
    typeof candidate.data !== "object"
  ) return false

  const data = candidate.data as Record<string, unknown>
  switch (candidate.type) {
    case "session_created":
      return typeof data.cwd === "string" && typeof data.model === "string"
    case "user_message":
      return typeof data.text === "string"
    case "assistant_message":
      return typeof data.text === "string" && (data.toolCalls === undefined || Array.isArray(data.toolCalls))
    case "assistant_pending":
      return typeof data.model === "string" && typeof data.step === "number" && Number.isFinite(data.step)
    case "tool_call":
      return typeof data.callId === "string" && typeof data.name === "string" && "args" in data
    case "tool_result":
      return typeof data.callId === "string" && typeof data.name === "string" &&
        typeof data.ok === "boolean" && typeof data.output === "string"
    case "memory_write":
      return typeof data.memoryId === "string" && typeof data.kind === "string" && typeof data.text === "string"
    case "memory_recall":
      return Array.isArray(data.memoryIds) && data.memoryIds.every((id) => typeof id === "string") &&
        typeof data.query === "string" && (data.text === undefined || typeof data.text === "string")
    case "compaction":
      return typeof data.summary === "string" && typeof data.firstKeptSeq === "number" &&
        Number.isFinite(data.firstKeptSeq)
    case "error":
      return typeof data.message === "string" && typeof data.fatal === "boolean"
    default:
      return false
  }
}

export function makeAssistantPending(input: { model: string; step: number }): EventDraft<"assistant_pending"> {
  return draft("assistant_pending", input)
}

type SqlValue = string | number | null
interface SqlStatement {
  run(...values: SqlValue[]): void
  get(...values: SqlValue[]): Record<string, unknown> | undefined
  all(...values: SqlValue[]): Record<string, unknown>[]
}
interface SqlDatabase {
  exec(sql: string): void
  prepare(sql: string): SqlStatement
  close(): void
}
type DatabaseSyncConstructor = new (path: string) => SqlDatabase
interface SqliteModule { DatabaseSync?: DatabaseSyncConstructor }

const require = createRequire(import.meta.url)
let sqliteModule: SqliteModule | undefined
try {
  sqliteModule = require("node:sqlite") as SqliteModule
} catch {

  sqliteModule = undefined
}

interface StoreHandle {
  db: SqlDatabase
  file: string
}

const handles = new Map<string, StoreHandle>()

let storeEpoch = 0
let rebuildEpoch = 0

function bumpRebuildEpoch(): void {
  rebuildEpoch += 1
}

function sourceSignature(file: string): string {
  try {
    const info = statSync(file)
    return `${info.size}:${info.mtimeMs}:${info.ino}`
  } catch {
    return "absent"
  }
}

export function storeIdentity(paths: DurablePaths): string {
  try {
    const info = statSync(storeFile(paths))
    return `${info.ino}:${info.birthtimeMs}`
  } catch {
    return "absent"
  }
}

function storeDataVersion(paths: DurablePaths): number | undefined {
  const handle = openWithoutRefresh(paths)
  if (handle === undefined) return undefined
  try {
    const row = handle.db.prepare("PRAGMA data_version").get()
    const value = row?.data_version
    return typeof value === "number" && Number.isFinite(value) ? value : undefined
  } catch {
    return undefined
  }
}

export function openStore(paths: DurablePaths, module: SqliteModule | null = sqliteModule ?? null): StoreHandle | undefined {
  const DatabaseSync = module?.DatabaseSync
  if (!DatabaseSync) return undefined
  const file = storeFile(paths)
  const current = handles.get(file)
  if (current && existsSync(file)) {
    try {
      ensureFresh(paths, current)
      return current
    } catch {
      closeStore(paths)
      return undefined
    }
  }
  if (current) {
    try { current.db.close() } catch {  }
    handles.delete(file)
    storeEpoch += 1
  }
  try {
    mkdirSync(paths.home, { recursive: true })
    const handle: StoreHandle = { db: new DatabaseSync(file), file }
    initialize(handle.db)
    handles.set(file, handle)
    storeEpoch += 1
    ensureFresh(paths, handle)
    return handle
  } catch {

    return undefined
  }
}

export function closeStore(paths?: DurablePaths): void {
  const selected = paths ? [[storeFile(paths), handles.get(storeFile(paths))] as const] : [...handles.entries()]
  for (const [file, handle] of selected) {
    if (!handle) continue
    try { handle.db.close() } catch {  }
    handles.delete(file)
    storeEpoch += 1
  }
  if (paths) manifestCache.delete(resolve(paths.sessions))
  else manifestCache.clear()
}

export type EventsCacheLabel = "hit" | "miss" | "grow" | "n/a"

export const EVENTS_INCREMENTAL_ENV = "CTRL_EVENTS_INCREMENTAL"

export const EVENTS_REPAIR_MIN_MS = 1000

let eventsIncremental = process.env[EVENTS_INCREMENTAL_ENV] !== "0"

export function eventsIncrementalEnabled(): boolean {
  return eventsIncremental
}

export function __setEventsIncrementalForTests(value: boolean): void {
  eventsIncremental = value
}

export interface SessionEventsRead {
  events: SessionEvent[]
  maxTableSeq: number | undefined
}

export interface SessionEventWindow {
  events: SessionEvent[]
  total: number
  read: EventsReadKind
}

export interface SessionEventsReadNamed {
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

function toSessionEvent(row: Record<string, unknown>, seq: number): SessionEvent {
  const stored = Number(row.seq)
  return {
    id: String(row.id),
    seq: Number.isFinite(stored) && stored >= 0 ? Math.trunc(stored) : seq,
    ts: String(row.ts),
    type: String(row.type),
    data: JSON.parse(String(row.data_json)) as Record<string, unknown>,
  } as SessionEvent
}

export function readSessionEvents(
  paths: DurablePaths,
  sessionId: string,
  cache: EventsCacheLabel = "n/a",
  afterSeq?: number,
): SessionEventsRead | undefined {
  const handle = openStore(paths)
  if (!handle) return undefined
  const readStarted = performance.now()
  try {
    let rows: Record<string, unknown>[] = []
    let sqlMs = 0
    const op = afterSeq === undefined ? "events.read" : "events.read.incr"
    const parsed = timed(
      op,
      () => {
        const sql = afterSeq === undefined
          ? "SELECT id, seq, ts, type, data_json FROM events WHERE session_id = ? ORDER BY seq"
          : "SELECT id, seq, ts, type, data_json FROM events WHERE session_id = ? AND seq > ? ORDER BY seq"
        const started = performance.now()
        rows = afterSeq === undefined
          ? handle.db.prepare(sql).all(sessionId)
          : handle.db.prepare(sql).all(sessionId, afterSeq)
        sqlMs = performance.now() - started
        return rows
      },
      () => ({
        afterSeq: afterSeq === undefined ? "none" : afterSeq,
        rows: rows.length,
        bytes: dataBytes(rows),
        sqlMs: Math.round(sqlMs * 10) / 10,
        cache,
      }),
    )
    countRead(afterSeq === undefined ? "full" : "incr", parsed.length, performance.now() - readStarted, sqlMs)
    return {
      events: parsed.map((row, seq) => toSessionEvent(row, seq)),
      maxTableSeq: maxTableSeqOf(rows, afterSeq),
    }
  } catch {
    return undefined
  }
}

export interface CompactionPointer {
  seq: number
  firstKeptSeq: number
  summary: string
  ts: string
}

const COMPACTION_POINTER_KEY = "compaction_boundary"

const TURN_ACK_KEY = "turn_ack"

const CONTEXT_EVENTS_SQL =
  "SELECT id, seq, ts, type, data_json FROM events WHERE session_id = ? AND seq >= ? AND type <> 'assistant_pending' ORDER BY seq"

export function readCompactionPointer(paths: DurablePaths): CompactionPointer | undefined {
  const handle = openStore(paths)
  if (handle === undefined) return undefined
  try {
    const row = handle.db.prepare("SELECT value FROM store_state WHERE key = ?").get(COMPACTION_POINTER_KEY) as
      | Record<string, unknown>
      | undefined
    if (row === undefined) return undefined
    return parseCompactionPointer(row.value)
  } catch {
    return undefined
  }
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
  const handle = openStore(paths)
  if (handle === undefined) return undefined
  try {
    const row = handle.db
      .prepare(
        "SELECT seq, ts, data_json FROM events WHERE session_id = ? AND type = 'compaction' ORDER BY seq DESC LIMIT 1",
      )
      .get(sessionId) as Record<string, unknown> | undefined
    if (row === undefined) return undefined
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

export function writeCompactionPointer(paths: DurablePaths, pointer: CompactionPointer): boolean {
  const handle = openStore(paths)
  if (handle === undefined) return false
  try {
    handle.db
      .prepare(
        "INSERT INTO store_state(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      )
      .run(COMPACTION_POINTER_KEY, JSON.stringify(pointer))
    return true
  } catch {
    return false
  }
}

export function readSessionEventsSince(
  paths: DurablePaths,
  sessionId: string,
  fromSeq: number,
  cache: EventsCacheLabel = "n/a",
): SessionEventsRead | undefined {
  const handle = openStore(paths)
  if (!handle) return undefined
  const readStarted = performance.now()
  try {
    let rows: Record<string, unknown>[] = []
    let sqlMs = 0
    const parsed = timed(
      "events.read.context",
      () => {
        const started = performance.now()
        rows = handle.db.prepare(CONTEXT_EVENTS_SQL).all(sessionId, Math.max(0, fromSeq)) as Record<string, unknown>[]
        sqlMs = performance.now() - started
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
  const handle = openStore(paths)
  if (!handle) return undefined
  const readStarted = performance.now()
  try {
    let rows: Record<string, unknown>[] = []
    let total = 0
    let sqlMs = 0
    const parsed = timed(
      "events.read.incr",
      () => {
        const started = performance.now()
        const counted = handle.db.prepare(
          "SELECT count(*) AS n FROM events WHERE session_id = ?",
        ).get(sessionId)
        total = Number(counted?.n ?? 0)
        rows = handle.db.prepare(
          "SELECT id, seq, ts, type, data_json FROM events WHERE session_id = ? AND seq >= ? ORDER BY seq LIMIT ?",
        ).all(sessionId, from, limit)
        sqlMs = performance.now() - started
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

function maxTableSeqOf(rows: Record<string, unknown>[], afterSeq: number | undefined): number | undefined {
  if (rows.length === 0) return afterSeq
  const seq = Number(rows[rows.length - 1]!.seq)
  return Number.isFinite(seq) ? seq : undefined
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
  const handle = openStore(paths)
  if (handle === undefined) return undefined
  try {
    const counted = handle.db.prepare("SELECT count(*) AS n FROM events WHERE session_id = ?").get(sessionId)
    const eventCount = Number(counted?.n ?? 0)
    if (!Number.isFinite(eventCount) || eventCount <= 0) return undefined
    const first = handle.db.prepare("SELECT ts FROM events WHERE session_id = ? ORDER BY seq LIMIT 1").get(sessionId)
    const created = handle.db.prepare(
      "SELECT ts, data_json FROM events WHERE session_id = ? AND type = 'session_created' ORDER BY seq LIMIT 1",
    ).get(sessionId)
    const last = handle.db.prepare("SELECT seq, ts FROM events WHERE session_id = ? ORDER BY seq DESC LIMIT 1").get(sessionId)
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
  } catch {
    return undefined
  }
}

export function readMemories(paths: DurablePaths): MemoryEntry[] | undefined {
  const handle = openStore(paths)
  if (!handle) return undefined
  try {
    return handle.db.prepare(
      "SELECT id, seq, ts, kind, text, tags_json, salience, superseded_by FROM memories ORDER BY seq, id",
    ).all().map((row) => ({
      id: String(row.id),
      seq: Number(row.seq),
      ts: String(row.ts),
      kind: String(row.kind) as MemoryEntry["kind"],
      text: String(row.text),
      tags: JSON.parse(String(row.tags_json)) as string[],
      salience: Number(row.salience),
      ...(row.superseded_by === null ? {} : { supersededBy: String(row.superseded_by) }),
    }))
  } catch {
    return undefined
  }
}

export function syncEvent(paths: DurablePaths, sessionId: string, event: SessionEvent): void {
  const handle = openForSync(paths)
  if (!handle) return
  try {
    timed("session.append", () => writeEvent(handle.db, sessionId, event))
    saveManifest(handle.db, paths, paths.eventsFile(sessionId))
  } catch {

  }
}

export function syncMemories(paths: DurablePaths, entries: MemoryEntry[]): void {
  const handle = openForSync(paths)
  if (!handle) return
  try {
    const statement = handle.db.prepare(
      "INSERT INTO memories(id, seq, ts, kind, text, tags_json, salience, superseded_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?) " +
      "ON CONFLICT(id) DO UPDATE SET seq=excluded.seq, ts=excluded.ts, kind=excluded.kind, text=excluded.text, " +
      "tags_json=excluded.tags_json, salience=excluded.salience, superseded_by=excluded.superseded_by",
    )
    handle.db.exec("BEGIN IMMEDIATE")
    handle.db.exec("DELETE FROM memories")
    for (const entry of entries) {
      statement.run(entry.id, entry.seq, entry.ts, entry.kind, entry.text, JSON.stringify(entry.tags), entry.salience, entry.supersededBy ?? null)
    }
    handle.db.exec("COMMIT")
    saveManifest(handle.db, paths, paths.memoryLog)
  } catch {
    try { handle.db.exec("ROLLBACK") } catch {  }
  }
}

function initialize(db: SqlDatabase): void {
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS sessions (
      session_id TEXT PRIMARY KEY, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      cwd TEXT NOT NULL, model TEXT NOT NULL, event_count INTEGER NOT NULL, last_seq INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS events (
      session_id TEXT NOT NULL, seq INTEGER NOT NULL, id TEXT NOT NULL, ts TEXT NOT NULL,
      type TEXT NOT NULL, data_json TEXT NOT NULL, PRIMARY KEY(session_id, seq)
    );
    CREATE TABLE IF NOT EXISTS memories (
      id TEXT PRIMARY KEY, seq INTEGER NOT NULL, ts TEXT NOT NULL, kind TEXT NOT NULL,
      text TEXT NOT NULL, tags_json TEXT NOT NULL, salience REAL NOT NULL, superseded_by TEXT
    );
    CREATE TABLE IF NOT EXISTS store_state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  `)
}

function openWithoutRefresh(paths: DurablePaths): StoreHandle | undefined {
  const DatabaseSync = sqliteModule?.DatabaseSync
  if (!DatabaseSync) return undefined
  const file = storeFile(paths)
  const existing = handles.get(file)
  if (existing && existsSync(file)) return existing
  if (existing) {
    try { existing.db.close() } catch {  }
    handles.delete(file)
    storeEpoch += 1
  }
  try {
    mkdirSync(paths.home, { recursive: true })
    const handle: StoreHandle = { db: new DatabaseSync(file), file }
    initialize(handle.db)
    handles.set(file, handle)
    storeEpoch += 1
    return handle
  } catch { return undefined }
}

function ensureFresh(paths: DurablePaths, handle: StoreHandle): void {
  const current = handle.db.prepare("SELECT value FROM store_state WHERE key = 'manifest'").get()
  if (current?.value !== sourceManifest(paths)) rebuild(paths, handle)
}

function openForSync(paths: DurablePaths): StoreHandle | undefined {
  const handle = openWithoutRefresh(paths)
  if (!handle) return undefined
  try {
    const current = handle.db.prepare("SELECT value FROM store_state WHERE key = 'manifest'").get()
    if (current === undefined) rebuild(paths, handle)
    return handle
  } catch {
    return undefined
  }
}

function rebuild(paths: DurablePaths, handle: StoreHandle): { sessions: number; events: number; memories: number } {
  bumpRebuildEpoch()
  const source = readSource(paths)
  const db = handle.db
  db.exec("BEGIN IMMEDIATE")
  try {
    db.exec("DELETE FROM events; DELETE FROM sessions; DELETE FROM memories;")
    for (const session of source.sessions) {
      for (const event of session.events) writeEvent(db, session.sessionId, event)
      writeSessionMeta(db, session.sessionId, session.events)
    }
    const statement = db.prepare(
      "INSERT INTO memories(id, seq, ts, kind, text, tags_json, salience, superseded_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    )
    for (const entry of source.memoryEntries) {
      statement.run(entry.id, entry.seq, entry.ts, entry.kind, entry.text, JSON.stringify(entry.tags), entry.salience, entry.supersededBy ?? null)
    }
    db.exec("COMMIT")
    db.prepare("INSERT INTO store_state(key, value) VALUES ('manifest', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
      .run(sourceManifest(paths))
  } catch (error) {
    try { db.exec("ROLLBACK") } catch {  }
    throw error
  }
  return { sessions: source.sessions.length, events: source.events, memories: source.memoryEntries.length }
}

function readSource(paths: DurablePaths): {
  sessions: { sessionId: string; events: SessionEvent[] }[]
  events: number
  memories: MemoryEntry[]
  memoryEntries: MemoryEntry[]
} {
  const sessions: { sessionId: string; events: SessionEvent[] }[] = []
  let eventCount = 0
  let sessionDirs: string[] = []
  try {
    sessionDirs = readdirSync(paths.sessions, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort()
  } catch {  }
  for (const sessionId of sessionDirs) {
    const raw = readRecordsWithStats<unknown>(paths.eventsFile(sessionId)).records
    const events = raw.filter(isSessionEvent).map((event, slot) => ({ ...event, seq: seqOfRecord(event, slot) }))
    if (events.length === 0) continue
    sessions.push({ sessionId, events })
    eventCount += events.length
  }
  const latestById = new Map<string, MemoryEntry>()
  for (const value of readRecordsWithStats<unknown>(paths.memoryLog).records) {
    if (isMemoryEntry(value)) latestById.set(value.id, value)
  }
  const memories = [...latestById.values()]
    .sort((left, right) => left.seq - right.seq || left.id.localeCompare(right.id))
    .map((entry, seq) => ({ ...entry, seq }))
  return { sessions, events: eventCount, memories, memoryEntries: memories }
}

export function isMemoryEntry(value: unknown): value is MemoryEntry {
  if (value === null || typeof value !== "object") return false
  const entry = value as Partial<MemoryEntry>
  return typeof entry.id === "string" && typeof entry.seq === "number" && typeof entry.ts === "string" &&
    (entry.kind === "fact" || entry.kind === "preference" || entry.kind === "decision" || entry.kind === "event" ||
      entry.kind === "skill" || entry.kind === "lesson") &&
    typeof entry.text === "string" && Array.isArray(entry.tags) && entry.tags.every((tag) => typeof tag === "string") &&
    typeof entry.salience === "number" && (entry.supersededBy === undefined || typeof entry.supersededBy === "string")
}

function seqOfRecord(event: { seq?: unknown }, slot: number): number {
  const seq = Number(event.seq)
  return Number.isFinite(seq) && seq >= 0 ? Math.trunc(seq) : slot
}

function writeEvent(db: SqlDatabase, sessionId: string, event: SessionEvent): void {
  db.prepare(
    "INSERT INTO events(session_id, seq, id, ts, type, data_json) VALUES (?, ?, ?, ?, ?, ?) " +
    "ON CONFLICT(session_id, seq) DO UPDATE SET id=excluded.id, ts=excluded.ts, type=excluded.type, data_json=excluded.data_json",
  ).run(sessionId, event.seq, event.id, event.ts, event.type, JSON.stringify(event.data))
  const existing = db.prepare("SELECT created_at, updated_at, cwd, model, event_count, last_seq FROM sessions WHERE session_id = ?").get(sessionId)
  const created = event.type === "session_created" ? event : undefined
  const data = created?.data as { cwd?: string; model?: string } | undefined
  db.prepare(
    "INSERT INTO sessions(session_id, created_at, updated_at, cwd, model, event_count, last_seq) VALUES (?, ?, ?, ?, ?, ?, ?) " +
    "ON CONFLICT(session_id) DO UPDATE SET created_at=excluded.created_at, updated_at=excluded.updated_at, " +
    "cwd=excluded.cwd, model=excluded.model, event_count=excluded.event_count, last_seq=excluded.last_seq",
  ).run(
    sessionId,
    created?.ts ?? String(existing?.created_at ?? event.ts),
    event.seq >= Number(existing?.last_seq ?? -1) ? event.ts : String(existing?.updated_at ?? event.ts),
    data?.cwd ?? String(existing?.cwd ?? process.cwd()),
    data?.model ?? String(existing?.model ?? process.env.PI_DURABLE_MODEL ?? "workbuddy/hy4-preview-ioa"),
    Math.max(Number(existing?.event_count ?? 0), event.seq + 1),
    Math.max(Number(existing?.last_seq ?? -1), event.seq),
  )
}

function writeSessionMeta(db: SqlDatabase, sessionId: string, events: SessionEvent[]): void {
  if (events.length === 0) return
  const created = events.find((event) => event.type === "session_created")
  const createdAt = created?.ts ?? events[0]!.ts
  const updatedAt = events.at(-1)!.ts
  const data = created?.data as { cwd?: string; model?: string } | undefined
  db.prepare(
    "INSERT INTO sessions(session_id, created_at, updated_at, cwd, model, event_count, last_seq) VALUES (?, ?, ?, ?, ?, ?, ?) " +
    "ON CONFLICT(session_id) DO UPDATE SET created_at=excluded.created_at, updated_at=excluded.updated_at, " +
    "cwd=excluded.cwd, model=excluded.model, event_count=excluded.event_count, last_seq=excluded.last_seq",
  ).run(sessionId, createdAt, updatedAt, data?.cwd ?? process.cwd(), data?.model ?? process.env.PI_DURABLE_MODEL ?? "workbuddy/hy4-preview-ioa", Math.max(events.length, (events.at(-1)?.seq ?? -1) + 1), events.at(-1)?.seq ?? events.length - 1)
}

interface ManifestFile {
  path: string
  size: number
  mtime: number
}

interface ManifestCacheEntry {
  files: Map<string, ManifestFile>
  dirMtimeMs: number
}

const MANIFEST_CACHE_LIMIT = 16

const manifestCache = new Map<string, ManifestCacheEntry>()

const META_WRITE_INTERVAL_MS = 1_000

function manifestStat(file: string): ManifestFile {
  try {
    const info = statSync(file)
    return { path: file, size: info.size, mtime: info.mtimeMs }
  } catch {
    return { path: file, size: 0, mtime: 0 }
  }
}

function dirMtimeOf(dir: string): number {
  try {
    return statSync(dir).mtimeMs
  } catch {
    return -1
  }
}

function sessionDirNames(paths: DurablePaths): string[] {
  try {
    return readdirSync(paths.sessions, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort()
  } catch {
    return []
  }
}

function rememberManifest(key: string, entry: ManifestCacheEntry): void {
  manifestCache.delete(key)
  manifestCache.set(key, entry)
  while (manifestCache.size > MANIFEST_CACHE_LIMIT) {
    const oldest = manifestCache.keys().next().value
    if (oldest === undefined) return
    manifestCache.delete(oldest)
  }
}

function manifestFiles(paths: DurablePaths): Map<string, ManifestFile> {
  const key = resolve(paths.sessions)
  const dirMtimeMs = dirMtimeOf(paths.sessions)
  const cached = manifestCache.get(key)
  if (cached !== undefined && cached.dirMtimeMs === dirMtimeMs) return cached.files
  const files = new Map<string, ManifestFile>()
  for (const id of sessionDirNames(paths)) {
    const file = paths.eventsFile(id)
    files.set(file, manifestStat(file))
  }
  files.set(paths.memoryLog, manifestStat(paths.memoryLog))
  rememberManifest(key, { files, dirMtimeMs })
  return files
}

function serializeManifest(files: Map<string, ManifestFile>): string {
  const ordered = [...files.values()].sort((left, right) => left.path.localeCompare(right.path))
  return JSON.stringify(ordered)
}

function sourceManifest(paths: DurablePaths): string {
  const key = resolve(paths.sessions)
  const dirMtimeMs = dirMtimeOf(paths.sessions)
  const files = new Map<string, ManifestFile>()
  for (const id of sessionDirNames(paths)) {
    const file = paths.eventsFile(id)
    files.set(file, manifestStat(file))
  }
  files.set(paths.memoryLog, manifestStat(paths.memoryLog))
  rememberManifest(key, { files, dirMtimeMs })
  return serializeManifest(files)
}

function saveManifest(db: SqlDatabase, paths: DurablePaths, touched?: string): void {
  const files = manifestFiles(paths)
  if (touched !== undefined) files.set(touched, manifestStat(touched))
  else files.set(paths.memoryLog, manifestStat(paths.memoryLog))
  db.prepare("INSERT INTO store_state(key, value) VALUES ('manifest', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
    .run(serializeManifest(files))
}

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

export interface SessionContextRead {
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
    const record = { ...event, seq } as SessionEvent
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

  appendToolResult(input: { callId: string; name: string; ok: boolean; output: string }): SessionEvent {
    return this.append(makeToolResult(input))
  }

  appendMemoryWrite(input: { memoryId: string; kind: string; text: string }): SessionEvent {
    return this.append(makeMemoryWrite(input))
  }

  appendMemoryRecall(input: { memoryIds: string[]; query: string; text?: string }): SessionEvent {
    return this.append(makeMemoryRecall(input))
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

  turnAck(): number | undefined {
    const handle = openStore(this.paths)
    if (handle === undefined) return undefined
    try {
      const row = handle.db.prepare("SELECT value FROM store_state WHERE key = ?").get(TURN_ACK_KEY) as
        | Record<string, unknown>
        | undefined
      if (row === undefined) return undefined
      const value = Number(row.value)
      return Number.isFinite(value) ? Math.trunc(value) : undefined
    } catch {
      return undefined
    }
  }

  markTurnAck(seq: number): boolean {
    if (!Number.isFinite(seq) || seq < 0) return false
    const handle = openStore(this.paths)
    if (handle === undefined) return false
    try {
      handle.db
        .prepare("INSERT INTO store_state(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
        .run(TURN_ACK_KEY, String(Math.trunc(seq)))
      return true
    } catch {
      return false
    }
  }

  lastUserEvent(): { seq: number; text: string } | undefined {
    const handle = openStore(this.paths)
    if (handle === undefined) return undefined
    try {
      const row = handle.db
        .prepare("SELECT seq, data_json FROM events WHERE session_id = ? AND type = 'user_message' ORDER BY seq DESC LIMIT 1")
        .get(this.sessionId) as Record<string, unknown> | undefined
      if (row === undefined) return undefined
      const parsed = JSON.parse(String(row.data_json)) as { text?: unknown }
      return { seq: Number(row.seq), text: typeof parsed.text === "string" ? parsed.text : "" }
    } catch {
      return undefined
    }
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
    const handle = openStore(this.paths)
    if (handle === undefined) return undefined
    try {
      return handle.db
        .prepare("SELECT event_count, last_seq, updated_at FROM sessions WHERE session_id = ?")
        .get(this.sessionId) as Record<string, unknown> | undefined
    } catch {
      return undefined
    }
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
      cache.store === storeEpoch &&
      cache.rebuild === rebuildEpoch &&
      cache.maxTableSeq !== undefined
    ) {
      const grown = readSessionEventsSince(this.paths, this.sessionId, cache.maxTableSeq + 1, "grow")
      if (grown !== undefined) {
        const fresh = grown.events.filter(isSessionEvent)
        if (fresh.length === 0) {
          this.contextCache = { ...cache, store: storeEpoch, rebuild: rebuildEpoch }
          return { events: cache.events.slice(), boundary, read: "hit" }
        }
        const events = Object.freeze([...cache.events, ...fresh])
        this.contextCache = {
          events,
          from,
          store: storeEpoch,
          rebuild: rebuildEpoch,
          maxTableSeq: grown.maxTableSeq ?? cache.maxTableSeq,
        }
        return { events: events.slice(), boundary, read: "incr" }
      }
    }
    const read = readSessionEventsSince(this.paths, this.sessionId, from, "miss")
    if (read !== undefined) {
      const events = Object.freeze(read.events.filter(isSessionEvent))
      this.contextCache = { events, from, store: storeEpoch, rebuild: rebuildEpoch, maxTableSeq: read.maxTableSeq }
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
    if (cache.store !== storeEpoch) return undefined
    if (cache.rebuild !== rebuildEpoch) return undefined
    if (cache.source !== sourceSignature(this.eventsFile)) return undefined
    if (cache.dataVersion !== storeDataVersion(this.paths)) return undefined
    return cache.events
  }

  private refillEventsCache(): readonly SessionEvent[] {
    const source = sourceSignature(this.eventsFile)
    const dataVersion = storeDataVersion(this.paths)
    const read = this.replayWithMaxSeq("miss")
    const store = storeEpoch
    const rebuild = rebuildEpoch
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
    if (cache.store !== storeEpoch) return undefined
    if (cache.rebuild !== rebuildEpoch) return undefined
    const store = storeEpoch
    const rebuild = rebuildEpoch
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
    const handle = openStore(this.paths)
    if (handle === undefined) return false
    try {
      const counted = handle.db.prepare(
        "SELECT count(*) AS n FROM events WHERE session_id = ? AND seq <= ?",
      ).get(this.sessionId, watermark)
      if (Number(counted?.n ?? -1) !== cache.events.length) return false
      const row = handle.db.prepare(
        "SELECT id, ts, type FROM events WHERE session_id = ? AND seq = ?",
      ).get(this.sessionId, watermark)
      if (row === undefined) return false
      return String(row.id) === last.id && String(row.ts) === last.ts && String(row.type) === last.type
    } catch {
      return false
    }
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
      events: records.filter(isSessionEvent).map((event, slot) => ({ ...event, seq: seqOfRecord(event, slot) })),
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

  private currentMetaStamp(): { store: number; rebuild: number; source: string; dataVersion: number | undefined } {
    return {
      store: storeEpoch,
      rebuild: rebuildEpoch,
      source: sourceSignature(this.eventsFile),
      dataVersion: storeDataVersion(this.paths),
    }
  }

  private metaStampValid(): boolean {
    const stamp = this.metaStamp
    if (stamp === undefined) return false
    if (stamp.store !== storeEpoch || stamp.rebuild !== rebuildEpoch) return false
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
  const events = records.filter(isSessionEvent).map((event, slot) => ({ ...event, seq: seqOfRecord(event, slot) }))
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
  const handle = openStore(paths)
  if (handle === undefined) return out
  try {
    const rows = handle.db
      .prepare("SELECT session_id, created_at, updated_at, cwd, model, event_count, last_seq FROM sessions")
      .all() as Array<Record<string, unknown>>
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
  } catch {
    return out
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

  | { kind: "interrupted_turn"; pending: Extract<SessionEvent, { type: "assistant_pending" }> }
  | { kind: "empty" }

export function detectResumePoint(events: SessionEvent[]): ResumePoint {
  if (events.length === 0) return { kind: "empty" }
  const openCalls = new Map<string, Extract<SessionEvent, { type: "tool_call" }>>()
  for (const event of events) {
    if (event.type === "tool_call") openCalls.set(event.data.callId, event)
    if (event.type === "tool_result") openCalls.delete(event.data.callId)
  }
  let dangling: Extract<SessionEvent, { type: "tool_call" }> | undefined
  for (const event of openCalls.values()) {
    if (!dangling || event.seq > dangling.seq) dangling = event
  }
  if (dangling) return { kind: "dangling_tool_call", toolCall: dangling }

  const lastPending = [...events].reverse().find(
    (event): event is Extract<SessionEvent, { type: "assistant_pending" }> => event.type === "assistant_pending",
  )
  if (lastPending) {
    const answered = events.some((event) => event.type === "assistant_message" && event.seq > lastPending.seq)
    if (!answered) return { kind: "interrupted_turn", pending: lastPending }
  }
  return { kind: "clean" }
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
