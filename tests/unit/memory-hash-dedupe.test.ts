import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import { SCHEMA_VERSION, migrate, openMemoryDb } from "../../src/memory/db.ts"
import {
  MEMORY_KINDS,
  addMemory,
  getMemory,
  isMemoryKind,
  searchMemories,
  supersedeMemory,
  tombstoneMemory,
} from "../../src/memory/memories.ts"
import { memoryHash, normalizeMemoryText } from "../../src/memory/memory-text.ts"

function legacyDb(): DatabaseSync {
  const db = new DatabaseSync(":memory:")
  db.exec(`
    CREATE TABLE memories (
      id TEXT PRIMARY KEY,
      kind TEXT,
      text TEXT NOT NULL,
      tags TEXT,
      importance REAL DEFAULT 0.5,
      confidence REAL DEFAULT 0.8,
      created_at TEXT,
      updated_at TEXT,
      superseded_by TEXT,
      source_from INTEGER,
      source_to INTEGER
    );
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE focus (id TEXT PRIMARY KEY, text TEXT, state TEXT, updated_at TEXT, source TEXT, seq INTEGER);
    CREATE TABLE dream_runs (id TEXT PRIMARY KEY);
  `)
  return db
}

function columnNames(db: DatabaseSync, table: string): string[] {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as Array<Record<string, unknown>>).map((row) => String(row.name))
}

function insertLegacy(db: DatabaseSync, input: { id: string; text: string; importance?: number; confidence?: number; tags?: string[] }): void {
  db.prepare(
    "INSERT INTO memories(id, kind, text, tags, importance, confidence, created_at, updated_at, superseded_by, source_from, source_to) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)",
  ).run(
    input.id,
    "fact",
    input.text,
    JSON.stringify(input.tags ?? []),
    input.importance ?? 0.5,
    input.confidence ?? 0.8,
    "2026-01-01T00:00:00.000Z",
    "2026-01-01T00:00:00.000Z",
    2,
    3,
  )
}

test("an old memories table gains normalized_hash and the act-r columns without losing a row", () => {
  const db = legacyDb()
  try {
    insertLegacy(db, { id: "mem-old-1", text: "Legacy  Duplicate  Text" })
    insertLegacy(db, { id: "mem-old-2", text: "another legacy row" })
    assert.deepEqual(columnNames(db, "memories").includes("normalized_hash"), false)

    migrate(db)

    const columns = columnNames(db, "memories")
    for (const column of ["normalized_hash", "access_count", "last_recalled_at", "pinned"]) {
      assert.ok(columns.includes(column), `migrate must add ${column}`)
    }
    assert.equal(Number(db.prepare("SELECT count(*) AS n FROM memories").get()?.n), 2, "no row is dropped")
    assert.equal(
      Number(db.prepare("SELECT count(*) AS n FROM memories WHERE normalized_hash IS NULL").get()?.n),
      0,
      "every historical row is backfilled, so an old memory can still be found as a duplicate",
    )
    const hash = db.prepare("SELECT normalized_hash AS h FROM memories WHERE id = ?").get("mem-old-1")?.h
    assert.equal(String(hash), memoryHash("Legacy  Duplicate  Text"))
    assert.equal(normalizeMemoryText("Legacy  Duplicate  Text"), "legacy duplicate text")
  } finally {
    db.close()
  }
})

test("openMemoryDb upgrades a v8 file whose memories table predates normalized_hash", async () => {
  const home = await mkdtemp(join(tmpdir(), "ctrl-memory-upgrade-"))
  const file = join(home, "memory.db")
  try {
    const legacy = new DatabaseSync(file)
    legacy.exec(`
      CREATE TABLE memories (
        id TEXT PRIMARY KEY,
        kind TEXT,
        text TEXT NOT NULL,
        tags TEXT,
        importance REAL DEFAULT 0.5,
        confidence REAL DEFAULT 0.8,
        created_at TEXT,
        updated_at TEXT,
        superseded_by TEXT,
        source_from INTEGER,
        source_to INTEGER
      );
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
    `)
    insertLegacy(legacy, { id: "mem-v8", text: "the boot check reads the lessons" })
    legacy.prepare("INSERT INTO meta(key, value) VALUES ('schema_version', '8')").run()
    legacy.close()

    const db = openMemoryDb(file)
    try {
      assert.ok(columnNames(db, "memories").includes("normalized_hash"))
      assert.equal(
        String(db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get()?.value),
        String(SCHEMA_VERSION),
      )
      assert.equal(
        String(db.prepare("SELECT normalized_hash AS h FROM memories WHERE id = 'mem-v8'").get()?.h),
        memoryHash("the boot check reads the lessons"),
      )
      assert.ok(
        db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'memories_normalized_hash'").get() !==
          undefined,
      )
      assert.deepEqual(
        searchMemories(db, "boot check lessons").map((row) => row.id),
        ["mem-v8"],
      )
    } finally {
      db.close()
    }
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test("findDuplicate is a hash lookup, not a full table scan", () => {
  const db = legacyDb()
  try {
    migrate(db)
    insertLegacy(db, { id: "mem-a", text: "the sidecar caches the cwd" })
    const seen: string[] = []
    const probe = new Proxy(db, {
      get(target, key) {
        const value = Reflect.get(target, key, target)
        if (key !== "prepare") return typeof value === "function" ? value.bind(target) : value
        return (sql: string) => {
          if (sql.includes("FROM memories")) seen.push(sql)
          return target.prepare(sql)
        }
      },
    })
    const written = addMemory(probe, { text: "The Sidecar Caches The Cwd." })
    assert.equal(written.created, false, "the duplicate is merged, not inserted")
    assert.equal(written.memory.id, "mem-a")
    assert.ok(
      seen.some((sql) => sql.includes("normalized_hash = ?") && sql.includes("superseded_by IS NULL")),
      `the duplicate lookup filters on the hash: ${seen.join(" | ")}`,
    )
    assert.equal(
      seen.some((sql) => sql.includes("FROM memories ORDER BY importance")),
      false,
      "the old SELECT * scan is gone",
    )
  } finally {
    db.close()
  }
})

test("a merge keeps the stronger confidence and importance, unions the tags and widens the source range", () => {
  const db = legacyDb()
  try {
    migrate(db)
    insertLegacy(db, { id: "mem-merge", text: "deploy goes through herdr", importance: 0.4, confidence: 0.6, tags: ["a"] })
    const merged = addMemory(db, {
      text: "deploy goes through herdr",
      importance: 0.9,
      confidence: 0.95,
      tags: ["b"],
      sourceSeqs: [1, 9],
    })
    assert.equal(merged.created, false)
    const row = getMemory(db, "mem-merge")
    assert.equal(row?.importance, 0.9)
    assert.equal(row?.confidence, 0.95)
    assert.deepEqual(row?.tags, ["a", "b"], "no tag the first write carried is lost")
    assert.equal(row?.sourceFrom, 1, "the range starts at the earliest source")
    assert.equal(row?.sourceTo, 9, "the range ends at the latest source")
  } finally {
    db.close()
  }
})

test("supersede refuses a missing target, a dead source and a cycle, and clears the old fts row", () => {
  const db = legacyDb()
  try {
    migrate(db)
    const a = addMemory(db, { text: "unique words of alpha", kind: "fact" }).memory
    const b = addMemory(db, { text: "unique words of beta", kind: "fact" }).memory
    const c = addMemory(db, { text: "unique words of gamma", kind: "fact" }).memory
    const d = addMemory(db, { text: "unique words of delta", kind: "fact" }).memory

    assert.equal(supersedeMemory(db, a.id, "mem-missing"), false, "a target that does not exist is refused")
    assert.equal(supersedeMemory(db, a.id, b.id), true)
    assert.equal(supersedeMemory(db, a.id, c.id), false, "a dead source cannot be superseded twice")
    assert.equal(supersedeMemory(db, c.id, d.id), true)
    assert.equal(supersedeMemory(db, d.id, a.id), false, "a cycle back to a live row is refused")
    assert.equal(getMemory(db, d.id)?.supersededBy, undefined, "the refused update leaves the chain alone")

    assert.equal(
      searchMemories(db, "unique words of alpha").some((row) => row.id === a.id),
      false,
      "the superseded row leaves the fts index",
    )
    const rid = db.prepare("SELECT rowid AS rid FROM memories WHERE id = ?").get(a.id)?.rid
    assert.equal(
      Number(db.prepare("SELECT count(*) AS n FROM memories_fts WHERE rowid = ?").get(Number(rid))?.n),
      0,
      "the fts row is deleted instead of lingering",
    )
    const all = searchMemories(db, "unique words of alpha", { includeSuperseded: true })
    assert.ok(all.some((row) => row.id === a.id), "includeSuperseded still reaches the chain")
  } finally {
    db.close()
  }
})

test("tombstoneMemory removes the fts row as well as the live row", () => {
  const db = legacyDb()
  try {
    migrate(db)
    const row = addMemory(db, { text: "tombstone me with unique words", kind: "fact" }).memory
    assert.equal(searchMemories(db, "tombstone").length, 1)
    const dead = tombstoneMemory(db, row.id)
    assert.ok(dead?.supersededBy?.startsWith("deleted:"))
    assert.deepEqual(searchMemories(db, "tombstone"), [], "a tombstone is not recallable")
    assert.equal(db.prepare("SELECT count(*) AS n FROM memories_fts").get()?.n, 0)
  } finally {
    db.close()
  }
})

test("decision is a first-class memory kind, not a fact in disguise", () => {
  assert.ok(MEMORY_KINDS.includes("decision"))
  assert.equal(isMemoryKind("decision"), true)
  const db = legacyDb()
  try {
    migrate(db)
    const row = addMemory(db, { text: "窗口压缩在每轮开始前做", kind: "decision" }).memory
    assert.equal(row.kind, "decision")
    assert.equal(getMemory(db, row.id)?.kind, "decision")
  } finally {
    db.close()
  }
})

test("a fresh insert stores the hash so the second write never scans", () => {
  const db = legacyDb()
  try {
    migrate(db)
    const row = addMemory(db, { text: "the build box runs linux", kind: "fact" }).memory
    const stored = db.prepare("SELECT normalized_hash AS h FROM memories WHERE id = ?").get(row.id)?.h
    assert.equal(String(stored), memoryHash("the build box runs linux"))
    assert.equal(addMemory(db, { text: "the build box runs linux!" }).created, false)
  } finally {
    db.close()
  }
})
