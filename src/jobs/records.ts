import type { DatabaseSync } from "node:sqlite"
import type { JobState, JobView } from "./store.ts"

export interface JobRecord {
  id: string
  state: JobState
  task: string
  cwd: string
  model: string
  focusId?: string
  repo?: string
  dispatchKind?: string
  startedAt: string
  queuedAt?: number
  exitedAt?: string
  code?: number | null
  signal?: string | null
  elapsedMs: number
  updatedAt: string
}

export interface ListJobRecordsOptions {
  limit?: number
  offset?: number
  state?: string
  focusId?: string
}

export function jobRecordFromView(
  view: JobView,
  extra: { repo?: string; dispatchKind?: string; queuedAt?: number; now?: Date } = {},
): JobRecord {
  return {
    id: view.id,
    state: view.state,
    task: view.task,
    cwd: view.cwd,
    model: view.model,
    ...(view.focusId === undefined ? {} : { focusId: view.focusId }),
    ...(extra.repo === undefined ? {} : { repo: extra.repo }),
    ...(extra.dispatchKind === undefined ? {} : { dispatchKind: extra.dispatchKind }),
    startedAt: view.startedAt,
    ...(extra.queuedAt === undefined ? {} : { queuedAt: extra.queuedAt }),
    ...(view.exitedAt === undefined ? {} : { exitedAt: view.exitedAt }),
    ...(view.code === undefined ? {} : { code: view.code }),
    ...(view.signal === undefined ? {} : { signal: view.signal }),
    elapsedMs: view.elapsedMs,
    updatedAt: (extra.now ?? new Date()).toISOString(),
  }
}

export function syncJobRecord(db: DatabaseSync, record: JobRecord): JobRecord {
  db.prepare(
    "INSERT INTO jobs(id, state, task, cwd, model, focus_id, repo, dispatch_kind, started_at, queued_at, exited_at, code, signal, elapsed_ms, updated_at) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
      "ON CONFLICT(id) DO UPDATE SET " +
      "state = excluded.state, task = excluded.task, cwd = excluded.cwd, model = excluded.model, " +
      "focus_id = COALESCE(excluded.focus_id, jobs.focus_id), " +
      "repo = COALESCE(excluded.repo, jobs.repo), " +
      "dispatch_kind = COALESCE(excluded.dispatch_kind, jobs.dispatch_kind), " +
      "started_at = excluded.started_at, " +
      "queued_at = COALESCE(excluded.queued_at, jobs.queued_at), " +
      "exited_at = COALESCE(excluded.exited_at, jobs.exited_at), " +
      "code = COALESCE(excluded.code, jobs.code), " +
      "signal = COALESCE(excluded.signal, jobs.signal), " +
      "elapsed_ms = excluded.elapsed_ms, updated_at = excluded.updated_at",
  ).run(
    record.id,
    record.state,
    record.task,
    record.cwd,
    record.model,
    record.focusId ?? null,
    record.repo ?? null,
    record.dispatchKind ?? null,
    record.startedAt,
    record.queuedAt ?? null,
    record.exitedAt ?? null,
    record.code ?? null,
    record.signal ?? null,
    record.elapsedMs,
    record.updatedAt,
  )
  return record
}

export function listJobRecords(db: DatabaseSync, opts: ListJobRecordsOptions = {}): JobRecord[] {
  const clauses: string[] = []
  const params: Array<string | number> = []
  if (typeof opts.state === "string" && opts.state !== "") {
    clauses.push("state = ?")
    params.push(opts.state)
  }
  if (typeof opts.focusId === "string" && opts.focusId !== "") {
    clauses.push("focus_id = ?")
    params.push(opts.focusId)
  }
  const where = clauses.length === 0 ? "" : ` WHERE ${clauses.join(" AND ")}`
  const limit = typeof opts.limit === "number" && Number.isFinite(opts.limit) ? Math.max(0, Math.floor(opts.limit)) : 0
  const offset = typeof opts.offset === "number" && Number.isFinite(opts.offset) ? Math.max(0, Math.floor(opts.offset)) : 0
  const tail = ` ORDER BY started_at DESC, rowid DESC LIMIT ? OFFSET ?`
  const rows = db.prepare(`SELECT * FROM jobs${where}${tail}`).all(...params, limit > 0 ? limit : -1, offset) as unknown[]
  return rows.map(mapJobRecord)
}

function mapJobRecord(raw: unknown): JobRecord {
  const row = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {}
  const record: JobRecord = {
    id: String(row.id ?? ""),
    state: String(row.state ?? "exited") as JobState,
    task: String(row.task ?? ""),
    cwd: String(row.cwd ?? ""),
    model: String(row.model ?? ""),
    startedAt: String(row.started_at ?? ""),
    elapsedMs: numberOr(row.elapsed_ms, 0),
    updatedAt: String(row.updated_at ?? ""),
  }
  if (typeof row.focus_id === "string" && row.focus_id !== "") record.focusId = row.focus_id
  if (typeof row.repo === "string" && row.repo !== "") record.repo = row.repo
  if (typeof row.dispatch_kind === "string" && row.dispatch_kind !== "") record.dispatchKind = row.dispatch_kind
  if (typeof row.queued_at === "number") record.queuedAt = row.queued_at
  if (typeof row.exited_at === "string" && row.exited_at !== "") record.exitedAt = row.exited_at
  if (typeof row.code === "number" || row.code === null) record.code = row.code
  if (typeof row.signal === "string" || row.signal === null) record.signal = row.signal
  return record
}

function numberOr(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback
}
