import { existsSync, mkdirSync, readdirSync, statSync } from "node:fs"
import { createRequire } from "node:module"
import { join, resolve } from "node:path"
import {
  EventBodies,
  archivedAway,
  readEventMetaRows,
  storeArchiveMarks,
  writeStoreArchiveMarks,
  type EventMetaRow,
} from "./event-rows.ts"
import { eventVersionOf } from "./event-version.ts"
import type { SessionEvent } from "./types.ts"

type SqlValue = string | number | null

export interface SqlStatement {
  run(...values: SqlValue[]): unknown
  get(...values: SqlValue[]): Record<string, unknown> | undefined
  all(...values: SqlValue[]): Record<string, unknown>[]
}

export interface SqlDatabase {
  exec(sql: string): void
  prepare(sql: string): SqlStatement
  close(): void
}

interface SqlOpenOptions {
  readOnly?: boolean
  timeout?: number
}

type DatabaseSyncConstructor = new (path: string, options?: SqlOpenOptions) => SqlDatabase

interface SqliteModule {
  DatabaseSync?: DatabaseSyncConstructor
}

const require = createRequire(import.meta.url)

let sqliteModule: SqliteModule | undefined
try {
  sqliteModule = require("node:sqlite") as SqliteModule
} catch {

  sqliteModule = undefined
}

export interface StorePaths {
  home: string
  sessions: string
}

export interface StoreHandle {
  db: SqlDatabase
  file: string
}

export type StoreRow = Record<string, unknown>

export function storeFile(paths: StorePaths): string {
  return join(paths.home, "store.sqlite")
}

const handles = new Map<string, StoreHandle>()

let storeEpoch = 0

let rebuildEpoch = 0

export function storeEpochOf(): number {
  return storeEpoch
}

export function rebuildEpochOf(): number {
  return rebuildEpoch
}

function bumpRebuildEpoch(): void {
  rebuildEpoch += 1
}

export function storeIdentity(paths: StorePaths): string {
  try {
    const info = statSync(storeFile(paths))
    return `${info.ino}:${info.birthtimeMs}`
  } catch {
    return "absent"
  }
}

export function openStore(paths: StorePaths): StoreHandle | undefined {
  const DatabaseSync = sqliteModule?.DatabaseSync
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

export function closeStore(paths?: StorePaths): void {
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

export function openReadOnlyStore(file: string, timeoutMs: number): SqlDatabase | undefined {
  const DatabaseSync = sqliteModule?.DatabaseSync
  if (DatabaseSync === undefined) return undefined
  if (!existsSync(file)) return undefined
  try {
    return new DatabaseSync(file, { readOnly: true, timeout: timeoutMs })
  } catch {
    return undefined
  }
}

interface ReadOnlyHandle {
  db: SqlDatabase
  identity: string
}

export class ReadOnlyStorePool {
  private readonly handles = new Map<string, ReadOnlyHandle>()
  private readonly limit: number
  private readonly timeoutMs: number

  constructor(limit: number, timeoutMs: number) {
    this.limit = limit
    this.timeoutMs = timeoutMs
  }

  open(file: string): SqlDatabase | undefined {
    const identity = readOnlyIdentity(file)
    if (identity === undefined) {
      this.evict(file)
      return undefined
    }
    const cached = this.handles.get(file)
    if (cached !== undefined && cached.identity === identity) {
      this.handles.delete(file)
      this.handles.set(file, cached)
      return cached.db
    }
    if (cached !== undefined) this.evict(file)
    const db = openReadOnlyStore(file, this.timeoutMs)
    if (db === undefined) return undefined
    while (this.handles.size >= this.limit) {
      const oldest = this.handles.keys().next()
      if (oldest.done === true) break
      this.evict(oldest.value)
    }
    this.handles.set(file, { db, identity })
    return db
  }

  close(): void {
    for (const handle of [...this.handles.values()]) {
      try {
        handle.db.close()
      } catch {
        continue
      }
    }
    this.handles.clear()
  }

  size(): number {
    return this.handles.size
  }

  private evict(file: string): void {
    const handle = this.handles.get(file)
    if (handle === undefined) return
    this.handles.delete(file)
    try {
      handle.db.close()
    } catch {}
  }
}

function readOnlyIdentity(file: string): string | undefined {
  try {
    const info = statSync(file)
    return `${info.ino}:${info.size}:${Math.floor(info.mtimeMs)}`
  } catch {
    return undefined
  }
}

export function storeDataVersion(paths: StorePaths): number | undefined {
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

export function readStateValue(paths: StorePaths, key: string): unknown {
  const handle = openStore(paths)
  if (handle === undefined) return undefined
  try {
    return handle.db.prepare("SELECT value FROM store_state WHERE key = ?").get(key)?.value
  } catch {
    return undefined
  }
}

export function writeStateValue(paths: StorePaths, key: string, value: string): boolean {
  const handle = openStore(paths)
  if (handle === undefined) return false
  try {
    handle.db
      .prepare("INSERT INTO store_state(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(key, value)
    return true
  } catch {
    return false
  }
}

const CONTEXT_EVENTS_SQL =
  "SELECT id, seq, ts, type, v, data_json FROM events WHERE session_id = ? AND seq >= ? AND type <> 'assistant_pending' ORDER BY seq"

const WINDOW_EVENTS_SQL =
  "SELECT id, seq, ts, type, v, data_json FROM events WHERE session_id = ? AND seq >= ? ORDER BY seq LIMIT ?"

export function readContextEventRows(
  paths: StorePaths,
  sessionId: string,
  fromSeq: number,
): StoreRow[] | undefined {
  const handle = openStore(paths)
  if (handle === undefined) return undefined
  try {
    return handle.db.prepare(CONTEXT_EVENTS_SQL).all(sessionId, fromSeq) as StoreRow[]
  } catch {
    return undefined
  }
}

export function readEventWindow(
  paths: StorePaths,
  sessionId: string,
  from: number,
  limit: number,
): { rows: StoreRow[]; total: number } | undefined {
  const handle = openStore(paths)
  if (handle === undefined) return undefined
  try {
    const counted = handle.db.prepare("SELECT count(*) AS n FROM events WHERE session_id = ?").get(sessionId)
    const rows = handle.db.prepare(WINDOW_EVENTS_SQL).all(sessionId, from, limit) as StoreRow[]
    return { rows, total: Number(counted?.n ?? 0) }
  } catch {
    return undefined
  }
}

export function readSessionSummaryRows(
  paths: StorePaths,
  sessionId: string,
): { count: number; first: StoreRow | undefined; created: StoreRow | undefined; last: StoreRow | undefined } | undefined {
  const handle = openStore(paths)
  if (handle === undefined) return undefined
  try {
    const counted = handle.db.prepare("SELECT count(*) AS n FROM events WHERE session_id = ?").get(sessionId)
    const count = Number(counted?.n ?? 0)
    if (!Number.isFinite(count) || count <= 0) return { count: 0, first: undefined, created: undefined, last: undefined }
    const first = handle.db.prepare("SELECT ts FROM events WHERE session_id = ? ORDER BY seq LIMIT 1").get(sessionId)
    const created = handle.db
      .prepare("SELECT ts, data_json FROM events WHERE session_id = ? AND type = 'session_created' ORDER BY seq LIMIT 1")
      .get(sessionId)
    const last = handle.db
      .prepare("SELECT seq, ts FROM events WHERE session_id = ? ORDER BY seq DESC LIMIT 1")
      .get(sessionId)
    return { count, first, created, last }
  } catch {
    return undefined
  }
}

export function readSessionIndexRow(paths: StorePaths, sessionId: string): StoreRow | undefined {
  const handle = openStore(paths)
  if (handle === undefined) return undefined
  try {
    return handle.db
      .prepare("SELECT event_count, last_seq, updated_at FROM sessions WHERE session_id = ?")
      .get(sessionId) as StoreRow | undefined
  } catch {
    return undefined
  }
}

export function listSessionIndexRows(paths: StorePaths): StoreRow[] | undefined {
  const handle = openStore(paths)
  if (handle === undefined) return undefined
  try {
    return handle.db
      .prepare("SELECT session_id, created_at, updated_at, cwd, model, event_count, last_seq FROM sessions")
      .all() as StoreRow[]
  } catch {
    return undefined
  }
}

export function readPrefixCheck(
  paths: StorePaths,
  sessionId: string,
  watermark: number,
): { count: number; row: StoreRow | undefined } | undefined {
  const handle = openStore(paths)
  if (handle === undefined) return undefined
  try {
    const counted = handle.db
      .prepare("SELECT count(*) AS n FROM events WHERE session_id = ? AND seq <= ?")
      .get(sessionId, watermark)
    const row = handle.db
      .prepare("SELECT id, ts, type FROM events WHERE session_id = ? AND seq = ?")
      .get(sessionId, watermark)
    return { count: Number(counted?.n ?? -1), row }
  } catch {
    return undefined
  }
}

export function readLastEventOfType(paths: StorePaths, sessionId: string, type: string): StoreRow | undefined {
  const handle = openStore(paths)
  if (handle === undefined) return undefined
  try {
    return handle.db
      .prepare("SELECT seq, ts, data_json FROM events WHERE session_id = ? AND type = ? ORDER BY seq DESC LIMIT 1")
      .get(sessionId, type) as StoreRow | undefined
  } catch {
    return undefined
  }
}

const SNAPSHOT_SESSION_SQL =
  "SELECT created_at, updated_at, cwd, model, event_count, last_seq FROM sessions WHERE session_id = ?"

const SNAPSHOT_COMPACTION_SQL =
  "SELECT seq, data_json FROM events WHERE session_id = ? AND type = 'compaction' ORDER BY seq DESC LIMIT 1"

const SNAPSHOT_WINDOW_SQL = "SELECT seq, type, data_json FROM events WHERE session_id = ? AND seq >= ? ORDER BY seq"

const SNAPSHOT_RESUME_SQL =
  "SELECT id, seq, ts, type, v, data_json FROM events WHERE session_id = ? ORDER BY seq DESC LIMIT ?"

export function readSnapshotSessionRow(db: SqlDatabase, sessionId: string): StoreRow | undefined {
  return db.prepare(SNAPSHOT_SESSION_SQL).get(sessionId)
}

export function readSnapshotCompactionRow(db: SqlDatabase, sessionId: string): StoreRow | undefined {
  return db.prepare(SNAPSHOT_COMPACTION_SQL).get(sessionId)
}

export function readSnapshotWindowRows(db: SqlDatabase, sessionId: string, fromSeq: number): StoreRow[] {
  return db.prepare(SNAPSHOT_WINDOW_SQL).all(sessionId, fromSeq)
}

export function readSnapshotResumeRows(db: SqlDatabase, sessionId: string, limit: number): StoreRow[] {
  return db.prepare(SNAPSHOT_RESUME_SQL).all(sessionId, limit)
}

export function readStoreEventMetaRows(
  paths: StorePaths,
  sessionId: string,
  afterSeq?: number,
): EventMetaRow[] | undefined {
  const handle = openStore(paths)
  if (handle === undefined) return undefined
  return readEventMetaRows(handle.db, sessionId, afterSeq)
}

export function eventBodies(paths: StorePaths, sessionId: string): EventBodies {
  return new EventBodies(() => openStore(paths)?.db, sessionId)
}

export function syncStoreEvent(paths: StorePaths, sessionId: string, event: SessionEvent): void {
  const handle = openForSync(paths)
  if (!handle) return
  try {
    writeEvent(handle.db, sessionId, event)
    saveManifest(handle.db, paths, eventsFileOf(paths, sessionId))
  } catch {

  }
}

export function eventsFileOf(paths: StorePaths, sessionId: string): string {
  return join(paths.sessions, sessionId, "events.jsonl")
}

export type RebuildSource = { sessions: { sessionId: string; events: SessionEvent[] }[]; events: number }

type RebuildSourceReader = (paths: StorePaths) => RebuildSource

let rebuildSource: RebuildSourceReader = () => ({ sessions: [], events: 0 })

export function configureRebuildSource(read: RebuildSourceReader): void {
  rebuildSource = read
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
      type TEXT NOT NULL, data_json TEXT NOT NULL, v INTEGER NOT NULL DEFAULT 1, PRIMARY KEY(session_id, seq)
    );
    DROP TABLE IF EXISTS memories;
    CREATE TABLE IF NOT EXISTS store_state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  `)
  try { db.exec("ALTER TABLE events ADD COLUMN v INTEGER NOT NULL DEFAULT 1") } catch {  }
}

function openWithoutRefresh(paths: StorePaths): StoreHandle | undefined {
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

function ensureFresh(paths: StorePaths, handle: StoreHandle): void {
  const current = handle.db.prepare("SELECT value FROM store_state WHERE key = 'manifest'").get()
  if (current?.value !== sourceManifest(paths)) rebuild(paths, handle)
}

function openForSync(paths: StorePaths): StoreHandle | undefined {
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

function rebuild(paths: StorePaths, handle: StoreHandle): { sessions: number; events: number } {
  bumpRebuildEpoch()
  const source = rebuildSource(paths)
  const db = handle.db
  db.exec("BEGIN IMMEDIATE")
  try {
    db.exec("DELETE FROM events; DELETE FROM sessions;")
    const marks = storeArchiveMarks(db)
    for (const session of source.sessions) {
      const kept = session.events.filter((event) => !archivedAway(marks, session.sessionId, event.seq))
      for (const event of kept) writeEvent(db, session.sessionId, event)
      writeSessionMeta(db, session.sessionId, kept)
    }
    db.exec("COMMIT")
    db.prepare("INSERT INTO store_state(key, value) VALUES ('manifest', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
      .run(sourceManifest(paths))
  } catch (error) {
    try { db.exec("ROLLBACK") } catch {  }
    throw error
  }
  return { sessions: source.sessions.length, events: source.events }
}

function writeEvent(db: SqlDatabase, sessionId: string, event: SessionEvent): void {
  db.prepare(
    "INSERT INTO events(session_id, seq, id, ts, type, data_json, v) VALUES (?, ?, ?, ?, ?, ?, ?) " +
    "ON CONFLICT(session_id, seq) DO UPDATE SET id=excluded.id, ts=excluded.ts, type=excluded.type, data_json=excluded.data_json, v=excluded.v",
  ).run(sessionId, event.seq, event.id, event.ts, event.type, JSON.stringify(event.data), eventVersionOf(event))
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

export function sessionDirNames(paths: StorePaths): string[] {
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

function manifestFiles(paths: StorePaths): Map<string, ManifestFile> {
  const key = resolve(paths.sessions)
  const dirMtimeMs = dirMtimeOf(paths.sessions)
  const cached = manifestCache.get(key)
  if (cached !== undefined && cached.dirMtimeMs === dirMtimeMs) return cached.files
  const files = new Map<string, ManifestFile>()
  for (const id of sessionDirNames(paths)) {
    const file = eventsFileOf(paths, id)
    files.set(file, manifestStat(file))
  }
  rememberManifest(key, { files, dirMtimeMs })
  return files
}

function serializeManifest(files: Map<string, ManifestFile>): string {
  const ordered = [...files.values()].sort((left, right) => left.path.localeCompare(right.path))
  return JSON.stringify(ordered)
}

function sourceManifest(paths: StorePaths): string {
  const key = resolve(paths.sessions)
  const dirMtimeMs = dirMtimeOf(paths.sessions)
  const files = new Map<string, ManifestFile>()
  for (const id of sessionDirNames(paths)) {
    const file = eventsFileOf(paths, id)
    files.set(file, manifestStat(file))
  }
  rememberManifest(key, { files, dirMtimeMs })
  return serializeManifest(files)
}

function saveManifest(db: SqlDatabase, paths: StorePaths, touched?: string): void {
  const files = manifestFiles(paths)
  if (touched !== undefined) files.set(touched, manifestStat(touched))
  db.prepare("INSERT INTO store_state(key, value) VALUES ('manifest', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
    .run(serializeManifest(files))
}
