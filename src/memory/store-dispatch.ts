import type { MemoryDb, MemoryRowData } from "./store-sqlite.ts"
import { newPrefixedId } from "./values.ts"

export const DISPATCH_KINDS = ["focus", "worker"] as const

export type DispatchEventKind = (typeof DISPATCH_KINDS)[number]

export const DISPATCH_EVENTS_DDL = `
CREATE TABLE IF NOT EXISTS dispatch_events (
  id TEXT PRIMARY KEY,
  at TEXT NOT NULL,
  kind TEXT NOT NULL,
  focus_id TEXT,
  job_id TEXT,
  meta TEXT
);

CREATE INDEX IF NOT EXISTS dispatch_events_at ON dispatch_events(at);
CREATE INDEX IF NOT EXISTS dispatch_events_kind_at ON dispatch_events(kind, at);
`

const DISPATCH_EVENTS_READY = new WeakSet<MemoryDb>()

export function ensureDispatchEventsTable(db: MemoryDb): void {
  if (DISPATCH_EVENTS_READY.has(db)) return
  db.exec(DISPATCH_EVENTS_DDL)
  DISPATCH_EVENTS_READY.add(db)
}

export function ensureJobsStartedIndex(db: MemoryDb): void {
  const columns = db.prepare("PRAGMA table_info(jobs)").all() as Array<Record<string, unknown>>
  if (columns.length === 0) return
  db.exec("CREATE INDEX IF NOT EXISTS jobs_started ON jobs(started_at)")
}

export interface DispatchEventInput {
  kind: DispatchEventKind
  focusId?: string
  jobId?: string
  meta?: Record<string, unknown>
  at?: string
}

export interface DispatchEventRecord {
  id: string
  at: string
  kind: DispatchEventKind
  focusId?: string
  jobId?: string
  meta?: Record<string, unknown>
}

export function recordDispatchEvent(db: MemoryDb, input: DispatchEventInput): string {
  ensureDispatchEventsTable(db)
  const at = input.at ?? new Date().toISOString()
  const date = new Date(at)
  const id = newPrefixedId("dsp", Number.isFinite(date.getTime()) ? date : new Date())
  const meta = input.meta === undefined ? null : JSON.stringify(input.meta)
  db.prepare(
    "INSERT INTO dispatch_events(id, at, kind, focus_id, job_id, meta) VALUES (?, ?, ?, ?, ?, ?)",
  ).run(id, at, input.kind, input.focusId ?? null, input.jobId ?? null, meta)
  return id
}

export function countDispatchEvents(db: MemoryDb, kind: DispatchEventKind, since: string, until: string): number {
  ensureDispatchEventsTable(db)
  const row = db
    .prepare("SELECT count(*) AS n FROM dispatch_events WHERE kind = ? AND at >= ? AND at < ?")
    .get(kind, since, until) as Record<string, unknown> | undefined
  const raw = row?.n
  const parsed = typeof raw === "number" ? raw : Number.parseInt(String(raw ?? "0"), 10)
  return Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : 0
}

function parseMeta(raw: unknown): Record<string, unknown> | undefined {
  if (typeof raw !== "string" || raw.trim() === "") return undefined
  try {
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
  } catch {
    return undefined
  }
  return undefined
}

function dispatchEventFromRow(raw: MemoryRowData): DispatchEventRecord | undefined {
  const id = typeof raw.id === "string" ? raw.id : ""
  const at = typeof raw.at === "string" ? raw.at : ""
  const kind = raw.kind === "focus" || raw.kind === "worker" ? raw.kind : undefined
  if (id === "" || at === "" || kind === undefined) return undefined
  const focusId = typeof raw.focus_id === "string" && raw.focus_id !== "" ? raw.focus_id : undefined
  const jobId = typeof raw.job_id === "string" && raw.job_id !== "" ? raw.job_id : undefined
  const meta = parseMeta(raw.meta)
  return {
    id,
    at,
    kind,
    ...(focusId === undefined ? {} : { focusId }),
    ...(jobId === undefined ? {} : { jobId }),
    ...(meta === undefined ? {} : { meta }),
  }
}

export function listDispatchEvents(
  db: MemoryDb,
  opts: { kind?: DispatchEventKind; since?: string; until?: string } = {},
): DispatchEventRecord[] {
  ensureDispatchEventsTable(db)
  const clauses: string[] = []
  const values: string[] = []
  if (opts.kind !== undefined) {
    clauses.push("kind = ?")
    values.push(opts.kind)
  }
  if (opts.since !== undefined) {
    clauses.push("at >= ?")
    values.push(opts.since)
  }
  if (opts.until !== undefined) {
    clauses.push("at < ?")
    values.push(opts.until)
  }
  const where = clauses.length === 0 ? "" : ` WHERE ${clauses.join(" AND ")}`
  const rows = db.prepare(`SELECT * FROM dispatch_events${where} ORDER BY at ASC, id ASC`).all(...values) as MemoryRowData[]
  const events: DispatchEventRecord[] = []
  for (const row of rows) {
    const event = dispatchEventFromRow(row)
    if (event !== undefined) events.push(event)
  }
  return events
}
