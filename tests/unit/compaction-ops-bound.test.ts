import assert from "node:assert/strict"
import { test } from "node:test"
import { applyCompactionOp } from "../../src/memory/compaction-exec.ts"
import { MEMORY_OPS_LIMIT, auditMemoryOp, memoryOpsTrimmed, newCompactionOpId } from "../../src/memory/compaction-ops.ts"
import { rollbackCompactionOps } from "../../src/memory/compaction-rollback.ts"
import { createMemoryRollbackTool } from "../../src/memory/rollback-tool.ts"
import { closeFixture, newFixture, opsRows, seedTexts, type Fixture } from "./compaction-fixture.ts"

const NOW = new Date("2026-12-07T10:00:00.000Z")

function auditKeep(fixture: Fixture, index: number): string {
  const id = newCompactionOpId(new Date(NOW.getTime() + index))
  auditMemoryOp(fixture.db, {
    id,
    runId: "run-bound",
    at: new Date(NOW.getTime() + index).toISOString(),
    op: "keep",
    actor: "compactor",
    targets: [],
    before: [],
    after: [],
    accepted: true,
  })
  return id
}

function count(fixture: Fixture): number {
  const row = fixture.db.prepare("SELECT count(*) AS n FROM memory_ops").get() as Record<string, unknown>
  return Number(row.n)
}

test("memory_ops keeps the newest rows and counts what it trimmed", () => {
  const fixture = newFixture("ctrl-ops-bound-")
  try {
    const ids: string[] = []
    for (let index = 0; index < MEMORY_OPS_LIMIT + 37; index += 1) ids.push(auditKeep(fixture, index))
    assert.equal(count(fixture), MEMORY_OPS_LIMIT, "the table is bounded")
    assert.equal(memoryOpsTrimmed(fixture.db), 37, "the trimmed rows are counted")
    const present = new Set(opsRows(fixture).map((row) => String(row.id)))
    assert.equal(present.has(ids[36] as string), false, "the oldest row is the one that went")
    assert.equal(present.has(ids[37] as string), true)
    assert.equal(present.has(ids[MEMORY_OPS_LIMIT + 36] as string), true, "the newest row survives")
  } finally {
    closeFixture(fixture)
  }
})

test("rolling back an op that was trimmed away says so instead of pretending it never existed", () => {
  const fixture = newFixture("ctrl-ops-trimmed-")
  try {
    const trimmed = auditKeep(fixture, 0)
    for (let index = 1; index <= MEMORY_OPS_LIMIT + 5; index += 1) auditKeep(fixture, index)
    const summary = rollbackCompactionOps(fixture.db, { opId: trimmed })
    assert.equal(summary.ok, false)
    assert.equal(summary.replayed, 0)
    assert.match(summary.reason ?? "", new RegExp(`${trimmed} is older than the 500 rows`, "u"))
    assert.match(summary.reason ?? "", /can no longer be replayed/u)

    const unknown = rollbackCompactionOps(fixture.db, { opId: "mop-never-existed" })
    assert.equal(unknown.ok, false)
    assert.match(unknown.reason ?? "", /no accepted op matches/u)
    assert.doesNotMatch(unknown.reason ?? "", /trimmed/u, "an unknown id is not blamed on trimming")
  } finally {
    closeFixture(fixture)
  }
})

test("a rollback throws out an op row whose snapshots do not parse instead of replaying it blind", () => {
  const fixture = newFixture("ctrl-ops-corrupt-")
  try {
    const seeded = seedTexts(fixture, ["a row that reports itself honestly"])
    const id = seeded.ids[0] as string
    const outcome = applyCompactionOp(fixture.db, { op: "keep", ids: [id] }, { actor: "compactor", runId: "run-corrupt", now: NOW })
    assert.equal(outcome.ok, true)
    fixture.db.prepare("UPDATE memory_ops SET before = ? WHERE run_id = ?").run("{not json", "run-corrupt")
    const summary = rollbackCompactionOps(fixture.db, { runId: "run-corrupt" })
    assert.equal(summary.ok, false)
    assert.match(summary.conflicts[0]?.reason ?? "", /is not valid JSON/u)
    assert.match(summary.conflicts[0]?.reason ?? "", /cannot be replayed/u)

    fixture.db.prepare("UPDATE memory_ops SET before = ? WHERE run_id = ?").run(
      JSON.stringify([{ id, state: "raw", text: "no tag" }]),
      "run-corrupt",
    )
    const untagged = rollbackCompactionOps(fixture.db, { runId: "run-corrupt" })
    assert.equal(untagged.ok, false)
    assert.match(untagged.conflicts[0]?.reason ?? "", /snapshot with no kind tag/u)
  } finally {
    closeFixture(fixture)
  }
})

test("a promote row whose profile snapshot is missing is skipped, not reported as a conflict", () => {
  const fixture = newFixture("ctrl-ops-agents-md-")
  try {
    const seeded = seedTexts(fixture, ["an agents_md promotion carries no profile"])
    const id = seeded.ids[0] as string
    auditMemoryOp(fixture.db, {
      id: "mop-promote-agents",
      runId: "run-agents",
      at: NOW.toISOString(),
      op: "promote",
      actor: "compactor",
      targets: [],
      before: [],
      after: [],
      accepted: true,
    })
    const summary = rollbackCompactionOps(fixture.db, { runId: "run-agents", agentHome: fixture.home })
    assert.equal(summary.replayed, 0)
    assert.deepEqual(summary.conflicts, [], "there is nothing to replay and nothing to complain about")
    assert.match(summary.reason ?? "", /nothing to replay/u)
    assert.equal(id.length > 0, true)
  } finally {
    closeFixture(fixture)
  }
})

test("memory_rollback names the trimming when the op it was asked for is gone", async () => {
  const fixture = newFixture("ctrl-ops-trimmed-tool-")
  try {
    const trimmed = auditKeep(fixture, 0)
    for (let index = 1; index <= MEMORY_OPS_LIMIT + 2; index += 1) auditKeep(fixture, index)
    const tool = createMemoryRollbackTool({ db: fixture.db, agentHome: fixture.home })
    const result = await tool.execute({ opId: trimmed }, { cwd: "/w", allowBash: false, timeoutMs: 10_000, maxOutputChars: 8_000 })
    assert.equal(result.ok, false)
    assert.match(result.output, /is older than the 500 rows memory_ops keeps/u)
    assert.match(result.output, /3 older op\(s\) were trimmed away/u)
    assert.match(result.output, /can no longer be replayed/u)
    assert.equal(result.output.includes("already rolled back"), false, "a trimmed op is not dressed up as an old rollback")
  } finally {
    closeFixture(fixture)
  }
})
