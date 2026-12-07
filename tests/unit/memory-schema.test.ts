import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { after, test } from "node:test"
import { SCHEMA_VERSION, migrate, openMemoryDb, schemaVersion } from "../../src/memory/db.ts"
import { addMemory, countMemories, getMemory } from "../../src/memory/memories.ts"

const dirs: string[] = []

after(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true })
})

const V11_COLUMNS = ",\n  state TEXT NOT NULL DEFAULT 'raw',\n  into_id TEXT,\n  reason TEXT"

const V10_INSERT =
  "INSERT INTO memories(id, kind, text, tags, importance, confidence, created_at, updated_at, " +
  "superseded_by, normalized_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)"

function v10Ddl(extraColumns: string): string {
  return `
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
  pinned INTEGER NOT NULL DEFAULT 0${extraColumns}
);

CREATE INDEX memories_superseded ON memories(superseded_by);
CREATE INDEX memories_kind_created ON memories(kind, created_at);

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

CREATE VIRTUAL TABLE memories_fts USING fts5(body, tokenize='trigram', content='');

CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
`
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

async function v10File(extraColumns: string): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), "ctrl-memory-v11-"))
  dirs.push(home)
  const file = join(home, "memory.db")
  const legacy = new DatabaseSync(file)
  try {
    legacy.exec(v10Ddl(extraColumns))
    legacy
      .prepare(V10_INSERT)
      .run(
        "mem-old-1",
        "fact",
        "a v10 memory the plan voids",
        JSON.stringify(["legacy"]),
        0.5,
        0.8,
        "2026-01-01T00:00:00.000Z",
        "2026-01-01T00:00:00.000Z",
        "hash-of-the-old-row",
      )
    legacy
      .prepare(
        "INSERT INTO memory_embeddings(memory_id, model, dim, vector, updated_at) VALUES (?, ?, ?, ?, ?)",
      )
      .run("mem-old-1", "bge-small", 768, new Uint8Array([1, 2, 3]), "2026-01-01T00:00:00.000Z")
    legacy.prepare("INSERT INTO dream_runs(id, started_at) VALUES (?, ?)").run("dream-1", "2026-01-01T00:00:00.000Z")
    legacy.prepare("INSERT INTO meta(key, value) VALUES ('schema_version', '10')").run()
  } finally {
    legacy.close()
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
    "chars_in",
    "chars_out",
    "tokens_in",
    "tokens_out",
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
  assert.equal(SCHEMA_VERSION, 11)
  assert.equal(schemaVersion(db), 11, "the stored version is bumped to the current one")
  assertMemoryColumns(db)
  assertDreamTablesGone(db)
  assertOpLedgers(db)
  assert.equal(countRows(db, "memories"), 0, "the plan voids every pre-v11 memory")
  assert.equal(countMemories(db, []), 0)
  assertFreshIndex(db)
}

test("a v10 file upgrades to schema 11 and the old memories are void", async () => {
  const file = await v10File(V11_COLUMNS)
  const db = openMemoryDb(file)
  try {
    assertSchemaEleven(db)
  } finally {
    db.close()
  }
})

test("a genuine v10 memories table without the v11 columns is rebuilt from scratch", async () => {
  const file = await v10File("")
  const legacy = new DatabaseSync(file)
  try {
    assert.ok(columns(legacy, "memories").includes("confidence"))
    assert.ok(columns(legacy, "memories").includes("normalized_hash"), "v10 already stored the hash")
    assert.equal(columns(legacy, "memories").includes("state"), false, "v10 had no state column at all")
    migrate(legacy)
    assertSchemaEleven(legacy)
  } finally {
    legacy.close()
  }
})

test("opening the migrated file again is a no-op that keeps the rows written after it", async () => {
  const file = await v10File(V11_COLUMNS)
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
    assert.equal(schemaVersion(second), 11)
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

test("a fresh database starts at 11 with the memory tables in place", () => {
  const db = openMemoryDb(":memory:")
  try {
    assert.equal(schemaVersion(db), 11)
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
