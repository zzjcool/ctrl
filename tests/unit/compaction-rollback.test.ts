import assert from "node:assert/strict"
import { test } from "node:test"
import { applyCompactionOp } from "../../src/memory/compaction-exec.ts"
import { rollbackCompactionOps, type RollbackSummary } from "../../src/memory/compaction-rollback.ts"
import { HUMAN_ACTOR, approveMemoryProposal, getMemoryProposal, insertMemoryProposal } from "../../src/memory/compaction-proposals.ts"
import { addMemory, getMemory } from "../../src/memory/memories.ts"
import { closeFixture, ftsHits, newFixture, opsRows, seedTexts, stateOf, textOf } from "./compaction-fixture.ts"

const NOW = new Date("2026-12-07T11:00:00.000Z")

function context(runId: string = "run-rb"): { actor: string; runId: string; now: Date } {
  return { actor: "compactor", runId, now: NOW }
}

test("rollback restores every state, deletes the rows the run created and keeps the full-text index honest", () => {
  const fixture = newFixture("ctrl-compaction-rollback-")
  try {
    const seeded = seedTexts(fixture, [
      "keep me: scripts/deploy.sh runs npm run deploy",
      "merge me one: /srv/app listens on port 8080",
      "merge me two: the app under /srv/app uses port 8080",
      "supersede me: the queue is called jobs-v1",
      "retire me: the nightly sweep ran at 03:00",
    ])
    const [keep, mergeA, mergeB, old, stale] = seeded.ids as [string, string, string, string, string]
    const before = new Map(seeded.ids.map((id) => [id, { state: stateOf(fixture, id), text: textOf(fixture, id) }]))
    const merged = applyCompactionOp(fixture.db, { op: "keep", ids: [keep] }, context())
    assert.equal(merged.ok, true)
    const merge = applyCompactionOp(
      fixture.db,
      { op: "merge", ids: [mergeA, mergeB], text: "the app under /srv/app listens on port 8080" },
      context(),
    )
    assert.equal(merge.ok, true)
    const supersede = applyCompactionOp(
      fixture.db,
      { op: "supersede", olds: [old], kind: "fact", text: "the queue is called jobs-v2", evidence: [old] },
      context(),
    )
    assert.equal(supersede.ok, true)
    const retire = applyCompactionOp(fixture.db, { op: "retire", ids: [stale], evidence: [keep] }, context())
    assert.equal(retire.ok, true)
    assert.deepEqual([stateOf(fixture, keep), stateOf(fixture, mergeA), stateOf(fixture, mergeB)], ["live", "merged", "merged"])
    assert.equal(ftsHits(fixture, "jobs-v2"), 1)

    const summary: RollbackSummary = rollbackCompactionOps(fixture.db, { runId: "run-rb", agentHome: fixture.home, now: NOW })
    assert.equal(summary.ok, true, JSON.stringify(summary))
    assert.equal(summary.replayed, 4)
    assert.equal(summary.conflicts.length, 0)
    assert.equal(summary.deleted.length, 2, "the merged row and the superseding row are gone")
    for (const id of seeded.ids) {
      const original = before.get(id)
      assert.equal(stateOf(fixture, id), original?.state, `${id} is back to ${original?.state}`)
      assert.equal(textOf(fixture, id), original?.text)
    }
    assert.equal(ftsHits(fixture, "jobs-v2"), 0, "the deleted row left the index")
    assert.equal(ftsHits(fixture, "jobs-v1"), 1, "the restored row is searchable again")
    assert.equal(ftsHits(fixture, "nightly"), 1, "a retired row is indexed again once restored")
    const rows = opsRows(fixture)
    const rollbackRow = rows[rows.length - 1] as Record<string, unknown>
    assert.equal(rollbackRow.op, "rollback")
    assert.equal(Number(rollbackRow.accepted), 1)
    assert.equal(Number(fixture.db.prepare("SELECT count(*) AS n FROM memories_fts").get()?.n), 5)
  } finally {
    closeFixture(fixture)
  }
})

test("rollback of a single op leaves the run's other ops in place", () => {
  const fixture = newFixture("ctrl-compaction-rollback-")
  try {
    const seeded = seedTexts(fixture, ["first row", "second row"])
    const [first, second] = seeded.ids as [string, string]
    applyCompactionOp(fixture.db, { op: "keep", ids: [first] }, context())
    const retired = applyCompactionOp(fixture.db, { op: "retire", ids: [second], evidence: [first] }, context())
    assert.equal(retired.ok, true)
    const rows = opsRows(fixture)
    const retireOpId = String(rows[1]?.id)
    const summary = rollbackCompactionOps(fixture.db, { opId: retireOpId, agentHome: fixture.home, now: NOW })
    assert.equal(summary.ok, true)
    assert.equal(summary.replayed, 1)
    assert.equal(stateOf(fixture, second), "raw")
    assert.equal(stateOf(fixture, first), "live")
    assert.equal(opsRows(fixture).length, 3)
  } finally {
    closeFixture(fixture)
  }
})

test("rollback handles the partial unique index: a restored row whose hash is held is merged into the holder and reported", () => {
  const fixture = newFixture("ctrl-compaction-rollback-")
  try {
    const seeded = seedTexts(fixture, ["the cache layer is called memory-cache-v1", "an unrelated memory"])
    const [stale, other] = seeded.ids as [string, string]
    const retired = applyCompactionOp(fixture.db, { op: "retire", ids: [stale], evidence: [other] }, context())
    assert.equal(retired.ok, true)
    const rewritten = addMemory(fixture.db, { text: "the cache layer is called memory-cache-v1" })
    assert.equal(rewritten.created, true, "an inactive hash is free again, so remember writes a new raw row")
    const summary = rollbackCompactionOps(fixture.db, { runId: "run-rb", agentHome: fixture.home, now: NOW })
    assert.equal(summary.ok, true, JSON.stringify(summary))
    assert.equal(summary.conflicts.length, 1, JSON.stringify(summary.conflicts))
    const conflict = summary.conflicts[0]
    assert.equal(conflict?.id, stale)
    assert.equal(conflict?.activeId, rewritten.memory.id)
    assert.equal(stateOf(fixture, stale), "merged", "the restored row never silently overwrites the live holder")
    assert.equal(getMemory(fixture.db, stale)?.intoId, rewritten.memory.id)
    assert.equal(getMemory(fixture.db, stale)?.reason?.note, `hash held by ${rewritten.memory.id}`)
    assert.equal(stateOf(fixture, rewritten.memory.id), "raw")
    assert.equal(ftsHits(fixture, "memory-cache-v1"), 1, "exactly one row answers for that text")
  } finally {
    closeFixture(fixture)
  }
})

test("rollback refuses an unknown target and answers with a reason instead of guessing", () => {
  const fixture = newFixture("ctrl-compaction-rollback-")
  try {
    seedTexts(fixture, ["one memory"])
    const noRef = rollbackCompactionOps(fixture.db, { agentHome: fixture.home })
    assert.equal(noRef.ok, false)
    assert.match(String(noRef.reason), /needs a runId or an opId/)
    const missing = rollbackCompactionOps(fixture.db, { runId: "run-nope", agentHome: fixture.home })
    assert.equal(missing.ok, false)
    assert.match(String(missing.reason), /no accepted op matches/)
    const missingOp = rollbackCompactionOps(fixture.db, { opId: "mop-nope", agentHome: fixture.home })
    assert.equal(missingOp.ok, false)
    assert.equal(opsRows(fixture).length, 0)
  } finally {
    closeFixture(fixture)
  }
})

test("rolling back a merge into a survivor that was not a member restores the survivor instead of deleting it", () => {
  const fixture = newFixture("ctrl-compaction-rollback-")
  try {
    const seeded = seedTexts(fixture, ["one: /srv/app on port 8080", "two: /srv/app on port 8080", "survivor: /srv/app"])
    const [one, two, survivor] = seeded.ids as [string, string, string]
    const survivorText = textOf(fixture, survivor)
    const outcome = applyCompactionOp(
      fixture.db,
      { op: "merge", ids: [one, two], into: survivor, text: "one and two: /srv/app on port 8080" },
      context(),
    )
    assert.equal(outcome.ok, true)
    const summary = rollbackCompactionOps(fixture.db, { runId: "run-rb", agentHome: fixture.home, now: NOW })
    assert.equal(summary.ok, true, JSON.stringify(summary))
    assert.deepEqual(summary.deleted, [], "nothing was created, so nothing is deleted")
    assert.equal(stateOf(fixture, survivor), "raw")
    assert.equal(textOf(fixture, survivor), survivorText)
    assert.equal(stateOf(fixture, one), "raw")
    assert.equal(stateOf(fixture, two), "raw")
  } finally {
    closeFixture(fixture)
  }
})

test("rollback of an edge op removes the edge it added", () => {
  const fixture = newFixture("ctrl-compaction-rollback-")
  try {
    const seeded = seedTexts(fixture, ["first memory", "second memory"])
    const [from, to] = seeded.ids as [string, string]
    const edge = applyCompactionOp(fixture.db, { op: "edge", from, to, kind: "refines" }, context())
    assert.equal(edge.ok, true)
    const summary = rollbackCompactionOps(fixture.db, { runId: "run-rb", agentHome: fixture.home, now: NOW })
    assert.equal(summary.ok, true)
    assert.equal(summary.edgesRemoved, 1)
    const remaining = fixture.db.prepare("SELECT count(*) AS n FROM memory_edges").get()
    assert.equal(Number(remaining?.n), 0)
  } finally {
    closeFixture(fixture)
  }
})

test("rolling the same run back twice is refused and never rewrites the row a third time", () => {
  const fixture = newFixture("ctrl-compaction-rollback-")
  try {
    const seeded = seedTexts(fixture, ["the row a later run keeps"])
    const id = seeded.ids[0] as string
    assert.equal(applyCompactionOp(fixture.db, { op: "keep", ids: [id] }, context("run-z")).ok, true)
    const first = rollbackCompactionOps(fixture.db, { runId: "run-z", agentHome: fixture.home, now: NOW })
    assert.equal(first.ok, true, JSON.stringify(first))
    assert.equal(first.replayed, 1)
    assert.equal(stateOf(fixture, id), "raw")
    assert.equal(applyCompactionOp(fixture.db, { op: "keep", ids: [id] }, context("run-later")).ok, true)
    assert.equal(stateOf(fixture, id), "live")
    const second = rollbackCompactionOps(fixture.db, { runId: "run-z", agentHome: fixture.home, now: NOW })
    assert.equal(second.ok, false)
    assert.match(String(second.reason), /no accepted op matches/)
    assert.equal(stateOf(fixture, id), "live", "the later keep stands")
    assert.equal(opsRows(fixture).filter((row) => row.op === "rollback").length, 1, "no empty rollback audit row")
  } finally {
    closeFixture(fixture)
  }
})

test("a row that another op moved after this one is reported as a conflict and left alone", () => {
  const fixture = newFixture("ctrl-compaction-rollback-")
  try {
    const seeded = seedTexts(fixture, ["first row", "the evidence row"])
    const [id, evidence] = seeded.ids as [string, string]
    assert.equal(applyCompactionOp(fixture.db, { op: "keep", ids: [id] }, context("run-a")).ok, true)
    assert.equal(applyCompactionOp(fixture.db, { op: "retire", ids: [id], evidence: [evidence] }, context("run-b")).ok, true)
    const summary = rollbackCompactionOps(fixture.db, { runId: "run-a", agentHome: fixture.home, now: NOW })
    assert.equal(summary.ok, false)
    assert.equal(summary.replayed, 0)
    assert.equal(summary.conflicts.length, 1, JSON.stringify(summary))
    assert.equal(summary.conflicts[0]?.id, id)
    assert.match(String(summary.conflicts[0]?.reason), /this op left it live/)
    assert.equal(stateOf(fixture, id), "retired", "the newer op is not overwritten")
    assert.equal(opsRows(fixture).filter((row) => row.op === "rollback").length, 0)
  } finally {
    closeFixture(fixture)
  }
})

test("rolling back a merge drops the edges that pointed at the row it created", () => {
  const fixture = newFixture("ctrl-compaction-rollback-")
  try {
    const seeded = seedTexts(fixture, ["duplicate one about port 8080", "duplicate two about port 8080", "the third row"])
    const [one, two, third] = seeded.ids as [string, string, string]
    const merge = applyCompactionOp(fixture.db, { op: "merge", ids: [one, two], text: "port 8080 answered twice" }, context())
    assert.equal(merge.ok, true)
    if (!merge.ok) return
    const createdId = String(merge.createdId)
    assert.equal(applyCompactionOp(fixture.db, { op: "edge", from: createdId, to: third, kind: "related" }, context()).ok, true)
    const summary = rollbackCompactionOps(fixture.db, { runId: "run-rb", agentHome: fixture.home, now: NOW })
    assert.equal(summary.ok, true, JSON.stringify(summary))
    assert.deepEqual(summary.deleted, [createdId])
    const edges = fixture.db.prepare("SELECT count(*) AS n FROM memory_edges WHERE from_id = ? OR to_id = ?").get(createdId, createdId)
    assert.equal(Number(edges?.n), 0, "no edge may dangle at a deleted row")
  } finally {
    closeFixture(fixture)
  }
})

test("a rollback puts the proposal an op came from back into pending", () => {
  const fixture = newFixture("ctrl-compaction-rollback-")
  try {
    const seeded = seedTexts(fixture, ["an approved retire target", "the evidence row"])
    const [id, evidence] = seeded.ids as [string, string]
    const proposal = insertMemoryProposal(fixture.db, {
      op: "retire",
      runId: "run-p",
      targets: [id],
      evidence: [evidence],
      payload: { ids: [id], evidence: [evidence] },
      now: NOW,
    })
    const approved = approveMemoryProposal(fixture.db, proposal.id, NOW)
    assert.equal(approved.ok, true, JSON.stringify(approved))
    assert.equal(getMemoryProposal(fixture.db, proposal.id)?.status, "approved")
    const byRun = rollbackCompactionOps(fixture.db, { runId: "run-p", actor: HUMAN_ACTOR, agentHome: fixture.home, now: NOW })
    assert.equal(byRun.ok, true, JSON.stringify(byRun))
    assert.equal(byRun.replayed, 1, "the human op carries the proposal run id, so the run finds it")
    assert.deepEqual(byRun.proposalsReset, [proposal.id])
    assert.equal(stateOf(fixture, id), "raw")
    assert.equal(getMemoryProposal(fixture.db, proposal.id)?.status, "pending")
  } finally {
    closeFixture(fixture)
  }
})
