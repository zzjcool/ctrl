import assert from "node:assert/strict"
import type { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import { openMemoryDb } from "../../src/memory/db.ts"
import type { MemoryState } from "../../src/memory/memories.ts"
import { addMemory, countMemories, getMemory, listMemories, setMemoryState } from "../../src/memory/memories.ts"
import { memoryHash, normalizeMemoryText } from "../../src/memory/memory-text.ts"

const T0 = new Date("2026-11-20T08:00:00.000Z")
const T1 = new Date("2026-11-20T09:00:00.000Z")

function fresh(): DatabaseSync {
  return openMemoryDb(":memory:")
}

test("an identical text merges into the raw row instead of inserting a second one", () => {
  const db = fresh()
  try {
    const first = addMemory(db, { text: "deploy goes through herdr", tags: ["a"], importance: 0.4, now: T0 })
    assert.equal(first.created, true)
    assert.equal(first.memory.state, "raw")

    const second = addMemory(db, { text: "deploy goes through herdr", tags: ["b"], importance: 0.9, now: T1 })
    assert.equal(second.created, false, "the duplicate is merged, not inserted")
    assert.equal(second.memory.id, first.memory.id)
    assert.equal(countMemories(db, []), 1, "one row, not two")

    const row = getMemory(db, first.memory.id)
    assert.equal(row?.state, "raw", "a merge never moves the row out of raw")
    assert.deepEqual(row?.tags, ["a", "b"], "both tag sets survive")
    assert.equal(row?.importance, 0.9, "the larger importance wins")
    assert.equal(row?.createdAt, T0.toISOString(), "created_at is left alone")
    assert.equal(row?.updatedAt, T1.toISOString(), "the updated stamp is refreshed by the merge")
  } finally {
    db.close()
  }
})

test("a merge never lowers importance and never drops a tag", () => {
  const db = fresh()
  try {
    const first = addMemory(db, { text: "the lint gate runs on every commit", tags: ["gate"], importance: 0.95, now: T0 })
    const second = addMemory(db, { text: "the lint gate runs on every commit", tags: [], importance: 0.2, now: T1 })
    assert.equal(second.created, false)
    assert.equal(second.memory.id, first.memory.id)
    assert.equal(second.memory.importance, 0.95)
    assert.deepEqual(second.memory.tags, ["gate"])
  } finally {
    db.close()
  }
})

test("a live row is also a merge target and keeps its state", () => {
  const db = fresh()
  try {
    const created = addMemory(db, { text: "the build box runs linux", tags: ["infra"], now: T0 }).memory
    setMemoryState(db, created.id, "live")
    const merged = addMemory(db, { text: "The build box runs linux!", tags: ["box"], importance: 0.7, now: T1 })
    assert.equal(merged.created, false, "live is an active state, so it absorbs the write")
    assert.equal(merged.memory.id, created.id)
    assert.equal(merged.memory.state, "live", "the merge changes tags and importance, not the state")
    assert.deepEqual(merged.memory.tags, ["infra", "box"])
    assert.equal(countMemories(db, []), 1)
  } finally {
    db.close()
  }
})

test("a row that left the active states is not a merge target and is never resurrected", () => {
  const dead: readonly MemoryState[] = ["merged", "superseded", "retired", "deleted"]
  for (const state of dead) {
    const db = fresh()
    try {
      const text = `memory parked in ${state}`
      const parked = addMemory(db, { text, now: T0 }).memory
      setMemoryState(db, parked.id, state)

      const next = addMemory(db, { text, now: T1 })
      assert.equal(next.created, true, `${state} is not an active state`)
      assert.notEqual(next.memory.id, parked.id)
      assert.equal(next.memory.state, "raw", "the fresh write starts raw")
      assert.equal(getMemory(db, parked.id)?.state, state, "the old row is left where it was")
      assert.equal(countMemories(db, []), 2)
      assert.deepEqual(listMemories(db).map((row) => row.id), [next.memory.id], "only the new row is active")
    } finally {
      db.close()
    }
  }
})

test("whitespace, case and trailing punctuation still dedupe", () => {
  const db = fresh()
  try {
    assert.equal(normalizeMemoryText("Legacy  Duplicate  Text"), "legacy duplicate text")
    assert.equal(memoryHash("Legacy  Duplicate  Text"), memoryHash("legacy duplicate text."))

    const first = addMemory(db, { text: "Legacy  Duplicate  Text", now: T0 })
    const second = addMemory(db, { text: "  legacy   duplicate   text.  ", now: T1 })
    assert.equal(second.created, false)
    assert.equal(second.memory.id, first.memory.id)
    assert.equal(countMemories(db, []), 1)
  } finally {
    db.close()
  }
})

test("a different text with the same tags is a different memory", () => {
  const db = fresh()
  try {
    const left = addMemory(db, { text: "the port table lives in src/web/public", tags: ["ops"], now: T0 })
    const right = addMemory(db, { text: "the port table lives in src/server", tags: ["ops"], now: T1 })
    assert.equal(right.created, true)
    assert.notEqual(right.memory.id, left.memory.id)
    assert.equal(countMemories(db, []), 2)
  } finally {
    db.close()
  }
})

test("the duplicate lookup is a hash match on the active states, not a text scan", () => {
  const db = fresh()
  try {
    addMemory(db, { text: "the sidecar caches the cwd", now: T0 })
    const seen: string[] = []
    const probe = new Proxy(db, {
      get(target, key) {
        const value = Reflect.get(target, key, target)
        if (key !== "prepare") return typeof value === "function" ? value.bind(target) : value
        return (sql: string) => {
          if (sql.includes("normalized_hash")) seen.push(sql)
          return target.prepare(sql)
        }
      },
    })
    const written = addMemory(probe, { text: "The Sidecar Caches The Cwd.", now: T1 })
    assert.equal(written.created, false)
    assert.ok(
      seen.some((sql) => sql.includes("normalized_hash = ?") && sql.includes("state IN ('raw', 'live')")),
      `the lookup filters on the hash and the active states: ${seen.join(" | ")}`,
    )
  } finally {
    db.close()
  }
})
