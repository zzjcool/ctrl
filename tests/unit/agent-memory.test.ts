import assert from "node:assert/strict"
import type { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import { createSqliteAgentMemory, engineKind, toEntry } from "../../src/memory/agent-memory.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import { addMemory, countMemories, getMemory, mapRow } from "../../src/memory/memories.ts"
import type { MemoryRow } from "../../src/memory/memories.ts"

const AT = new Date("2026-11-20T08:00:00.000Z")

function fresh(): DatabaseSync {
  return openMemoryDb(":memory:")
}

test("remember writes a raw row through addMemory", () => {
  const db = fresh()
  try {
    const memory = createSqliteAgentMemory({ db, now: () => AT })
    const entry = memory.remember({ kind: "lesson", text: "端口分配只有两条规则钉着", tags: ["ops"], salience: 0.8 })
    assert.equal(entry.state, "raw")
    assert.equal(entry.kind, "lesson")
    assert.deepEqual(entry.tags, ["ops"])
    assert.equal(entry.salience, 0.8)
    assert.equal(entry.seq, 0)
    assert.equal(entry.ts, AT.toISOString())

    const row = getMemory(db, entry.id)
    assert.ok(row !== undefined)
    assert.equal(row.state, "raw")
    assert.equal(row.kind, "lesson")
    assert.equal(row.text, "端口分配只有两条规则钉着")
    assert.deepEqual(row.tags, ["ops"])
    assert.equal(row.importance, 0.8)
    assert.equal(row.sourceFrom, undefined)
    assert.equal(row.sourceTo, undefined)
    assert.equal(countMemories(db, []), 1)
  } finally {
    db.close()
  }
})

test("a repeated identical write lands in the same raw row", () => {
  const db = fresh()
  try {
    const memory = createSqliteAgentMemory({ db, now: () => AT })
    const first = memory.remember({ kind: "fact", text: "the sidecar caches the cwd", tags: ["a"], salience: 0.4 })
    const second = memory.remember({ kind: "fact", text: "The Sidecar Caches The Cwd.", tags: ["b"], salience: 0.9 })
    assert.equal(second.id, first.id)
    assert.deepEqual(second.tags, ["a", "b"])
    assert.equal(second.salience, 0.9)
    assert.equal(second.state, "raw")
    assert.equal(countMemories(db, []), 1, "the second write created no row")

    const written = addMemory(db, { text: "the sidecar caches the cwd" })
    assert.equal(written.created, false)
    assert.equal(written.memory.id, first.id)
    assert.equal(getMemory(db, first.id)?.state, "raw")
  } finally {
    db.close()
  }
})

test("remember without a database refuses instead of dropping the memory", () => {
  const memory = createSqliteAgentMemory({ db: undefined })
  assert.throws(() => memory.remember({ kind: "fact", text: "nothing to write to" }), /memory database unavailable/u)
})

test("toEntry maps the surviving row fields", () => {
  const row: MemoryRow = {
    id: "mem-1",
    kind: "lesson",
    text: "an indexed lesson",
    tags: ["a", "b"],
    importance: 0.7,
    state: "live",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-02T00:00:00.000Z",
    accessCount: 3,
    pinned: true,
    sourceFrom: 4,
    sourceTo: 9,
  }
  const entry = toEntry(row)
  assert.equal(entry.id, "mem-1")
  assert.equal(entry.kind, "lesson")
  assert.equal(entry.text, "an indexed lesson")
  assert.deepEqual(entry.tags, ["a", "b"])
  assert.equal(entry.salience, 0.7)
  assert.equal(entry.state, "live")
  assert.equal(entry.ts, "2026-01-02T00:00:00.000Z")
  assert.equal(entry.seq, 9, "the seq is the newest source event")
})

test("toEntry falls back to the created stamp and seq 0 when the row has no sources", () => {
  const row = mapRow({
    id: "mem-2",
    kind: "fact",
    text: "no sources here",
    state: "raw",
    created_at: "2026-01-03T00:00:00.000Z",
  })
  const entry = toEntry(row)
  assert.equal(entry.ts, "2026-01-03T00:00:00.000Z")
  assert.equal(entry.seq, 0)
  assert.equal(entry.state, "raw")
})

test("an unknown kind is mapped onto a known one instead of leaking through", () => {
  assert.equal(engineKind("decision"), "decision")
  assert.equal(engineKind("fact"), "fact")
  assert.equal(engineKind("banana"), "fact")
  assert.equal(engineKind(""), "fact")
})

test("the memory engine exposes remember plus the provenance backfill and nothing else", () => {
  const memory = createSqliteAgentMemory({ db: undefined })
  assert.deepEqual(Object.keys(memory), ["remember", "setSources"], "setSources only records where a written row came from")
  const bag = memory as unknown as Record<string, unknown>
  assert.equal(bag.recall, undefined, "recall was removed with the scoring stack")
  assert.equal(bag.reinforce, undefined, "reinforce was removed with the scoring stack")
  assert.equal(bag.rememberVector, undefined, "no approximate write path survives")
})
