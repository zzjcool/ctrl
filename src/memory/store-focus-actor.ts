import { parseBlockedByJson } from "../kernel/focus/graph.ts"
import type { MemoryDb, MemoryRowData } from "./store-sqlite.ts"

const FOCUS_ACTOR_COLUMNS: ReadonlyArray<{ name: string; type: string }> = [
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
  { name: "depends_on", type: "TEXT" },
  { name: "machine_id", type: "TEXT" },
  { name: "machine_name", type: "TEXT" },
]

const FOCUS_TRIGGER_COLUMN_CACHE = new WeakMap<MemoryDb, boolean>()

function focusHasTriggerColumns(db: MemoryDb): boolean {
  const cached = FOCUS_TRIGGER_COLUMN_CACHE.get(db)
  if (cached !== undefined) return cached
  let found = false
  try {
    const columns = db.prepare("PRAGMA table_info(focus)").all() as Array<Record<string, unknown>>
    found = columns.some((row) => String(row.name ?? "") === "trigger_id") && columns.some((row) => String(row.name ?? "") === "trigger_name")
  } catch {
    found = false
  }
  FOCUS_TRIGGER_COLUMN_CACHE.set(db, found)
  return found
}

export function readFocusTriggerIdRow(db: MemoryDb, focusId: string): string | undefined {
  try {
    const row = db.prepare("SELECT trigger_id FROM focus WHERE id = ?").get(focusId) as Record<string, unknown> | undefined
    const raw = row?.trigger_id
    if (typeof raw !== "string") return undefined
    const trimmed = raw.trim()
    return trimmed === "" ? undefined : trimmed
  } catch {
    return undefined
  }
}

const FOCUS_MESSAGES_DDL = `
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

export function actorHasHumanWait(db: MemoryDb, focusId: string): boolean {
  try {
    const row = db
      .prepare("SELECT 1 AS found FROM questions WHERE focus_id = ? AND status = 'open' LIMIT 1")
      .get(focusId)
    if (row !== undefined) return true
  } catch {}
  let raw: unknown
  try {
    raw = readActorFocusRow(db, focusId)?.blocked_by
  } catch {
    return false
  }
  if (typeof raw !== "string" || raw.trim() === "") return false
  const refs = parseBlockedByJson(raw)
  if (!refs.some((ref) => ref.kind === "user")) return false
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return false
  }
  if (!Array.isArray(parsed)) return false
  for (const entry of parsed) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) continue
    const row = entry as Record<string, unknown>
    if (row.kind !== "user") continue
    const hasNote = typeof row.note === "string" && row.note.trim() !== ""
    const hasId = typeof row.id === "string" && row.id.trim() !== ""
    if (!hasNote && !hasId) continue
    if (row.met !== true) return true
  }
  return false
}

export function migrateFocusStoppedState(db: MemoryDb): void {
  let columns: Set<string>
  try {
    columns = new Set((db.prepare("PRAGMA table_info(focus)").all() as Array<Record<string, unknown>>).map((row) => String(row.name ?? "")))
  } catch {
    return
  }
  if (!columns.has("id") || !columns.has("source") || !columns.has("actor_state") || !columns.has("state") || !columns.has("blocked_by")) return
  const rows = db
    .prepare("SELECT id FROM focus WHERE source = 'focus_actor' AND actor_state = 'waiting_human'")
    .all() as Array<Record<string, unknown>>
  const update = db.prepare("UPDATE focus SET actor_state = 'stopped', state = 'blocked', blocked_by = NULL WHERE id = ?")
  for (const row of rows) {
    const id = typeof row.id === "string" ? row.id : ""
    if (id === "") continue
    if (actorHasHumanWait(db, id)) continue
    update.run(id)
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

export function migrateFocusDependsOnColumn(db: MemoryDb): void {
  for (const table of ["focus", "focus_archive"]) {
    const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Array<Record<string, unknown>>
    if (columns.length === 0) continue
    if (columns.some((row) => String(row.name ?? "") === "depends_on")) continue
    db.exec(`ALTER TABLE ${table} ADD COLUMN depends_on TEXT`)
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

export function migrateFocusCreatedAt(db: MemoryDb): void {
  const messages = db.prepare("PRAGMA table_info(focus_messages)").all() as Array<Record<string, unknown>>
  const canBackfill = messages.some((row) => String(row.name ?? "") === "created_at")
  for (const table of ["focus", "focus_archive"]) {
    const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Array<Record<string, unknown>>
    if (columns.length === 0) continue
    const existing = new Set(columns.map((row) => String(row.name ?? "")))
    if (!existing.has("created_at")) db.exec(`ALTER TABLE ${table} ADD COLUMN created_at TEXT`)
    if (!canBackfill || !existing.has("id")) continue
    db.exec(
      `UPDATE ${table} SET created_at = (SELECT MIN(m.created_at) FROM focus_messages m WHERE m.focus_id = ${table}.id AND m.created_at IS NOT NULL AND m.created_at <> '') ` +
        `WHERE (created_at IS NULL OR created_at = '') AND EXISTS (SELECT 1 FROM focus_messages m WHERE m.focus_id = ${table}.id AND m.created_at IS NOT NULL AND m.created_at <> '')`,
    )
  }
}

interface ActorFocusRowInsert {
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
  key?: string | null
  dependsOn?: string | null
  queuedAt: string | null
  why: string | null
  reason: string | null
  evidence: string | null
  updatedAt: string
  createdAt: string
  source: string
  roleId?: string | null
  roleName?: string | null
  roleSnapshotJson?: string | null
  triggerId?: string | null
  triggerName?: string | null
  machineId?: string | null
  machineName?: string | null
}

export function insertActorFocusRow(db: MemoryDb, row: ActorFocusRowInsert): void {
  const columns = [
    "id",
    "title",
    "text",
    "state",
    "updated_at",
    "created_at",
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
    "key",
    "depends_on",
    "queued_at",
    "why",
    "reason",
    "evidence",
    "actor_status",
    "actor_state",
    "role_id",
    "role_name",
    "role_snapshot_json",
    "machine_id",
    "machine_name",
  ]
  const values: Array<string | number | null> = [
    row.id,
    row.title,
    row.goal,
    row.state,
    row.updatedAt,
    row.createdAt,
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
    row.key ?? null,
    row.dependsOn ?? null,
    row.queuedAt,
    row.why,
    row.reason,
    row.evidence,
    row.actorStatus,
    row.actorState,
    row.roleId ?? null,
    row.roleName ?? null,
    row.roleSnapshotJson ?? null,
    row.machineId ?? null,
    row.machineName ?? null,
  ]
  if (focusHasTriggerColumns(db)) {
    columns.push("trigger_id", "trigger_name")
    values.push(row.triggerId ?? null, row.triggerName ?? null)
  }
  const placeholders = columns.map(() => "?").join(", ")
  db.prepare(`INSERT INTO focus(${columns.join(", ")}) VALUES (${placeholders})`).run(...values)
}

interface ActorFocusStateRowUpdate {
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

interface ActorFocusStageRowUpdate {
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

interface ActorFocusSpecRowUpdate {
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
  dependsOn?: string | null
  updatedAt: string
}

export function updateActorFocusSpecRow(db: MemoryDb, row: ActorFocusSpecRowUpdate): void {
  db.prepare(
    "UPDATE focus SET title = ?, text = ?, checks = ?, deploy_required = ?, repo = ?, token_budget = ?, max_steps = ?, stages = ?, stage_current = ?, depends_on = ?, updated_at = ? WHERE id = ?",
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
    row.dependsOn ?? null,
    row.updatedAt,
    row.id,
  )
}

export function updateActorFocusCwdRow(db: MemoryDb, id: string, cwd: string, updatedAt: string): void {
  db.prepare("UPDATE focus SET cwd = ?, updated_at = ? WHERE id = ?").run(cwd, updatedAt, id)
}

export function readLiveActorFocusByKeyRow(db: MemoryDb, key: string): MemoryRowData | undefined {
  return db
    .prepare(
      "SELECT * FROM focus WHERE source = 'focus_actor' AND key = ? AND actor_state NOT IN ('done', 'dropped') ORDER BY updated_at DESC, id ASC LIMIT 1",
    )
    .get(key)
}

export function readLatestActorFocusByKeyRow(db: MemoryDb, key: string): MemoryRowData | undefined {
  return db
    .prepare("SELECT * FROM focus WHERE source = 'focus_actor' AND key = ? ORDER BY updated_at DESC, id ASC LIMIT 1")
    .get(key)
}

export function readActorFocusRow(db: MemoryDb, id: string): MemoryRowData | undefined {
  return db.prepare("SELECT * FROM focus WHERE id = ?").get(id)
}

export function listActorFocusRows(db: MemoryDb): MemoryRowData[] {
  return db.prepare("SELECT * FROM focus ORDER BY updated_at DESC, id ASC").all()
}

interface FocusMessageRowInsert {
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
