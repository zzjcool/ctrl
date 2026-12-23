import type { MemoryDb, MemoryRowData } from "./store-sqlite.ts"

export type { MemoryDb, MemoryRowData } from "./store-sqlite.ts"

const FOCUS_STATE_EVENTS_DDL = `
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

const UNSETTLED_FOCUS_SQL =
  "SELECT * FROM focus WHERE state IS NULL OR (state <> 'done' AND state <> 'dropped')"

const FOCUS_COLUMN_CACHE = new WeakMap<MemoryDb, Set<string>>()

function focusTableColumns(db: MemoryDb): MemoryRowData[] {
  return db.prepare("PRAGMA table_info(focus)").all()
}

function focusHasColumn(db: MemoryDb, column: string): boolean {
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

const FOCUS_PROGRESS_COLUMNS = ["plan", "stage", "checkpoint"]

interface FocusWatchdogWrite {
  renewals: number
  nextCheckAt: string | null
  note: string | null
}

export type FocusWatchdogPatch = FocusWatchdogWrite | "reset"

interface FocusRowWrite {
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
  if (focusHasColumn(db, "created_at")) {
    columns.push("created_at")
    values.push(row.stamp)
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

function updateFocusWatchdogRow(db: MemoryDb, row: { id: string } & FocusWatchdogWrite): void {
  db.prepare("UPDATE focus SET watchdog_renewals = ?, next_check_at = ?, watchdog_note = ? WHERE id = ?").run(
    row.renewals,
    row.nextCheckAt,
    row.note,
    row.id,
  )
}

interface FocusDeliveryRowWrite {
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

export function clearFocusDeliveryRow(db: MemoryDb, id: string): void {
  if (!focusHasColumn(db, "delivered_at")) return
  db.prepare("UPDATE focus SET delivered_at = NULL, acked_at = NULL, acked_by = NULL, notice_seq = NULL, notice_summary = NULL WHERE id = ?").run(id)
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

export function readFocusArchiveRow(db: MemoryDb, table: string, id: string): MemoryRowData | undefined {
  return db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(id)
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
  db.exec("BEGIN IMMEDIATE")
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

function ensureFocusStateEventsTable(db: MemoryDb): void {
  if (FOCUS_STATE_EVENTS_READY.has(db)) return
  db.exec(FOCUS_STATE_EVENTS_DDL)
  FOCUS_STATE_EVENTS_READY.add(db)
}

interface FocusStateEventRowWrite {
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

export function listFocusIdRowsByParentProposal(db: MemoryDb, proposalId: string): MemoryRowData[] {
  return db
    .prepare("SELECT id FROM focus WHERE parent_proposal_id = ? ORDER BY updated_at ASC, id ASC")
    .all(proposalId)
}
