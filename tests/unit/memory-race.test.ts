import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { DatabaseSync } from "node:sqlite"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import { MEMORIES_ACTIVE_HASH_INDEX, openMemoryDb } from "../../src/memory/db.ts"
import {
  addMemory,
  countMemories,
  dedupeActiveHashes,
  getMemory,
  listMemories,
  setMemoryState,
} from "../../src/memory/memories.ts"
import { memoryHash } from "../../src/memory/memory-text.ts"

const dirs: string[] = []

after(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true })
})

async function dbFile(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "ctrl-memory-race-"))
  dirs.push(dir)
  return path.join(dir, "memory.db")
}

interface RawRow {
  id: string
  text: string
  tags: string[]
  importance: number
  state?: string
  at?: string
  from?: number | null
  to?: number | null
}

function insertRaw(db: DatabaseSync, row: RawRow): void {
  const at = row.at ?? "2026-01-01T00:00:00.000Z"
  db.prepare(
    "INSERT INTO memories(id, kind, text, tags, importance, state, normalized_hash, created_at, updated_at, " +
      "source_from, source_to) VALUES (?, 'fact', ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(
    row.id,
    row.text,
    JSON.stringify(row.tags),
    row.importance,
    row.state ?? "raw",
    memoryHash(row.text),
    at,
    at,
    row.from ?? null,
    row.to ?? null,
  )
}

function indexPresent(db: DatabaseSync): boolean {
  const row = db.prepare("SELECT 1 AS n FROM sqlite_master WHERE type = 'index' AND name = 'memories_active_hash'").get()
  return row !== undefined
}

test("a fresh database carries the partial unique hash index", () => {
  const db = openMemoryDb(":memory:")
  try {
    assert.equal(indexPresent(db), true)
    const sql = String(
      db.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'memories_active_hash'").get()?.sql ?? "",
    )
    assert.match(sql, /CREATE UNIQUE INDEX/u)
    assert.match(sql, /WHERE state IN \('raw', 'live'\)/u)
    assert.match(sql, /normalized_hash <> ''/u)
    assert.ok(MEMORIES_ACTIVE_HASH_INDEX.includes("memories_active_hash"))
  } finally {
    db.close()
  }
})

test("the index itself refuses a second active row with the same hash", () => {
  const db = openMemoryDb(":memory:")
  try {
    const written = addMemory(db, { text: "two rows may not share a live hash", tags: ["a"] })
    assert.throws(
      () => insertRaw(db, { id: "mem-dup", text: "two rows may not share a live hash", tags: ["b"], importance: 0.9 }),
      /UNIQUE constraint failed/u,
    )
    assert.equal(countMemories(db), 1, "one active row")
    assert.equal(countMemories(db, []), 1, "and one row in total")
    assert.deepEqual(getMemory(db, written.memory.id)?.tags, ["a"], "the failed insert left the keeper alone")
  } finally {
    db.close()
  }
})

test("a parked row and a raw row may share a hash, because only active rows are unique", () => {
  const db = openMemoryDb(":memory:")
  try {
    const parked = addMemory(db, { text: "the retired copy of the same sentence" }).memory
    setMemoryState(db, parked.id, "retired")
    insertRaw(db, { id: "mem-retired", text: "the retired copy of the same sentence", tags: [], importance: 0.5, state: "retired" })
    const fresh = addMemory(db, { text: "the retired copy of the same sentence" })
    assert.equal(fresh.created, true, "the active slot was free, so the write inserted")
    assert.equal(countMemories(db), 1, "exactly one active row")
    assert.equal(countMemories(db, ["retired"]), 2, "the parked rows are untouched")
    assert.equal(getMemory(db, parked.id)?.state, "retired")
  } finally {
    db.close()
  }
})

test("the pre-index dedupe keeps the oldest row and folds the rest into it with an audit trail", () => {
  const db = openMemoryDb(":memory:")
  try {
    db.exec("DROP INDEX memories_active_hash")
    const text = "dedupe me before the index exists"
    insertRaw(db, { id: "mem-old", text, tags: ["a"], importance: 0.3, at: "2026-01-01T00:00:00.000Z", from: 5, to: 6 })
    insertRaw(db, { id: "mem-mid", text, tags: ["b"], importance: 0.9, at: "2026-01-02T00:00:00.000Z", from: 2, to: 20 })
    insertRaw(db, { id: "mem-new", text, tags: ["a", "c"], importance: 0.5, at: "2026-01-03T00:00:00.000Z" })

    assert.equal(dedupeActiveHashes(db), 2)
    const keeper = getMemory(db, "mem-old")
    assert.deepEqual(keeper?.tags, ["a", "b", "c"], "the tag union, deduped and in order")
    assert.equal(keeper?.importance, 0.9, "the largest importance survives")
    assert.equal(keeper?.sourceFrom, 2, "the earliest source wins")
    assert.equal(keeper?.sourceTo, 20, "the latest source wins")
    for (const id of ["mem-mid", "mem-new"]) {
      const row = getMemory(db, id)
      assert.equal(row?.state, "merged", `${id} left the active states`)
      assert.equal(row?.intoId, "mem-old", `${id} points at the keeper`)
      assert.equal(row?.reason?.op, "merge")
      assert.deepEqual(row?.reason?.evidence, ["mem-old"])
      assert.equal(row?.reason?.note, "dedupe before unique index")
    }
    assert.deepEqual(listMemories(db).map((row) => row.id), ["mem-old"], "one active row remains")
    db.exec(MEMORIES_ACTIVE_HASH_INDEX)
    assert.equal(indexPresent(db), true, "the index builds once the duplicates are gone")
    assert.equal(dedupeActiveHashes(db), 0, "a second pass has nothing to do")
  } finally {
    db.close()
  }
})

test("reopening a database that already holds duplicates dedupes it before building the index", async () => {
  const file = await dbFile()
  const first = openMemoryDb(file)
  first.exec("DROP INDEX memories_active_hash")
  insertRaw(first, { id: "mem-1", text: "legacy duplicate from an older build", tags: ["one"], importance: 0.2 })
  insertRaw(first, { id: "mem-2", text: "Legacy  duplicate from an older build", tags: ["two"], importance: 0.85 })
  first.close()

  const second = openMemoryDb(file)
  try {
    assert.equal(indexPresent(second), true)
    assert.equal(countMemories(second), 1, "the reopen folded the duplicate away")
    assert.equal(countMemories(second, []), 2, "the merged row is parked, not deleted")
    const keeper = getMemory(second, "mem-1")
    assert.deepEqual(keeper?.tags, ["one", "two"])
    assert.equal(keeper?.importance, 0.85)
    assert.equal(getMemory(second, "mem-2")?.state, "merged")
  } finally {
    second.close()
  }
})

test("a database that cannot take the index makes openMemoryDb throw instead of shrugging", async () => {
  const file = await dbFile()
  const first = openMemoryDb(file)
  first.close()
  const hostile = new DatabaseSync(file)
  hostile.exec("DROP INDEX memories_active_hash")
  hostile.exec("CREATE TABLE memories_active_hash (x INTEGER)")
  hostile.close()
  assert.throws(() => openMemoryDb(file), /memories_active_hash/u)
})

test("a write that loses the race to another connection merges instead of throwing", async () => {
  const file = await dbFile()
  const winner = openMemoryDb(file)
  const loser = openMemoryDb(file)
  try {
    let raced = false
    const probe = new Proxy(loser, {
      get(target, key) {
        const value = Reflect.get(target, key)
        if (key !== "prepare") return typeof value === "function" ? value.bind(target) : value
        return (sql: string) => {
          if (raced || !sql.includes("normalized_hash = ?") || !sql.includes("state IN ('raw', 'live')")) {
            return target.prepare(sql)
          }
          raced = true
          addMemory(winner, { text: "the racing text", tags: ["winner"], importance: 0.95 })
          return { get: () => undefined, all: () => [], run: () => undefined }
        }
      },
    }) as DatabaseSync

    const written = addMemory(probe, { text: "the racing text", tags: ["loser"], importance: 0.2 })
    assert.equal(raced, true, "the lookup was made to see an empty table")
    assert.equal(written.created, false, "the loser merged into the row the winner wrote")
    assert.equal(countMemories(loser), 1, "one active row survives the race")
    assert.equal(countMemories(loser, []), 1, "and no second row was written")
    const row = getMemory(winner, written.memory.id)
    assert.deepEqual(row?.tags, ["winner", "loser"], "the tag union spans both connections")
    assert.equal(row?.importance, 0.95, "the larger importance wins")
  } finally {
    loser.close()
    winner.close()
  }
})
