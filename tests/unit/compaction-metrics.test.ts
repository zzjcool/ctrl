import assert from "node:assert/strict"
import { test } from "node:test"
import { applyCompactionOp } from "../../src/memory/compaction-exec.ts"
import { emptyCompactionMetrics, readCompactionMetrics } from "../../src/memory/compaction-metrics.ts"
import { auditRejectedOp } from "../../src/memory/compaction-ops.ts"
import { rollbackCompactionOps } from "../../src/memory/compaction-rollback.ts"
import { HUMAN_ACTOR } from "../../src/memory/compaction-proposals.ts"
import { closeFixture, newFixture, seedTexts, stateOf } from "./compaction-fixture.ts"
import type { Fixture } from "./compaction-fixture.ts"

const NOW = new Date("2026-12-08T12:00:00.000Z")

interface RunSeed {
  id: string
  startedAt: string
  endedAt: string | null
  stopped: string
  rounds?: number
  accepted?: number
  rejected?: number
  digested?: number
  hallucinated?: number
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
      run.hallucinated ?? 0,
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

test("an empty library reports zeroes and no ratio instead of inventing one", () => {
  const fixture = newFixture("ctrl-metrics-empty-")
  try {
    const metrics = readCompactionMetrics(fixture.db, NOW)
    assert.deepEqual(metrics.raw, { count: 0, chars: 0, oldestAt: null, oldestAgeMs: null })
    assert.deepEqual(metrics.live, { count: 0, chars: 0 })
    assert.deepEqual(metrics.ratio, { value: null, numerator: 0, denominator: 0, definition: "liveChars / (rawChars + liveChars)" })
    assert.deepEqual(metrics.rejected, { visibility: 0, anchors: 0, inventedIds: 0 })
    assert.deepEqual(metrics.rollbacks, { total: 0, human: 0, agent: 0 })
    assert.equal(metrics.runs.count, 0)
    assert.deepEqual(metrics.runs.recent, [])
    assert.deepEqual(metrics.runs.totals, emptyCompactionMetrics().runs.totals)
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
      const applied = applyCompactionOp(
        fixture.db,
        { op: "keep", ids: [id] },
        { actor: "compactor", now: NOW },
      )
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

test("the oldest raw row ages from its own created_at, not from the newest one", () => {
  const fixture = newFixture("ctrl-metrics-age-")
  try {
    const seeded = seedTexts(fixture, ["an old raw row", "a fresh raw row"])
    fixture.db.prepare("UPDATE memories SET created_at = ? WHERE id = ?").run("2026-12-08T09:00:00.000Z", seeded.ids[0])
    fixture.db.prepare("UPDATE memories SET created_at = ? WHERE id = ?").run("2026-12-08T11:30:00.000Z", seeded.ids[1])
    const metrics = readCompactionMetrics(fixture.db, NOW)
    assert.equal(metrics.raw.oldestAt, "2026-12-08T09:00:00.000Z")
    assert.equal(metrics.raw.oldestAgeMs, 3 * 3_600_000, "three hours is the backlog age, not the newest row")
  } finally {
    closeFixture(fixture)
  }
})

test("a failed run is counted with its hallucinated ids, and its rejected ops are split by reason", () => {
  const fixture = newFixture("ctrl-metrics-failed-")
  try {
    const seeded = seedTexts(fixture, ["deploy runs from /srv/app on port 8080"])
    insertRun(fixture, {
      id: "run-failed",
      startedAt: "2026-12-08T10:00:00.000Z",
      endedAt: "2026-12-08T10:00:04.000Z",
      stopped: "failed",
      rounds: 1,
      rejected: 2,
      hallucinated: 3,
      tokensIn: 120,
      tokensOut: 30,
    })
    auditRejectedOp(fixture.db, {
      runId: "run-failed",
      actor: "compactor",
      now: NOW,
      op: "memory_keep",
      targets: ["mem-invented", "mem-also-invented"],
      reason: "mem-invented is neither in this batch nor recalled this round",
    })
    auditRejectedOp(fixture.db, {
      runId: "run-failed",
      actor: "compactor",
      now: NOW,
      op: "memory_merge",
      targets: [seeded.ids[0] ?? ""],
      reason: `the new text drops number 8080 (${seeded.ids[0]})`,
    })
    const metrics = readCompactionMetrics(fixture.db, NOW)
    assert.equal(metrics.runs.count, 1)
    assert.equal(metrics.runs.recent[0]?.runId, "run-failed")
    assert.equal(metrics.runs.recent[0]?.stopped, "failed")
    assert.equal(metrics.runs.recent[0]?.hallucinated, 3, "the run row keeps the invented id count")
    assert.equal(metrics.runs.totals.hallucinated, 3)
    assert.equal(metrics.runs.totals.opsRejected, 2)
    assert.equal(metrics.rejected.visibility, 1, "the visible-set rejection is one op")
    assert.equal(metrics.rejected.anchors, 1, "the anchor rejection is one op")
    assert.equal(metrics.rejected.inventedIds, 2, "two targets never existed, so the op and the id counts cannot double count")
  } finally {
    closeFixture(fixture)
  }
})

test("several runs are listed newest first and totalled over every row", () => {
  const fixture = newFixture("ctrl-metrics-runs-")
  try {
    insertRun(fixture, { id: "run-1", startedAt: "2026-12-08T08:00:00.000Z", endedAt: "2026-12-08T08:01:00.000Z", stopped: "batch-empty", rounds: 2, accepted: 3, rejected: 1, digested: 2, charsIn: 40, charsOut: 30, tokensIn: 70, tokensOut: 9 })
    insertRun(fixture, { id: "run-2", startedAt: "2026-12-08T09:00:00.000Z", endedAt: "2026-12-08T09:01:00.000Z", stopped: "no-progress", rounds: 1, accepted: 0, rejected: 2, digested: 0, charsIn: 10, charsOut: 10, tokensIn: 20, tokensOut: 4 })
    insertRun(fixture, { id: "run-3", startedAt: "2026-12-08T11:00:00.000Z", endedAt: null, stopped: "running" })
    const metrics = readCompactionMetrics(fixture.db, NOW)
    assert.equal(metrics.runs.count, 3)
    assert.deepEqual(metrics.runs.recent.map((run) => run.runId), ["run-3", "run-2", "run-1"], "the newest attempted run leads")
    assert.equal(metrics.runs.recent[0]?.endedAt, null, "a run still in flight has no end")
    assert.deepEqual(metrics.runs.totals, {
      runs: 3,
      rounds: 3,
      opsAccepted: 3,
      opsRejected: 3,
      digested: 2,
      hallucinated: 0,
      charsIn: 50,
      charsOut: 40,
      tokensIn: 90,
      tokensOut: 13,
    })
    const independent = fixture.db.prepare("SELECT count(*) AS n, sum(rounds) AS rounds FROM compaction_runs").get()
    assert.equal(metrics.runs.count, Number(independent?.n ?? 0))
    assert.equal(metrics.runs.totals.rounds, Number(independent?.rounds ?? 0))
  } finally {
    closeFixture(fixture)
  }
})

test("after a rollback the counters move and the raw count is still the real one", () => {
  const fixture = newFixture("ctrl-metrics-rollback-")
  try {
    const seeded = seedTexts(fixture, ["the cache TTL is 300 seconds in src/cache/ttl.ts"])
    const kept = applyCompactionOp(fixture.db, { op: "keep", ids: [seeded.ids[0]] }, { actor: "compactor", now: NOW })
    assert.equal(kept.ok, true)
    const opId = String(fixture.db.prepare("SELECT id FROM memory_ops WHERE op = 'keep' ORDER BY rowid DESC").get()?.id ?? "")
    assert.equal(stateOf(fixture, seeded.ids[0]), "live")
    const before = readCompactionMetrics(fixture.db, NOW)
    assert.deepEqual(before.rollbacks, { total: 0, human: 0, agent: 0 })

    const summary = rollbackCompactionOps(fixture.db, { opId, actor: HUMAN_ACTOR, now: NOW })
    assert.equal(summary.replayed, 1)
    assert.equal(stateOf(fixture, seeded.ids[0]), "raw")
    const after = readCompactionMetrics(fixture.db, NOW)
    assert.deepEqual(after.rollbacks, { total: 1, human: 1, agent: 0 }, "a human rollback is counted as human")
    assert.equal(after.raw.count, realCounts(fixture).raw, "the raw count follows the rollback")
    assert.equal(after.live.count, 0)
    assert.equal(after.ratio.value, 0, "every live character went back to raw, so the live share is zero")
  } finally {
    closeFixture(fixture)
  }
})
