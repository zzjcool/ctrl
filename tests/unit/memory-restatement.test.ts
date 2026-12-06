import assert from "node:assert/strict"
import type { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import { openMemoryDb } from "../../src/memory/db.ts"
import { addMemory, getMemory, isLiveMemory, updateMemory } from "../../src/memory/memories.ts"

const FACT_OLD = "生产数据库用 Postgres 承载全部读写流量"

const FACT_NEW = "生产数据库用 MySQL 承载全部读写流量"

const FACT_SQLITE = "生产数据库用 SQLite 承载全部读写流量"

const FACT_MARIA = "生产数据库用 MariaDB 承载全部读写流量"

const NEAR_OLD = "生产数据库用 Postgres 承载全部读写流量，备份每天凌晨跑，失败会重试三次"

const NEAR_NEW = "生产数据库用 MySQL 承载全部读写流量，备份每天凌晨跑，失败重试三次"

const NUM_OLD = "构建单元 unit 3256 在 CI 里连跑三遍都通过，日志留在 artifacts 目录"

const NUM_NEW = "构建单元 unit 3270 在 CI 里连跑三遍都通过，日志留在 artifacts 目录"

const SHARED_OLD = "the build box runs the deploy script after every commit on the main branch and never skips a step"

const SHARED_NEW = "the build box runs the release script after every commit on the main branch and never skips a step"

const BASE_AT = Date.parse("2026-12-06T00:00:00.000Z")

function at(minute: number): Date {
  return new Date(BASE_AT + minute * 60_000)
}

function iso(minute: number): string {
  return at(minute).toISOString()
}

function memoryDb(): DatabaseSync {
  return openMemoryDb(":memory:")
}

test("a restated fact with the same numbers retires the older row without a model", () => {
  const db = memoryDb()
  try {
    const old = addMemory(db, { text: FACT_OLD, now: at(1) })
    const fresh = addMemory(db, { text: FACT_NEW, now: at(2) })
    assert.deepEqual(fresh.supersededIds, [old.memory.id])
    assert.equal(getMemory(db, old.memory.id)?.supersededBy, fresh.memory.id)
    assert.equal(isLiveMemory(db, old.memory.id), false)
    assert.equal(getMemory(db, fresh.memory.id)?.supersededBy, undefined)
  } finally {
    db.close()
  }
})

test("a different number in the same sentence is a different assertion, not a restatement", () => {
  const db = memoryDb()
  try {
    const old = addMemory(db, { text: NUM_OLD, now: at(1) })
    const fresh = addMemory(db, { text: NUM_NEW, now: at(2) })
    assert.equal(fresh.supersededIds, undefined)
    assert.equal(getMemory(db, old.memory.id)?.supersededBy, undefined, "3256 and 3270 are both true at their own moment")
    const controlOld = addMemory(db, { text: FACT_OLD, now: at(3) })
    const controlNew = addMemory(db, { text: FACT_NEW, now: at(4) })
    assert.deepEqual(controlNew.supersededIds, [controlOld.memory.id], "the channel itself is live in this database")
  } finally {
    db.close()
  }
})

test("a pair below the zero-model threshold is left for the gc model", () => {
  const db = memoryDb()
  try {
    const old = addMemory(db, { text: NEAR_OLD, now: at(1) })
    const fresh = addMemory(db, { text: NEAR_NEW, now: at(2) })
    assert.equal(fresh.supersededIds, undefined)
    assert.equal(getMemory(db, old.memory.id)?.supersededBy, undefined)
    const controlOld = addMemory(db, { text: FACT_OLD, now: at(3) })
    const controlNew = addMemory(db, { text: FACT_NEW, now: at(4) })
    assert.deepEqual(controlNew.supersededIds, [controlOld.memory.id])
  } finally {
    db.close()
  }
})

test("a lesson only retires at the zero-model threshold", () => {
  const db = memoryDb()
  try {
    const softOld = addMemory(db, { text: NEAR_OLD, kind: "lesson", now: at(1) })
    const softNew = addMemory(db, { text: NEAR_NEW, kind: "lesson", now: at(2) })
    assert.equal(softNew.supersededIds, undefined, "a lesson restated below 0.85 is not a version bump")
    assert.equal(getMemory(db, softOld.memory.id)?.supersededBy, undefined)
    const hardOld = addMemory(db, { text: FACT_OLD, kind: "lesson", now: at(3) })
    const hardNew = addMemory(db, { text: FACT_NEW, kind: "lesson", now: at(4) })
    assert.deepEqual(hardNew.supersededIds, [hardOld.memory.id])
  } finally {
    db.close()
  }
})

test("an older row never overwrites a newer one", () => {
  const db = memoryDb()
  try {
    const newer = addMemory(db, { text: FACT_NEW, now: at(5) })
    const older = addMemory(db, { text: FACT_OLD, now: at(1) })
    assert.equal(older.supersededIds, undefined)
    assert.equal(getMemory(db, newer.memory.id)?.supersededBy, undefined, "a late arrival with an old stamp cannot retire it")
    const controlOld = addMemory(db, { text: SHARED_OLD, now: at(6) })
    const controlNew = addMemory(db, { text: SHARED_NEW, now: at(7) })
    assert.deepEqual(controlNew.supersededIds, [controlOld.memory.id])
  } finally {
    db.close()
  }
})

test("pinned and near-perfect memories are skipped by the fact channel", () => {
  const db = memoryDb()
  try {
    const pinned = addMemory(db, { text: FACT_OLD, now: at(1) })
    updateMemory(db, pinned.memory.id, { pinned: true })
    const precious = addMemory(db, { text: FACT_SQLITE, importance: 0.96, now: at(2) })
    const ordinary = addMemory(db, { text: FACT_MARIA, now: at(3) })
    const fresh = addMemory(db, { text: FACT_NEW, now: at(4) })
    assert.deepEqual(fresh.supersededIds, [ordinary.memory.id], "the ordinary restatement still comes down")
    assert.equal(getMemory(db, pinned.memory.id)?.supersededBy, undefined, "pinned is a human decision")
    assert.equal(getMemory(db, precious.memory.id)?.supersededBy, undefined, "importance 0.95 and up is guarded too")
  } finally {
    db.close()
  }
})

test("clearing superseded_by brings the retired row back", () => {
  const db = memoryDb()
  try {
    const old = addMemory(db, { text: FACT_OLD, now: at(1) })
    addMemory(db, { text: FACT_NEW, now: at(2) })
    assert.equal(isLiveMemory(db, old.memory.id), false)
    db.prepare("UPDATE memories SET superseded_by = NULL WHERE id = ?").run(old.memory.id)
    assert.equal(isLiveMemory(db, old.memory.id), true)
    assert.equal(getMemory(db, old.memory.id)?.supersededBy, undefined)
  } finally {
    db.close()
  }
})

test("the fact channel stays under 50ms with two thousand live memories", () => {
  const db = memoryDb()
  try {
    const insert = db.prepare(
      "INSERT INTO memories(id, kind, text, tags, importance, confidence, created_at, updated_at, superseded_by, " +
        "source_from, source_to, normalized_hash, access_count, last_recalled_at, pinned) " +
        "VALUES (?, 'fact', ?, '[]', 0.5, 0.8, ?, ?, NULL, NULL, NULL, NULL, 0, NULL, 0)",
    )
    for (let index = 0; index < 2000; index += 1) {
      insert.run(`mem-bulk-${index}`, `历史记录 ${index}: 服务在节点上运行`, iso(index), iso(index))
    }
    insert.run("mem-bulk-target", FACT_OLD, iso(1999), iso(1999))
    const started = performance.now()
    const fresh = addMemory(db, { text: FACT_NEW, now: at(2000) })
    const elapsed = performance.now() - started
    assert.deepEqual(fresh.supersededIds, ["mem-bulk-target"])
    assert.ok(elapsed < 50, `one write took ${elapsed.toFixed(1)}ms`)
  } finally {
    db.close()
  }
})
