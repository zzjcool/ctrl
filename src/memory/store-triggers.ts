import type { MemoryDb, MemoryRowData } from "./store-sqlite.ts"

export interface TriggerRow {
  id: string
  name: string
  kind: string
  expr: string
  timezone: string | null
  enabled: number
  template_json: string
  overlap: string
  catch_up: string
  grace_ms: number | null
  max_runs_per_day: number | null
  notify_failures: number
  next_run_at: string | null
  last_run_at: string | null
  last_status: string | null
  last_error: string | null
  failure_streak: number
  created_by: string
  created_at: string
  updated_at: string
}

export interface TriggerRunRow {
  id: string
  trigger_id: string
  scheduled_for: string
  claimed_at: string
  finished_at: string | null
  focus_id: string | null
  status: string
  skip_reason: string | null
  error: string | null
  duration_ms: number
  manual: number
}

export interface TriggerUsageSummaryRow {
  calls: number
  prompt_tokens: number
  completion_tokens: number
}

export type TriggerRunRowPatch = Partial<Omit<TriggerRunRow, "id">> & { id: string }

const TRIGGERS_DDL = `
CREATE TABLE IF NOT EXISTS triggers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('cron','every','once')),
  expr TEXT NOT NULL,
  timezone TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  template_json TEXT NOT NULL,
  overlap TEXT NOT NULL DEFAULT 'skip',
  catch_up TEXT NOT NULL DEFAULT 'skip',
  grace_ms INTEGER,
  max_runs_per_day INTEGER,
  notify_failures INTEGER NOT NULL DEFAULT 1,
  next_run_at TEXT,
  last_run_at TEXT,
  last_status TEXT,
  last_error TEXT,
  failure_streak INTEGER NOT NULL DEFAULT 0,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS triggers_due ON triggers(enabled, next_run_at);

CREATE TABLE IF NOT EXISTS trigger_runs (
  id TEXT PRIMARY KEY,
  trigger_id TEXT NOT NULL REFERENCES triggers(id) ON DELETE CASCADE,
  scheduled_for TEXT NOT NULL,
  claimed_at TEXT NOT NULL,
  finished_at TEXT,
  focus_id TEXT,
  status TEXT NOT NULL,
  skip_reason TEXT,
  error TEXT,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  manual INTEGER NOT NULL DEFAULT 0,
  UNIQUE(trigger_id, scheduled_for)
);

CREATE INDEX IF NOT EXISTS trigger_runs_trigger_time ON trigger_runs(trigger_id, scheduled_for DESC);
CREATE INDEX IF NOT EXISTS trigger_runs_focus ON trigger_runs(focus_id);
`

const TRIGGER_UPDATE_FIELDS = [
  "name",
  "kind",
  "expr",
  "timezone",
  "enabled",
  "template_json",
  "overlap",
  "catch_up",
  "grace_ms",
  "max_runs_per_day",
  "notify_failures",
  "next_run_at",
  "last_run_at",
  "last_status",
  "last_error",
  "failure_streak",
  "created_by",
  "created_at",
  "updated_at",
] as const

const RUN_UPDATE_FIELDS = [
  "trigger_id",
  "scheduled_for",
  "claimed_at",
  "finished_at",
  "focus_id",
  "status",
  "skip_reason",
  "error",
  "duration_ms",
  "manual",
] as const

function textOf(value: unknown): string {
  return typeof value === "string" ? value : value === null || value === undefined ? "" : String(value)
}

function nullableText(value: unknown): string | null {
  return typeof value === "string" ? value : null
}

function intOf(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) return Math.trunc(value)
  if (typeof value === "bigint") return Number(value)
  const parsed = typeof value === "string" ? Number.parseInt(value, 10) : Number.NaN
  return Number.isFinite(parsed) ? Math.trunc(parsed) : 0
}

function nullableInt(value: unknown): number | null {
  if (value === null || value === undefined) return null
  if (typeof value === "number" && Number.isFinite(value)) return Math.trunc(value)
  if (typeof value === "bigint") return Number(value)
  const parsed = typeof value === "string" ? Number.parseInt(value, 10) : Number.NaN
  return Number.isFinite(parsed) ? Math.trunc(parsed) : null
}

function triggerRowOf(raw: MemoryRowData): TriggerRow {
  return {
    id: textOf(raw.id),
    name: textOf(raw.name),
    kind: textOf(raw.kind),
    expr: textOf(raw.expr),
    timezone: nullableText(raw.timezone),
    enabled: intOf(raw.enabled),
    template_json: textOf(raw.template_json),
    overlap: textOf(raw.overlap),
    catch_up: textOf(raw.catch_up),
    grace_ms: nullableInt(raw.grace_ms),
    max_runs_per_day: nullableInt(raw.max_runs_per_day),
    notify_failures: intOf(raw.notify_failures),
    next_run_at: nullableText(raw.next_run_at),
    last_run_at: nullableText(raw.last_run_at),
    last_status: nullableText(raw.last_status),
    last_error: nullableText(raw.last_error),
    failure_streak: intOf(raw.failure_streak),
    created_by: textOf(raw.created_by),
    created_at: textOf(raw.created_at),
    updated_at: textOf(raw.updated_at),
  }
}

function triggerRunRowOf(raw: MemoryRowData): TriggerRunRow {
  return {
    id: textOf(raw.id),
    trigger_id: textOf(raw.trigger_id),
    scheduled_for: textOf(raw.scheduled_for),
    claimed_at: textOf(raw.claimed_at),
    finished_at: nullableText(raw.finished_at),
    focus_id: nullableText(raw.focus_id),
    status: textOf(raw.status),
    skip_reason: nullableText(raw.skip_reason),
    error: nullableText(raw.error),
    duration_ms: intOf(raw.duration_ms),
    manual: intOf(raw.manual),
  }
}

function tableExists(db: MemoryDb, table: string): boolean {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Array<Record<string, unknown>>
  return columns.length > 0
}

function hasColumn(db: MemoryDb, table: string, column: string): boolean {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Array<Record<string, unknown>>
  return columns.some((row) => String(row.name ?? "") === column)
}

function addColumnIfMissing(db: MemoryDb, table: string, column: string): void {
  if (hasColumn(db, table, column)) return
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} TEXT`)
}

export function ensureTriggersTables(db: MemoryDb): void {
  db.exec(TRIGGERS_DDL)
}

export function ensureTriggerColumns(db: MemoryDb): void {
  for (const table of ["focus", "focus_archive"]) {
    if (!tableExists(db, table)) continue
    addColumnIfMissing(db, table, "trigger_id")
    addColumnIfMissing(db, table, "trigger_name")
  }
}

export function ensureUsageTriggerColumn(db: MemoryDb): void {
  if (tableExists(db, "usage")) {
    addColumnIfMissing(db, "usage", "trigger_id")
    db.exec("CREATE INDEX IF NOT EXISTS usage_trigger_ts ON usage(trigger_id, ts)")
  }
  if (tableExists(db, "llm_requests")) {
    addColumnIfMissing(db, "llm_requests", "trigger_id")
    db.exec("CREATE INDEX IF NOT EXISTS llm_requests_trigger_ts ON llm_requests(trigger_id, ts)")
  }
}

export function insertTriggerRow(db: MemoryDb, row: TriggerRow): void {
  db.prepare(
    "INSERT INTO triggers(id, name, kind, expr, timezone, enabled, template_json, overlap, catch_up, " +
      "grace_ms, max_runs_per_day, notify_failures, next_run_at, last_run_at, last_status, last_error, " +
      "failure_streak, created_by, created_at, updated_at) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(
    row.id,
    row.name,
    row.kind,
    row.expr,
    row.timezone ?? null,
    row.enabled ?? 1,
    row.template_json,
    row.overlap ?? "skip",
    row.catch_up ?? "skip",
    row.grace_ms ?? null,
    row.max_runs_per_day ?? null,
    row.notify_failures ?? 1,
    row.next_run_at ?? null,
    row.last_run_at ?? null,
    row.last_status ?? null,
    row.last_error ?? null,
    row.failure_streak ?? 0,
    row.created_by,
    row.created_at,
    row.updated_at,
  )
}

export function readTriggerRow(db: MemoryDb, id: string): TriggerRow | undefined {
  const raw = db.prepare("SELECT * FROM triggers WHERE id = ?").get(id) as MemoryRowData | undefined
  return raw === undefined ? undefined : triggerRowOf(raw)
}

export function listTriggerRows(db: MemoryDb): TriggerRow[] {
  const rows = db
    .prepare(
      "SELECT * FROM triggers ORDER BY CASE WHEN next_run_at IS NULL THEN 1 ELSE 0 END ASC, " +
        "next_run_at ASC, name ASC, id ASC",
    )
    .all() as MemoryRowData[]
  return rows.map(triggerRowOf)
}

export function updateTriggerRow(db: MemoryDb, row: TriggerRow): void {
  const assignments: string[] = []
  const values: Array<string | number | null> = []
  for (const field of TRIGGER_UPDATE_FIELDS) {
    const value = row[field]
    if (value === undefined) continue
    assignments.push(`${field} = ?`)
    values.push(value)
  }
  if (assignments.length === 0) return
  values.push(row.id)
  db.prepare(`UPDATE triggers SET ${assignments.join(", ")} WHERE id = ?`).run(...values)
}

export function deleteTriggerRow(db: MemoryDb, id: string): void {
  db.prepare("DELETE FROM trigger_runs WHERE trigger_id = ?").run(id)
  db.prepare("DELETE FROM triggers WHERE id = ?").run(id)
}

export function insertTriggerRunRow(db: MemoryDb, row: TriggerRunRow): void {
  db.prepare(
    "INSERT INTO trigger_runs(id, trigger_id, scheduled_for, claimed_at, finished_at, focus_id, status, " +
      "skip_reason, error, duration_ms, manual) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(
    row.id,
    row.trigger_id,
    row.scheduled_for,
    row.claimed_at,
    row.finished_at ?? null,
    row.focus_id ?? null,
    row.status,
    row.skip_reason ?? null,
    row.error ?? null,
    row.duration_ms ?? 0,
    row.manual ?? 0,
  )
}

export function updateTriggerRunRow(db: MemoryDb, row: TriggerRunRowPatch): void {
  const assignments: string[] = []
  const values: Array<string | number | null> = []
  for (const field of RUN_UPDATE_FIELDS) {
    const value = row[field]
    if (value === undefined) continue
    assignments.push(`${field} = ?`)
    values.push(value)
  }
  if (assignments.length === 0) return
  values.push(row.id)
  db.prepare(`UPDATE trigger_runs SET ${assignments.join(", ")} WHERE id = ?`).run(...values)
}

export function readTriggerRunRow(db: MemoryDb, id: string): TriggerRunRow | undefined {
  const raw = db.prepare("SELECT * FROM trigger_runs WHERE id = ?").get(id) as MemoryRowData | undefined
  return raw === undefined ? undefined : triggerRunRowOf(raw)
}

export function listTriggerRunRows(db: MemoryDb, triggerId: string, limit: number): TriggerRunRow[] {
  const count = Number.isFinite(limit) ? Math.max(0, Math.trunc(limit)) : 50
  const rows = db
    .prepare("SELECT * FROM trigger_runs WHERE trigger_id = ? ORDER BY scheduled_for DESC, rowid DESC LIMIT ?")
    .all(triggerId, count) as MemoryRowData[]
  return rows.map(triggerRunRowOf)
}

export const listTriggerRowRuns = listTriggerRunRows

export function listTriggerRunsByScheduled(db: MemoryDb, triggerId: string, scheduledFor: string): TriggerRunRow[] {
  const rows = db
    .prepare("SELECT * FROM trigger_runs WHERE trigger_id = ? AND scheduled_for = ? ORDER BY claimed_at ASC, rowid ASC")
    .all(triggerId, scheduledFor) as MemoryRowData[]
  return rows.map(triggerRunRowOf)
}

export function readTriggerRunByScheduled(
  db: MemoryDb,
  triggerId: string,
  scheduledFor: string,
): TriggerRunRow | undefined {
  return listTriggerRunsByScheduled(db, triggerId, scheduledFor)[0]
}

export function listDueTriggerRows(db: MemoryDb, nowIso: string, limit: number): TriggerRow[] {
  const count = Number.isFinite(limit) ? Math.max(0, Math.trunc(limit)) : 50
  const rows = db
    .prepare(
      "SELECT * FROM triggers WHERE enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= ? " +
        "ORDER BY next_run_at ASC, name ASC, id ASC LIMIT ?",
    )
    .all(nowIso, count) as MemoryRowData[]
  return rows.map(triggerRowOf)
}

export function countTriggerCreatedRunsBetween(
  db: MemoryDb,
  triggerId: string,
  sinceIso: string,
  untilIso: string,
): number {
  const row = db
    .prepare(
      "SELECT count(*) AS n FROM trigger_runs WHERE trigger_id = ? AND status = 'created' " +
        "AND scheduled_for >= ? AND scheduled_for < ?",
    )
    .get(triggerId, sinceIso, untilIso)
  return intOf(row?.n)
}

export function findLiveFocusByTriggerRow(db: MemoryDb, triggerId: string): MemoryRowData | undefined {
  return db
    .prepare(
      "SELECT * FROM focus WHERE source = 'focus_actor' AND trigger_id = ? " +
        "AND actor_state NOT IN ('done', 'dropped') ORDER BY updated_at DESC, id ASC LIMIT 1",
    )
    .get(triggerId)
}

export function listInterruptedTriggerRunRows(db: MemoryDb): TriggerRunRow[] {
  const rows = db
    .prepare("SELECT * FROM trigger_runs WHERE status = 'created' AND focus_id IS NULL ORDER BY claimed_at ASC, id ASC")
    .all() as MemoryRowData[]
  return rows.map(triggerRunRowOf)
}

export function triggerUsageSummaryRow(db: MemoryDb, triggerId: string): TriggerUsageSummaryRow | undefined {
  try {
    const row = db
      .prepare(
        "SELECT count(*) AS calls, COALESCE(sum(prompt_tokens), 0) AS prompt_tokens, " +
          "COALESCE(sum(completion_tokens), 0) AS completion_tokens FROM usage WHERE trigger_id = ?",
      )
      .get(triggerId)
    const calls = intOf(row?.calls)
    if (calls === 0) return undefined
    return {
      calls,
      prompt_tokens: intOf(row?.prompt_tokens),
      completion_tokens: intOf(row?.completion_tokens),
    }
  } catch {
    return undefined
  }
}
