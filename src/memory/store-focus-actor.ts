import type { MemoryDb, MemoryRowData } from "./store-sqlite.ts"

export const FOCUS_ACTOR_COLUMNS: ReadonlyArray<{ name: string; type: string }> = [
  { name: "cwd", type: "TEXT" },
  { name: "session_dir", type: "TEXT" },
  { name: "actor_status", type: "TEXT" },
  { name: "deploy_required", type: "INTEGER NOT NULL DEFAULT 0" },
  { name: "token_budget", type: "INTEGER" },
  { name: "max_steps", type: "INTEGER" },
  { name: "stage_summary", type: "TEXT" },
  { name: "stages", type: "TEXT" },
  { name: "stage_current", type: "TEXT" },
  { name: "actor_state", type: "TEXT" },
  { name: "deliverable", type: "TEXT" },
]

export const FOCUS_MESSAGES_DDL = `
CREATE TABLE IF NOT EXISTS focus_messages (
  id TEXT PRIMARY KEY,
  focus_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  sender TEXT NOT NULL,
  mode TEXT NOT NULL,
  text TEXT NOT NULL,
  meta TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS focus_messages_focus_seq ON focus_messages(focus_id, seq);
`

export function migrateFocusActorColumns(db: MemoryDb): void {
  for (const table of ["focus", "focus_archive"]) {
    const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Array<Record<string, unknown>>
    if (columns.length === 0) continue
    const existing = new Set(columns.map((row) => String(row.name ?? "")))
    for (const column of FOCUS_ACTOR_COLUMNS) {
      if (!existing.has(column.name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column.name} ${column.type}`)
    }
    if (!existing.has("state")) {
      db.exec(`UPDATE ${table} SET actor_state = 'active' WHERE actor_state IS NULL`)
      continue
    }
    db.exec(
      `UPDATE ${table} SET actor_state = CASE ` +
        "WHEN state = 'done' THEN 'done' " +
        "WHEN state = 'dropped' THEN 'dropped' " +
        "WHEN state = 'blocked' OR state = 'review' THEN 'waiting_human' " +
        "ELSE 'active' END WHERE actor_state IS NULL",
    )
  }
}

export function migrateFocusQueueColumn(db: MemoryDb): void {
  for (const table of ["focus", "focus_archive"]) {
    const info = db.prepare(`PRAGMA table_info(${table})`).all() as Array<Record<string, unknown>>
    if (info.length === 0) continue
    if (info.some((row) => String(row.name ?? "") === "queued_at")) continue
    db.exec(`ALTER TABLE ${table} ADD COLUMN queued_at TEXT`)
  }
}

export function migrateFocusDeliverableColumn(db: MemoryDb): void {
  for (const table of ["focus", "focus_archive"]) {
    const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Array<Record<string, unknown>>
    if (columns.length === 0) continue
    if (columns.some((row) => String(row.name ?? "") === "deliverable")) continue
    db.exec(`ALTER TABLE ${table} ADD COLUMN deliverable TEXT`)
  }
}

export function migrateFocusStageColumns(db: MemoryDb): void {
  const columns = [
    { name: "stages", type: "TEXT" },
    { name: "stage_current", type: "TEXT" },
  ]
  for (const table of ["focus", "focus_archive"]) {
    const info = db.prepare(`PRAGMA table_info(${table})`).all() as Array<Record<string, unknown>>
    if (info.length === 0) continue
    const existing = new Set(info.map((row) => String(row.name ?? "")))
    for (const column of columns) {
      if (!existing.has(column.name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column.name} ${column.type}`)
    }
  }
}

export function ensureFocusMessagesTable(db: MemoryDb): void {
  db.exec(FOCUS_MESSAGES_DDL)
}

export interface ActorFocusRowInsert {
  id: string
  title: string
  goal: string
  state: string
  actorState: string
  actorStatus: string
  repo: string | null
  cwd: string
  sessionDir: string
  checks: string | null
  deployRequired: number
  tokenBudget: number | null
  maxSteps: number | null
  stageSummary: string | null
  stages?: string | null
  stageCurrent?: string | null
  deliverable: string | null
  queuedAt: string | null
  why: string | null
  reason: string | null
  evidence: string | null
  updatedAt: string
  source: string
}

export function insertActorFocusRow(db: MemoryDb, row: ActorFocusRowInsert): void {
  const columns = [
    "id",
    "title",
    "text",
    "state",
    "updated_at",
    "source",
    "repo",
    "cwd",
    "session_dir",
    "checks",
    "deploy_required",
    "token_budget",
    "max_steps",
    "stage_summary",
    "stages",
    "stage_current",
    "deliverable",
    "queued_at",
    "why",
    "reason",
    "evidence",
    "actor_status",
    "actor_state",
  ]
  const values: Array<string | number | null> = [
    row.id,
    row.title,
    row.goal,
    row.state,
    row.updatedAt,
    row.source,
    row.repo,
    row.cwd,
    row.sessionDir,
    row.checks,
    row.deployRequired,
    row.tokenBudget,
    row.maxSteps,
    row.stageSummary,
    row.stages ?? null,
    row.stageCurrent ?? null,
    row.deliverable,
    row.queuedAt,
    row.why,
    row.reason,
    row.evidence,
    row.actorStatus,
    row.actorState,
  ]
  const placeholders = columns.map(() => "?").join(", ")
  db.prepare(`INSERT INTO focus(${columns.join(", ")}) VALUES (${placeholders})`).run(...values)
}

export interface ActorFocusStateRowUpdate {
  id: string
  state: string
  actorState: string
  updatedAt: string
  evidence: string | null
  reason: string | null
  why: string | null
  stageSummary: string | null
  stages?: string | null
  stageCurrent?: string | null
  deliverable: string | null
  queuedAt: string | null
  blockedBy: string | null
}

export function updateActorFocusStateRow(db: MemoryDb, row: ActorFocusStateRowUpdate): void {
  db.prepare(
    "UPDATE focus SET state = ?, actor_state = ?, updated_at = ?, evidence = ?, reason = ?, why = ?, stage_summary = ?, stages = ?, stage_current = ?, deliverable = ?, queued_at = ?, blocked_by = ? WHERE id = ?",
  ).run(row.state, row.actorState, row.updatedAt, row.evidence, row.reason, row.why, row.stageSummary, row.stages ?? null, row.stageCurrent ?? null, row.deliverable, row.queuedAt, row.blockedBy, row.id)
}

export interface ActorFocusStageRowUpdate {
  id: string
  stages: string | null
  stageCurrent: string | null
  updatedAt: string
}

export function updateActorFocusStageRow(db: MemoryDb, row: ActorFocusStageRowUpdate): void {
  db.prepare("UPDATE focus SET stages = ?, stage_current = ?, updated_at = ? WHERE id = ?").run(
    row.stages,
    row.stageCurrent,
    row.updatedAt,
    row.id,
  )
}

export function updateActorFocusStatusRow(db: MemoryDb, id: string, actorStatus: string): void {
  db.prepare("UPDATE focus SET actor_status = ? WHERE id = ?").run(actorStatus, id)
}

export function updateActorFocusProgressRow(
  db: MemoryDb,
  id: string,
  input: { stageSummary: string; updatedAt: string },
): void {
  db.prepare("UPDATE focus SET stage_summary = ?, updated_at = ? WHERE id = ?").run(
    input.stageSummary,
    input.updatedAt,
    id,
  )
}

export interface ActorFocusSpecRowUpdate {
  id: string
  title: string
  goal: string
  checks: string | null
  deployRequired: number
  repo: string | null
  tokenBudget: number | null
  maxSteps: number | null
  stages?: string | null
  stageCurrent?: string | null
  updatedAt: string
}

export function updateActorFocusSpecRow(db: MemoryDb, row: ActorFocusSpecRowUpdate): void {
  db.prepare(
    "UPDATE focus SET title = ?, text = ?, checks = ?, deploy_required = ?, repo = ?, token_budget = ?, max_steps = ?, stages = ?, stage_current = ?, updated_at = ? WHERE id = ?",
  ).run(
    row.title,
    row.goal,
    row.checks,
    row.deployRequired,
    row.repo,
    row.tokenBudget,
    row.maxSteps,
    row.stages ?? null,
    row.stageCurrent ?? null,
    row.updatedAt,
    row.id,
  )
}

export function updateActorFocusDeliveryRow(
  db: MemoryDb,
  input: { id: string; deliveredAt?: string | null },
): void {
  db.prepare("UPDATE focus SET delivered_at = COALESCE(?, delivered_at) WHERE id = ?").run(
    input.deliveredAt ?? null,
    input.id,
  )
}

export function readActorFocusRow(db: MemoryDb, id: string): MemoryRowData | undefined {
  return db.prepare("SELECT * FROM focus WHERE id = ?").get(id)
}

export function listActorFocusRows(db: MemoryDb): MemoryRowData[] {
  return db.prepare("SELECT * FROM focus ORDER BY updated_at DESC, id ASC").all()
}

export interface FocusMessageRowInsert {
  id: string
  focusId: string
  seq: number
  sender: string
  mode: string
  text: string
  meta: string | null
  createdAt: string
}

export function nextFocusMessageSeqRow(db: MemoryDb, focusId: string): number {
  const row = db.prepare("SELECT COALESCE(MAX(seq), 0) AS n FROM focus_messages WHERE focus_id = ?").get(focusId)
  const raw = row?.n
  if (typeof raw === "number") return Math.trunc(raw)
  if (typeof raw === "bigint") return Number(raw)
  const parsed = Number.parseInt(String(raw ?? "0"), 10)
  return Number.isFinite(parsed) ? parsed : 0
}

export function insertFocusMessageRow(db: MemoryDb, row: FocusMessageRowInsert): void {
  db.prepare(
    "INSERT INTO focus_messages(id, focus_id, seq, sender, mode, text, meta, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(row.id, row.focusId, row.seq, row.sender, row.mode, row.text, row.meta, row.createdAt)
}

export function listFocusMessageRows(db: MemoryDb, focusId: string, limit: number): MemoryRowData[] {
  const count = Math.max(1, Math.trunc(limit))
  return db
    .prepare(
      "SELECT * FROM (SELECT * FROM focus_messages WHERE focus_id = ? ORDER BY seq DESC LIMIT ?) ORDER BY seq ASC",
    )
    .all(focusId, count)
}
