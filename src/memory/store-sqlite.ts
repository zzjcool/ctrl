import { mkdirSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import { DatabaseSync, type StatementSync } from "node:sqlite"
import { FOCUS_CONDITIONS_DDL } from "../kernel/ask/conditions.ts"
import { QUESTIONS_DDL } from "../kernel/ask/questions.ts"
import { errorMessage } from "../shared/strings.ts"
import { asInteger } from "./values.ts"

export type MemoryDb = DatabaseSync

export type MemoryStatement = StatementSync

export type MemoryRowData = Record<string, unknown>

export const MEMORIES_FTS_DDL =
  "CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(body, tokenize='trigram', content='')" + ";"

export const MEMORY_EDGES_DDL = `
CREATE TABLE IF NOT EXISTS memory_edges (
  from_id TEXT,
  to_id TEXT,
  kind TEXT,
  created_at TEXT
);

CREATE INDEX IF NOT EXISTS memory_edges_from ON memory_edges(from_id);
CREATE INDEX IF NOT EXISTS memory_edges_to ON memory_edges(to_id);
`

export const MEMORIES_DDL = `
CREATE TABLE IF NOT EXISTS memories (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  text TEXT NOT NULL,
  tags TEXT NOT NULL DEFAULT '[]',
  importance REAL NOT NULL DEFAULT 0.5,
  state TEXT NOT NULL DEFAULT 'raw',
  into_id TEXT,
  reason TEXT,
  source_from INTEGER,
  source_to INTEGER,
  normalized_hash TEXT NOT NULL,
  pinned INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  access_count INTEGER NOT NULL DEFAULT 0,
  last_recalled_at TEXT
);

CREATE INDEX IF NOT EXISTS memories_state_kind_created ON memories(state, kind, created_at);
CREATE INDEX IF NOT EXISTS memories_normalized_hash ON memories(normalized_hash);
CREATE INDEX IF NOT EXISTS memories_into ON memories(into_id);
`

export const MEMORIES_ACTIVE_HASH_INDEX =
  "CREATE UNIQUE INDEX IF NOT EXISTS memories_active_hash ON memories(normalized_hash) " +
  "WHERE state IN ('raw', 'live') AND normalized_hash <> ''"

export const MEMORY_OPS_DDL = `
CREATE TABLE IF NOT EXISTS memory_ops (
  id TEXT PRIMARY KEY,
  run_id TEXT,
  at TEXT,
  op TEXT,
  actor TEXT,
  targets TEXT,
  created_id TEXT,
  before TEXT,
  after TEXT,
  accepted INTEGER NOT NULL DEFAULT 1,
  reject_reason TEXT,
  reject_code TEXT,
  proposal_id TEXT
);

CREATE INDEX IF NOT EXISTS memory_ops_run ON memory_ops(run_id);
CREATE INDEX IF NOT EXISTS memory_ops_at ON memory_ops(at);
`

export const MEMORY_TABLES_DDL = [MEMORIES_DDL, MEMORY_OPS_DDL, MEMORY_EDGES_DDL, MEMORIES_FTS_DDL].join("\n")

const ACTIVE_STATES_SQL = "state IN ('raw', 'live')"

export function openDatabaseSync(file: string): MemoryDb {
  if (file !== ":memory:") mkdirSync(dirname(file), { recursive: true })
  return new DatabaseSync(file)
}

export function openReadOnlyDatabaseSync(file: string): MemoryDb {
  return new DatabaseSync(file, { readOnly: true })
}

export interface MemoryInsertRow {
  id: string
  kind: string
  text: string
  tags: string
  importance: number
  state: string
  sourceFrom: number | null
  sourceTo: number | null
  hash: string
  stamp: string
}

export interface MemoryAbsorbGuard {
  id: string
  tags: string
  importance: number
  stamp: string
  sourceFrom: number | null
  sourceTo: number | null
}

export interface MemoryAbsorbNext {
  tags: string
  importance: number
  stamp: string
  sourceFrom: number | null
  sourceTo: number | null
}

export interface MemoryFold {
  tags: string
  importance: number
  pinned: boolean
  accessCount: number
  lastRecalledAt: string | null
}

export interface MemoryListQuery {
  states: readonly string[]
  kind: string
  like: string
  limit: number
}

export interface MemoryEdgeRow {
  fromId: string
  toId: string
  kind: string
}

export interface MemoryOpWrite {
  id: string
  at: string
  op: string
  actor: string
  targets: string
  createdId: string | null
  before: string
  after: string
  accepted: number
}

export function withMemorySavepoint<T>(db: MemoryDb, name: string, fn: () => T): T {
  db.exec(`SAVEPOINT ${name}`)
  try {
    const result = fn()
    db.exec(`RELEASE ${name}`)
    return result
  } catch (error) {
    try {
      db.exec(`ROLLBACK TO ${name}`)
      db.exec(`RELEASE ${name}`)
    } catch {

    }
    throw error
  }
}

export function ensureMemoriesTable(db: MemoryDb): void {
  db.exec(MEMORIES_DDL)
}

export function createMemoryIndex(db: MemoryDb): void {
  db.exec(MEMORIES_FTS_DDL)
}

export function dropMemoryIndex(db: MemoryDb): void {
  db.exec("DROP TABLE IF EXISTS memories_fts")
}

export function migrateMemoriesV11(db: MemoryDb, file?: string): void {
  const columns = db.prepare("PRAGMA table_info(memories)").all() as Array<Record<string, unknown>>
  if (columns.length === 0) {
    db.exec(MEMORIES_DDL)
    return
  }
  const existing = new Set(columns.map((row) => String(row.name ?? "")))
  const current =
    existing.has("state") &&
    existing.has("into_id") &&
    existing.has("reason") &&
    !existing.has("confidence") &&
    !existing.has("superseded_by")
  if (current) {
    db.exec(MEMORIES_DDL)
    return
  }
  backupPreV11Memories(db, file)
  db.exec("SAVEPOINT memories_v11")
  try {
    dropMemoryIndex(db)
    db.exec("DROP TABLE IF EXISTS memories")
    db.exec(MEMORIES_DDL)
    createMemoryIndex(db)
    db.exec("RELEASE memories_v11")
  } catch (error) {
    try {
      db.exec("ROLLBACK TO memories_v11")
      db.exec("RELEASE memories_v11")
    } catch {

    }
    throw error
  }
}

function backupPreV11Memories(db: MemoryDb, file: string | undefined): void {
  if (file === undefined || file === "" || file === ":memory:") return
  const stamp = new Date().toISOString().replace(/[:.]/g, "-")
  const backup = join(dirname(file), `${basename(file)}.pre-v11-${stamp}`)
  try {
    db.exec(`VACUUM INTO '${backup.split("'").join("''")}'`)
  } catch (error) {
    const reason = errorMessage(error)
    throw new Error(`refusing the schema v11 rebuild without a backup at ${backup}: ${reason}`)
  }
  process.stderr.write(`ctrl: schema v11 rebuild wipes memories; the old rows are backed up at ${backup}\n`)
}

export function ensureMemoryEdgesTable(db: MemoryDb): void {
  db.exec("CREATE TABLE IF NOT EXISTS memory_edges (from_id TEXT, to_id TEXT, kind TEXT, created_at TEXT)")
  const columns = db.prepare("PRAGMA table_info(memory_edges)").all() as Array<Record<string, unknown>>
  if (columns.length > 0 && !columns.some((row) => String(row.name ?? "") === "created_at")) {
    db.exec("ALTER TABLE memory_edges ADD COLUMN created_at TEXT")
  }
  db.exec("CREATE INDEX IF NOT EXISTS memory_edges_from ON memory_edges(from_id)")
  db.exec("CREATE INDEX IF NOT EXISTS memory_edges_to ON memory_edges(to_id)")
  const unique = db
    .prepare("SELECT 1 AS n FROM sqlite_master WHERE type = 'index' AND name = 'memory_edges_unique'")
    .get()
  if (unique !== undefined) return
  db.exec("DELETE FROM memory_edges WHERE from_id IS NULL OR to_id IS NULL OR from_id = to_id")
  db.exec(
    "DELETE FROM memory_edges WHERE rowid NOT IN (SELECT min(rowid) FROM memory_edges GROUP BY from_id, to_id, kind)",
  )
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS memory_edges_unique ON memory_edges(from_id, to_id, kind)")
}

export function ensureMemoryOpsTable(db: MemoryDb): void {
  db.exec(MEMORY_OPS_DDL)
  ensureMemoryColumn(db, "memory_ops", "proposal_id", "TEXT")
  ensureMemoryColumn(db, "memory_ops", "reject_code", "TEXT")
}

function ensureMemoryColumn(db: MemoryDb, table: string, column: string, type: string): void {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Array<Record<string, unknown>>
  if (columns.some((row) => String(row.name ?? "") === column)) return
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`)
}

export function dropMemoryEmbeddingsTable(db: MemoryDb): void {
  db.exec("DROP INDEX IF EXISTS memory_embeddings_model")
  db.exec("DROP TABLE IF EXISTS memory_embeddings")
}

export function readActiveHashIndex(db: MemoryDb): { kind: string; ddl: string } | undefined {
  const existing = db
    .prepare("SELECT type AS kind, sql AS ddl FROM sqlite_master WHERE name = 'memories_active_hash'")
    .get()
  if (existing === undefined) return undefined
  return { kind: String(existing.kind), ddl: String(existing.ddl) }
}

export function dropActiveHashIndex(db: MemoryDb): void {
  db.exec("DROP INDEX IF EXISTS memories_active_hash")
}

export function addActiveHashIndex(db: MemoryDb): void {
  db.exec(MEMORIES_ACTIVE_HASH_INDEX)
}

export function insertMemoryRow(db: MemoryDb, row: MemoryInsertRow): void {
  db.prepare(
    "INSERT INTO memories(id, kind, text, tags, importance, state, into_id, reason, source_from, source_to, " +
      "normalized_hash, pinned, created_at, updated_at, access_count, last_recalled_at) " +
      "VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, 0, ?, ?, 0, NULL)",
  ).run(
    row.id,
    row.kind,
    row.text,
    row.tags,
    row.importance,
    row.state,
    row.sourceFrom,
    row.sourceTo,
    row.hash,
    row.stamp,
    row.stamp,
  )
}

export function readMemoryRow(db: MemoryDb, id: string): MemoryRowData | undefined {
  return db.prepare("SELECT * FROM memories WHERE id = ?").get(id)
}

export function readMemoryRows(db: MemoryDb, ids: readonly string[]): MemoryRowData[] {
  if (ids.length === 0) return []
  const sql = `SELECT * FROM memories WHERE id IN (${ids.map(() => "?").join(", ")})`
  return db.prepare(sql).all(...ids)
}

export function readActiveMemoryRowByHash(db: MemoryDb, hash: string): MemoryRowData | undefined {
  return db.prepare(`SELECT * FROM memories WHERE ${ACTIVE_STATES_SQL} AND normalized_hash = ? LIMIT 1`).get(hash)
}

export function readActiveMemoryRowsByHash(db: MemoryDb, hash: string): MemoryRowData[] {
  return db.prepare(`SELECT * FROM memories WHERE ${ACTIVE_STATES_SQL} AND normalized_hash = ? ORDER BY created_at ASC, rowid ASC`).all(
    hash,
  )
}

export function listMemoryRows(db: MemoryDb, query: MemoryListQuery): MemoryRowData[] {
  const where: string[] = []
  const values: Array<string | number> = []
  if (query.states.length > 0) {
    where.push(`state IN (${query.states.map(() => "?").join(", ")})`)
    for (const state of query.states) values.push(state)
  }
  if (query.kind !== "") {
    where.push("kind = ?")
    values.push(query.kind)
  }
  if (query.like !== "") {
    where.push("(text LIKE ? ESCAPE '\\' OR tags LIKE ? ESCAPE '\\')")
    values.push(query.like, query.like)
  }
  const sql =
    "SELECT * FROM memories" +
    (where.length === 0 ? "" : ` WHERE ${where.join(" AND ")}`) +
    " ORDER BY created_at DESC, rowid DESC LIMIT ?"
  values.push(query.limit)
  return db.prepare(sql).all(...values)
}

export function countMemoryRows(db: MemoryDb, states: readonly string[]): number {
  const sql = "SELECT count(*) AS n FROM memories" + (states.length === 0 ? "" : ` WHERE state IN (${states.map(() => "?").join(", ")})`)
  return asInteger(db.prepare(sql).get(...states)?.n) ?? 0
}

export function countActiveMemoryRows(db: MemoryDb): number {
  return asInteger(db.prepare(`SELECT count(*) AS n FROM memories WHERE ${ACTIVE_STATES_SQL}`).get()?.n) ?? 0
}

export function absorbMemoryRow(db: MemoryDb, guard: MemoryAbsorbGuard, next: MemoryAbsorbNext): number {
  const changed = db
    .prepare(
      "UPDATE memories SET tags = ?, importance = ?, updated_at = ?, source_from = ?, source_to = ? " +
        "WHERE id = ? AND tags = ? AND importance = ? AND updated_at = ? " +
        "AND source_from IS ? AND source_to IS ?",
    )
    .run(
      next.tags,
      next.importance,
      next.stamp,
      next.sourceFrom,
      next.sourceTo,
      guard.id,
      guard.tags,
      guard.importance,
      guard.stamp,
      guard.sourceFrom,
      guard.sourceTo,
    )
  return Number(changed.changes)
}

export function updateMemoryPinned(db: MemoryDb, id: string, pinned: boolean, stamp: string): void {
  db.prepare("UPDATE memories SET pinned = ?, updated_at = ? WHERE id = ?").run(pinned ? 1 : 0, stamp, id)
}

export function updateMemorySourceRange(db: MemoryDb, id: string, sourceFrom: number, sourceTo: number): void {
  db.prepare("UPDATE memories SET source_from = ?, source_to = ? WHERE id = ?").run(sourceFrom, sourceTo, id)
}

export function updateMemoryStateRow(
  db: MemoryDb,
  id: string,
  state: string,
  intoId: string | null,
  reason: string | null,
  stamp: string,
): void {
  db.prepare("UPDATE memories SET state = ?, into_id = ?, reason = ?, updated_at = ? WHERE id = ?").run(
    state,
    intoId,
    reason,
    stamp,
    id,
  )
}

export function foldMemoryRow(db: MemoryDb, id: string, fold: MemoryFold): void {
  db.prepare(
    "UPDATE memories SET tags = ?, importance = ?, pinned = ?, access_count = ?, last_recalled_at = ? WHERE id = ?",
  ).run(fold.tags, fold.importance, fold.pinned ? 1 : 0, fold.accessCount, fold.lastRecalledAt, id)
}

export function deleteMemoryRow(db: MemoryDb, id: string): void {
  db.prepare("DELETE FROM memories WHERE id = ?").run(id)
}

export function readMemoryState(db: MemoryDb, id: string): MemoryRowData | undefined {
  return db.prepare("SELECT state FROM memories WHERE id = ?").get(id)
}

export function duplicateActiveHashGroups(db: MemoryDb): string[] {
  const groups = db
    .prepare(
      `SELECT normalized_hash AS h FROM memories WHERE ${ACTIVE_STATES_SQL} AND normalized_hash <> '' ` +
        "GROUP BY normalized_hash HAVING count(*) > 1",
    )
    .all()
  const hashes: string[] = []
  for (const group of groups) {
    const hash = group.h
    hashes.push(typeof hash === "string" ? hash : "")
  }
  return hashes
}

export function readIndexableMemoryRows(db: MemoryDb): MemoryRowData[] {
  return db.prepare(`SELECT rowid AS rid, text, tags FROM memories WHERE ${ACTIVE_STATES_SQL}`).all()
}

export function readMemoryFtsSource(db: MemoryDb, id: string): MemoryRowData | undefined {
  return db.prepare("SELECT rowid AS rid, text, tags FROM memories WHERE id = ?").get(id)
}

export function readMemoryFtsColumns(db: MemoryDb): Array<Record<string, unknown>> {
  return db.prepare("PRAGMA table_info(memories_fts)").all()
}

export function countMemoryFtsRows(db: MemoryDb): number | undefined {
  return asInteger(db.prepare("SELECT count(*) AS n FROM memories_fts").get()?.n)
}

export function insertMemoryFtsRow(db: MemoryDb, rid: number, body: string): void {
  db.prepare("INSERT INTO memories_fts(rowid, body) VALUES (?, ?)").run(rid, body)
}

export function deleteMemoryFtsRow(db: MemoryDb, rid: number, body: string): void {
  db.prepare("INSERT INTO memories_fts(memories_fts, rowid, body) VALUES ('delete', ?, ?)").run(rid, body)
}

export function readMemoryFtsRow(db: MemoryDb, rid: number): MemoryRowData | undefined {
  return db.prepare("SELECT 1 AS n FROM memories_fts WHERE rowid = ?").get(rid)
}

export function readMemoryMeta(db: MemoryDb, key: string): string | undefined {
  const row = db.prepare("SELECT value FROM meta WHERE key = ?").get(key)
  const value = row?.value
  return typeof value === "string" ? value : value === null || value === undefined ? undefined : String(value)
}

export function writeMemoryMeta(db: MemoryDb, key: string, value: string): void {
  db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)").run(key, value)
}

export function deleteMemoryMeta(db: MemoryDb, key: string): void {
  db.prepare("DELETE FROM meta WHERE key = ?").run(key)
}

export function memoryRowsPresent(db: MemoryDb, ids: readonly string[]): number {
  const rows = db.prepare(`SELECT id FROM memories WHERE id IN (${ids.map(() => "?").join(", ")})`).all(...ids)
  return rows.length
}

export function insertMemoryEdgeRow(db: MemoryDb, fromId: string, toId: string, kind: string, stamp: string): number {
  const result = db
    .prepare("INSERT OR IGNORE INTO memory_edges(from_id, to_id, kind, created_at) VALUES (?, ?, ?, ?)")
    .run(fromId, toId, kind, stamp)
  return Number(result.changes ?? 0)
}

export function readMemoryEdgeRows(db: MemoryDb, id: string): MemoryRowData[] {
  return db
    .prepare("SELECT from_id, to_id, kind FROM memory_edges WHERE from_id = ? OR to_id = ? ORDER BY kind, from_id, to_id")
    .all(id, id)
}

export function countMemoryEdgeRows(db: MemoryDb): number {
  return asInteger(db.prepare("SELECT count(*) AS n FROM memory_edges").get()?.n) ?? 0
}

export function deleteMemoryEdgeRowsFor(db: MemoryDb, id: string): void {
  db.prepare("DELETE FROM memory_edges WHERE from_id = ? OR to_id = ?").run(id, id)
}

export function clearMemoryEdges(db: MemoryDb): void {
  db.exec("DELETE FROM memory_edges")
}

export function clearMemoryRows(db: MemoryDb): void {
  db.exec("DELETE FROM memories")
}

export function insertMemoryOp(db: MemoryDb, op: MemoryOpWrite): void {
  db.prepare(
    "INSERT INTO memory_ops(id, run_id, at, op, actor, targets, created_id, before, after, accepted) " +
      "VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(op.id, op.at, op.op, op.actor, op.targets, op.createdId, op.before, op.after, op.accepted)
}

export interface QuestionInsert {
  id: string
  text: string
  options: string | null
  focusId: string | null
  key: string | null
  seq: number | null
  askedAt: string
  status: string
}

export interface QuestionListQuery {
  status?: string
  focusId?: string
  limit?: number
}

export interface QuestionAnswerWrite {
  id: string
  fromStatus: string
  status: string
  answer: string
  closedAt: string
}

export interface QuestionWithdrawWrite {
  id: string
  fromStatus: string
  status: string
  closedAt: string
  reason: string
}

export function ensureQuestionsTable(db: MemoryDb): void {
  db.exec(QUESTIONS_DDL)
  ensureMemoryColumn(db, "questions", "dedupe_key", "TEXT")
}

export function insertQuestionRow(db: MemoryDb, row: QuestionInsert): void {
  db.prepare(
    "INSERT INTO questions(id, text, options, focus_id, dedupe_key, seq, asked_at, status, answer, closed_at, closed_reason) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL)",
  ).run(row.id, row.text, row.options, row.focusId, row.key, row.seq, row.askedAt, row.status)
}

export function readQuestionRow(db: MemoryDb, id: string): MemoryRowData | undefined {
  return db.prepare("SELECT * FROM questions WHERE id = ?").get(id)
}

export function listQuestionRows(db: MemoryDb, query: QuestionListQuery): MemoryRowData[] {
  const where: string[] = []
  const params: Array<string | number> = []
  if (query.status !== undefined) {
    where.push("status = ?")
    params.push(query.status)
  }
  if (query.focusId !== undefined) {
    where.push("focus_id = ?")
    params.push(query.focusId)
  }
  const sql =
    "SELECT * FROM questions" +
    (where.length === 0 ? "" : ` WHERE ${where.join(" AND ")}`) +
    " ORDER BY asked_at DESC, rowid DESC" +
    (query.limit !== undefined && query.limit > 0 ? ` LIMIT ${Math.trunc(query.limit)}` : "")
  return db.prepare(sql).all(...params)
}

export function countQuestionRowsByStatus(db: MemoryDb, status: string): number {
  const value = Number(db.prepare("SELECT count(*) AS n FROM questions WHERE status = ?").get(status)?.n)
  return Number.isFinite(value) ? Math.trunc(value) : 0
}

export function answerQuestionRow(db: MemoryDb, write: QuestionAnswerWrite): number {
  const changed = db
    .prepare("UPDATE questions SET status = ?, answer = ?, closed_at = ?, closed_reason = NULL WHERE id = ? AND status = ?")
    .run(write.status, write.answer, write.closedAt, write.id, write.fromStatus)
  return Number(changed.changes ?? 0)
}

export function withdrawQuestionRow(db: MemoryDb, write: QuestionWithdrawWrite): number {
  const changed = db
    .prepare("UPDATE questions SET status = ?, closed_at = ?, closed_reason = ? WHERE id = ? AND status = ?")
    .run(write.status, write.closedAt, write.reason, write.id, write.fromStatus)
  return Number(changed.changes ?? 0)
}

export function updateQuestionFocusRow(db: MemoryDb, id: string, focusId: string): number {
  const changed = db.prepare("UPDATE questions SET focus_id = ? WHERE id = ?").run(focusId, id)
  return Number(changed.changes ?? 0)
}

export function readQuestionStatus(db: MemoryDb, id: string): string | undefined {
  const value = db.prepare("SELECT status FROM questions WHERE id = ?").get(id)?.status
  return typeof value === "string" ? value : value === undefined || value === null ? undefined : String(value)
}

export interface ConditionUpsert {
  key: string
  check: string
  target: string
  expect: string | null
  met: boolean
  detail: string
  checkedAt: string
}

export function ensureFocusConditionsTable(db: MemoryDb): void {
  db.exec(FOCUS_CONDITIONS_DDL)
}

export function readConditionRow(db: MemoryDb, key: string): MemoryRowData | undefined {
  return db
    .prepare(
      "SELECT condition_key, check_kind, target, expect, met, detail, checked_at FROM focus_conditions WHERE condition_key = ?",
    )
    .get(key)
}

export function listConditionRows(db: MemoryDb): MemoryRowData[] {
  return db
    .prepare(
      "SELECT condition_key, check_kind, target, expect, met, detail, checked_at FROM focus_conditions ORDER BY condition_key",
    )
    .all()
}

export function upsertConditionRow(db: MemoryDb, state: ConditionUpsert): void {
  db.prepare(
    "INSERT INTO focus_conditions(condition_key, check_kind, target, expect, met, detail, checked_at) VALUES (?, ?, ?, ?, ?, ?, ?) " +
      "ON CONFLICT(condition_key) DO UPDATE SET met = excluded.met, detail = excluded.detail, checked_at = excluded.checked_at",
  ).run(state.key, state.check, state.target, state.expect, state.met ? 1 : 0, state.detail, state.checkedAt)
}

export function listPendingFocusBlockedByRows(db: MemoryDb): MemoryRowData[] {
  return db
    .prepare("SELECT blocked_by FROM focus WHERE state IS NULL OR (state <> 'done' AND state <> 'dropped')")
    .all()
}

export interface ProposalInsert {
  id: string
  branch: string
  base: string
  task: string
  summary: string | null
  diffstat: string | null
  status: string
  createdAt: string
  tests: string | null
  error: string | null
  jobId: string | null
  focusId: string | null
  reason: string | null
  verifiedHeadSha: string | null
  parentProposalId: string | undefined
}

export interface ProposalUpdate {
  id: string
  status: string
  summary: string | null
  diffstat: string | null
  endedAt: string | null
  tests: string | null
  error: string | null
  appliedAt: string | null
  mergedCommit: string | null
  jobId: string | null
  focusId: string | null
  reason: string | null
  verifiedHeadSha: string | null
  revertedAt: string | null
}

export interface ProposalListQuery {
  limit: number
  status?: string
}

export function insertProposalRow(db: MemoryDb, row: ProposalInsert): void {
  const columns = [
    "id",
    "branch",
    "base",
    "task",
    "summary",
    "diffstat",
    "status",
    "created_at",
    "ended_at",
    "tests",
    "error",
    "applied_at",
    "merged_commit",
    "job_id",
    "focus_id",
    "reason",
    "verified_head_sha",
  ]
  const values: Array<string | null> = [
    row.id,
    row.branch,
    row.base,
    row.task,
    row.summary,
    row.diffstat,
    row.status,
    row.createdAt,
    null,
    row.tests,
    row.error,
    null,
    null,
    row.jobId,
    row.focusId,
    row.reason,
    row.verifiedHeadSha,
  ]
  if (row.parentProposalId !== undefined && hasProposalColumn(db, "parent_proposal_id")) {
    columns.push("parent_proposal_id")
    values.push(row.parentProposalId)
  }
  const placeholders = columns.map(() => "?").join(", ")
  db.prepare(`INSERT INTO proposals(${columns.join(", ")}) VALUES (${placeholders})`).run(...values)
}

export function updateProposalRow(db: MemoryDb, row: ProposalUpdate): void {
  db.prepare(
    "UPDATE proposals SET status = ?, summary = ?, diffstat = ?, ended_at = ?, tests = ?, error = ?, applied_at = ?, merged_commit = ?, job_id = ?, focus_id = ?, reason = ?, verified_head_sha = ?, reverted_at = ? WHERE id = ?",
  ).run(
    row.status,
    row.summary,
    row.diffstat,
    row.endedAt,
    row.tests,
    row.error,
    row.appliedAt,
    row.mergedCommit,
    row.jobId,
    row.focusId,
    row.reason,
    row.verifiedHeadSha,
    row.revertedAt,
    row.id,
  )
}

export function readProposalRow(db: MemoryDb, id: string): MemoryRowData | undefined {
  return db.prepare("SELECT * FROM proposals WHERE id = ?").get(id)
}

export function readProposalRowByJob(db: MemoryDb, jobId: string): MemoryRowData | undefined {
  return db
    .prepare("SELECT * FROM proposals WHERE job_id = ? ORDER BY created_at DESC, id DESC LIMIT 1")
    .get(jobId)
}

export function listProposalRows(db: MemoryDb, query: ProposalListQuery): MemoryRowData[] {
  if (query.status === undefined) {
    return db.prepare("SELECT * FROM proposals ORDER BY created_at DESC, id DESC LIMIT ?").all(query.limit)
  }
  return db
    .prepare("SELECT * FROM proposals WHERE status = ? ORDER BY created_at DESC, id DESC LIMIT ?")
    .all(query.status, query.limit)
}

export function hasProposalColumn(db: MemoryDb, column: string): boolean {
  const columns = db.prepare("PRAGMA table_info(proposals)").all()
  if (columns.length === 0) return false
  return columns.some((row) => String(row.name ?? "") === column)
}

export function listFocusIdsByEvidenceLike(db: MemoryDb, like: string): string[] {
  const rows = db.prepare("SELECT id FROM focus WHERE evidence LIKE ? ESCAPE '\\'").all(like)
  const ids: string[] = []
  for (const row of rows) {
    if (typeof row.id === "string") ids.push(row.id)
  }
  return ids
}
