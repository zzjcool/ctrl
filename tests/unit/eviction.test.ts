import assert from "node:assert/strict"
import { test } from "node:test"
import { openMemoryDb } from "../../src/memory/db.ts"
import {
  EVICTION_BASE_DAYS,
  EVICTION_BASE_DAYS_ENV,
  evictionBaseDays,
  evictionCandidateOf,
  evictionThresholdDays,
  memoryIdleDays,
  selectEvictionCandidates,
  type EvictionRow,
} from "../../src/memory/eviction.ts"
import {
  EVICTION_OP,
  evictionPlan,
  retireIdleMemories,
} from "../../src/memory/compaction-evict.ts"
import { rollbackCompactionOps } from "../../src/memory/compaction-rollback.ts"
import { runCompaction } from "../../src/memory/compaction.ts"
import { COMPACTION_ACTOR } from "../../src/memory/compaction-tools.ts"
import { ensureMemoryIndex } from "../../src/memory/memory-fts.ts"
import { addMemory, getMemory, setMemoryState } from "../../src/memory/memories.ts"
import { countActiveMemoryRows } from "../../src/memory/store-sqlite.ts"
import { closeFixture, newFixture, reply, scriptedLlm } from "./compaction-fixture.ts"

const NOW = new Date("2026-12-15T00:00:00.000Z")

function row(overrides: Partial<EvictionRow> = {}): EvictionRow {
  return {
    id: "mem-1",
    kind: "fact",
    state: "live",
    importance: 0.5,
    pinned: false,
    createdAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  }
}

function daysAgo(days: number): string {
  return new Date(NOW.getTime() - days * 86_400_000).toISOString()
}

test("the weighted threshold keeps important rows longer and forgets thin ones first", () => {
  const base = EVICTION_BASE_DAYS
  assert.equal(evictionThresholdDays(0, base), 15)
  assert.equal(evictionThresholdDays(0.5, base), 30)
  assert.equal(evictionThresholdDays(0.8, base), 39)

  const thin = row({ id: "thin", importance: 0.2, createdAt: daysAgo(22) })
  const fat = row({ id: "fat", importance: 0.8, createdAt: daysAgo(22) })
  assert.equal(evictionCandidateOf(thin, NOW, base)?.id, "thin", "22 idle days clears 30 x 0.7 = 21")
  assert.equal(evictionCandidateOf(fat, NOW, base), undefined, "22 idle days is under 30 x 1.3 = 39")

  const order = selectEvictionCandidates(
    [row({ id: "new", createdAt: daysAgo(1) }), fat, thin],
    NOW,
    base,
  )
  assert.deepEqual(
    order.map((candidate) => candidate.id),
    ["thin"],
  )
})

test("idle days prefer the last recall over creation and the threshold is a strict bound", () => {
  const base = EVICTION_BASE_DAYS
  const stale = row({ id: "stale", importance: 0.5, createdAt: daysAgo(300), lastRecalledAt: daysAgo(29) })
  assert.equal(memoryIdleDays(stale, NOW), 29)
  assert.equal(evictionCandidateOf(stale, NOW, base), undefined, "a recall 29 days ago keeps a 30 day row alive")

  const boundary = row({ id: "edge", importance: 0.5, createdAt: daysAgo(30) })
  assert.equal(memoryIdleDays(boundary, NOW), 30)
  assert.equal(evictionCandidateOf(boundary, NOW, base), undefined, "exactly at the threshold is not idle past it")
  assert.equal(evictionCandidateOf({ ...boundary, createdAt: daysAgo(30.01) }, NOW, base)?.id, "edge")

  const future = row({ id: "future", createdAt: daysAgo(-5) })
  assert.equal(evictionCandidateOf(future, NOW, base), undefined, "a clock that runs backwards never forgets")
  assert.equal(memoryIdleDays(row({ createdAt: "not a date" }), NOW), undefined)
})

test("pinned, high-importance and decision rows are never candidates however idle", () => {
  const base = EVICTION_BASE_DAYS
  const ancient = daysAgo(9_000)
  assert.equal(evictionCandidateOf(row({ id: "pinned", pinned: true, createdAt: ancient }), NOW, base), undefined)
  assert.equal(evictionCandidateOf(row({ id: "precious", importance: 0.9, createdAt: ancient }), NOW, base), undefined)
  assert.equal(evictionCandidateOf(row({ id: "decision", kind: "decision", createdAt: ancient }), NOW, base), undefined)
  assert.equal(
    evictionCandidateOf(row({ id: "raw", state: "raw", importance: 0.1, createdAt: ancient }), NOW, base)?.id,
    "raw",
    "raw rows are active and can go idle too",
  )
  assert.equal(evictionCandidateOf(row({ id: "merged", state: "merged", createdAt: ancient }), NOW, base), undefined)
  assert.deepEqual(selectEvictionCandidates([row({ id: "off", createdAt: ancient })], NOW, 0), [], "base 0 turns eviction off")
})

test("the base window defaults to 30 days and reads CTRL_MEMORY_EVICTION_DAYS", () => {
  assert.equal(evictionBaseDays({}), 30)
  assert.equal(evictionBaseDays({ [EVICTION_BASE_DAYS_ENV]: "" }), 30)
  assert.equal(evictionBaseDays({ [EVICTION_BASE_DAYS_ENV]: "nonsense" }), 30)
  assert.equal(evictionBaseDays({ [EVICTION_BASE_DAYS_ENV]: "7" }), 7)
  assert.equal(evictionBaseDays({ [EVICTION_BASE_DAYS_ENV]: "0" }), 0, "zero disables the sweep")
  assert.equal(evictionBaseDays({ [EVICTION_BASE_DAYS_ENV]: "-3" }), 0)
  assert.equal(evictionBaseDays({ [EVICTION_BASE_DAYS_ENV]: "99999" }), 3_650)
})

test("a retire marks the row retired, drops its fts row, audits an op and rolls back", () => {
  const db = openMemoryDb(":memory:")
  try {
    const idle = addMemory(db, {
      text: "旧的部署口令轮换记录留在 srv/deploy.txt",
      kind: "fact",
      importance: 0.5,
      now: new Date("2026-10-01T00:00:00.000Z"),
    }).memory
    const warm = addMemory(db, {
      text: "昨天刚用过的部署事实留在 srv/deploy.txt",
      kind: "fact",
      importance: 0.5,
      now: new Date("2026-12-14T00:00:00.000Z"),
    }).memory
    const kept = addMemory(db, {
      text: "钉住的部署事实留在 srv/deploy.txt",
      kind: "fact",
      importance: 0.5,
      now: new Date("2026-10-01T00:00:00.000Z"),
    }).memory
    db.prepare("UPDATE memories SET pinned = 1 WHERE id = ?").run(kept.id)
    assert.equal(ensureMemoryIndex(db), true)

    const plan = evictionPlan(db, { now: NOW, baseDays: 30 })
    assert.deepEqual(plan.candidates.map((candidate) => candidate.id), [idle.id])
    assert.equal(plan.scanned, 3)

    const result = retireIdleMemories(db, { now: NOW, baseDays: 30, runId: "run-test" })
    assert.deepEqual(result.retired, [idle.id])
    assert.equal(result.ops.length, 1)
    assert.equal(getMemory(db, idle.id)?.state, "retired")
    assert.equal(getMemory(db, warm.id)?.state, "raw")
    assert.equal(getMemory(db, kept.id)?.state, "raw")

    const retired = getMemory(db, idle.id)
    assert.equal(retired?.reason?.op, "retire")
    assert.match(retired?.reason?.note ?? "", /idle \d+\.\dd > 30\.0d/u)
    assert.equal(retired?.reason?.runId, "run-test")

    const op = db.prepare("SELECT * FROM memory_ops WHERE id = ?").get(result.ops[0])
    assert.equal(op?.op, EVICTION_OP)
    assert.equal(op?.actor, COMPACTION_ACTOR)
    assert.equal(op?.run_id, "run-test")
    assert.equal(op?.accepted, 1)
    assert.deepEqual(JSON.parse(String(op?.targets)), [idle.id])
    const before = JSON.parse(String(op?.before)) as Array<Record<string, unknown>>
    const after = JSON.parse(String(op?.after)) as Array<Record<string, unknown>>
    assert.equal(before[0]?.state, "raw")
    assert.equal(after[0]?.state, "retired")
    assert.equal(after[0]?.id, idle.id)

    assert.equal(ensureMemoryIndex(db), true, "the fts row count still matches the active rows")
    assert.equal(countActiveMemoryRows(db), 2)
    const ftsRows = db.prepare("SELECT count(*) AS n FROM memories_fts").get()
    assert.equal(Number(ftsRows?.n), 2)
    const hits = db
      .prepare("SELECT count(*) AS n FROM memories_fts JOIN memories m ON m.rowid = memories_fts.rowid WHERE memories_fts MATCH ?")
      .get('"部署事实"')
    assert.equal(Number(hits?.n), 2, "the retired row is out of the index, the two live rows stay")

    const rolled = rollbackCompactionOps(db, { runId: "run-test", now: NOW })
    assert.equal(rolled.ok, true)
    assert.deepEqual(rolled.restored, [idle.id])
    assert.equal(getMemory(db, idle.id)?.state, "raw", "the tombstone comes back as an active row")
    assert.equal(ensureMemoryIndex(db), true)
    const reindexed = db
      .prepare("SELECT count(*) AS n FROM memories_fts JOIN memories m ON m.rowid = memories_fts.rowid WHERE memories_fts MATCH ?")
      .get('"轮换记录"')
    assert.equal(Number(reindexed?.n), 1, "the restored row is searchable again")
  } finally {
    db.close()
  }
})

test("a dry run reports the candidates and writes nothing", () => {
  const db = openMemoryDb(":memory:")
  try {
    const stale = addMemory(db, {
      text: "干跑不该动这一行",
      kind: "fact",
      importance: 0.4,
      now: new Date("2026-10-01T00:00:00.000Z"),
    }).memory
    const before = countOps(db)
    const result = retireIdleMemories(db, { now: NOW, baseDays: 30, dryRun: true })
    assert.equal(result.dryRun, true)
    assert.deepEqual(result.retired, [])
    assert.deepEqual(result.candidates.map((candidate) => candidate.id), [stale.id])
    assert.equal(getMemory(db, stale.id)?.state, "raw")
    assert.equal(countOps(db), before, "a dry run leaves memory_ops alone")
  } finally {
    db.close()
  }
})

function countOps(db: ReturnType<typeof openMemoryDb>): number {
  const row = db.prepare("SELECT count(*) AS n FROM memory_ops").get()
  return Number(row?.n ?? 0)
}

test("compaction retires idle rows and keeps its run id on the op", async () => {
  const fixture = newFixture("ctrl-eviction-compaction-")
  try {
    const stale = addMemory(fixture.db, {
      text: "两个月没人提过的旧事实",
      kind: "fact",
      importance: 0.5,
      now: new Date("2026-10-01T00:00:00.000Z"),
    }).memory
    addMemory(fixture.db, {
      text: "今天还在用的事实",
      kind: "fact",
      importance: 0.5,
      now: new Date("2026-12-14T00:00:00.000Z"),
    })
    const scripted = scriptedLlm([reply("nothing to do")])
    const summary = await runCompaction({
      db: fixture.db,
      llm: scripted.llm,
      home: fixture.home,
      now: () => NOW,
    })
    assert.equal(summary.stopped, "no-progress")
    assert.deepEqual(summary.retired, [stale.id])
    assert.equal(getMemory(fixture.db, stale.id)?.state, "retired")
    const op = fixture.db.prepare("SELECT run_id, op, actor FROM memory_ops WHERE targets = ?").get(JSON.stringify([stale.id]))
    assert.equal(op?.run_id, summary.runId)
    assert.equal(op?.op, "retire")
    assert.equal(op?.actor, COMPACTION_ACTOR)
    assert.equal(summary.opsAccepted, 0, "an automatic retire is not an op the model took")

    const again = await runCompaction({ db: fixture.db, llm: scriptedLlm([reply("nothing to do")]).llm, home: fixture.home, now: () => NOW })
    assert.deepEqual(again.retired, [], "a second pass finds nothing left to forget")
  } finally {
    closeFixture(fixture)
  }
})

test("a compaction pass with no raw batch still runs the eviction sweep", async () => {
  const fixture = newFixture("ctrl-eviction-empty-")
  try {
    const stale = addMemory(fixture.db, {
      text: "没有人整理时也要被忘掉的旧事实",
      kind: "fact",
      importance: 0.4,
      now: new Date("2026-10-01T00:00:00.000Z"),
    }).memory
    setMemoryState(fixture.db, stale.id, "live", {}, new Date("2026-10-01T00:00:00.000Z"))
    const scripted = scriptedLlm([reply("nothing to do")])
    const summary = await runCompaction({ db: fixture.db, llm: scripted.llm, home: fixture.home, now: () => NOW })
    assert.equal(summary.stopped, "batch-empty")
    assert.equal(scripted.calls(), 0, "the model is never asked when there is no raw batch")
    assert.deepEqual(summary.retired, [stale.id])
    assert.equal(getMemory(fixture.db, stale.id)?.state, "retired")
  } finally {
    closeFixture(fixture)
  }
})

test("a compaction run that is told to forget nothing leaves idle rows alone", async () => {
  const fixture = newFixture("ctrl-eviction-off-")
  try {
    const stale = addMemory(fixture.db, {
      text: "关掉淘汰时这一行留着",
      kind: "fact",
      importance: 0.5,
      now: new Date("2026-10-01T00:00:00.000Z"),
    }).memory
    const summary = await runCompaction({
      db: fixture.db,
      llm: scriptedLlm([reply("nothing to do")]).llm,
      home: fixture.home,
      now: () => NOW,
      evictionBaseDays: 0,
    })
    assert.deepEqual(summary.retired, [])
    assert.equal(getMemory(fixture.db, stale.id)?.state, "raw")
  } finally {
    closeFixture(fixture)
  }
})

test("eviction skips rows another op already moved out of the active states", () => {
  const db = openMemoryDb(":memory:")
  try {
    const stale = addMemory(db, {
      text: "同一行在干跑后被合并了",
      kind: "fact",
      importance: 0.4,
      now: new Date("2026-10-01T00:00:00.000Z"),
    }).memory
    setMemoryState(db, stale.id, "retired", { reason: { op: "retire", evidence: [] } }, NOW)
    const result = retireIdleMemories(db, { now: NOW, baseDays: 30 })
    assert.deepEqual(result.retired, [])
    assert.equal(countOps(db), 0)
  } finally {
    db.close()
  }
})
