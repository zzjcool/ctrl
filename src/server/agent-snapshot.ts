import { existsSync, readFileSync, statSync } from "node:fs"
import { createRequire } from "node:module"
import type { DatabaseSync } from "node:sqlite"
import { detectResumePoint, eventVersionOf, isSessionEvent, resolvePaths, storeFile } from "../engine/durable.ts"
import type { ResumePoint, SessionEvent } from "../engine/durable.ts"
import { sessionChars } from "../memory/events.ts"
import type { LogEvent } from "../memory/events.ts"
import { windowInfo } from "../memory/window.ts"
import { timed } from "../shared/slow-op.ts"

export const RESUME_TAIL = 50

export const SNAPSHOT_BUSY_TIMEOUT_MS = 100

const SESSION_ROW_SQL =
  "SELECT created_at, updated_at, cwd, model, event_count, last_seq FROM sessions WHERE session_id = ?"

const LAST_COMPACTION_SQL =
  "SELECT seq, data_json FROM events WHERE session_id = ? AND type = 'compaction' ORDER BY seq DESC LIMIT 1"

const WINDOW_SQL = "SELECT seq, type, data_json FROM events WHERE session_id = ? AND seq >= ? ORDER BY seq"

const RESUME_TAIL_SQL =
  "SELECT id, seq, ts, type, v, data_json FROM events WHERE session_id = ? ORDER BY seq DESC LIMIT ?"

const FALLBACK_MODEL = "workbuddy/hy4-preview-ioa"

export interface AgentSnapshotSession {
  sessionId: string
  createdAt: string
  updatedAt: string
  cwd: string
  model: string
  eventCount: number
  lastSeq: number
}

export interface AgentSnapshot {
  session: AgentSnapshotSession
  resumePoint: ResumePoint
  context: { windowStart: number; chars: number }
}

interface SessionRow {
  created_at: unknown
  updated_at: unknown
  cwd: unknown
  model: unknown
  event_count: unknown
  last_seq: unknown
}

interface EventRow {
  id: unknown
  seq: unknown
  ts: unknown
  type: unknown
  v: unknown
  data_json: unknown
}

interface SnapshotSqliteModule {
  DatabaseSync?: new (path: string, options?: { readOnly?: boolean; timeout?: number }) => DatabaseSync
}

const require = createRequire(import.meta.url)
let snapshotSqlite: SnapshotSqliteModule | undefined
try {
  snapshotSqlite = require("node:sqlite") as SnapshotSqliteModule
} catch {

  snapshotSqlite = undefined
}

export function openSnapshotDb(file: string): DatabaseSync | undefined {
  const DatabaseSync = snapshotSqlite?.DatabaseSync
  if (DatabaseSync === undefined) return undefined
  if (!existsSync(file)) return undefined
  try {
    return new DatabaseSync(file, { readOnly: true, timeout: SNAPSHOT_BUSY_TIMEOUT_MS })
  } catch {
    return undefined
  }
}

export function readAgentSnapshotAt(home: string | undefined, sessionId: string): AgentSnapshot | undefined {
  const db = openSnapshotDb(storeFile(resolvePaths(home)))
  if (db === undefined) return undefined
  try {
    return readAgentSnapshot(db, sessionId)
  } catch {
    return undefined
  } finally {
    try {
      db.close()
    } catch {

    }
  }
}

export const SNAPSHOT_POOL_MAX = 4

interface PooledHandle {
  db: DatabaseSync
  identity: string
}

export class SnapshotPool {
  private readonly handles = new Map<string, PooledHandle>()

  open(file: string): DatabaseSync | undefined {
    const identity = fileIdentity(file)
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
    if (cached !== undefined) {
      this.evict(file)
      try {
        cached.db.close()
      } catch {

      }
    }
    const db = openSnapshotDb(file)
    if (db === undefined) return undefined
    while (this.handles.size >= SNAPSHOT_POOL_MAX) {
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
    } catch {

    }
  }
}

function fileIdentity(file: string): string | undefined {
  try {
    const info = statSync(file)
    return `${info.ino}:${info.size}:${Math.floor(info.mtimeMs)}`
  } catch {
    return undefined
  }
}

export function readAgentSnapshotWith(
  pool: SnapshotPool,
  home: string | undefined,
  sessionId: string,
): AgentSnapshot | undefined {
  const db = pool.open(storeFile(resolvePaths(home)))
  if (db === undefined) return undefined
  try {
    return readAgentSnapshot(db, sessionId)
  } catch {
    return undefined
  }
}

export function readAgentSnapshot(db: DatabaseSync, sessionId: string): AgentSnapshot | undefined {
  const row = timed("snapshot.session", () => db.prepare(SESSION_ROW_SQL).get(sessionId) as SessionRow | undefined)
  if (row === undefined) return undefined
  const windowStart = readWindowStart(db, sessionId)
  return {
    session: {
      sessionId,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
      cwd: String(row.cwd),
      model: String(row.model),
      eventCount: Number(row.event_count),
      lastSeq: Number(row.last_seq),
    },
    resumePoint: readResumePoint(db, sessionId),
    context: { windowStart, chars: sessionChars(readWindowEvents(db, sessionId, windowStart)) },
  }
}

function readWindowStart(db: DatabaseSync, sessionId: string): number {
  const row = db.prepare(LAST_COMPACTION_SQL).get(sessionId) as EventRow | undefined
  if (row === undefined) return 0
  const first = (parseData(row.data_json) as { firstKeptSeq?: unknown }).firstKeptSeq
  const parsed = typeof first === "number" && Number.isFinite(first) ? Math.trunc(first) : 0
  return Math.max(0, Math.min(parsed, Number(row.seq) + 1))
}

function readWindowEvents(db: DatabaseSync, sessionId: string, windowStart: number): LogEvent[] {
  const rows = timed("snapshot.window", () => db.prepare(WINDOW_SQL).all(sessionId, windowStart) as unknown as EventRow[])
  return rows.map((row) => ({ seq: Number(row.seq), type: String(row.type), data: parseData(row.data_json) }))
}

function readResumePoint(db: DatabaseSync, sessionId: string): ResumePoint {
  const rows = timed("snapshot.resume", () => db.prepare(RESUME_TAIL_SQL).all(sessionId, RESUME_TAIL) as unknown as EventRow[])
  if (rows.length === 0) return { kind: "empty" }
  const answered = new Set<string>()
  let dangling: Extract<SessionEvent, { type: "tool_call" }> | undefined
  let pending: Extract<SessionEvent, { type: "assistant_pending" }> | undefined
  for (const row of rows) {
    const event = toEvent(row)
    if (event.type === "tool_result") {
      answered.add(event.data.callId)
      continue
    }
    if (event.type === "tool_call" && dangling === undefined && !answered.has(event.data.callId)) {
      dangling = event
      continue
    }
    if (event.type === "assistant_pending" && pending === undefined) pending = event
  }
  if (dangling !== undefined) return { kind: "dangling_tool_call", toolCall: dangling }
  if (pending !== undefined) {
    const answeredTurn = rows.some((row) => Number(row.seq) > pending.seq && row.type === "assistant_message")
    if (!answeredTurn) return { kind: "interrupted_turn", pending }
  }
  return { kind: "clean" }
}

function toEvent(row: EventRow): SessionEvent {
  return {
    id: String(row.id),
    seq: Number(row.seq),
    ts: String(row.ts),
    v: eventVersionOf(row),
    type: String(row.type),
    data: parseData(row.data_json),
  } as unknown as SessionEvent
}

function parseData(value: unknown): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(String(value))
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {}
  } catch {
    return {}
  }
}

export function readAgentSnapshotFromLog(home: string | undefined, sessionId: string): AgentSnapshot | undefined {
  const file = resolvePaths(home).eventsFile(sessionId)
  if (!existsSync(file)) return undefined
  const events = readLogEvents(file)
  const created = events.find((event) => event.type === "session_created")
  const createdData = created?.type === "session_created" ? created.data : undefined
  const window = windowInfo(events)
  return {
    session: {
      sessionId,
      createdAt: created?.ts ?? events[0]?.ts ?? new Date(0).toISOString(),
      updatedAt: events.at(-1)?.ts ?? created?.ts ?? new Date(0).toISOString(),
      cwd: createdData?.cwd ?? process.cwd(),
      model: createdData?.model ?? process.env.PI_DURABLE_MODEL ?? FALLBACK_MODEL,
      eventCount: events.length,
      lastSeq: events.length - 1,
    },
    resumePoint: detectResumePoint(events),
    context: { windowStart: window.windowStart, chars: window.chars },
  }
}

function readLogEvents(file: string): SessionEvent[] {
  let raw: string
  try {
    raw = readFileSync(file, "utf8")
  } catch {
    return []
  }
  const events: SessionEvent[] = []
  for (const line of raw.split("\n")) {
    if (line.trim() === "") continue
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      continue
    }
    if (!isSessionEvent(parsed)) continue
    events.push({ ...parsed, seq: events.length })
  }
  return events
}
