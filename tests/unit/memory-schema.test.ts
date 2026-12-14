import assert from "node:assert/strict"
import { readdirSync } from "node:fs"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { after, test } from "node:test"
import { SCHEMA_VERSION, ensureCompactionRunsTable, migrateFocusColumns, openMemoryDb, schemaVersion } from "../../src/memory/db.ts"
import { ensureFocusArchiveTable } from "../../src/memory/focus-archive.ts"
import { addMemory, countMemories, getMemory } from "../../src/memory/memories.ts"
import { rmTree } from "../support/scratch.ts"

const dirs: string[] = []

after(async () => {
  for (const dir of dirs) await rmTree(dir)
})

const OTHER_ROWS = `
INSERT INTO events(seq, ts, type, data) VALUES
  (1, '2026-01-01T00:00:00.000Z', 'user', '{"text":"hello"}'),
  (2, '2026-01-01T00:00:01.000Z', 'assistant', '{"text":"hi"}');
INSERT INTO focus(id, text, title, state) VALUES ('f1', 'a', 'a', 'open'), ('f2', 'b', 'b', 'done');
INSERT INTO proposals(id, branch, base, task, status, created_at) VALUES
  ('p1', 'b', 'main', 't', 'open', '2026-01-01T00:00:00.000Z');
INSERT INTO jobs(id, state, task, updated_at) VALUES ('j1', 'done', 'one', '2026-01-01T00:00:00.000Z');
INSERT INTO usage(id, ts, kind) VALUES
  ('u1', '2026-01-01T00:00:00.000Z', 'turn'),
  ('u2', '2026-01-01T00:00:01.000Z', 'turn');
INSERT INTO sops(id, scope, path_globs, title, body, source_lesson_ids, importance, updated_at) VALUES ('s1', 'repo', 'src/**', 't', 'b', '[]', 0.5, '2026-01-01T00:00:00.000Z');
INSERT INTO summaries(id, level, from_seq, to_seq, text) VALUES ('sum1', 'batch', 1, 2, 's');
INSERT INTO memory_edges(from_id, to_id, kind) VALUES ('m1', 'm2', 'related');
`

const DOWNGRADE_TO_V10 = `
DROP TABLE memories_fts;
DROP TABLE memories;
DROP TABLE memory_ops;
DROP TABLE compaction_runs;
CREATE TABLE memories (
  id TEXT PRIMARY KEY,
  kind TEXT,
  text TEXT NOT NULL,
  tags TEXT,
  importance REAL DEFAULT 0.5,
  confidence REAL NOT NULL DEFAULT 0.8,
  created_at TEXT,
  updated_at TEXT,
  superseded_by TEXT,
  source_from INTEGER,
  source_to INTEGER,
  normalized_hash TEXT,
  access_count INTEGER NOT NULL DEFAULT 0,
  last_recalled_at TEXT,
  pinned INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX memories_superseded ON memories(superseded_by);
CREATE INDEX memories_kind_created ON memories(kind, created_at);
CREATE VIRTUAL TABLE memories_fts USING fts5(body, tokenize='trigram', content='');
`

const V11_ONLY_TABLES_BACK = `
CREATE TABLE memory_embeddings (
  memory_id TEXT PRIMARY KEY,
  model TEXT NOT NULL,
  dim INTEGER NOT NULL,
  vector BLOB NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX memory_embeddings_model ON memory_embeddings(model);
CREATE TABLE dream_runs (
  id TEXT PRIMARY KEY,
  started_at TEXT,
  ended_at TEXT,
  added INTEGER,
  merged INTEGER,
  superseded INTEGER,
  summary_id TEXT,
  error TEXT
);
`

const V10_MEMORY_ROW =
  "INSERT INTO memories(id, kind, text, tags, importance, confidence, created_at, updated_at, " +
  "superseded_by, normalized_hash) VALUES ('mem-old-1', 'fact', 'a v10 memory the plan voids', '[\"legacy\"]', 0.5, " +
  "0.8, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', NULL, 'hash-of-the-old-row'); " +
  "INSERT INTO memories_fts(rowid, body) SELECT rowid, text FROM memories"

const V10_EMBEDDING_ROW =
  "INSERT INTO memory_embeddings(memory_id, model, dim, vector, updated_at) " +
  "VALUES ('mem-old-1', 'bge-small', 768, x'010203', '2026-01-01T00:00:00.000Z')"

const V10_DREAM_ROW = "INSERT INTO dream_runs(id, started_at) VALUES ('dream-1', '2026-01-01T00:00:00.000Z')"

const OTHER_EXPECTED: Record<string, number> = {
  events: 2,
  focus: 2,
  proposals: 1,
  jobs: 1,
  usage: 2,
  sops: 1,
  summaries: 1,
  memory_edges: 1,
}

function columns(db: DatabaseSync, table: string): string[] {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<Record<string, unknown>>
  return rows.map((row) => String(row.name ?? ""))
}

function tables(db: DatabaseSync): string[] {
  const rows = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
    .all() as Array<Record<string, unknown>>
  return rows.map((row) => String(row.name ?? ""))
}

function countRows(db: DatabaseSync, table: string): number {
  return Number(db.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.n ?? -1)
}

async function v10File(): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), "ctrl-memory-v11-"))
  dirs.push(home)
  const file = join(home, "memory.db")
  const current = openMemoryDb(file)
  try {
    current.exec(OTHER_ROWS)
    current.exec(DOWNGRADE_TO_V10)
    current.exec(V11_ONLY_TABLES_BACK)
    current.exec(V10_MEMORY_ROW)
    current.exec(V10_EMBEDDING_ROW)
    current.exec(V10_DREAM_ROW)
    current.prepare("INSERT INTO meta(key, value) VALUES ('schema_version', '10') ON CONFLICT(key) DO UPDATE SET value = '10'").run()
  } finally {
    current.close()
  }
  return file
}

function assertMemoryColumns(db: DatabaseSync): void {
  const found = columns(db, "memories")
  for (const column of ["state", "into_id", "reason", "normalized_hash"]) {
    assert.ok(found.includes(column), `memories must gain ${column}`)
  }
  for (const column of ["confidence", "superseded_by"]) {
    assert.equal(found.includes(column), false, `memories must lose ${column}`)
  }
}

function assertDreamTablesGone(db: DatabaseSync): void {
  const found = tables(db)
  assert.equal(found.includes("memory_embeddings"), false, "the embedding table is dropped")
  assert.equal(found.includes("dream_runs"), false, "the dream bookkeeping is dropped")
  assert.equal(found.includes("memory_ops"), true, "the op audit trail arrives")
  assert.equal(found.includes("compaction_runs"), true, "the compaction ledger arrives")
}

function assertOpLedgers(db: DatabaseSync): void {
  assert.deepEqual(columns(db, "memory_ops"), [
    "id",
    "run_id",
    "at",
    "op",
    "actor",
    "targets",
    "created_id",
    "before",
    "after",
    "accepted",
    "reject_reason",
    "reject_code",
    "proposal_id",
  ])
  assert.deepEqual(columns(db, "compaction_runs"), [
    "id",
    "started_at",
    "ended_at",
    "batch",
    "rounds",
    "ops_accepted",
    "ops_rejected",
    "digested",
    "hallucinated",
    "chars_in",
    "chars_out",
    "tokens_in",
    "tokens_out",
    "pending_at_start",
    "stopped",
    "error",
  ])
}

function assertFreshIndex(db: DatabaseSync): void {
  const sql = String(
    db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'memories_fts'").get()?.sql ?? "",
  )
  assert.match(sql, /fts5\(/u)
  assert.match(sql, /tokenize='trigram'/u)
  assert.match(sql, /content=''/u)
  assert.deepEqual(columns(db, "memories_fts"), ["body"], "the index has one column: the body")
  assert.equal(countRows(db, "memories_fts"), 0, "an empty table has an empty index")
  assert.equal(
    db.prepare("SELECT value FROM meta WHERE key = 'memories_fts_dirty'").get(),
    undefined,
    "the rebuilt index is clean, not marked dirty",
  )
}

function assertSchemaEleven(db: DatabaseSync): void {
  assert.equal(schemaVersion(db), SCHEMA_VERSION, "the stored version is bumped to the current one")
  assertMemoryColumns(db)
  assertDreamTablesGone(db)
  assertOpLedgers(db)
  assert.equal(countRows(db, "memories"), 0, "the plan voids every pre-v11 memory")
  assert.equal(countMemories(db, []), 0)
  assertFreshIndex(db)
}

test("a genuine v10 file opens at the current schema version, is backed up first, and only memories are void", async () => {
  const file = await v10File()
  const home = dirname(file)
  const before = new DatabaseSync(file)
  try {
    assert.ok(columns(before, "memories").includes("confidence"))
    assert.ok(columns(before, "memories").includes("superseded_by"))
    assert.equal(columns(before, "memories").includes("state"), false, "v10 had no state column at all")
    assert.equal(tables(before).includes("memory_ops"), false)
    for (const [table, rows] of Object.entries(OTHER_EXPECTED)) {
      assert.equal(countRows(before, table), rows, `${table} is seeded before the upgrade`)
    }
  } finally {
    before.close()
  }
  const db = openMemoryDb(file)
  try {
    assertSchemaEleven(db)
    for (const [table, rows] of Object.entries(OTHER_EXPECTED)) {
      assert.equal(countRows(db, table), rows, `${table} keeps every row the rebuild does not own`)
    }
  } finally {
    db.close()
  }
  const backups = readdirSync(home).filter((name) => name.startsWith("memory.db.pre-v11-"))
  assert.equal(backups.length, 1, "a destructive rebuild leaves exactly one backup")
  const backup = new DatabaseSync(join(home, backups[0] ?? ""))
  try {
    assert.equal(countRows(backup, "memories"), 1, "the backup still holds the rows the rebuild drops")
    assert.equal(backup.prepare("SELECT text FROM memories").get()?.text, "a v10 memory the plan voids")
  } finally {
    backup.close()
  }
})

test("opening the migrated file again is a no-op that keeps the rows written after it", async () => {
  const file = await v10File()
  const first = openMemoryDb(file)
  let id = ""
  try {
    const written = addMemory(first, { text: "written after the v11 migration", tags: ["fresh"] })
    id = written.memory.id
    assert.equal(written.created, true)
  } finally {
    first.close()
  }

  const second = openMemoryDb(file)
  try {
    assert.equal(schemaVersion(second), SCHEMA_VERSION)
    assert.equal(countRows(second, "memories"), 1, "the second open does not wipe the new row")
    assert.equal(getMemory(second, id)?.text, "written after the v11 migration")
    assert.equal(getMemory(second, id)?.state, "raw")
    assert.equal(columns(second, "memories").includes("confidence"), false, "the table is not re-migrated backwards")
    assert.equal(countRows(second, "memories_fts"), 1, "the row stays indexed")
    const hit = second.prepare("SELECT count(*) AS n FROM memories_fts WHERE memories_fts MATCH ?").get("migration")
    assert.equal(Number(hit?.n), 1)
  } finally {
    second.close()
  }
})

test("an older ledger gains proposal_id and pending_at_start without a rebuild", async () => {
  const home = await mkdtemp(join(tmpdir(), "ctrl-memory-alter-"))
  dirs.push(home)
  const file = join(home, "memory.db")
  const first = openMemoryDb(file)
  try {
    first.exec("ALTER TABLE memory_ops DROP COLUMN proposal_id")
    first.exec("ALTER TABLE compaction_runs DROP COLUMN pending_at_start")
    assert.equal(columns(first, "memory_ops").includes("proposal_id"), false)
  } finally {
    first.close()
  }
  const second = openMemoryDb(file)
  try {
    assert.equal(columns(second, "memory_ops").includes("proposal_id"), true)
    assert.equal(columns(second, "compaction_runs").includes("pending_at_start"), true)
    second.prepare("INSERT INTO memory_ops(id, op, accepted, proposal_id) VALUES ('mop-x', 'retire', 1, 'mprop-x')").run()
    const row = second.prepare("SELECT proposal_id FROM memory_ops WHERE id = 'mop-x'").get()
    assert.equal(row?.proposal_id, "mprop-x")
  } finally {
    second.close()
  }
})

test("a compaction_runs table from before the hallucinated column gains it once, and a second open keeps its rows", () => {
  const db = openMemoryDb(":memory:")
  try {
    db.exec("ALTER TABLE compaction_runs DROP COLUMN hallucinated")
    assert.equal(columns(db, "compaction_runs").includes("hallucinated"), false, "the old table really lacked the column")
    ensureCompactionRunsTable(db)
    assert.equal(columns(db, "compaction_runs").includes("hallucinated"), true, "the column is added by the idempotent open")
    db.prepare("INSERT INTO compaction_runs(id, started_at, hallucinated) VALUES ('run-null', '2026-12-08T10:00:00.000Z', NULL)").run()
    ensureCompactionRunsTable(db)
    const row = db.prepare("SELECT hallucinated FROM compaction_runs WHERE id = 'run-null'").get()
    assert.equal(row?.hallucinated, null, "a second open neither fails nor rewrites the row")
    assert.deepEqual(
      columns(db, "compaction_runs").filter((name) => name === "hallucinated"),
      ["hallucinated"],
      "the column is added once",
    )
  } finally {
    db.close()
  }
})

test("an older focus table gains plan, stage and checkpoint once, and the rows it held read back empty", () => {
  const db = openMemoryDb(":memory:")
  try {
    db.prepare("INSERT INTO focus(id, text, title, state) VALUES ('foc-old', '旧事项', '旧事项', 'doing')").run()
    for (const column of ["plan", "stage", "checkpoint"]) db.exec(`ALTER TABLE focus DROP COLUMN ${column}`)
    db.exec("CREATE TABLE IF NOT EXISTS focus_archive (archived_at TEXT NOT NULL)")
    const three = ["plan", "stage", "checkpoint"]
    const present = (table: string): string[] => columns(db, table).filter((name) => three.includes(name))
    assert.deepEqual(present("focus"), [], "the old table really lacked the three columns")
    migrateFocusColumns(db)
    assert.deepEqual(present("focus"), three, "the plan, the stage and the checkpoint arrive in that order")
    assert.deepEqual(present("focus_archive"), three, "the archive carries the same three columns")
    migrateFocusColumns(db)
    assert.deepEqual(present("focus"), three, "a second pass adds nothing")
    const row = db.prepare("SELECT plan, stage, checkpoint FROM focus WHERE id = 'foc-old'").get()
    assert.deepEqual([row?.plan, row?.stage, row?.checkpoint], [null, null, null], "an old row reads back with no progress")
    ensureFocusArchiveTable(db)
    assert.deepEqual(present("focus_archive"), three, "the archive table keeps the three columns when it is rebuilt")
  } finally {
    db.close()
  }
})

test("a fresh database starts at the current schema version with the memory tables in place", () => {
  const db = openMemoryDb(":memory:")
  try {
    assert.equal(schemaVersion(db), SCHEMA_VERSION)
    const found = tables(db)
    for (const table of ["memories", "memories_fts", "memory_ops", "compaction_runs"]) {
      assert.ok(found.includes(table), `${table} exists`)
    }
    assert.equal(found.includes("memory_embeddings"), false)
    assert.equal(found.includes("dream_runs"), false)
    assertMemoryColumns(db)
  } finally {
    db.close()
  }
})
