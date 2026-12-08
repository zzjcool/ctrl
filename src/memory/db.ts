import { mkdirSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { ensureFocusConditionsTable } from "./conditions.ts"
import { ensureQuestionsTable } from "./questions.ts"
import { VERIFICATION_FAILED_ERROR, parseProposalTests, testsGreen } from "./proposals.ts"
import { dedupeActiveHashes } from "./memories.ts"
import { ensureMemoryIndex } from "./memory-fts.ts"
import { errorMessage } from "../shared/strings.ts"

export const SCHEMA_VERSION = 11
export const MEMORY_DB_FILENAME = "memory.db"

export function memoryDbPath(agentHome: string): string {
  return join(agentHome, MEMORY_DB_FILENAME)
}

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

export const COMPACTION_RUNS_DDL = `
CREATE TABLE IF NOT EXISTS compaction_runs (
  id TEXT PRIMARY KEY,
  started_at TEXT,
  ended_at TEXT,
  batch TEXT,
  rounds INTEGER,
  ops_accepted INTEGER,
  ops_rejected INTEGER,
  digested INTEGER,
  hallucinated INTEGER,
  chars_in INTEGER,
  chars_out INTEGER,
  tokens_in INTEGER,
  tokens_out INTEGER,
  pending_at_start INTEGER,
  stopped TEXT,
  error TEXT
);

CREATE INDEX IF NOT EXISTS compaction_runs_started ON compaction_runs(started_at);
`

export const MEMORY_PROPOSALS_DDL = `
CREATE TABLE IF NOT EXISTS memory_proposals (
  id TEXT PRIMARY KEY,
  run_id TEXT,
  at TEXT,
  op TEXT,
  actor TEXT,
  targets TEXT,
  evidence TEXT,
  payload TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  decided_at TEXT,
  note TEXT
);

CREATE INDEX IF NOT EXISTS memory_proposals_status ON memory_proposals(status);
CREATE INDEX IF NOT EXISTS memory_proposals_run ON memory_proposals(run_id);
`

const DDL = `
CREATE TABLE IF NOT EXISTS events (
  seq INTEGER PRIMARY KEY,
  ts TEXT,
  type TEXT,
  data TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS memory_edges (
  from_id TEXT,
  to_id TEXT,
  kind TEXT,
  created_at TEXT
);

CREATE TABLE IF NOT EXISTS event_chunks (
  seq INTEGER NOT NULL,
  chunk INTEGER NOT NULL,
  body TEXT NOT NULL,
  PRIMARY KEY(seq, chunk)
);

CREATE TABLE IF NOT EXISTS summaries (
  id TEXT PRIMARY KEY,
  level TEXT,
  from_seq INTEGER,
  to_seq INTEGER,
  text TEXT,
  created_at TEXT,
  supersedes TEXT,
  first_kept_seq INTEGER
);

CREATE TABLE IF NOT EXISTS focus (
  id TEXT PRIMARY KEY,
  text TEXT,
  title TEXT,
  state TEXT,
  updated_at TEXT,
  source TEXT,
  seq INTEGER,
  evidence TEXT,
  accept TEXT,
  why TEXT,
  reason TEXT,
  blocked_by TEXT,
  parent TEXT,
  key TEXT,
  dispatch_kind TEXT,
  repo TEXT,
  parent_proposal_id TEXT
);

CREATE VIRTUAL TABLE IF NOT EXISTS events_fts USING fts5(body, tokenize='trigram', content='');
CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(body, tokenize='trigram', content='');

CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT
);

CREATE INDEX IF NOT EXISTS events_type ON events(type);
CREATE INDEX IF NOT EXISTS focus_state ON focus(state);
CREATE INDEX IF NOT EXISTS memory_edges_from ON memory_edges(from_id);
CREATE INDEX IF NOT EXISTS memory_edges_to ON memory_edges(to_id);
`

const PROPOSALS_DDL = `
CREATE TABLE IF NOT EXISTS proposals (
  id TEXT PRIMARY KEY,
  branch TEXT NOT NULL,
  base TEXT NOT NULL,
  task TEXT NOT NULL,
  summary TEXT,
  diffstat TEXT,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL,
  ended_at TEXT,
  tests TEXT,
  error TEXT,
  applied_at TEXT,
  merged_commit TEXT,
  job_id TEXT,
  focus_id TEXT,
  verified_head_sha TEXT,
  reverted_at TEXT,
  parent_proposal_id TEXT
);

CREATE INDEX IF NOT EXISTS proposals_created ON proposals(created_at);
`

const PENDING_EDITS_DDL = `
CREATE TABLE IF NOT EXISTS self_edit_pending (
  job_id TEXT PRIMARY KEY,
  proposal_id TEXT NOT NULL,
  branch TEXT NOT NULL,
  base TEXT NOT NULL,
  task TEXT NOT NULL,
  created_at TEXT NOT NULL,
  worktree TEXT NULL,
  phase TEXT NOT NULL DEFAULT 'running'
);
`

const USAGE_DDL = `
CREATE TABLE IF NOT EXISTS usage (
  id TEXT PRIMARY KEY,
  ts TEXT NOT NULL,
  kind TEXT NOT NULL,
  model TEXT,
  prompt_tokens INTEGER NOT NULL DEFAULT 0,
  completion_tokens INTEGER NOT NULL DEFAULT 0,
  ms INTEGER NOT NULL DEFAULT 0,
  ok INTEGER NOT NULL DEFAULT 1,
  cached_tokens INTEGER NOT NULL DEFAULT 0,
  job_id TEXT
);

CREATE INDEX IF NOT EXISTS usage_ts ON usage(ts);
`

export const JOBS_DDL = `
CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY,
  state TEXT NOT NULL,
  task TEXT NOT NULL DEFAULT '',
  cwd TEXT,
  model TEXT,
  focus_id TEXT,
  repo TEXT,
  dispatch_kind TEXT,
  started_at TEXT,
  queued_at INTEGER,
  exited_at TEXT,
  code INTEGER,
  signal TEXT,
  elapsed_ms INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS jobs_state ON jobs(state);
CREATE INDEX IF NOT EXISTS jobs_focus ON jobs(focus_id);
`

const MERGE_AUDIT_DDL = `
CREATE TABLE IF NOT EXISTS self_merge_audit (
  merged_sha TEXT NOT NULL,
  proposal_id TEXT NOT NULL,
  branch TEXT NOT NULL,
  merged_at TEXT NOT NULL,
  merged_by TEXT NOT NULL,
  reason TEXT,
  branch_deleted_at TEXT,
  verify_result TEXT,
  reverted_at TEXT,
  UNIQUE(merged_sha)
);

CREATE INDEX IF NOT EXISTS self_merge_audit_branch ON self_merge_audit(branch);
`

export const SOPS_DDL = `
CREATE TABLE IF NOT EXISTS sops (
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL,
  path_globs TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  source_lesson_ids TEXT NOT NULL,
  importance REAL NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS sops_scope ON sops(scope);
`

export const META_SCHEMA_VERSION = "schema_version"

export const META_LAST_INDEXED_SEQ = "last_indexed_seq"

export const META_PENDING_WAKE = "pending_wake"

export const META_DEV_MODE = "dev_mode"

export const META_AUTONOMY_PAUSED = "autonomy_paused"

export const META_MERGE_AUDIT_EPOCH = "merge_audit_epoch"

export function readDevMode(db: DatabaseSync | undefined): boolean {
  if (db === undefined) return false
  try {
    return readMeta(db, META_DEV_MODE) === "1"
  } catch {
    return false
  }
}

export function writeDevMode(db: DatabaseSync, on: boolean): void {
  writeMeta(db, META_DEV_MODE, on ? "1" : "0")
}

export function readAutonomyPaused(db: DatabaseSync | undefined): boolean {
  if (db === undefined) return false
  try {
    return readMeta(db, META_AUTONOMY_PAUSED) === "1"
  } catch {
    return false
  }
}

export function writeAutonomyPaused(db: DatabaseSync, paused: boolean): void {
  writeMeta(db, META_AUTONOMY_PAUSED, paused ? "1" : "0")
}

export function openMemoryDb(file: string): DatabaseSync {
  if (file !== ":memory:") mkdirSync(dirname(file), { recursive: true })
  const db = new DatabaseSync(file)
  try {
    db.exec("PRAGMA journal_mode = WAL")
    db.exec("PRAGMA foreign_keys = ON")
    db.exec("PRAGMA busy_timeout = 4000")
    db.exec(DDL)
    migrate(db, file)
    return db
  } catch (error) {
    try {
      db.close()
    } catch {

    }
    throw error
  }
}

export function migrate(db: DatabaseSync, file?: string): void {
  ensureProposalsTable(db)
  migrateProposalsColumns(db)
  migrateProposalFocusId(db)
  migrateProposalReason(db)
  migrateProposalStatuses(db)
  ensurePendingEditsTable(db)
  migratePendingEditsColumns(db)
  ensureUsageTable(db)
  migrateUsageColumns(db)
  ensureMergeAuditTable(db)
  stampMergeAuditEpoch(db)
  ensureKnownGoodCheckpointsTable(db)
  migrateProposalReviewColumn(db)
  ensureJobsTable(db)
  ensureSopsTable(db)
  ensureMemoryOpsTable(db)
  ensureCompactionRunsTable(db)
  ensureMemoryProposalsTable(db)
  migrateMemoriesV11(db, file)
  ensureActiveHashIndex(db)
  ensureMemoryEdgesTable(db)
  dropMemoryEmbeddingsTable(db)
  dropDreamRunsTable(db)
  ensureEventChunksTable(db)
  ensureMemoryIndex(db)
  migrateSummariesColumns(db)
  migrateFocusColumns(db)
  migrateDropFocusAttempts(db)
  migrateDropTurnsTable(db)
  ensureFocusKeyIndex(db)
  ensureFocusConditionsTable(db)
  ensureQuestionsTable(db)
  const stored = readMeta(db, META_SCHEMA_VERSION)
  if (stored === undefined) {
    writeMeta(db, META_SCHEMA_VERSION, String(SCHEMA_VERSION))
    return
  }
  const version = Number.parseInt(stored, 10)
  if (!Number.isFinite(version)) {
    writeMeta(db, META_SCHEMA_VERSION, String(SCHEMA_VERSION))
    return
  }

  if (version < SCHEMA_VERSION) writeMeta(db, META_SCHEMA_VERSION, String(SCHEMA_VERSION))
}

export function ensureProposalsTable(db: DatabaseSync): void {
  db.exec(PROPOSALS_DDL)
}

export function migrateProposalsColumns(db: DatabaseSync): void {
  const columns = db.prepare("PRAGMA table_info(proposals)").all() as Array<Record<string, unknown>>
  const existing = new Set(columns.map((row) => String(row.name ?? "")))
  if (!existing.has("applied_at")) db.exec("ALTER TABLE proposals ADD COLUMN applied_at TEXT")
  if (!existing.has("merged_commit")) db.exec("ALTER TABLE proposals ADD COLUMN merged_commit TEXT")
  if (!existing.has("job_id")) db.exec("ALTER TABLE proposals ADD COLUMN job_id TEXT")
  if (!existing.has("verified_head_sha")) db.exec("ALTER TABLE proposals ADD COLUMN verified_head_sha TEXT")
  if (!existing.has("reverted_at")) db.exec("ALTER TABLE proposals ADD COLUMN reverted_at TEXT")
  if (!existing.has("parent_proposal_id")) db.exec("ALTER TABLE proposals ADD COLUMN parent_proposal_id TEXT")
}

export function migrateProposalFocusId(db: DatabaseSync): void {
  const columns = db.prepare("PRAGMA table_info(proposals)").all() as Array<Record<string, unknown>>
  if (columns.length === 0) return
  const existing = new Set(columns.map((row) => String(row.name ?? "")))
  if (existing.has("focus_id")) return
  db.exec("ALTER TABLE proposals ADD COLUMN focus_id TEXT")
}

export function migrateProposalReason(db: DatabaseSync): void {
  const columns = db.prepare("PRAGMA table_info(proposals)").all() as Array<Record<string, unknown>>
  const existing = new Set(columns.map((row) => String(row.name ?? "")))
  if (existing.has("reason")) return
  db.exec("ALTER TABLE proposals ADD COLUMN reason TEXT")
  db.prepare("UPDATE proposals SET reason = 'no_changes' WHERE error LIKE '%the worker produced no changes%'").run()
  db.prepare(
    "UPDATE proposals SET reason = 'timeout' WHERE reason IS NULL AND (error LIKE '%exceeded%' OR error LIKE '%no output for%')",
  ).run()
  db.prepare(
    "UPDATE proposals SET reason = 'worker_failed' WHERE reason IS NULL AND error IS NOT NULL AND trim(error) != ''",
  ).run()
  db.prepare("UPDATE proposals SET reason = 'green' WHERE reason IS NULL AND (error IS NULL OR trim(error) = '')").run()
}

export function ensurePendingEditsTable(db: DatabaseSync): void {
  db.exec(PENDING_EDITS_DDL)
}

export function migratePendingEditsColumns(db: DatabaseSync): void {
  const columns = db.prepare("PRAGMA table_info(self_edit_pending)").all() as Array<Record<string, unknown>>
  if (columns.length === 0) return
  const existing = new Set(columns.map((row) => String(row.name ?? "")))
  if (!existing.has("worktree")) db.exec("ALTER TABLE self_edit_pending ADD COLUMN worktree TEXT NULL")
  if (!existing.has("phase")) db.exec("ALTER TABLE self_edit_pending ADD COLUMN phase TEXT NOT NULL DEFAULT 'running'")
}

export function migrateProposalStatuses(db: DatabaseSync): void {
  const rows = db.prepare("SELECT id, tests FROM proposals WHERE status = 'open'").all() as Array<Record<string, unknown>>
  const stale = rows.filter((row) => !testsGreen(parseProposalTests(row.tests)))
  if (stale.length === 0) return
  const update = db.prepare(
    "UPDATE proposals SET status = 'failed', error = CASE WHEN error IS NULL OR trim(error) = '' THEN ? ELSE error END WHERE id = ? AND status = 'open'",
  )
  for (const row of stale) update.run(VERIFICATION_FAILED_ERROR, String(row.id ?? ""))
}

export function ensureMemoryOpsTable(db: DatabaseSync): void {
  db.exec(MEMORY_OPS_DDL)
  ensureColumn(db, "memory_ops", "proposal_id", "TEXT")
  ensureColumn(db, "memory_ops", "reject_code", "TEXT")
}

export function ensureCompactionRunsTable(db: DatabaseSync): void {
  db.exec(COMPACTION_RUNS_DDL)
  ensureColumn(db, "compaction_runs", "pending_at_start", "INTEGER")
  ensureColumn(db, "compaction_runs", "hallucinated", "INTEGER")
}

export function ensureMemoryProposalsTable(db: DatabaseSync): void {
  db.exec(MEMORY_PROPOSALS_DDL)
}

function ensureColumn(db: DatabaseSync, table: string, column: string, type: string): void {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Array<Record<string, unknown>>
  if (columns.some((row) => String(row.name ?? "") === column)) return
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`)
}

export function migrateMemoriesV11(db: DatabaseSync, file?: string): void {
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
    db.exec("DROP TABLE IF EXISTS memories_fts")
    db.exec("DROP TABLE IF EXISTS memories")
    db.exec(MEMORIES_DDL)
    db.exec("CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(body, tokenize='trigram', content='')")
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

export function ensureActiveHashIndex(db: DatabaseSync): void {
  const existing = db
    .prepare("SELECT type AS kind, sql AS ddl FROM sqlite_master WHERE name = 'memories_active_hash'")
    .get()
  if (existing !== undefined) {
    if (String(existing.kind) === "index" && activeHashIndexIsValid(String(existing.ddl))) return
    db.exec("DROP INDEX IF EXISTS memories_active_hash")
  }
  dedupeActiveHashes(db)
  db.exec(MEMORIES_ACTIVE_HASH_INDEX)
}

function activeHashIndexIsValid(ddl: string): boolean {
  const flat = ddl.replace(/\s+/g, " ").toLowerCase()
  if (!flat.includes("unique index")) return false
  if (!flat.includes("(normalized_hash)")) return false
  return /where .*state in \('raw', 'live'\)/.test(flat)
}

function backupPreV11Memories(db: DatabaseSync, file: string | undefined): void {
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

export function dropMemoryEmbeddingsTable(db: DatabaseSync): void {
  db.exec("DROP INDEX IF EXISTS memory_embeddings_model")
  db.exec("DROP TABLE IF EXISTS memory_embeddings")
}

export function dropDreamRunsTable(db: DatabaseSync): void {
  db.exec("DROP TABLE IF EXISTS dream_runs")
}

export function migrateSummariesColumns(db: DatabaseSync): void {
  const columns = db.prepare("PRAGMA table_info(summaries)").all() as Array<Record<string, unknown>>
  if (columns.length === 0) return
  const existing = new Set(columns.map((row) => String(row.name ?? "")))
  if (!existing.has("first_kept_seq")) db.exec("ALTER TABLE summaries ADD COLUMN first_kept_seq INTEGER")
}

export function migrateFocusColumns(db: DatabaseSync): void {
  const columns = db.prepare("PRAGMA table_info(focus)").all() as Array<Record<string, unknown>>
  if (columns.length === 0) return
  const existing = new Set(columns.map((row) => String(row.name ?? "")))
  if (!existing.has("evidence")) db.exec("ALTER TABLE focus ADD COLUMN evidence TEXT")
  if (!existing.has("accept")) db.exec("ALTER TABLE focus ADD COLUMN accept TEXT")
  if (!existing.has("why")) db.exec("ALTER TABLE focus ADD COLUMN why TEXT")
  if (!existing.has("reason")) db.exec("ALTER TABLE focus ADD COLUMN reason TEXT")
  if (!existing.has("blocked_by")) db.exec("ALTER TABLE focus ADD COLUMN blocked_by TEXT")
  if (!existing.has("parent")) db.exec("ALTER TABLE focus ADD COLUMN parent TEXT")
  if (!existing.has("dispatch_kind")) db.exec("ALTER TABLE focus ADD COLUMN dispatch_kind TEXT")
  if (!existing.has("repo")) db.exec("ALTER TABLE focus ADD COLUMN repo TEXT")
  if (!existing.has("kind")) db.exec("ALTER TABLE focus ADD COLUMN kind TEXT")
  if (!existing.has("schedule")) db.exec("ALTER TABLE focus ADD COLUMN schedule TEXT")
  if (!existing.has("parent_proposal_id")) db.exec("ALTER TABLE focus ADD COLUMN parent_proposal_id TEXT")
  if (!existing.has("key")) db.exec("ALTER TABLE focus ADD COLUMN key TEXT")
  if (!existing.has("title")) db.exec("ALTER TABLE focus ADD COLUMN title TEXT")
}

export function dropColumnIfPresent(db: DatabaseSync, table: string, column: string): boolean {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Array<Record<string, unknown>>
  if (!columns.some((row) => String(row.name ?? "") === column)) return false
  try {
    db.exec(`ALTER TABLE ${table} DROP COLUMN ${column}`)
    return true
  } catch {
    return false
  }
}

export function migrateDropFocusAttempts(db: DatabaseSync): void {
  dropColumnIfPresent(db, "focus", "attempts")
  dropColumnIfPresent(db, "focus_archive", "attempts")
}

export function migrateDropTurnsTable(db: DatabaseSync): void {
  const present = db.prepare("SELECT 1 AS n FROM sqlite_master WHERE type = 'table' AND name = 'turns'").get()
  if (present === undefined) return
  const counted = db.prepare("SELECT count(*) AS n FROM turns").get()
  if (Number(counted?.n ?? 0) > 0) return
  db.exec("DROP TABLE turns")
}

export function ensureFocusKeyIndex(db: DatabaseSync): void {
  const columns = db.prepare("PRAGMA table_info(focus)").all() as Array<Record<string, unknown>>
  if (columns.length === 0) return
  db.exec(
    "CREATE UNIQUE INDEX IF NOT EXISTS focus_key ON focus(COALESCE(parent, ''), key) " +
      "WHERE key IS NOT NULL AND (state IS NULL OR (state <> 'done' AND state <> 'dropped'))",
  )
}

export function ensureJobsTable(db: DatabaseSync): void {
  db.exec(JOBS_DDL)
}

export function ensureSopsTable(db: DatabaseSync): void {
  db.exec(SOPS_DDL)
}

export function ensureUsageTable(db: DatabaseSync): void {
  db.exec(USAGE_DDL)
}

export function migrateUsageColumns(db: DatabaseSync): void {
  const columns = db.prepare("PRAGMA table_info(usage)").all() as Array<Record<string, unknown>>
  if (columns.length === 0) return
  const existing = new Set(columns.map((row) => String(row.name ?? "")))
  if (!existing.has("cached_tokens")) db.exec("ALTER TABLE usage ADD COLUMN cached_tokens INTEGER NOT NULL DEFAULT 0")
  if (!existing.has("job_id")) db.exec("ALTER TABLE usage ADD COLUMN job_id TEXT")
  db.exec("CREATE INDEX IF NOT EXISTS usage_job ON usage(job_id)")
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS usage_job_kind_unique ON usage(job_id, kind) WHERE job_id IS NOT NULL")
}

export function ensureMergeAuditTable(db: DatabaseSync): void {
  db.exec(MERGE_AUDIT_DDL)
  migrateMergeAuditColumns(db)
}

const KNOWN_GOOD_DDL = `
CREATE TABLE IF NOT EXISTS known_good_checkpoints (
  sha TEXT PRIMARY KEY,
  recorded_at TEXT NOT NULL,
  source TEXT NOT NULL,
  subject TEXT,
  proposal_id TEXT
);

CREATE INDEX IF NOT EXISTS known_good_recorded ON known_good_checkpoints(recorded_at);
`

export function ensureKnownGoodCheckpointsTable(db: DatabaseSync): void {
  db.exec(KNOWN_GOOD_DDL)
}

export function readMergeAuditEpoch(db: DatabaseSync): number | undefined {
  const stored = readMeta(db, META_MERGE_AUDIT_EPOCH)
  const seconds = stored === undefined ? Number.NaN : Number.parseInt(stored, 10)
  return Number.isFinite(seconds) && seconds >= 0 ? seconds : undefined
}

export function stampMergeAuditEpoch(db: DatabaseSync, now: Date = new Date()): number {
  const stored = readMergeAuditEpoch(db)
  if (stored !== undefined) return stored
  const row = db.prepare("SELECT MIN(merged_at) AS at FROM self_merge_audit").get() as { at?: unknown } | undefined
  const earliest = typeof row?.at === "string" ? Date.parse(row.at) : Number.NaN
  const epoch = Number.isFinite(earliest) ? Math.floor(earliest / 1000) : Math.floor(now.getTime() / 1000)
  writeMeta(db, META_MERGE_AUDIT_EPOCH, String(epoch))
  return epoch
}

export function migrateProposalReviewColumn(db: DatabaseSync): void {
  const columns = db.prepare("PRAGMA table_info(proposals)").all() as Array<Record<string, unknown>>
  if (columns.length === 0) return
  if (columns.some((row) => String(row.name ?? "") === "review_result")) return
  db.exec("ALTER TABLE proposals ADD COLUMN review_result TEXT")
}

export function hasProposalReviewColumn(db: DatabaseSync): boolean {
  try {
    const columns = db.prepare("PRAGMA table_info(proposals)").all() as Array<Record<string, unknown>>
    return columns.some((row) => String(row.name ?? "") === "review_result")
  } catch {
    return false
  }
}

export function writeProposalReviewResult(db: DatabaseSync, id: string, value: string): boolean {
  if (!hasProposalReviewColumn(db)) return false
  db.prepare("UPDATE proposals SET review_result = ? WHERE id = ?").run(value, id)
  return true
}

export function listProposalReviewResults(db: DatabaseSync): Map<string, string> {
  const found = new Map<string, string>()
  if (!hasProposalReviewColumn(db)) return found
  const rows = db.prepare("SELECT id, review_result FROM proposals WHERE review_result IS NOT NULL").all() as Array<
    Record<string, unknown>
  >
  for (const row of rows) {
    const id = row.id
    const value = row.review_result
    if (typeof id === "string" && id !== "" && typeof value === "string" && value !== "") found.set(id, value)
  }
  return found
}

export function migrateMergeAuditColumns(db: DatabaseSync): void {
  const columns = db.prepare("PRAGMA table_info(self_merge_audit)").all() as Array<Record<string, unknown>>
  if (columns.length === 0) return
  if (columns.some((row) => String(row.name ?? "") === "reverted_at")) return
  db.exec("ALTER TABLE self_merge_audit ADD COLUMN reverted_at TEXT")
}

export function ensureMemoryEdgesTable(db: DatabaseSync): void {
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

export function ensureEventChunksTable(db: DatabaseSync): void {
  db.exec(
    "CREATE TABLE IF NOT EXISTS event_chunks (seq INTEGER NOT NULL, chunk INTEGER NOT NULL, " +
      "body TEXT NOT NULL, PRIMARY KEY(seq, chunk))",
  )
}

export function readMeta(db: DatabaseSync, key: string): string | undefined {
  const row = db.prepare("SELECT value FROM meta WHERE key = ?").get(key)
  if (row === undefined) return undefined
  const value = row.value
  return typeof value === "string" ? value : value === null ? undefined : String(value)
}

export function writeMeta(db: DatabaseSync, key: string, value: string): void {
  db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)").run(key, value)
}

export function writeMetaMany(db: DatabaseSync, entries: Record<string, string>): void {
  const keys = Object.keys(entries)
  if (keys.length === 0) return
  const statement = db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)")
  db.exec("BEGIN")
  try {
    for (const key of keys) statement.run(key, entries[key] as string)
    db.exec("COMMIT")
  } catch (error) {
    db.exec("ROLLBACK")
    throw error
  }
}

export function deleteMeta(db: DatabaseSync, key: string): void {
  db.prepare("DELETE FROM meta WHERE key = ?").run(key)
}

export function readMetaPrefix(db: DatabaseSync, prefix: string): Record<string, string> {
  const rows = db
    .prepare("SELECT key, value FROM meta WHERE substr(key, 1, ?) = ?")
    .all(prefix.length, prefix) as Array<Record<string, unknown>>
  const found: Record<string, string> = {}
  for (const row of rows) {
    const key = row.key
    const value = row.value
    if (typeof key !== "string") continue
    if (typeof value === "string") found[key] = value
    else if (value !== null && value !== undefined) found[key] = String(value)
  }
  return found
}

export function deleteMetaPrefix(db: DatabaseSync, prefix: string): void {
  db.prepare("DELETE FROM meta WHERE substr(key, 1, ?) = ?").run(prefix.length, prefix)
}

export function schemaVersion(db: DatabaseSync): number {
  const raw = readMeta(db, META_SCHEMA_VERSION)
  if (raw === undefined) return 0
  const parsed = Number.parseInt(raw, 10)
  return Number.isFinite(parsed) ? parsed : 0
}

export function lastIndexedSeq(db: DatabaseSync): number {
  const raw = readMeta(db, META_LAST_INDEXED_SEQ)
  if (raw === undefined) return -1
  const parsed = Number.parseInt(raw, 10)
  return Number.isFinite(parsed) ? parsed : -1
}
