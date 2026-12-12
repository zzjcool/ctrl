import assert from "node:assert/strict"
import { test } from "node:test"
import { COMPACTION_RUN_HISTORY } from "../../src/memory/compaction.ts"
import { applyCompactionOp } from "../../src/memory/compaction-exec.ts"
import { addMemory } from "../../src/memory/memories.ts"
import { readCompactionMetrics } from "../../src/memory/compaction-metrics.ts"
import { MEMORY_OPS_LIMIT, auditMemoryOp, newCompactionOpId } from "../../src/memory/compaction-ops.ts"
import { HUMAN_ACTOR } from "../../src/memory/compaction-rollback.ts"
import { rollbackCompactionOps } from "../../src/memory/compaction-rollback.ts"
import { COMPACTION_ACTOR } from "../../src/memory/compaction-tools.ts"
import { closeFixture, newFixture, opsRows, runTool, seedTexts, stateOf, toolHarness } from "./compaction-fixture.ts"
import type { Fixture } from "./compaction-fixture.ts"

const NOW = new Date("2026-12-08T12:00:00.000Z")

const DEPLOY = "deploy runs npm run deploy from /srv/app on port 8080"

const CACHE = "the cache TTL is 300 seconds in src/cache/ttl.ts"

const PLAIN = "a plain raw row nothing points at"

interface RunSeed {
  id: string
  startedAt: string
  endedAt: string | null
  stopped: string
  rounds?: number
  accepted?: number
  rejected?: number
  digested?: number
  hallucinated?: number | null
  charsIn?: number
  charsOut?: number
  tokensIn?: number
  tokensOut?: number
}

function insertRun(fixture: Fixture, run: RunSeed): void {
  fixture.db
    .prepare(
      "INSERT INTO compaction_runs(id, started_at, ended_at, batch, rounds, ops_accepted, ops_rejected, digested, " +
        "hallucinated, chars_in, chars_out, tokens_in, tokens_out, pending_at_start, stopped, error) " +
        "VALUES (?, ?, ?, '[]', ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, NULL)",
    )
    .run(
      run.id,
      run.startedAt,
      run.endedAt,
      run.rounds ?? 0,
      run.accepted ?? 0,
      run.rejected ?? 0,
      run.digested ?? 0,
      run.hallucinated === undefined ? 0 : run.hallucinated,
      run.charsIn ?? 0,
      run.charsOut ?? 0,
      run.tokensIn ?? 0,
      run.tokensOut ?? 0,
      run.stopped,
    )
}

function realCounts(fixture: Fixture): { raw: number; rawChars: number; live: number; liveChars: number } {
  const raw = fixture.db.prepare("SELECT count(*) AS n, COALESCE(sum(length(text)), 0) AS chars FROM memories WHERE state = 'raw'").get()
  const live = fixture.db.prepare("SELECT count(*) AS n, COALESCE(sum(length(text)), 0) AS chars FROM memories WHERE state = 'live'").get()
  return {
    raw: Number(raw?.n ?? 0),
    rawChars: Number(raw?.chars ?? 0),
    live: Number(live?.n ?? 0),
    liveChars: Number(live?.chars ?? 0),
  }
}

function auditRejected(
  fixture: Fixture,
  index: number,
  code: string,
  targets: readonly string[] = [],
  actor: string = COMPACTION_ACTOR,
): string {
  const id = newCompactionOpId(new Date(NOW.getTime() + index))
  auditMemoryOp(fixture.db, {
    id,
    at: new Date(NOW.getTime() + index).toISOString(),
    op: "keep",
    actor,
    targets: [...targets],
    before: [],
    after: [],
    accepted: false,
    rejectReason: `rejected by ${code}`,
    rejectCode: code as never,
  })
  return id
}

test("an empty library reports zeroes, an empty window and no ratio", () => {
  const fixture = newFixture("ctrl-metrics-empty-")
  try {
    const metrics = readCompactionMetrics(fixture.db, NOW)
    assert.deepEqual(metrics.raw, { count: 0, chars: 0, oldestAt: null, oldestAgeMs: null })
    assert.deepEqual(metrics.live, { count: 0, chars: 0 })
    assert.deepEqual(metrics.ratio, { value: null, numerator: 0, denominator: 0, definition: "liveChars / (rawChars + liveChars)" })
    assert.deepEqual(metrics.rejected, {
      visibility: 0,
      anchors: 0,
      evidence: 0,
      protected: 0,
      other: 0,
      invented: 0,
      inventedIds: 0,
    })
    assert.deepEqual(metrics.rollbacks, { total: 0, human: 0, agent: 0, other: 0 })
    assert.equal(metrics.runs.count, 0)
    assert.deepEqual(metrics.runs.recent, [])
    assert.equal(metrics.window.memoryOps, MEMORY_OPS_LIMIT)
    assert.equal(metrics.window.compactionRuns, COMPACTION_RUN_HISTORY)
    assert.equal(metrics.window.opsTrimmed, 0)
  } finally {
    closeFixture(fixture)
  }
})

test("raw and live come straight from the rows, and the ratio names its numerator and denominator", () => {
  const fixture = newFixture("ctrl-metrics-chars-")
  try {
    const raw = seedTexts(fixture, ["abcde", "12345"])
    const live = seedTexts(fixture, ["xy"])
    for (const id of live.ids) {
      const applied = applyCompactionOp(fixture.db, { op: "keep", ids: [id] }, { actor: COMPACTION_ACTOR, now: NOW })
      assert.equal(applied.ok, true)
    }
    const counts = realCounts(fixture)
    const metrics = readCompactionMetrics(fixture.db, NOW)
    assert.equal(metrics.raw.count, counts.raw, "the raw count is the real row count")
    assert.equal(metrics.raw.chars, counts.rawChars)
    assert.equal(metrics.live.count, counts.live, "the live count is the real row count")
    assert.equal(metrics.live.chars, counts.liveChars)
    assert.equal(metrics.ratio.numerator, counts.liveChars)
    assert.equal(metrics.ratio.denominator, counts.rawChars + counts.liveChars)
    assert.equal(metrics.ratio.value, 2 / 12)
    assert.ok((metrics.raw.oldestAgeMs ?? -1) >= 0, "the backlog age is never negative")
    assert.equal(metrics.raw.count + metrics.live.count, 3, "a kept row leaves raw and lands in live")
    assert.equal(raw.ids.length, 2)
  } finally {
    closeFixture(fixture)
  }
})

test("the oldest raw row ages from its own created_at, and a stamp that is not an ISO instant is never used", () => {
  const fixture = newFixture("ctrl-metrics-age-")
  try {
    const seeded = seedTexts(fixture, ["an old raw row", "a fresh raw row"])
    fixture.db.prepare("UPDATE memories SET created_at = ? WHERE id = ?").run("2026-12-08T09:00:00.000Z", seeded.ids[0])
    fixture.db.prepare("UPDATE memories SET created_at = ? WHERE id = ?").run("2026-12-08T11:30:00.000Z", seeded.ids[1])
    const metrics = readCompactionMetrics(fixture.db, NOW)
    assert.equal(metrics.raw.oldestAt, "2026-12-08T09:00:00.000Z")
    assert.equal(metrics.raw.oldestAgeMs, 3 * 3_600_000, "three hours is the backlog age, not the newest row")

    fixture.db.prepare("UPDATE memories SET created_at = ? WHERE id = ?").run("2026-12-07 01:00:00", seeded.ids[0])
    const naive = readCompactionMetrics(fixture.db, NOW)
    assert.equal(naive.raw.oldestAt, "2026-12-08T11:30:00.000Z", "a naive local stamp sorts first as text but is not an instant")
    assert.equal(naive.raw.oldestAgeMs, 30 * 60_000)

    for (const id of seeded.ids) {
      fixture.db.prepare("UPDATE memories SET created_at = ? WHERE id = ?").run("yesterday", id)
    }
    const unusable = readCompactionMetrics(fixture.db, NOW)
    assert.deepEqual({ at: unusable.raw.oldestAt, age: unusable.raw.oldestAgeMs }, { at: null, age: null })
  } finally {
    closeFixture(fixture)
  }
})

test("the guard and the tools themselves label each rejection, and the metrics only count the labels", async () => {
  const fixture = newFixture("ctrl-metrics-codes-")
  try {
    const seeded = seedTexts(fixture, [DEPLOY, CACHE, PLAIN])
    const [deploy, cache, plain] = seeded.ids as [string, string, string]
    const harness = toolHarness(fixture, [deploy, cache])
    try {
      const outside = await runTool(harness, "memory_keep", { ids: [plain] })
      assert.equal(outside.ok, false)
      const vague = await runTool(harness, "memory_merge", { ids: [deploy, cache], text: "deploy and cache are configured" })
      assert.equal(vague.ok, false)
      const invented = await runTool(harness, "memory_keep", { ids: ["mem-made-up"] })
      assert.equal(invented.ok, false)
    } finally {
      harness.close()
    }
    const codes = opsRows(fixture).map((row) => [row.op, Number(row.accepted), row.reject_code])
    assert.deepEqual(codes, [
      ["keep", 0, "visibility"],
      ["merge", 0, "anchors"],
      ["keep", 0, "invented"],
    ])
    const metrics = readCompactionMetrics(fixture.db, NOW)
    assert.equal(metrics.rejected.visibility, 1, "a keep outside the batch is a visibility rejection")
    assert.equal(metrics.rejected.anchors, 1, "a merge that drops anchors is an anchor rejection")
    assert.equal(metrics.rejected.invented, 1, "a keep of an id nobody ever wrote is an invented rejection")
    assert.equal(metrics.rejected.inventedIds, 1, "and the id it named is the one invented id")
    assert.equal(metrics.rejected.evidence, 0)
    assert.equal(metrics.rejected.protected, 0)
    assert.equal(metrics.rejected.other, 0)
    assert.equal(metrics.rejected.visibility + metrics.rejected.anchors + metrics.rejected.invented, 3, "one row, one code")
  } finally {
    closeFixture(fixture)
  }
})

test("a merge whose into id was never written is an invented rejection, not a silent visibility one", async () => {
  const fixture = newFixture("ctrl-metrics-into-")
  try {
    const seeded = seedTexts(fixture, [DEPLOY, "deploy also runs npm run deploy from /srv/app", CACHE])
    const [deploy, other, cache] = seeded.ids as [string, string, string]
    const harness = toolHarness(fixture, [deploy, other, cache])
    try {
      const result = await runTool(harness, "memory_merge", {
        ids: [deploy, other],
        into: "mem-into-made-up",
        text: "deploy runs npm run deploy from /srv/app on port 8080",
      })
      assert.equal(result.ok, false)
      assert.match(String(result.ledger.rejected[0]?.reason), /mem-into-made-up/u)
    } finally {
      harness.close()
    }
    const row = opsRows(fixture)[0]
    assert.equal(row?.reject_code, "invented", "the missing into id is a hallucination, not a visibility problem")
    assert.deepEqual(JSON.parse(String(row?.targets)), [deploy, other, "mem-into-made-up"])
    const metrics = readCompactionMetrics(fixture.db, NOW)
    assert.equal(metrics.rejected.invented, 1)
    assert.equal(metrics.rejected.inventedIds, 1, "the into id is counted, so the miss is not lost")
    assert.equal(metrics.rejected.visibility, 0)
  } finally {
    closeFixture(fixture)
  }
})

test("an op that named two real members and one invented id counts only the invented id", async () => {
  const fixture = newFixture("ctrl-metrics-mixed-")
  try {
    const seeded = seedTexts(fixture, [DEPLOY, CACHE])
    const harness = toolHarness(fixture, seeded.ids)
    try {
      const result = await runTool(harness, "memory_merge", {
        ids: [...seeded.ids, "mem-made-up"],
        text: "deploy runs npm run deploy from /srv/app on port 8080 and the cache TTL is 300 seconds in src/cache/ttl.ts",
      })
      assert.equal(result.ok, false)
    } finally {
      harness.close()
    }
    const row = opsRows(fixture)[0]
    assert.equal(row?.reject_code, "invented")
    assert.deepEqual(JSON.parse(String(row?.targets)), [...seeded.ids, "mem-made-up"])
    const before = JSON.parse(String(row?.before)) as Array<Record<string, unknown>>
    assert.deepEqual(before.map((entry) => entry.id).sort(), [...seeded.ids].sort(), "the two real members were snapshotted")
    const metrics = readCompactionMetrics(fixture.db, NOW)
    assert.equal(metrics.rejected.invented, 1)
    assert.equal(metrics.rejected.inventedIds, 1, "the two real members are not hallucinations just because one id was")
  } finally {
    closeFixture(fixture)
  }
})

test("a missing evidence and a protected row get their own codes instead of falling into other", async () => {
  const fixture = newFixture("ctrl-metrics-evidence-")
  try {
    const seeded = seedTexts(fixture, [DEPLOY, CACHE])
    const [deploy, cache] = seeded.ids as [string, string]
    fixture.db.prepare("UPDATE memories SET pinned = 1 WHERE id = ?").run(cache)
    const decision = addMemory(fixture.db, { text: "the deploy stays manual", kind: "decision" }).memory.id
    const harness = toolHarness(fixture, [deploy, cache, decision])
    try {
      const noEvidence = await runTool(harness, "memory_retire", { ids: [deploy], evidence: [] })
      assert.equal(noEvidence.ok, false)
      assert.match(String(noEvidence.ledger.rejected[0]?.reason), /evidence is required/u)
      const pinned = await runTool(harness, "memory_retire", { ids: [cache], evidence: [deploy] })
      assert.equal(pinned.ok, true, "a pinned row is retired as a tombstone now, with its protection in the reason")
      assert.equal(stateOf(fixture, cache), "retired")
      const decisionRetire = await runTool(harness, "memory_retire", { ids: [decision], evidence: [deploy] })
      assert.equal(decisionRetire.ok, false, "a decision is never retired")
    } finally {
      harness.close()
    }
    const codes = opsRows(fixture).map((row) => [row.op, row.reject_code])
    assert.deepEqual(codes, [
      ["retire", "evidence"],
      ["retire", null],
      ["retire", "protected"],
    ])
    const metrics = readCompactionMetrics(fixture.db, NOW)
    assert.equal(metrics.rejected.evidence, 1)
    assert.equal(metrics.rejected.protected, 1)
    assert.equal(metrics.rejected.inventedIds, 0)
    assert.equal(stateOf(fixture, cache), "retired", "the pinned row became a tombstone")
    assert.equal(stateOf(fixture, decision), "raw", "the decision was left alone")
  } finally {
    closeFixture(fixture)
  }
})

test("invented ids come from the op rows, so a rolled back merge never turns its own row into a hallucination", async () => {
  const fixture = newFixture("ctrl-metrics-rollback-invented-")
  try {
    const seeded = seedTexts(fixture, [DEPLOY, "deploy also runs npm run deploy from /srv/app"])
    const harness = toolHarness(fixture, seeded.ids)
    try {
      const merged = await runTool(harness, "memory_merge", {
        ids: seeded.ids,
        text: "deploy runs npm run deploy from /srv/app on port 8080",
      })
      assert.equal(merged.ok, true, JSON.stringify(merged.ledger))
    } finally {
      harness.close()
    }
    const createdId = String(fixture.db.prepare("SELECT created_id FROM memory_ops WHERE op = 'merge'").get()?.created_id ?? "")
    assert.notEqual(createdId, "")
    const second = toolHarness(fixture, [])
    try {
      const rejected = await runTool(second, "memory_keep", { ids: [createdId, "mem-made-up"] })
      assert.equal(rejected.ok, false, "the merged row is live, so it is never a keep target")
    } finally {
      second.close()
    }
    const rejectedRow = opsRows(fixture).find((row) => Number(row.accepted) === 0)
    assert.equal(rejectedRow?.reject_code, "invented", "the op named one id that never existed")
    const mergeOp = String(fixture.db.prepare("SELECT id FROM memory_ops WHERE op = 'merge'").get()?.id ?? "")
    const summary = rollbackCompactionOps(fixture.db, { opId: mergeOp, actor: HUMAN_ACTOR, now: NOW })
    assert.equal(summary.ok, true)
    assert.deepEqual(summary.deleted, [createdId], "the rollback hard deletes the row the merge created")
    assert.equal(stateOf(fixture, createdId), "missing")

    const metrics = readCompactionMetrics(fixture.db, NOW)
    assert.equal(metrics.rejected.invented, 1)
    assert.equal(metrics.rejected.inventedIds, 1, "the deleted row was a real id when the op was rejected, so it is not a hallucination")
  } finally {
    closeFixture(fixture)
  }
})

test("the rejected counts stay inside the memory_ops window and the window says what was trimmed", () => {
  const fixture = newFixture("ctrl-metrics-window-")
  try {
    for (let index = 0; index < 7; index += 1) auditRejected(fixture, index, "visibility")
    for (let index = 0; index < MEMORY_OPS_LIMIT; index += 1) {
      const id = newCompactionOpId(new Date(NOW.getTime() + 1000 + index))
      auditMemoryOp(fixture.db, {
        id,
        at: new Date(NOW.getTime() + 1000 + index).toISOString(),
        op: "keep",
        actor: COMPACTION_ACTOR,
        targets: [],
        before: [],
        after: [],
        accepted: true,
      })
    }
    const trimmed = readCompactionMetrics(fixture.db, NOW)
    assert.equal(trimmed.window.opsTrimmed, 7, "the seven oldest rejections were trimmed away")
    assert.equal(trimmed.rejected.visibility, 0, "a trimmed op is not counted, so the number follows the window")
    assert.equal(opsRows(fixture).length, MEMORY_OPS_LIMIT)

    for (let index = 0; index < 3; index += 1) auditRejected(fixture, 5000 + index, "anchors")
    const metrics = readCompactionMetrics(fixture.db, NOW)
    assert.equal(metrics.rejected.anchors, 3)
    assert.equal(metrics.rejected.anchors <= metrics.window.memoryOps, true, "the count can never exceed the window")
    assert.equal(metrics.window.opsTrimmed, 10, "the marker keeps counting every trimmed row")
    assert.equal(metrics.window.memoryOps, MEMORY_OPS_LIMIT)
  } finally {
    closeFixture(fixture)
  }
})

test("twelve runs are totalled in full while only the newest ten are listed, ties broken by insert order", () => {
  const fixture = newFixture("ctrl-metrics-runs-")
  try {
    for (let index = 0; index < 12; index += 1) {
      const hour = String(index).padStart(2, "0")
      insertRun(fixture, {
        id: `run-${index}`,
        startedAt: `2026-12-08T${hour}:00:00.000Z`,
        endedAt: `2026-12-08T${hour}:30:00.000Z`,
        stopped: "batch-empty",
        rounds: 1,
        accepted: 1,
        hallucinated: index,
        tokensIn: 10,
        tokensOut: 2,
      })
    }
    insertRun(fixture, { id: "run-tie-a", startedAt: "2026-12-08T13:00:00.000Z", endedAt: "2026-12-08T13:30:00.000Z", stopped: "running" })
    insertRun(fixture, { id: "run-tie-b", startedAt: "2026-12-08T13:00:00.000Z", endedAt: "2026-12-08T13:30:00.000Z", stopped: "failed" })
    const metrics = readCompactionMetrics(fixture.db, NOW)
    assert.equal(metrics.runs.count, 14, "count is every run row, not the listed page")
    assert.equal(metrics.runs.recent.length, 10, "the listed page is capped")
    assert.deepEqual(metrics.runs.recent.slice(0, 2).map((run) => run.runId), ["run-tie-b", "run-tie-a"], "the later row wins a tie")
    assert.deepEqual(metrics.runs.recent.slice(2, 4).map((run) => run.runId), ["run-11", "run-10"])
    assert.equal(metrics.runs.totals.runs, 14)
    assert.equal(metrics.runs.totals.rounds, 12)
    assert.equal(metrics.runs.totals.opsAccepted, 12)
    assert.equal(metrics.runs.totals.hallucinated, 66, "0+1+…+11 is summed over every row")
    const independent = fixture.db.prepare("SELECT count(*) AS n, COALESCE(sum(hallucinated), 0) AS h FROM compaction_runs").get()
    assert.equal(metrics.runs.count, Number(independent?.n ?? -1))
    assert.equal(metrics.runs.totals.hallucinated, Number(independent?.h ?? -1))
  } finally {
    closeFixture(fixture)
  }
})

test("rollbacks are split by the actor that made them, and an unknown actor is not called an agent", () => {
  const fixture = newFixture("ctrl-metrics-rollbacks-")
  try {
    const seeded = seedTexts(fixture, [DEPLOY])
    const kept = applyCompactionOp(fixture.db, { op: "keep", ids: seeded.ids }, { actor: COMPACTION_ACTOR, now: NOW })
    assert.equal(kept.ok, true)
    const keepOp = String(fixture.db.prepare("SELECT id FROM memory_ops WHERE op = 'keep'").get()?.id ?? "")
    for (const [index, actor] of [HUMAN_ACTOR, "compactor", "importer"].entries()) {
      auditMemoryOp(fixture.db, {
        id: newCompactionOpId(new Date(NOW.getTime() + index)),
        at: new Date(NOW.getTime() + index).toISOString(),
        op: "rollback",
        actor,
        targets: [keepOp],
        before: [],
        after: [],
        accepted: true,
      })
    }
    const metrics = readCompactionMetrics(fixture.db, NOW)
    assert.deepEqual(metrics.rollbacks, { total: 3, human: 1, agent: 1, other: 1 })
  } finally {
    closeFixture(fixture)
  }
})

test("a run written before the hallucinated column existed reads as zero, not as a gap", () => {
  const fixture = newFixture("ctrl-metrics-null-")
  try {
    insertRun(fixture, {
      id: "run-null",
      startedAt: "2026-12-08T10:00:00.000Z",
      endedAt: "2026-12-08T10:01:00.000Z",
      stopped: "batch-empty",
      hallucinated: null,
    })
    const metrics = readCompactionMetrics(fixture.db, NOW)
    assert.equal(metrics.runs.recent[0]?.hallucinated, 0)
    assert.equal(metrics.runs.totals.hallucinated, 0)
  } finally {
    closeFixture(fixture)
  }
})
