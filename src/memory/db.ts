import { join } from "node:path"
import { ensureFocusConditionsTable } from "./conditions.ts"
import { ensureQuestionsTable } from "./questions.ts"
import { VERIFICATION_FAILED_ERROR, parseProposalTests, testsGreen } from "./proposals.ts"
import { dedupeActiveHashes } from "./memories.ts"
import { ensureMemoryIndex } from "./memory-fts.ts"
import { runMigrations, type MemoryMigration } from "./migrations.ts"
import { MEMORIES_ACTIVE_HASH_INDEX, MEMORIES_DDL, MEMORIES_FTS_DDL, MEMORY_EDGES_DDL, MEMORY_OPS_DDL, addActiveHashIndex, dropActiveHashIndex, dropMemoryEmbeddingsTable, ensureMemoryEdgesTable, ensureMemoryOpsTable, migrateMemoriesV11, openDatabaseSync, readActiveHashIndex, type MemoryDb } from "./store-sqlite.ts"
import { FOCUS_ADDED_COLUMNS } from "./focus-row.ts"
import { ensureFocusMessagesTable, migrateFocusActorColumns, migrateFocusCreatedAt, migrateFocusDeliverableColumn, migrateFocusDependsOnColumn, migrateFocusQueueColumn, migrateFocusStageColumns, migrateFocusStoppedState } from "./store-focus-actor.ts"
export { migrateFocusCreatedAt }
import { ensureDispatchEventsTable, ensureJobsStartedIndex } from "./store-dispatch.ts"
import { ensureLlmHttpTables } from "./llm-http.ts"
import { backfillFocusStateEvents } from "./store-focus.ts"
import { ensureHostMetricsTables } from "./store-metrics.ts"
import { ensureLlmRequestsTables } from "./llm-requests.ts"
import { migrateDropSystemCheckupFocuses, migrateLegacyCheckupFocuses } from "./focus-checkup-migration.ts"
import { ensureCapabilitiesTable } from "../capabilities/schema.ts"
import { migrateMemoryPointersOnce } from "./pointers.ts"
import { ensureSessionReadPositionTable, migrateReadingPositionSeenAnchor } from "./store-read-position.ts"
import { ensureTriggerColumns, ensureTriggersTables, ensureUsageTriggerColumn } from "./store-triggers.ts"
import { migrateMachines, migrateRoleMachines, migrateRoleMachinesFromLegacyPolicy } from "./machines-schema.ts"
export {
  MEMORIES_ACTIVE_HASH_INDEX,
  MEMORIES_DDL,
  MEMORY_OPS_DDL,
  dropMemoryEmbeddingsTable,
  ensureMemoryEdgesTable,
  ensureMemoryOpsTable,
  migrateMemoriesV11,
} from "./store-sqlite.ts"
export function ensureMemoryOriginColumn(db: MemoryDb): void {
  const columns = db.prepare("PRAGMA table_info(memories)").all() as Array<Record<string, unknown>>
  if (columns.length === 0) return
  if (columns.some((row) => String(row.name ?? "") === "origin")) return
  db.exec("ALTER TABLE memories ADD COLUMN origin TEXT")
}

function migrateMachinesDropRootsConfig(db: MemoryDb): void {
  const names = new Set((db.prepare("PRAGMA table_info(machines)").all() as Array<Record<string, unknown>>).map((row) => String(row.name ?? "")))
  const assignments = [names.has("roots_json") ? "roots_json = '[]'" : "", names.has("default_root") ? "default_root = ''" : ""].filter(Boolean)
  if (assignments.length > 0) db.exec(`UPDATE machines SET ${assignments.join(", ")}`)
}

function migration(
  version: number,
  name: string,
  up: (db: MemoryDb, file?: string) => void,
  transactional = true,
): MemoryMigration {
  return { version, name, up, transactional }
}

export const MEMORY_MIGRATIONS: readonly MemoryMigration[] = [
  migration(1, "proposals-table", ensureProposalsTable),
  migration(2, "proposals-columns", migrateProposalsColumns),
  migration(3, "proposal-focus-id", migrateProposalFocusId),
  migration(4, "proposal-reason", migrateProposalReason),
  migration(5, "proposal-statuses", migrateProposalStatuses),
  migration(6, "pending-edits-table", ensurePendingEditsTable),
  migration(7, "pending-edits-columns", migratePendingEditsColumns),
  migration(8, "usage-table", ensureUsageTable),
  migration(9, "usage-columns", migrateUsageColumns),
  migration(10, "known-good-checkpoints-table", ensureKnownGoodCheckpointsTable),
  migration(11, "proposal-review-column", migrateProposalReviewColumn),
  migration(12, "jobs-table", ensureJobsTable),
  migration(13, "sops-table", ensureSopsTable),
  migration(14, "memory-ops-table", ensureMemoryOpsTable),
  migration(15, "compaction-runs-table", ensureCompactionRunsTable),
  migration(16, "drop-memory-proposals", migrateDropMemoryProposals),
  migration(17, "memories-v11", (db, file) => migrateMemoriesV11(db, file), false),
  migration(18, "active-hash-index", ensureActiveHashIndex),
  migration(19, "memory-edges", ensureMemoryEdgesTable),
  migration(20, "drop-memory-embeddings", dropMemoryEmbeddingsTable),
  migration(21, "drop-dream-runs", dropDreamRunsTable),
  migration(22, "event-chunks-table", ensureEventChunksTable),
  migration(23, "memory-index", ensureMemoryIndex),
  migration(24, "summaries-columns", migrateSummariesColumns),
  migration(25, "focus-columns", migrateFocusColumns),
  migration(26, "focus-lease-columns", migrateFocusLeaseColumns),
  migration(27, "focus-delivery-columns", migrateFocusDeliveryColumns),
  migration(28, "focus-watchdog-columns", migrateFocusWatchdogColumns),
  migration(29, "drop-focus-attempts", migrateDropFocusAttempts),
  migration(30, "drop-turns-table", migrateDropTurnsTable),
  migration(31, "focus-key-index", ensureFocusKeyIndex),
  migration(32, "drop-focus-ledger-tables", dropFocusLedgerTables),
  migration(33, "focus-conditions-table", ensureFocusConditionsTable),
  migration(34, "questions-table", ensureQuestionsTable),
  migration(35, "focus-actor-columns", migrateFocusActorColumns),
  migration(36, "focus-messages-table", ensureFocusMessagesTable),
  migration(37, "memory-origin", ensureMemoryOriginColumn),
  migration(38, "focus-state-events-backfill", backfillFocusStateEvents),
  migration(39, "focus-deliverable-column", migrateFocusDeliverableColumn),
  migration(40, "focus-ack-actor", migrateFocusAckActorColumns),
  migration(41, "llm-http-tables", ensureLlmHttpTables),
  migration(42, "usage-ttft", ensureUsageTtftColumn),
  migration(43, "focus-actor-stages", migrateFocusStageColumns),
  migration(44, "host-metrics-tables", ensureHostMetricsTables),
  migration(45, "focus-queue-column", migrateFocusQueueColumn),
  migration(46, "dispatch-events-table", ensureDispatchEventsTable),
  migration(47, "jobs-started-index", ensureJobsStartedIndex),
  migration(48, "llm-requests-tables", ensureLlmRequestsTables),
  migration(49, "roles-table", ensureRolesTable),
  migration(50, "focus-role-columns", migrateFocusRoleColumns),
  migration(51, "focus-depends-on-column", migrateFocusDependsOnColumn),
  migration(52, "drop-system-checkup-focuses", migrateDropSystemCheckupFocuses),
  migration(53, "drop-renamed-checkup-focuses", migrateLegacyCheckupFocuses),
  migration(54, "capabilities-table", ensureCapabilitiesTable),
  migration(55, "role-workdir", migrateRoleWorkdir),
  migration(56, "focus-created-at", migrateFocusCreatedAt),
  migration(57, "memory-pointers", migrateMemoryPointersOnce),
  migration(58, "reading-position", ensureSessionReadPositionTable),
  migration(59, "triggers-tables", ensureTriggersTables),
  migration(60, "focus-trigger-origin", ensureTriggerColumns),
  migration(61, "trigger-usage-dimension", ensureUsageTriggerColumn),
  migration(62, "reading-position-ownership", ensureSessionReadPositionTable),
  migration(63, "reading-position-seen-anchor", migrateReadingPositionSeenAnchor),
  migration(64, "machines-and-locations", migrateMachines),
  migration(65, "role-machines-binding", migrateRoleMachines),
  migration(66, "machines-drop-roots-config", migrateMachinesDropRootsConfig),
  migration(67, "role-machines-legacy-policy", migrateRoleMachinesFromLegacyPolicy),
  migration(68, "focus-stopped-state", migrateFocusStoppedState),
]

export const SCHEMA_VERSION = MEMORY_MIGRATIONS[MEMORY_MIGRATIONS.length - 1]?.version ?? 0
const MEMORY_DB_FILENAME = "memory.db"

export function memoryDbPath(agentHome: string): string {
  return join(agentHome, MEMORY_DB_FILENAME)
}

const COMPACTION_RUNS_DDL = `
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

const DDL = `
CREATE TABLE IF NOT EXISTS events (
  seq INTEGER PRIMARY KEY,
  ts TEXT,
  type TEXT,
  data TEXT NOT NULL
);

${MEMORY_EDGES_DDL}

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
  created_at TEXT,
  source TEXT,
  seq INTEGER,
  evidence TEXT,
  accept TEXT,
  checks TEXT,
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
${MEMORIES_FTS_DDL}

CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT
);

CREATE INDEX IF NOT EXISTS events_type ON events(type);
CREATE INDEX IF NOT EXISTS focus_state ON focus(state);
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
  job_id TEXT,
  ttft_ms INTEGER,
  trigger_id TEXT
);

CREATE INDEX IF NOT EXISTS usage_ts ON usage(ts);
`

const JOBS_DDL = `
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

const ROLES_DDL = `
CREATE TABLE IF NOT EXISTS roles (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  description TEXT NOT NULL DEFAULT '',
  system_prompt TEXT NOT NULL DEFAULT '',
  workdir TEXT NOT NULL DEFAULT '',
  skills_json TEXT NOT NULL DEFAULT '[]',
  mcp_servers_json TEXT NOT NULL DEFAULT '[]',
  extensions_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`

const SOPS_DDL = `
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

const META_SCHEMA_VERSION = "schema_version"
export const META_LAST_INDEXED_SEQ = "last_indexed_seq"
export const META_PENDING_WAKE = "pending_wake"
export const META_DEV_MODE = "dev_mode"
const META_AUTONOMY_PAUSED = "autonomy_paused"

export function readDevMode(db: MemoryDb | undefined): boolean {
  if (db === undefined) return false
  try {
    return readMeta(db, META_DEV_MODE) === "1"
  } catch {
    return false
  }
}

export function writeDevMode(db: MemoryDb, on: boolean): void {
  writeMeta(db, META_DEV_MODE, on ? "1" : "0")
}

export function readAutonomyPaused(db: MemoryDb | undefined): boolean {
  if (db === undefined) return false
  try {
    return readMeta(db, META_AUTONOMY_PAUSED) === "1"
  } catch {
    return false
  }
}

export function writeAutonomyPaused(db: MemoryDb, paused: boolean): void {
  writeMeta(db, META_AUTONOMY_PAUSED, paused ? "1" : "0")
}

export function openMemoryDb(file: string): MemoryDb {
  const db = openDatabaseSync(file)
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

export function migrate(db: MemoryDb, file?: string): void {
  const ran = runMigrations(db, MEMORY_MIGRATIONS, file)
  if (ran.length < MEMORY_MIGRATIONS.length) reconcileSchema(db, file)
  syncSchemaVersion(db)
}

function reconcileSchema(db: MemoryDb, file?: string): void {
  for (const item of MEMORY_MIGRATIONS) item.up(db, file)
}

function syncSchemaVersion(db: MemoryDb): void {
  const stored = readMeta(db, META_SCHEMA_VERSION)
  if (stored === undefined) {
    writeMeta(db, META_SCHEMA_VERSION, String(SCHEMA_VERSION))
    return
  }
  const version = Number.parseInt(stored, 10)
  if (!Number.isFinite(version) || version < SCHEMA_VERSION) {
    writeMeta(db, META_SCHEMA_VERSION, String(SCHEMA_VERSION))
  }
}

const FOCUS_LEASE_COLUMNS: ReadonlyArray<{ name: string; type: string }> = [
  { name: "lease_job_id", type: "TEXT" },
  { name: "lease_until", type: "TEXT" },
  { name: "lease_attempt", type: "INTEGER NOT NULL DEFAULT 0" },
  { name: "relay_count", type: "INTEGER NOT NULL DEFAULT 0" },
]

function dropFocusLedgerTables(db: MemoryDb): void {
  db.exec("DROP TABLE IF EXISTS focus_revisions")
  db.exec("DROP TABLE IF EXISTS focus_origins")
}

function migrateFocusLeaseColumns(db: MemoryDb): void {
  for (const table of ["focus", "focus_archive"]) {
    const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Array<Record<string, unknown>>
    if (columns.length === 0) continue
    const existing = new Set(columns.map((row) => String(row.name ?? "")))
    for (const column of FOCUS_LEASE_COLUMNS) {
      if (!existing.has(column.name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column.name} ${column.type}`)
    }
  }
}

const FOCUS_DELIVERY_COLUMNS: ReadonlyArray<{ name: string; type: string }> = [
  { name: "delivered_at", type: "TEXT" },
  { name: "acked_at", type: "TEXT" },
  { name: "notice_seq", type: "INTEGER" },
  { name: "notice_summary", type: "TEXT" },
]

function migrateFocusDeliveryColumns(db: MemoryDb): void {
  for (const table of ["focus", "focus_archive"]) {
    const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Array<Record<string, unknown>>
    if (columns.length === 0) continue
    const existing = new Set(columns.map((row) => String(row.name ?? "")))
    for (const column of FOCUS_DELIVERY_COLUMNS) {
      if (!existing.has(column.name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column.name} ${column.type}`)
    }
  }
}

const FOCUS_ACK_ACTOR_COLUMNS: ReadonlyArray<{ name: string; type: string }> = [
  { name: "acked_by", type: "TEXT" },
]

function migrateFocusAckActorColumns(db: MemoryDb): void {
  for (const table of ["focus", "focus_archive"]) {
    const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Array<Record<string, unknown>>
    if (columns.length === 0) continue
    const existing = new Set(columns.map((row) => String(row.name ?? "")))
    for (const column of FOCUS_ACK_ACTOR_COLUMNS) {
      if (!existing.has(column.name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column.name} ${column.type}`)
    }
  }
}

const FOCUS_WATCHDOG_COLUMNS: ReadonlyArray<{ name: string; type: string }> = [
  { name: "next_check_at", type: "TEXT" },
  { name: "watchdog_renewals", type: "INTEGER NOT NULL DEFAULT 0" },
  { name: "watchdog_note", type: "TEXT" },
]

function migrateFocusWatchdogColumns(db: MemoryDb): void {
  for (const table of ["focus", "focus_archive"]) {
    const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Array<Record<string, unknown>>
    if (columns.length === 0) continue
    const existing = new Set(columns.map((row) => String(row.name ?? "")))
    for (const column of FOCUS_WATCHDOG_COLUMNS) {
      if (!existing.has(column.name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column.name} ${column.type}`)
    }
  }
}

function ensureProposalsTable(db: MemoryDb): void {
  db.exec(PROPOSALS_DDL)
}

function migrateProposalsColumns(db: MemoryDb): void {
  const columns = db.prepare("PRAGMA table_info(proposals)").all() as Array<Record<string, unknown>>
  const existing = new Set(columns.map((row) => String(row.name ?? "")))
  if (!existing.has("applied_at")) db.exec("ALTER TABLE proposals ADD COLUMN applied_at TEXT")
  if (!existing.has("merged_commit")) db.exec("ALTER TABLE proposals ADD COLUMN merged_commit TEXT")
  if (!existing.has("job_id")) db.exec("ALTER TABLE proposals ADD COLUMN job_id TEXT")
  if (!existing.has("verified_head_sha")) db.exec("ALTER TABLE proposals ADD COLUMN verified_head_sha TEXT")
  if (!existing.has("reverted_at")) db.exec("ALTER TABLE proposals ADD COLUMN reverted_at TEXT")
  if (!existing.has("parent_proposal_id")) db.exec("ALTER TABLE proposals ADD COLUMN parent_proposal_id TEXT")
}

function migrateProposalFocusId(db: MemoryDb): void {
  const columns = db.prepare("PRAGMA table_info(proposals)").all() as Array<Record<string, unknown>>
  if (columns.length === 0) return
  const existing = new Set(columns.map((row) => String(row.name ?? "")))
  if (existing.has("focus_id")) return
  db.exec("ALTER TABLE proposals ADD COLUMN focus_id TEXT")
}

function migrateProposalReason(db: MemoryDb): void {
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

function ensurePendingEditsTable(db: MemoryDb): void {
  db.exec(PENDING_EDITS_DDL)
}

function migratePendingEditsColumns(db: MemoryDb): void {
  const columns = db.prepare("PRAGMA table_info(self_edit_pending)").all() as Array<Record<string, unknown>>
  if (columns.length === 0) return
  const existing = new Set(columns.map((row) => String(row.name ?? "")))
  if (!existing.has("worktree")) db.exec("ALTER TABLE self_edit_pending ADD COLUMN worktree TEXT NULL")
  if (!existing.has("phase")) db.exec("ALTER TABLE self_edit_pending ADD COLUMN phase TEXT NOT NULL DEFAULT 'running'")
}

function migrateProposalStatuses(db: MemoryDb): void {
  const rows = db.prepare("SELECT id, tests FROM proposals WHERE status = 'open'").all() as Array<Record<string, unknown>>
  const stale = rows.filter((row) => !testsGreen(parseProposalTests(row.tests)))
  if (stale.length === 0) return
  const update = db.prepare(
    "UPDATE proposals SET status = 'failed', error = CASE WHEN error IS NULL OR trim(error) = '' THEN ? ELSE error END WHERE id = ? AND status = 'open'",
  )
  for (const row of stale) update.run(VERIFICATION_FAILED_ERROR, String(row.id ?? ""))
}

export function ensureCompactionRunsTable(db: MemoryDb): void {
  db.exec(COMPACTION_RUNS_DDL)
  ensureColumn(db, "compaction_runs", "pending_at_start", "INTEGER")
  ensureColumn(db, "compaction_runs", "hallucinated", "INTEGER")
}

function ensureColumn(db: MemoryDb, table: string, column: string, type: string): void {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Array<Record<string, unknown>>
  if (columns.some((row) => String(row.name ?? "") === column)) return
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`)
}

export function ensureActiveHashIndex(db: MemoryDb): void {
  const existing = readActiveHashIndex(db)
  if (existing !== undefined) {
    if (existing.kind === "index" && activeHashIndexIsValid(existing.ddl)) return
    dropActiveHashIndex(db)
  }
  dedupeActiveHashes(db)
  addActiveHashIndex(db)
}

function activeHashIndexIsValid(ddl: string): boolean {
  const flat = ddl.replace(/\s+/g, " ").toLowerCase()
  if (!flat.includes("unique index")) return false
  if (!flat.includes("(normalized_hash)")) return false
  return /where .*state in \('raw', 'live'\)/.test(flat)
}

function dropDreamRunsTable(db: MemoryDb): void {
  db.exec("DROP TABLE IF EXISTS dream_runs")
}

function migrateSummariesColumns(db: MemoryDb): void {
  const columns = db.prepare("PRAGMA table_info(summaries)").all() as Array<Record<string, unknown>>
  if (columns.length === 0) return
  const existing = new Set(columns.map((row) => String(row.name ?? "")))
  if (!existing.has("first_kept_seq")) db.exec("ALTER TABLE summaries ADD COLUMN first_kept_seq INTEGER")
}

export function migrateFocusColumns(db: MemoryDb): void {
  for (const table of ["focus", "focus_archive"]) {
    const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Array<Record<string, unknown>>
    if (columns.length === 0) continue
    const existing = new Set(columns.map((row) => String(row.name ?? "")))
    for (const name of FOCUS_ADDED_COLUMNS) {
      if (!existing.has(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} TEXT`)
    }
  }
}

function dropColumnIfPresent(db: MemoryDb, table: string, column: string): boolean {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Array<Record<string, unknown>>
  if (!columns.some((row) => String(row.name ?? "") === column)) return false
  try {
    db.exec(`ALTER TABLE ${table} DROP COLUMN ${column}`)
    return true
  } catch {
    return false
  }
}

function migrateDropFocusAttempts(db: MemoryDb): void {
  dropColumnIfPresent(db, "focus", "attempts")
  dropColumnIfPresent(db, "focus_archive", "attempts")
}

function migrateDropMemoryProposals(db: MemoryDb): void {
  const present = db.prepare("SELECT 1 AS n FROM sqlite_master WHERE type = 'table' AND name = 'memory_proposals'").get()
  if (present === undefined) return
  db.exec("DROP TABLE memory_proposals")
}

function migrateDropTurnsTable(db: MemoryDb): void {
  const present = db.prepare("SELECT 1 AS n FROM sqlite_master WHERE type = 'table' AND name = 'turns'").get()
  if (present === undefined) return
  const counted = db.prepare("SELECT count(*) AS n FROM turns").get()
  if (Number(counted?.n ?? 0) > 0) return
  db.exec("DROP TABLE turns")
}

function ensureFocusKeyIndex(db: MemoryDb): void {
  const columns = db.prepare("PRAGMA table_info(focus)").all() as Array<Record<string, unknown>>
  if (columns.length === 0) return
  db.exec(
    "CREATE UNIQUE INDEX IF NOT EXISTS focus_key ON focus(COALESCE(parent, ''), key) " +
      "WHERE key IS NOT NULL AND (state IS NULL OR (state <> 'done' AND state <> 'dropped'))",
  )
}

function ensureJobsTable(db: MemoryDb): void {
  db.exec(JOBS_DDL)
}

export function ensureSopsTable(db: MemoryDb): void {
  db.exec(SOPS_DDL)
}

export function ensureRolesTable(db: MemoryDb): void {
  db.exec(ROLES_DDL)
}

export function migrateRoleWorkdir(db: MemoryDb): void {
  ensureRolesTable(db)
  const columns = db.prepare("PRAGMA table_info(roles)").all() as Array<Record<string, unknown>>
  if (columns.some((row) => String(row.name ?? "") === "workdir")) return
  db.exec("ALTER TABLE roles ADD COLUMN workdir TEXT NOT NULL DEFAULT ''")
}

const FOCUS_ROLE_COLUMNS: ReadonlyArray<{ name: string; type: string }> = [
  { name: "role_id", type: "TEXT" },
  { name: "role_name", type: "TEXT" },
  { name: "role_snapshot_json", type: "TEXT" },
]

export function migrateFocusRoleColumns(db: MemoryDb): void {
  ensureRolesTable(db)
  for (const table of ["focus", "focus_archive"]) {
    const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Array<Record<string, unknown>>
    if (columns.length === 0) continue
    const existing = new Set(columns.map((row) => String(row.name ?? "")))
    for (const column of FOCUS_ROLE_COLUMNS) {
      if (!existing.has(column.name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column.name} ${column.type}`)
    }
  }
}

function ensureUsageTable(db: MemoryDb): void {
  db.exec(USAGE_DDL)
}

function migrateUsageColumns(db: MemoryDb): void {
  const columns = db.prepare("PRAGMA table_info(usage)").all() as Array<Record<string, unknown>>
  if (columns.length === 0) return
  const existing = new Set(columns.map((row) => String(row.name ?? "")))
  if (!existing.has("cached_tokens")) db.exec("ALTER TABLE usage ADD COLUMN cached_tokens INTEGER NOT NULL DEFAULT 0")
  if (!existing.has("job_id")) db.exec("ALTER TABLE usage ADD COLUMN job_id TEXT")
  db.exec("CREATE INDEX IF NOT EXISTS usage_job ON usage(job_id)")
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS usage_job_kind_unique ON usage(job_id, kind) WHERE job_id IS NOT NULL")
}

function ensureUsageTtftColumn(db: MemoryDb): void {
  const columns = db.prepare("PRAGMA table_info(usage)").all() as Array<Record<string, unknown>>
  if (columns.length === 0) return
  if (columns.some((row) => String(row.name ?? "") === "ttft_ms")) return
  db.exec("ALTER TABLE usage ADD COLUMN ttft_ms INTEGER")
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

function ensureKnownGoodCheckpointsTable(db: MemoryDb): void {
  db.exec(KNOWN_GOOD_DDL)
}

function migrateProposalReviewColumn(db: MemoryDb): void {
  const columns = db.prepare("PRAGMA table_info(proposals)").all() as Array<Record<string, unknown>>
  if (columns.length === 0) return
  if (columns.some((row) => String(row.name ?? "") === "review_result")) return
  db.exec("ALTER TABLE proposals ADD COLUMN review_result TEXT")
}

function hasProposalReviewColumn(db: MemoryDb): boolean {
  try {
    const columns = db.prepare("PRAGMA table_info(proposals)").all() as Array<Record<string, unknown>>
    return columns.some((row) => String(row.name ?? "") === "review_result")
  } catch {
    return false
  }
}

export function writeProposalReviewResult(db: MemoryDb, id: string, value: string): boolean {
  if (!hasProposalReviewColumn(db)) return false
  db.prepare("UPDATE proposals SET review_result = ? WHERE id = ?").run(value, id)
  return true
}

export function listProposalReviewResults(db: MemoryDb): Map<string, string> {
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

function ensureEventChunksTable(db: MemoryDb): void {
  db.exec(
    "CREATE TABLE IF NOT EXISTS event_chunks (seq INTEGER NOT NULL, chunk INTEGER NOT NULL, " +
      "body TEXT NOT NULL, PRIMARY KEY(seq, chunk))",
  )
}

export function readMeta(db: MemoryDb, key: string): string | undefined {
  const row = db.prepare("SELECT value FROM meta WHERE key = ?").get(key)
  if (row === undefined) return undefined
  const value = row.value
  return typeof value === "string" ? value : value === null ? undefined : String(value)
}

export function writeMeta(db: MemoryDb, key: string, value: string): void {
  db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)").run(key, value)
}

export function writeMetaMany(db: MemoryDb, entries: Record<string, string>): void {
  const keys = Object.keys(entries)
  if (keys.length === 0) return
  const statement = db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)")
  db.exec("BEGIN IMMEDIATE")
  try {
    for (const key of keys) statement.run(key, entries[key] as string)
    db.exec("COMMIT")
  } catch (error) {
    db.exec("ROLLBACK")
    throw error
  }
}

export function deleteMeta(db: MemoryDb, key: string): void {
  db.prepare("DELETE FROM meta WHERE key = ?").run(key)
}

export function readMetaPrefix(db: MemoryDb, prefix: string): Record<string, string> {
  const rows = db
    .prepare("SELECT key, value FROM meta WHERE substr(CAST(key AS BLOB), 1, length(CAST(? AS BLOB))) = CAST(? AS BLOB)")
    .all(prefix, prefix) as Array<Record<string, unknown>>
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

export function deleteMetaPrefix(db: MemoryDb, prefix: string): void {
  db.prepare("DELETE FROM meta WHERE substr(CAST(key AS BLOB), 1, length(CAST(? AS BLOB))) = CAST(? AS BLOB)").run(prefix, prefix)
}

export function schemaVersion(db: MemoryDb): number {
  const raw = readMeta(db, META_SCHEMA_VERSION)
  if (raw === undefined) return 0
  const parsed = Number.parseInt(raw, 10)
  return Number.isFinite(parsed) ? parsed : 0
}

export function lastIndexedSeq(db: MemoryDb): number {
  const raw = readMeta(db, META_LAST_INDEXED_SEQ)
  if (raw === undefined) return -1
  const parsed = Number.parseInt(raw, 10)
  return Number.isFinite(parsed) ? parsed : -1
}
