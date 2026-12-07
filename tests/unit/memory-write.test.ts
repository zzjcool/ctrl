import assert from "node:assert/strict"
import type { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import { openMemoryDb } from "../../src/memory/db.ts"
import {
  MAX_MEMORY_TEXT,
  addMemory,
  countMemories,
  deleteMemory,
  getMemory,
  isActiveMemory,
  listMemories,
  memoryBody,
  setMemoryState,
} from "../../src/memory/memories.ts"
import { memoryHash } from "../../src/memory/memory-text.ts"

function fresh(): DatabaseSync {
  return openMemoryDb(":memory:")
}

function ftsHits(db: DatabaseSync, query: string): number[] {
  const rows = db.prepare("SELECT rowid AS rid FROM memories_fts WHERE memories_fts MATCH ?").all(query) as Array<
    Record<string, unknown>
  >
  return rows.map((row) => Number(row.rid))
}

function rowid(db: DatabaseSync, id: string): number {
  return Number(db.prepare("SELECT rowid AS rid FROM memories WHERE id = ?").get(id)?.rid)
}

test("addMemory defaults to a raw fact at importance 0.5 and stores the hash", () => {
  const db = fresh()
  try {
    const written = addMemory(db, { text: "the build box runs linux" })
    assert.equal(written.created, true)
    const row = written.memory
    assert.equal(row.state, "raw")
    assert.equal(row.kind, "fact")
    assert.equal(row.importance, 0.5)
    assert.deepEqual(row.tags, [])
    assert.equal(row.pinned, false)
    assert.equal(row.accessCount, 0)
    assert.equal(row.intoId, undefined)
    assert.equal(row.reason, undefined)

    const stored = db.prepare("SELECT normalized_hash AS h FROM memories WHERE id = ?").get(row.id)?.h
    assert.equal(String(stored), memoryHash("the build box runs linux"))
    assert.equal(memoryHash("The build box runs linux."), String(stored), "the hash ignores case and punctuation")
  } finally {
    db.close()
  }
})

test("a text longer than MAX_MEMORY_TEXT is clipped instead of refused", () => {
  const db = fresh()
  try {
    const written = addMemory(db, { text: "x".repeat(MAX_MEMORY_TEXT + 500) })
    assert.equal(MAX_MEMORY_TEXT, 2_000)
    assert.equal(written.memory.text.length, MAX_MEMORY_TEXT)
    assert.equal(written.memory.text, "x".repeat(MAX_MEMORY_TEXT))
  } finally {
    db.close()
  }
})

test("an empty or whitespace-only text is refused", () => {
  const db = fresh()
  try {
    assert.throws(() => addMemory(db, { text: "" }), /memory text must be a non-empty string/u)
    assert.throws(() => addMemory(db, { text: "   \n\t " }), /memory text must be a non-empty string/u)
    assert.equal(countMemories(db, []), 0)
  } finally {
    db.close()
  }
})

test("at most twelve unique tags are stored", () => {
  const db = fresh()
  try {
    const tags = Array.from({ length: 15 }, (_, index) => `tag-${index}`)
    const row = addMemory(db, { text: "a memory with many tags", tags: [...tags, "  ", "tag-0"] }).memory
    assert.equal(row.tags.length, 12)
    assert.equal(new Set(row.tags).size, 12, "the tags are unique")
    assert.deepEqual(row.tags, tags.slice(0, 12), "the first twelve win, in order")
  } finally {
    db.close()
  }
})

test("the fts body is the text followed by the tags", () => {
  const db = fresh()
  try {
    const written = addMemory(db, { text: "the sidecar caches the cwd", tags: ["runnerside", "workspacelock"] })
    const id = rowid(db, written.memory.id)
    assert.equal(memoryBody(written.memory.text, written.memory.tags), "the sidecar caches the cwd runnerside workspacelock")
    assert.deepEqual(ftsHits(db, "caches"), [id], "a word from the text is searchable")
    assert.deepEqual(ftsHits(db, "runnerside"), [id], "a word from a tag is searchable")
    assert.deepEqual(ftsHits(db, '"workspacelock"'), [id], "a tag that needs quoting is searchable too")
    assert.deepEqual(ftsHits(db, "nothingmatchesthis"), [])
    assert.equal(
      Number(db.prepare("SELECT count(*) AS n FROM memories_fts").get()?.n),
      1,
      "one memory, one index row",
    )
  } finally {
    db.close()
  }
})

test("a new row is found by the default active filter and by an explicit raw filter", () => {
  const db = fresh()
  try {
    const written = addMemory(db, { text: "a raw memory to list", now: new Date("2026-11-20T08:00:00.000Z") })
    assert.deepEqual(listMemories(db, { state: "raw" }).map((row) => row.id), [written.memory.id])
    assert.deepEqual(listMemories(db).map((row) => row.id), [written.memory.id], "raw is an active state")
    assert.deepEqual(listMemories(db, { states: [] }).map((row) => row.id), [written.memory.id])
    assert.deepEqual(
      listMemories(db, { query: "raw memory" }).map((row) => row.id),
      [written.memory.id],
      "the plain substring query still finds it",
    )
  } finally {
    db.close()
  }
})

test("deleteMemory tombstones the row instead of dropping it", () => {
  const db = fresh()
  try {
    const written = addMemory(db, { text: "delete me later" })
    assert.deepEqual(ftsHits(db, "later"), [rowid(db, written.memory.id)])
    const deleted = deleteMemory(db, written.memory.id)
    assert.equal(deleted?.state, "deleted")
    assert.equal(deleted?.reason?.op, "delete")
    assert.deepEqual(deleted?.reason?.evidence, [])
    assert.deepEqual(ftsHits(db, "later"), [], "a deleted memory leaves the index as well")
    assert.equal(Number(db.prepare("SELECT count(*) AS n FROM memories_fts").get()?.n), 0)

    assert.equal(getMemory(db, written.memory.id)?.state, "deleted", "the row is still on disk")
    assert.deepEqual(listMemories(db).map((row) => row.id), [], "a deleted memory is not active")
    assert.deepEqual(listMemories(db, { state: "deleted" }).map((row) => row.id), [written.memory.id])
    assert.deepEqual(listMemories(db, { states: [] }).map((row) => row.id), [written.memory.id], "states: [] means no filter")
    assert.equal(countMemories(db), 0)
    assert.equal(countMemories(db, ["deleted"]), 1)
    assert.equal(deleteMemory(db, written.memory.id), undefined, "a second delete is a no-op")
  } finally {
    db.close()
  }
})

test("deleting a merged row keeps the merge reason as the audit trail", () => {
  const db = fresh()
  try {
    const written = addMemory(db, { text: "a memory that was merged away" })
    setMemoryState(db, written.memory.id, "merged", {
      intoId: "mem-keeper",
      reason: { op: "merge", evidence: ["mem-a", "mem-b"], note: "folded into the keeper", runId: "run-7" },
    })
    const deleted = deleteMemory(db, written.memory.id)
    assert.equal(deleted?.state, "deleted")
    assert.equal(deleted?.intoId, "mem-keeper", "the keeper link survives the delete")
    assert.equal(deleted?.reason?.op, "merge", "the delete appends to the merge trail instead of overwriting it")
    assert.deepEqual(deleted?.reason?.evidence, ["mem-a", "mem-b"])
    assert.equal(deleted?.reason?.runId, "run-7")
    assert.match(String(deleted?.reason?.note), /folded into the keeper/u)
    assert.match(String(deleted?.reason?.note), /human delete/u)
  } finally {
    db.close()
  }
})

test("a duplicate lookup that fails aborts the write instead of inserting a second row", () => {
  const db = fresh()
  try {
    const broken = {
      prepare(sql: string) {
        if (sql.includes("normalized_hash = ?")) throw new Error("duplicate lookup blew up")
        return db.prepare(sql)
      },
    } as unknown as DatabaseSync
    assert.throws(() => addMemory(broken, { text: "a memory with no working lookup" }), /duplicate lookup blew up/u)
    assert.equal(countMemories(db, []), 0, "the failure happens before anything is written")
  } finally {
    db.close()
  }
})

test("setMemoryState moves a raw row to live and both counts agree", () => {
  const db = fresh()
  try {
    const written = addMemory(db, { text: "promote me to live" })
    assert.equal(isActiveMemory(db, written.memory.id), true)
    assert.equal(countMemories(db, ["live"]), 0)
    assert.equal(countMemories(db, ["raw"]), 1)

    const live = setMemoryState(db, written.memory.id, "live")
    assert.equal(live?.state, "live")
    assert.equal(countMemories(db, ["live"]), 1)
    assert.equal(countMemories(db, ["raw"]), 0)
    assert.equal(countMemories(db), 1, "raw and live are both active")
    assert.equal(isActiveMemory(db, written.memory.id), true, "live is still an active state")

    const retired = setMemoryState(db, written.memory.id, "retired")
    assert.equal(retired?.state, "retired")
    assert.equal(isActiveMemory(db, written.memory.id), false)
    assert.equal(countMemories(db), 0)
    assert.equal(setMemoryState(db, "mem-missing", "live"), undefined, "an unknown id changes nothing")
  } finally {
    db.close()
  }
})

test("an unknown kind falls back to fact instead of being stored verbatim", () => {
  const db = fresh()
  try {
    const row = addMemory(db, { text: "a memory with a bogus kind", kind: "banana" }).memory
    assert.equal(row.kind, "fact")
    const precious = addMemory(db, { text: "a decision", kind: "decision", importance: 4 }).memory
    assert.equal(precious.kind, "decision")
    assert.equal(precious.importance, 1, "importance is clamped into 0..1")
  } finally {
    db.close()
  }
})
