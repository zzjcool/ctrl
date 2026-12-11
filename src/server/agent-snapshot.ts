import { existsSync, readFileSync, closeSync, fstatSync, openSync, readSync } from "node:fs"
import { detectResumePoint, eventVersionOf, isSessionEvent, resolvePaths, storeFile } from "../engine/durable.ts"
import type { ResumePoint, SessionEvent } from "../engine/durable.ts"
import { durableRunInFlight } from "../engine/durable/host.ts"
import {
  ReadOnlyStorePool,
  openReadOnlyStore,
  readSnapshotCompactionRow,
  readSnapshotResumeRows,
  readSnapshotSessionRow,
  readSnapshotWindowRows,
  type SqlDatabase,
  type StoreRow,
} from "../engine/log-store.ts"
import { sessionChars } from "../memory/events.ts"
import type { LogEvent } from "../memory/events.ts"
import { windowInfo } from "../memory/window.ts"
import { timed } from "../shared/slow-op.ts"

export const RESUME_TAIL = 50

export const SNAPSHOT_BUSY_TIMEOUT_MS = 100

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

export function openSnapshotDb(file: string): SqlDatabase | undefined {
  return openReadOnlyStore(file, SNAPSHOT_BUSY_TIMEOUT_MS)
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
    } catch {}
  }
}

export const SNAPSHOT_POOL_MAX = 4

export class SnapshotPool {
  private readonly handles = new ReadOnlyStorePool(SNAPSHOT_POOL_MAX, SNAPSHOT_BUSY_TIMEOUT_MS)

  open(file: string): SqlDatabase | undefined {
    return this.handles.open(file)
  }

  close(): void {
    this.handles.close()
  }

  size(): number {
    return this.handles.size()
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

export function readAgentSnapshot(db: SqlDatabase, sessionId: string): AgentSnapshot | undefined {
  const row = timed("snapshot.session", () => readSnapshotSessionRow(db, sessionId))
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

function readWindowStart(db: SqlDatabase, sessionId: string): number {
  const row = readSnapshotCompactionRow(db, sessionId)
  if (row === undefined) return 0
  const first = (parseData(row.data_json) as { firstKeptSeq?: unknown }).firstKeptSeq
  const parsed = typeof first === "number" && Number.isFinite(first) ? Math.trunc(first) : 0
  return Math.max(0, Math.min(parsed, Number(row.seq) + 1))
}

function readWindowEvents(db: SqlDatabase, sessionId: string, windowStart: number): LogEvent[] {
  const rows = timed("snapshot.window", () => readSnapshotWindowRows(db, sessionId, windowStart))
  return rows.map((row) => ({ seq: Number(row.seq), type: String(row.type), data: parseData(row.data_json) }))
}

function readResumePoint(db: SqlDatabase, sessionId: string): ResumePoint {
  const rows = timed("snapshot.resume", () => readSnapshotResumeRows(db, sessionId, RESUME_TAIL))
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

function toEvent(row: StoreRow): SessionEvent {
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

export async function withDurableInterrupt(home: string, snapshot: AgentSnapshot): Promise<AgentSnapshot> {
  if (snapshot.resumePoint.kind !== "clean") return snapshot
  if (!lastEventAsks(snapshot.session.sessionId, home)) return snapshot
  if (!(await durableRunInFlight(home))) return snapshot
  return { ...snapshot, resumePoint: { kind: "interrupted_turn" } }
}

const TAIL_BYTES = 65_536

function lastEventAsks(sessionId: string, home: string): boolean {
  for (const line of readFileTail(resolvePaths(home).eventsFile(sessionId)).split("\n").reverse()) {
    if (line.trim() === "") continue
    try {
      const parsed: unknown = JSON.parse(line)
      return isSessionEvent(parsed) && parsed.type === "user_message"
    } catch {
      return false
    }
  }
  return false
}

function readFileTail(file: string): string {
  let handle: number | undefined
  try {
    handle = openSync(file, "r")
    const size = fstatSync(handle).size
    const start = Math.max(0, size - TAIL_BYTES)
    const buffer = Buffer.alloc(size - start)
    readSync(handle, buffer, 0, buffer.length, start)
    return buffer.toString("utf8")
  } catch {
    return ""
  } finally {
    if (handle !== undefined) closeQuietly(handle)
  }
}

function closeQuietly(handle: number): void {
  try {
    closeSync(handle)
  } catch {
    return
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
