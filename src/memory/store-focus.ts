import type { MemoryDb, MemoryRowData } from "./store-sqlite.ts"

export type { MemoryDb, MemoryRowData } from "./store-sqlite.ts"

export const FOCUS_EVENTS_DDL = `
CREATE TABLE IF NOT EXISTS focus_events (
  id TEXT PRIMARY KEY,
  at TEXT NOT NULL,
  focus_id TEXT NOT NULL,
  from_stage TEXT,
  to_stage TEXT,
  stage_index INTEGER,
  stage_total INTEGER,
  type TEXT
);

CREATE INDEX IF NOT EXISTS focus_events_focus ON focus_events(focus_id, at);
`

export const FOCUS_STATE_EVENTS_DDL = `
CREATE TABLE IF NOT EXISTS focus_state_events (
  id TEXT PRIMARY KEY,
  at TEXT NOT NULL,
  focus_id TEXT NOT NULL,
  from_state TEXT,
  to_state TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS focus_state_events_at ON focus_state_events(at);
CREATE INDEX IF NOT EXISTS focus_state_events_focus ON focus_state_events(focus_id, at);
`

export const UNSETTLED_FOCUS_SQL =
  "SELECT * FROM focus WHERE state IS NULL OR (state <> 'done' AND state <> 'dropped')"

const FOCUS_COLUMN_CACHE = new WeakMap<MemoryDb, Set<string>>()

export function focusTableColumns(db: MemoryDb): MemoryRowData[] {
  return db.prepare("PRAGMA table_info(focus)").all()
}

export function focusHasColumn(db: MemoryDb, column: string): boolean {
  const cached = FOCUS_COLUMN_CACHE.get(db)
  if (cached !== undefined) return cached.has(column)
  const found = new Set<string>()
  try {
    for (const row of focusTableColumns(db)) found.add(String(row.name ?? ""))
  } catch {
    found.clear()
  }
  FOCUS_COLUMN_CACHE.set(db, found)
  return found.has(column)
}

export const FOCUS_PROGRESS_COLUMNS = ["plan", "stage", "checkpoint"]

export interface FocusWatchdogWrite {
  renewals: number
  nextCheckAt: string | null
  note: string | null
}

export type FocusWatchdogPatch = FocusWatchdogWrite | "reset"

export interface FocusRowWrite {
  id: string
  text: string
  title: string | null
  state: string
  stamp: string
  source: string
  seq: number | null
  evidence: string | null
  accept: string | null
  checks: string | null
  why: string | null
  reason: string | null
  blockedBy: string | null
  parent: string | null
  key: string | null
  dispatchKind: string | null
  repo: string | null
  parentProposalId: string | null
  kind: string | null
  schedule: string | null
  progress: readonly (string | null)[]
  releaseKey?: boolean
  deliveredAt?: string | null
  ackedAt?: string | null
  noticeSeq?: number | null
  noticeSummary?: string | null
  watchdog?: FocusWatchdogPatch
}

export function insertFocusRow(db: MemoryDb, row: FocusRowWrite): void {
  const columns = [
    "id",
    "text",
    "title",
    "state",
    "updated_at",
    "source",
    "seq",
    "evidence",
    "accept",
    "checks",
    "why",
    "reason",
    "blocked_by",
    "parent",
    "key",
    "dispatch_kind",
    "repo",
    "kind",
    "schedule",
    ...FOCUS_PROGRESS_COLUMNS,
  ]
  const values: Array<string | number | null> = [
    row.id,
    row.text,
    row.title,
    row.state,
    row.stamp,
    row.source,
    row.seq,
    row.evidence,
    row.accept,
    row.checks,
    row.why,
    row.reason,
    row.blockedBy,
    row.parent,
    row.key,
    row.dispatchKind,
    row.repo,
    row.kind,
    row.schedule,
    ...row.progress,
  ]
  if (focusHasColumn(db, "parent_proposal_id")) {
    columns.push("parent_proposal_id")
    values.push(row.parentProposalId)
  }
  if (focusHasColumn(db, "delivered_at")) {
    columns.push("delivered_at", "acked_at", "notice_seq", "notice_summary")
    values.push(row.deliveredAt ?? null, row.ackedAt ?? null, row.noticeSeq ?? null, row.noticeSummary ?? null)
  }
  const placeholders = columns.map(() => "?").join(", ")
  db.prepare(`INSERT INTO focus(${columns.join(", ")}) VALUES (${placeholders})`).run(...values)
  if (row.watchdog !== undefined && row.watchdog !== "reset") {
    updateFocusWatchdogRow(db, { id: row.id, ...row.watchdog })
  }
}

export function updateFocusRow(db: MemoryDb, row: FocusRowWrite): void {
  const assignments = [
    "text = ?",
    "title = COALESCE(?, title)",
    "state = ?",
    "updated_at = ?",
    "source = ?",
    "seq = ?",
    "evidence = ?",
    "accept = ?",
    "checks = ?",
    "why = ?",
    "reason = ?",
    "blocked_by = ?",
    "parent = ?",
    "key = CASE WHEN ? THEN NULL ELSE COALESCE(?, key) END",
    "dispatch_kind = COALESCE(?, dispatch_kind)",
    "repo = COALESCE(?, repo)",
    "kind = COALESCE(?, kind)",
    "schedule = CASE WHEN ? = '' THEN NULL ELSE COALESCE(NULLIF(?, ''), schedule) END",
  ]
  const values: Array<string | number | null> = [
    row.text,
    row.title,
    row.state,
    row.stamp,
    row.source,
    row.seq,
    row.evidence,
    row.accept,
    row.checks,
    row.why,
    row.reason,
    row.blockedBy,
    row.parent,
    row.releaseKey === true ? 1 : 0,
    row.key,
    row.dispatchKind,
    row.repo,
    row.kind,
    row.schedule,
    row.schedule,
  ]
  for (const [index, name] of FOCUS_PROGRESS_COLUMNS.entries()) {
    assignments.push(`${name} = CASE WHEN ? = '' THEN NULL ELSE COALESCE(NULLIF(?, ''), ${name}) END`)
    values.push(row.progress[index] ?? null, row.progress[index] ?? null)
  }
  if (focusHasColumn(db, "parent_proposal_id")) {
    assignments.push("parent_proposal_id = COALESCE(?, parent_proposal_id)")
    values.push(row.parentProposalId)
  }
  if (focusHasColumn(db, "delivered_at")) {
    assignments.push(
      "delivered_at = COALESCE(?, delivered_at)",
      "acked_at = COALESCE(?, acked_at)",
      "notice_seq = COALESCE(?, notice_seq)",
      "notice_summary = COALESCE(?, notice_summary)",
    )
    values.push(row.deliveredAt ?? null, row.ackedAt ?? null, row.noticeSeq ?? null, row.noticeSummary ?? null)
  }
  if (focusHasColumn(db, "next_check_at")) {
    if (row.watchdog === "reset") {
      assignments.push("next_check_at = NULL", "watchdog_renewals = 0", "watchdog_note = NULL")
    } else if (row.watchdog !== undefined) {
      assignments.push("next_check_at = ?", "watchdog_renewals = ?", "watchdog_note = ?")
      values.push(row.watchdog.nextCheckAt, row.watchdog.renewals, row.watchdog.note)
    }
  }
  db.prepare(`UPDATE focus SET ${assignments.join(", ")} WHERE id = ?`).run(...values, row.id)
}

export function updateFocusWatchdogRow(db: MemoryDb, row: { id: string } & FocusWatchdogWrite): void {
  db.prepare("UPDATE focus SET watchdog_renewals = ?, next_check_at = ?, watchdog_note = ? WHERE id = ?").run(
    row.renewals,
    row.nextCheckAt,
    row.note,
    row.id,
  )
}

export interface FocusDeliveryRowWrite {
  id: string
  deliveredAt: string
  noticeSeq: number | null
  noticeSummary: string | null
}

export function updateFocusDeliveryRow(db: MemoryDb, row: FocusDeliveryRowWrite): void {
  db.prepare(
    "UPDATE focus SET delivered_at = ?, notice_seq = COALESCE(?, notice_seq), notice_summary = COALESCE(?, notice_summary) WHERE id = ?",
  ).run(row.deliveredAt, row.noticeSeq, row.noticeSummary, row.id)
}

export function updateFocusAckRow(db: MemoryDb, id: string, ackedAt: string, actor: string): void {
  db.prepare("UPDATE focus SET acked_at = ?, acked_by = ? WHERE id = ?").run(ackedAt, actor, id)
}

export function listFocusDeliveryRows(db: MemoryDb): MemoryRowData[] {
  return db.prepare("SELECT * FROM focus WHERE delivered_at IS NOT NULL AND delivered_at <> ''").all()
}

export function listFocusRows(db: MemoryDb, includeDone: boolean): MemoryRowData[] {
  if (includeDone) return db.prepare("SELECT * FROM focus").all()
  return db.prepare(UNSETTLED_FOCUS_SQL).all()
}

export function readFocusRow(db: MemoryDb, id: string): MemoryRowData | undefined {
  return db.prepare("SELECT * FROM focus WHERE id = ?").get(id)
}

export function listFocusParentRows(db: MemoryDb): MemoryRowData[] {
  return db.prepare("SELECT id, parent FROM focus WHERE parent IS NOT NULL AND parent <> ''").all()
}

export function countUnsettledFocusRows(db: MemoryDb): unknown {
  return db
    .prepare("SELECT count(*) AS n FROM focus WHERE state IS NULL OR (state <> 'done' AND state <> 'dropped')")
    .get()?.n
}

export function unsettledFocusCount(db: MemoryDb): number {
  const raw = countUnsettledFocusRows(db)
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : 0
  const row = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {}
  const n = typeof row.n === "number" ? row.n : Number.parseInt(String(row.n ?? ""), 10)
  return Number.isFinite(n) ? n : 0
}

export function listGoalChildStateRows(db: MemoryDb, goalId: string): MemoryRowData[] {
  return db.prepare("SELECT state FROM focus WHERE parent = ? ORDER BY id").all(goalId)
}

export function listRearmableFocusRows(db: MemoryDb): MemoryRowData[] {
  return db
    .prepare("SELECT * FROM focus WHERE state = 'done' AND schedule IS NOT NULL AND trim(schedule) <> ''")
    .all()
}

export function listUnsettledGoalRows(db: MemoryDb): MemoryRowData[] {
  return db
    .prepare(
      "SELECT * FROM focus WHERE kind = 'goal' AND (state IS NULL OR (state <> 'done' AND state <> 'dropped'))",
    )
    .all()
}

export function updateFocusWhyRow(db: MemoryDb, id: string, why: string | null): void {
  db.prepare("UPDATE focus SET why = ? WHERE id = ?").run(why, id)
}

export function listPendingFocusSourceRows(db: MemoryDb): MemoryRowData[] {
  return db
    .prepare("SELECT id, parent, blocked_by, schedule FROM focus WHERE state IS NULL OR (state <> 'done' AND state <> 'dropped')")
    .all()
}

export function listScheduledFocusIdRows(db: MemoryDb): MemoryRowData[] {
  return db.prepare("SELECT id FROM focus WHERE schedule IS NOT NULL AND trim(schedule) <> ''").all()
}

export function listQuestionFocusIdRows(db: MemoryDb): MemoryRowData[] {
  return db.prepare("SELECT DISTINCT focus_id FROM questions WHERE focus_id IS NOT NULL AND focus_id <> ''").all()
}

export function focusTableColumnNames(db: MemoryDb): string[] {
  return focusTableColumns(db)
    .map((row) => String(row.name ?? ""))
    .filter((name) => name !== "")
}

function tableColumnNames(db: MemoryDb, table: string): string[] {
  return db
    .prepare(`PRAGMA table_info(${table})`)
    .all()
    .map((row) => String(row.name ?? ""))
    .filter((name) => name !== "")
}

export function ensureFocusArchiveShape(db: MemoryDb, table: string, names: readonly string[]): void {
  db.exec(`CREATE TABLE IF NOT EXISTS ${table} (archived_at TEXT NOT NULL)`)
  const existing = new Set(tableColumnNames(db, table))
  for (const name of names) {
    if (!existing.has(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} TEXT`)
  }
  db.exec(`CREATE INDEX IF NOT EXISTS focus_archive_at ON ${table}(archived_at)`)
}

export function listArchiveCandidateRows(db: MemoryDb, cutoff: string): MemoryRowData[] {
  return db
    .prepare(
      "SELECT * FROM focus WHERE (state = 'done' OR state = 'dropped') AND updated_at IS NOT NULL AND updated_at <> '' AND updated_at < ?",
    )
    .all(cutoff)
}

export function readFocusArchiveRows(db: MemoryDb, table: string, limit: number): MemoryRowData[] {
  return db.prepare(`SELECT * FROM ${table} ORDER BY archived_at DESC, rowid DESC LIMIT ?`).all(limit)
}

export function insertFocusArchiveRow(
  db: MemoryDb,
  table: string,
  columns: readonly string[],
  values: ReadonlyArray<string | number | null>,
): void {
  const placeholders = columns.map(() => "?").join(", ")
  db.prepare(`INSERT OR REPLACE INTO ${table}(${columns.join(", ")}) VALUES (${placeholders})`).run(...values)
}

export function deleteFocusRow(db: MemoryDb, id: string): void {
  db.prepare("DELETE FROM focus WHERE id = ?").run(id)
}

export function transaction(db: MemoryDb, fn: () => void): void {
  db.exec("BEGIN")
  try {
    fn()
    db.exec("COMMIT")
  } catch (error) {
    try {
      db.exec("ROLLBACK")
    } catch {

    }
    throw error
  }
}

const FOCUS_STATE_EVENTS_READY = new WeakSet<MemoryDb>()

export function ensureFocusEventsTable(db: MemoryDb): void {
  db.exec(FOCUS_EVENTS_DDL)
  const columns = db.prepare("PRAGMA table_info(focus_events)").all()
  const hasType = columns.some((row) => String(row.name ?? "") === "type")
  if (!hasType) db.exec("ALTER TABLE focus_events ADD COLUMN type TEXT")
}

export function ensureFocusStateEventsTable(db: MemoryDb): void {
  if (FOCUS_STATE_EVENTS_READY.has(db)) return
  db.exec(FOCUS_STATE_EVENTS_DDL)
  FOCUS_STATE_EVENTS_READY.add(db)
}

export interface FocusStateEventRowWrite {
  id: string
  at: string
  focusId: string
  from: string | null
  to: string
}

export function insertFocusStateEventRow(db: MemoryDb, row: FocusStateEventRowWrite): void {
  ensureFocusStateEventsTable(db)
  db.prepare(
    "INSERT INTO focus_state_events(id, at, focus_id, from_state, to_state) VALUES (?, ?, ?, ?, ?)",
  ).run(row.id, row.at, row.focusId, row.from, row.to)
}

export interface FocusStateCountRow {
  to_state: string
  n: number
}

export function backfillFocusStateEvents(db: MemoryDb): void {
  const columns = db.prepare("PRAGMA table_info(focus)").all()
  if (columns.length === 0) return
  ensureFocusStateEventsTable(db)
  db.prepare(
    "INSERT INTO focus_state_events(id, at, focus_id, from_state, to_state) " +
      "SELECT 'fse-backfill-' || f.id, f.updated_at, f.id, NULL, f.state FROM focus f " +
      "WHERE f.state IN ('done', 'dropped') AND f.updated_at IS NOT NULL AND f.updated_at <> '' " +
      "AND NOT EXISTS (SELECT 1 FROM focus_state_events e WHERE e.focus_id = f.id)",
  ).run()
}

export function countFocusStateEvents(db: MemoryDb, states: readonly string[], since: string, until: string): Map<string, number> {
  ensureFocusStateEventsTable(db)
  const counts = new Map<string, number>()
  if (states.length === 0) return counts
  const marks = states.map(() => "?").join(", ")
  const rows = db
    .prepare(
      `SELECT to_state, count(*) AS n FROM focus_state_events WHERE to_state IN (${marks}) AND at >= ? AND at < ? GROUP BY to_state`,
    )
    .all(...states, since, until) as unknown[]
  for (const raw of rows) {
    const row = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {}
    const state = typeof row.to_state === "string" ? row.to_state : ""
    const n = typeof row.n === "number" ? row.n : Number.parseInt(String(row.n ?? ""), 10)
    if (state !== "" && Number.isFinite(n)) counts.set(state, n)
  }
  return counts
}

export function insertFocusEventRow(
  db: MemoryDb,
  row: { id: string; at: string; focusId: string; type: string },
): void {
  db.prepare("INSERT INTO focus_events(id, at, focus_id, type) VALUES (?, ?, ?, ?)").run(
    row.id,
    row.at,
    row.focusId,
    row.type,
  )
}

export function listFocusResumeEventRows(db: MemoryDb, focusId: string, type: string, since: string): MemoryRowData[] {
  return db
    .prepare(
      "SELECT id, at, focus_id FROM focus_events WHERE focus_id = ? AND type = ? AND at >= ? ORDER BY at DESC, rowid DESC",
    )
    .all(focusId, type, since)
}

export function insertFocusStageEventRow(
  db: MemoryDb,
  row: {
    id: string
    at: string
    focusId: string
    from: string | null
    to: string | null
    index: number | null
    total: number
  },
): void {
  db.prepare(
    "INSERT INTO focus_events(id, at, focus_id, from_stage, to_stage, stage_index, stage_total) VALUES (?, ?, ?, ?, ?, ?, ?)",
  ).run(row.id, row.at, row.focusId, row.from, row.to, row.index, row.total)
}

export function listFocusStageEventRows(db: MemoryDb, focusId: string, limit: number): MemoryRowData[] {
  return db
    .prepare(
      "SELECT id, at, focus_id, from_stage, to_stage, stage_index, stage_total FROM focus_events " +
        "WHERE focus_id = ? AND (type IS NULL OR type <> 'resume') ORDER BY at DESC, rowid DESC LIMIT ?",
    )
    .all(focusId, limit)
}

export function listFocusIdRowsByParentProposal(db: MemoryDb, proposalId: string): MemoryRowData[] {
  return db
    .prepare("SELECT id FROM focus WHERE parent_proposal_id = ? ORDER BY updated_at ASC, id ASC")
    .all(proposalId)
}

export interface FocusOriginRowWrite {
  focusId: string
  seq: number
  createdAt: string
}

export function insertFocusOriginRow(db: MemoryDb, row: FocusOriginRowWrite): void {
  db.prepare("INSERT OR IGNORE INTO focus_origins(focus_id, seq, created_at) VALUES (?, ?, ?)").run(
    row.focusId,
    row.seq,
    row.createdAt,
  )
}

export function listFocusOriginRows(db: MemoryDb, focusId: string): MemoryRowData[] {
  return db.prepare("SELECT focus_id, seq FROM focus_origins WHERE focus_id = ? ORDER BY seq ASC").all(focusId)
}

export function listFocusOriginIndexRows(db: MemoryDb): MemoryRowData[] {
  return db.prepare("SELECT focus_id, seq FROM focus_origins ORDER BY focus_id ASC, seq ASC").all()
}

export function listFocusIdRowsByOriginSeq(db: MemoryDb, seq: number): MemoryRowData[] {
  return db.prepare("SELECT focus_id FROM focus_origins WHERE seq = ? ORDER BY focus_id ASC").all(seq)
}

export interface FocusRevisionRowWrite {
  id: string
  focusId: string
  seq: number | null
  kind: string
  text: string
  status: string
  deliveredJobId: string | null
  createdAt: string
  consumedAt: string | null
}

export function insertFocusRevisionRow(db: MemoryDb, row: FocusRevisionRowWrite): void {
  db.prepare(
    "INSERT INTO focus_revisions(id, focus_id, seq, kind, text, status, delivered_job_id, created_at, consumed_at) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(row.id, row.focusId, row.seq, row.kind, row.text, row.status, row.deliveredJobId, row.createdAt, row.consumedAt)
}

export function writeFocusRevisionRow(db: MemoryDb, row: FocusRevisionRowWrite): void {
  db.prepare(
    "UPDATE focus_revisions SET status = ?, delivered_job_id = ?, consumed_at = ? WHERE id = ?",
  ).run(row.status, row.deliveredJobId, row.consumedAt, row.id)
}

export function readFocusRevisionRow(db: MemoryDb, id: string): MemoryRowData | undefined {
  return db.prepare("SELECT * FROM focus_revisions WHERE id = ?").get(id)
}

export function listFocusRevisionRows(
  db: MemoryDb,
  focusId: string,
  statuses?: readonly string[],
): MemoryRowData[] {
  if (statuses === undefined || statuses.length === 0) {
    return db
      .prepare("SELECT * FROM focus_revisions WHERE focus_id = ? ORDER BY created_at ASC, rowid ASC")
      .all(focusId)
  }
  const marks = statuses.map(() => "?").join(", ")
  return db
    .prepare(
      `SELECT * FROM focus_revisions WHERE focus_id = ? AND status IN (${marks}) ORDER BY created_at ASC, rowid ASC`,
    )
    .all(focusId, ...statuses)
}

export function listAllFocusRevisionRows(db: MemoryDb): MemoryRowData[] {
  return db
    .prepare("SELECT * FROM focus_revisions ORDER BY focus_id ASC, created_at ASC, rowid ASC")
    .all()
}

export function supersedeOpenFocusRevisionRows(db: MemoryDb, focusId: string): number {
  const result = db
    .prepare("UPDATE focus_revisions SET status = 'superseded' WHERE focus_id = ? AND status IN ('pending', 'steered')")
    .run(focusId)
  return Number(result.changes)
}

export function listPendingFocusRevisionCountRows(db: MemoryDb): MemoryRowData[] {
  return db
    .prepare("SELECT focus_id, count(*) AS n FROM focus_revisions WHERE status = 'pending' GROUP BY focus_id")
    .all()
}

export function updateFocusLeaseRow(
  db: MemoryDb,
  row: { id: string; jobId: string | null; until: string | null; attempt: number },
): void {
  db.prepare("UPDATE focus SET lease_job_id = ?, lease_until = ?, lease_attempt = ? WHERE id = ?").run(
    row.jobId,
    row.until,
    row.attempt,
    row.id,
  )
}

export function clearFocusLeaseRow(db: MemoryDb, id: string): void {
  db.prepare("UPDATE focus SET lease_job_id = NULL, lease_until = NULL WHERE id = ?").run(id)
}

export function focusLoopCountRow(db: MemoryDb): MemoryRowData {
  const relays = db.prepare("SELECT coalesce(sum(relay_count), 0) AS n FROM focus").get()
  const steered = db
    .prepare("SELECT count(*) AS n FROM focus_revisions WHERE delivered_job_id IS NOT NULL AND status IN ('steered', 'consumed')")
    .get()
  const fallback = db
    .prepare("SELECT count(*) AS n FROM focus_revisions WHERE delivered_job_id IS NULL AND status = 'consumed'")
    .get()
  return { relays: relays?.n, steered: steered?.n, fallback: fallback?.n }
}

export function incrementFocusRelayCountRow(db: MemoryDb, id: string): number {
  db.prepare("UPDATE focus SET relay_count = relay_count + 1 WHERE id = ?").run(id)
  const row = db.prepare("SELECT relay_count FROM focus WHERE id = ?").get(id)
  const value = row?.relay_count
  if (typeof value === "number") return value
  if (typeof value === "bigint") return Number(value)
  if (typeof value === "string") return Number.parseInt(value, 10) || 0
  return 0
}
