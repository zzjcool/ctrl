import assert from "node:assert/strict"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { DatabaseSync } from "node:sqlite"
import { after, test } from "node:test"
import { openMemoryDb } from "../../src/memory/db.ts"
import { addMemory } from "../../src/memory/memories.ts"
import { ensureMemoryIndex } from "../../src/memory/memory-fts.ts"
import { rmTree } from "../support/scratch.ts"

const dirs: string[] = []

after(async () => {
  for (const dir of dirs) await rmTree(dir)
})

const DIRTY = "memories_fts_dirty"

function columns(db: DatabaseSync, table: string): string[] {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<Record<string, unknown>>
  return rows.map((row) => String(row.name ?? ""))
}

function indexed(db: DatabaseSync): number {
  return Number(db.prepare("SELECT count(*) AS n FROM memories_fts").get()?.n ?? -1)
}

function matches(db: DatabaseSync, term: string): number {
  return Number(db.prepare("SELECT count(*) AS n FROM memories_fts WHERE memories_fts MATCH ?").get(term)?.n ?? -1)
}

function dirty(db: DatabaseSync): boolean {
  return db.prepare("SELECT value FROM meta WHERE key = ?").get(DIRTY) !== undefined
}

function insertRows(db: DatabaseSync, rows: Array<[string, string, string]>): void {
  const insert = db.prepare(
    "INSERT INTO memories(id, kind, text, tags, state, normalized_hash, created_at, updated_at) VALUES (?, 'fact', ?, ?, 'raw', ?, ?, ?)",
  )
  for (const [id, text, tags] of rows) {
    insert.run(id, text, JSON.stringify([tags]), `hash-${id}`, "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z")
  }
}

test("an index left on the old text column is rebuilt as body and answers a match", () => {
  const db = openMemoryDb(":memory:")
  try {
    db.exec("DROP TABLE memories_fts")
    db.exec("CREATE VIRTUAL TABLE memories_fts USING fts5(text, tokenize='trigram', content='')")
    insertRows(db, [
      ["m1", "alpha memory about ships", "legacy"],
      ["m2", "beta memory about trains", "legacy"],
    ])
    db.exec("INSERT INTO memories_fts(rowid, text) SELECT rowid, text FROM memories")
    assert.deepEqual(columns(db, "memories_fts"), ["text"])
    assert.equal(ensureMemoryIndex(db), true)
    assert.deepEqual(columns(db, "memories_fts"), ["body"], "the index is rebuilt on the body column")
    assert.equal(indexed(db), 2, "every memory row is backfilled")
    assert.equal(matches(db, "ships"), 1, "the backfilled body is searchable")
    assert.equal(matches(db, "trains"), 1)
  } finally {
    db.close()
  }
})

test("a row count that drifted from memories forces a rebuild", () => {
  const db = openMemoryDb(":memory:")
  try {
    addMemory(db, { text: "alpha memory about ships" })
    addMemory(db, { text: "beta memory about trains" })
    db.exec("DROP TABLE memories_fts")
    db.exec("CREATE VIRTUAL TABLE memories_fts USING fts5(body, tokenize='trigram', content='')")
    assert.equal(indexed(db), 0, "the recreated index starts empty and misses both rows")
    assert.equal(ensureMemoryIndex(db), true)
    assert.equal(indexed(db), 2, "a missing row is put back")

    db.exec("INSERT INTO memories_fts(rowid, body) VALUES (999, 'ghost')")
    assert.equal(indexed(db), 3)
    assert.equal(ensureMemoryIndex(db), true)
    assert.equal(indexed(db), 2, "an orphan index row is dropped with the table")
  } finally {
    db.close()
  }
})

test("a failed reindex leaves a dirty mark that the next open consumes", async () => {
  const home = await mkdtemp(join(tmpdir(), "ctrl-memory-fts-"))
  dirs.push(home)
  const file = join(home, "memory.db")
  const first = openMemoryDb(file)
  try {
    first.exec("DROP TABLE memories_fts")
    const written = addMemory(first, { text: "a memory written while the index was gone" })
    assert.equal(written.created, true)
    assert.equal(dirty(first), true, "the failed reindex marks the index dirty instead of failing the write")
  } finally {
    first.close()
  }
  const second = openMemoryDb(file)
  try {
    assert.equal(dirty(second), false, "opening the db rebuilds the index and clears the mark")
    assert.equal(indexed(second), 1, "the row that could not be indexed is indexed now")
    assert.equal(matches(second, "index"), 1)
  } finally {
    second.close()
  }
})
