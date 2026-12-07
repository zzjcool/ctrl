import assert from "node:assert/strict"
import { test } from "node:test"
import type { DatabaseSync } from "node:sqlite"
import { openMemoryDb, readMeta, writeMeta } from "../../src/memory/db.ts"
import { addMemoryEdge } from "../../src/memory/edges.ts"
import { addMemory, liveMemoryCount, supersedeMemory, updateMemory } from "../../src/memory/memories.ts"
import {
  RETIRE_DREAMS_BETWEEN,
  RETIRE_LAST_AT,
  RETIRE_LAST_RESULT,
  RETIRE_MAX_INTERVAL_MS,
  RETIRE_MAX_PER_RUN,
  RETIRE_PREFIX,
  allocateBudget,
  dreamsSince,
  maybeRetire,
  protectedMemoryIds,
  retireGate,
  retireOverQuota,
  type RetireKindQuota,
} from "../../src/memory/retire.ts"

const NOW = new Date("2026-12-07T09:00:00.000Z")
const DAY = 24 * 60 * 60_000

function at(minutes: number): Date {
  return new Date(NOW.getTime() - minutes * 60_000)
}

function seed(db: DatabaseSync, kind: string, count: number, opts: { importance?: number; tags?: string[] } = {}): string[] {
  const ids: string[] = []
  for (let index = 0; index < count; index += 1) {
    const result = addMemory(db, {
      text: `${kind} row ${index} about the quota drill`,
      kind,
      importance: opts.importance ?? 0.5,
      now: at(count - index),
      ...(opts.tags !== undefined ? { tags: opts.tags } : {}),
    })
    ids.push(result.memory.id)
  }
  return ids
}

function retiredIds(db: DatabaseSync): string[] {
  return (
    db.prepare("SELECT id FROM memories WHERE superseded_by = ? ORDER BY created_at ASC").all(RETIRE_PREFIX) as Array<{
      id: string
    }>
  ).map((row) => row.id)
}

function total(db: DatabaseSync): number {
  return Number(db.prepare("SELECT count(*) AS n FROM memories").get()?.n ?? 0)
}

function dreamRun(db: DatabaseSync, id: string, startedAt: string): void {
  db.prepare(
    "INSERT INTO dream_runs(id, started_at, ended_at, from_seq, to_seq, added, merged, superseded, lessons) " +
      "VALUES (?, ?, ?, 0, 1, 1, 0, 0, 0)",
  ).run(id, startedAt, startedAt)
}

const FACT_FIVE: Record<string, RetireKindQuota> = { fact: { limit: 5 } }

test("a kind keeps its newest quota rows and retires the rest", () => {
  const db = openMemoryDb(":memory:")
  try {
    const ids = seed(db, "fact", 20)
    const result = retireOverQuota(db, { now: NOW, quotas: FACT_FIVE })
    assert.equal(result.total, 15)
    assert.deepEqual(retiredIds(db), ids.slice(0, 15))
    assert.equal(liveMemoryCount(db), 5)
    const kept = db.prepare("SELECT id FROM memories WHERE superseded_by IS NULL ORDER BY created_at ASC").all()
    assert.deepEqual(
      kept.map((row) => row.id),
      ids.slice(15),
      "the five newest facts survive",
    )
  } finally {
    db.close()
  }
})

test("a quota only governs its own kind, so lessons and decisions stay whole", () => {
  const db = openMemoryDb(":memory:")
  try {
    seed(db, "fact", 20)
    const lessons = seed(db, "lesson", 20)
    const decisions = seed(db, "decision", 20)
    const result = retireOverQuota(db, { now: NOW, quotas: FACT_FIVE })
    assert.equal(result.total, 15)
    assert.deepEqual(
      result.perKind.filter((entry) => entry.quota === null).map((entry) => entry.kind).sort(),
      ["decision", "lesson"],
    )
    const live = (db.prepare("SELECT id FROM memories WHERE superseded_by IS NULL").all() as Array<{ id: string }>).map(
      (row) => row.id,
    )
    for (const id of [...lessons, ...decisions]) assert.ok(live.includes(id), `protected kind row ${id} was retired`)
  } finally {
    db.close()
  }
})

test("pinned, high-importance, keeper, hub and merged memories never retire", () => {
  const db = openMemoryDb(":memory:")
  try {
    const ids = seed(db, "fact", 8)
    const [pinned, high, keeper, hub, merged, plain, newestA, newestB] = ids as [
      string,
      string,
      string,
      string,
      string,
      string,
      string,
      string,
    ]
    updateMemory(db, pinned, { pinned: true }, NOW)
    updateMemory(db, high, { importance: 0.95 }, NOW)
    updateMemory(db, merged, { tags: ["merged", "lesson"] }, NOW)
    const old = addMemory(db, { text: "an older fact that the keeper replaced", kind: "fact", now: at(60) })
    assert.equal(supersedeMemory(db, old.memory.id, keeper, NOW), true)
    for (const other of [newestA, newestB, pinned]) addMemoryEdge(db, hub, other, "relates", NOW)
    const protectedIds = protectedMemoryIds(db)
    for (const id of [pinned, high, keeper, hub, merged]) assert.ok(protectedIds.has(id), `${id} was not protected`)
    assert.equal(protectedIds.has(plain), false)
    const result = retireOverQuota(db, { now: NOW, quotas: { fact: { limit: 2 } } })
    assert.equal(result.total, 1)
    assert.deepEqual(retiredIds(db), [plain])
    assert.equal(liveMemoryCount(db), 7)
  } finally {
    db.close()
  }
})

test("dryRun reports the batch without touching a single row", () => {
  const db = openMemoryDb(":memory:")
  try {
    seed(db, "fact", 20)
    const before = db.prepare("SELECT id, superseded_by, updated_at FROM memories ORDER BY id").all()
    const dry = retireOverQuota(db, { now: NOW, quotas: FACT_FIVE, dryRun: true })
    const wet = retireOverQuota(db, { now: NOW, quotas: FACT_FIVE, dryRun: true })
    assert.equal(dry.total, 15)
    assert.equal(dry.dryRun, true)
    assert.deepEqual(
      dry.perKind.map((entry) => [entry.kind, entry.retired, entry.kept]),
      wet.perKind.map((entry) => [entry.kind, entry.retired, entry.kept]),
    )
    assert.deepEqual(db.prepare("SELECT id, superseded_by, updated_at FROM memories ORDER BY id").all(), before)
    assert.equal(liveMemoryCount(db), 20)
  } finally {
    db.close()
  }
})

test("retirement is a soft delete that a single UPDATE rolls back", () => {
  const db = openMemoryDb(":memory:")
  try {
    seed(db, "fact", 20)
    const rows = total(db)
    retireOverQuota(db, { now: NOW, quotas: FACT_FIVE })
    assert.equal(total(db), rows, "the memories table keeps every row")
    assert.equal(liveMemoryCount(db), 5)
    db.prepare("UPDATE memories SET superseded_by = NULL WHERE superseded_by = ?").run(RETIRE_PREFIX)
    assert.equal(liveMemoryCount(db), 20)
    assert.equal(retiredIds(db).length, 0)
  } finally {
    db.close()
  }
})

test("a retired memory leaves the full-text index behind", () => {
  const db = openMemoryDb(":memory:")
  try {
    const ids = seed(db, "fact", 20)
    retireOverQuota(db, { now: NOW, quotas: FACT_FIVE })
    for (const id of ids.slice(0, 15)) {
      const hits = db
        .prepare("SELECT count(*) AS n FROM memories m JOIN memories_fts f ON f.rowid = m.rowid WHERE m.id = ?")
        .get(id)
      assert.equal(Number(hits?.n ?? 0), 0, `${id} is still indexed`)
    }
  } finally {
    db.close()
  }
})

test("one run retires at most the per-run cap, split across kinds", () => {
  const db = openMemoryDb(":memory:")
  try {
    seed(db, "fact", 700)
    seed(db, "event", 300)
    const result = retireOverQuota(db, { now: NOW, quotas: { fact: { limit: 0 }, event: { limit: 0 } } })
    assert.equal(result.total, RETIRE_MAX_PER_RUN)
    const retired = result.perKind.filter((entry) => entry.quota !== null)
    for (const entry of retired) assert.ok(entry.retired > 0, `${entry.kind} got no share of the budget`)
    const next = retireOverQuota(db, { now: NOW, quotas: { fact: { limit: 0 }, event: { limit: 0 } } })
    assert.equal(next.total, RETIRE_MAX_PER_RUN)
  } finally {
    db.close()
  }
})

test("the budget split is proportional and never exceeds the cap", () => {
  assert.deepEqual(allocateBudget([1000, 0], 500), [500, 0])
  assert.deepEqual(allocateBudget([3, 1], 4), [3, 1])
  assert.deepEqual(allocateBudget([1, 1], 1), [1, 0])
  const shares = allocateBudget([700, 300], 500)
  assert.equal(shares.reduce((sum, share) => sum + share, 0), 500)
  assert.ok((shares[0] ?? 0) > (shares[1] ?? 0))
  assert.deepEqual(allocateBudget([0, 0], 500), [0, 0])
})

test("the gate opens on the first pass, then every tenth dream or after a day", () => {
  const db = openMemoryDb(":memory:")
  try {
    assert.equal(retireGate(db, NOW).reason, "first", "a library that never retired seeds on the first pass")
    seed(db, "fact", 10)
    const first = maybeRetire(db, { now: NOW, quotas: FACT_FIVE })
    assert.equal(first.ran, true)
    assert.equal(first.reason, "first")
    assert.equal(readMeta(db, RETIRE_LAST_AT), NOW.toISOString())
    assert.equal(retireGate(db, NOW).reason, "none")
    for (let index = 0; index < RETIRE_DREAMS_BETWEEN - 1; index += 1) {
      dreamRun(db, `dream-${index}`, new Date(NOW.getTime() + (index + 1) * 1000).toISOString())
    }
    assert.equal(dreamsSince(db, NOW.toISOString()), RETIRE_DREAMS_BETWEEN - 1)
    assert.equal(retireGate(db, new Date(NOW.getTime() + 60_000)).reason, "none")
    dreamRun(db, "dream-last", new Date(NOW.getTime() + RETIRE_DREAMS_BETWEEN * 1000).toISOString())
    assert.equal(retireGate(db, new Date(NOW.getTime() + 60_000)).reason, "dreams")
    const later = new Date(NOW.getTime() + RETIRE_MAX_INTERVAL_MS + 60_000)
    assert.equal(retireGate(db, later).reason, "interval")
  } finally {
    db.close()
  }
})

test("a failed retirement warns, touches nothing and leaves dream_fail_count alone", () => {
  const db = openMemoryDb(":memory:")
  try {
    seed(db, "fact", 20)
    writeMeta(db, "dream_fail_count", "2")
    db.exec("ALTER TABLE memories RENAME TO memories_hidden")
    const warnings: string[] = []
    const result = maybeRetire(db, { now: NOW, quotas: FACT_FIVE, warn: (message) => warnings.push(message) })
    assert.equal(result.ran, false)
    assert.equal(result.reason, "failed")
    assert.equal(result.total, 0)
    assert.equal(readMeta(db, "dream_fail_count"), "2")
    assert.equal(warnings.length, 1)
    assert.match(warnings[0] ?? "", /memory retire skipped/)
    db.exec("ALTER TABLE memories_hidden RENAME TO memories")
    assert.equal(liveMemoryCount(db), 20)
  } finally {
    db.close()
  }
})

test("a batch is recorded in meta for later inspection", () => {
  const db = openMemoryDb(":memory:")
  try {
    seed(db, "fact", 20)
    const result = maybeRetire(db, { now: NOW, quotas: FACT_FIVE })
    assert.equal(result.total, 15)
    const raw = readMeta(db, RETIRE_LAST_RESULT)
    assert.ok(raw !== undefined)
    const summary = JSON.parse(raw) as { total: number; perKind: Array<{ kind: string; retired: number }> }
    assert.equal(summary.total, 15)
    assert.deepEqual(summary.perKind, [{ kind: "fact", retired: 15, kept: 5 }])
  } finally {
    db.close()
  }
})

test("a dry run never advances the gate watermark", () => {
  const db = openMemoryDb(":memory:")
  try {
    seed(db, "fact", 20)
    const result = maybeRetire(db, { now: NOW, quotas: FACT_FIVE, dryRun: true })
    assert.equal(result.total, 15)
    assert.equal(readMeta(db, RETIRE_LAST_AT), undefined)
    assert.equal(liveMemoryCount(db), 20)
  } finally {
    db.close()
  }
})
