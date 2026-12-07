import assert from "node:assert/strict"
import { test } from "node:test"
import {
  approveMemoryProposal,
  insertMemoryProposal,
  listMemoryProposals,
  rejectMemoryProposal,
  getMemoryProposal,
} from "../../src/memory/compaction-proposals.ts"
import { getMemory, setMemoryState } from "../../src/memory/memories.ts"
import { closeFixture, newFixture, opsRows, seedTexts, stateOf, toolHarness, runTool } from "./compaction-fixture.ts"

const NOW = new Date("2026-12-07T12:00:00.000Z")

test("a protected retire lands in memory_proposals, and approving it runs the same executor as actor human", async () => {
  const fixture = newFixture("ctrl-compaction-proposals-")
  try {
    const seeded = seedTexts(fixture, ["a pinned fact worth keeping", "the evidence memory"])
    const [pinned, evidence] = seeded.ids as [string, string]
    fixture.db.prepare("UPDATE memories SET pinned = 1 WHERE id = ?").run(pinned)
    const harness = toolHarness(fixture, [pinned, evidence])
    const retire = await runTool(harness, "memory_retire", { ids: [pinned], evidence: [evidence], note: "looks stale" })
    harness.close()
    assert.equal(retire.ok, false)
    assert.equal(stateOf(fixture, pinned), "raw", "the compactor never retires a protected row on its own")
    const pending = listMemoryProposals(fixture.db, "pending")
    assert.equal(pending.length, 1)
    const proposal = pending[0]
    assert.ok(proposal !== undefined)
    assert.equal(proposal.op, "retire")
    assert.deepEqual(proposal.targets, [pinned])
    assert.deepEqual(proposal.evidence, [evidence])
    assert.deepEqual(proposal.payload, { ids: [pinned], evidence: [evidence] })
    assert.equal(proposal.note, "looks stale", "the compactor's note reaches the proposal a human reads")

    const approved = approveMemoryProposal(fixture.db, proposal.id, NOW)
    assert.equal(approved.ok, true, JSON.stringify(approved))
    assert.equal(stateOf(fixture, pinned), "retired", "a human approval lifts the soft protection")
    assert.equal(getMemory(fixture.db, pinned)?.reason?.evidence[0], evidence)
    const decided = getMemoryProposal(fixture.db, proposal.id)
    assert.equal(decided?.status, "approved")
    assert.equal(decided?.decidedAt, NOW.toISOString())
    const humanRows = opsRows(fixture).filter((row) => row.actor === "human")
    assert.equal(humanRows.length, 1, "the approval is the only human actor")
    assert.equal(humanRows[0]?.op, "retire")
    assert.equal(Number(humanRows[0]?.accepted), 1)
    assert.equal(humanRows[0]?.run_id, "run-test", "the human op keeps the run the proposal came from")
    assert.equal(humanRows[0]?.proposal_id, proposal.id, "the op points back at its proposal")
    const again = approveMemoryProposal(fixture.db, proposal.id, NOW)
    assert.equal(again.ok, false)
    assert.match(String(again.reason), /already approved/)
  } finally {
    closeFixture(fixture)
  }
})

test("approving a retire of a decision is refused even for a human and says why", async () => {
  const fixture = newFixture("ctrl-compaction-proposals-")
  try {
    const seeded = seedTexts(fixture, ["we chose WAL because readers must not block", "the evidence memory"])
    const [decision, evidence] = seeded.ids as [string, string]
    fixture.db.prepare("UPDATE memories SET kind = 'decision' WHERE id = ?").run(decision)
    const harness = toolHarness(fixture, [decision, evidence])
    await runTool(harness, "memory_retire", { ids: [decision], evidence: [evidence] })
    harness.close()
    const proposal = listMemoryProposals(fixture.db, "pending")[0]
    assert.ok(proposal !== undefined)
    const approved = approveMemoryProposal(fixture.db, proposal.id, NOW)
    assert.equal(approved.ok, false)
    assert.match(String(approved.reason), /decisions are never retired/)
    assert.equal(stateOf(fixture, decision), "raw")
    assert.equal(getMemoryProposal(fixture.db, proposal.id)?.status, "rejected")
    assert.match(String(getMemoryProposal(fixture.db, proposal.id)?.note), /decisions are never retired/)
  } finally {
    closeFixture(fixture)
  }
})

test("an approval re-runs the tool guards: a target that was merged away is rejected, not applied", () => {
  const fixture = newFixture("ctrl-compaction-proposals-")
  try {
    const seeded = seedTexts(fixture, ["stale row that a merge absorbed", "the row that absorbed it", "the evidence row"])
    const [stale, keeper, evidence] = seeded.ids as [string, string, string]
    const proposal = insertMemoryProposal(fixture.db, {
      op: "retire",
      runId: "run-guard",
      targets: [stale],
      evidence: [evidence],
      payload: { ids: [stale], evidence: [evidence] },
      now: NOW,
    })
    setMemoryState(fixture.db, stale, "merged", { intoId: keeper })
    const approved = approveMemoryProposal(fixture.db, proposal.id, NOW)
    assert.equal(approved.ok, false)
    assert.match(String(approved.reason), /not raw or live/)
    assert.equal(stateOf(fixture, stale), "merged", "the stale proposal never rewrites the row")
    assert.equal(getMemory(fixture.db, stale)?.intoId, keeper)
    assert.equal(getMemoryProposal(fixture.db, proposal.id)?.status, "rejected")
    assert.equal(opsRows(fixture).filter((row) => row.actor === "human").length, 0)
  } finally {
    closeFixture(fixture)
  }
})

test("an approval re-runs the tool guards: evidence that no longer exists is rejected", () => {
  const fixture = newFixture("ctrl-compaction-proposals-")
  try {
    const seeded = seedTexts(fixture, ["a target that still exists"])
    const target = seeded.ids[0] as string
    const proposal = insertMemoryProposal(fixture.db, {
      op: "retire",
      targets: [target],
      evidence: ["mem-gone"],
      payload: { ids: [target], evidence: ["mem-gone"] },
      now: NOW,
    })
    const approved = approveMemoryProposal(fixture.db, proposal.id, NOW)
    assert.equal(approved.ok, false)
    assert.match(String(approved.reason), /evidence mem-gone does not exist/)
    assert.equal(stateOf(fixture, target), "raw")
    assert.equal(getMemoryProposal(fixture.db, proposal.id)?.status, "rejected")
  } finally {
    closeFixture(fixture)
  }
})

test("listMemoryProposals filters by status and a rejected proposal never executes", () => {
  const fixture = newFixture("ctrl-compaction-proposals-")
  try {
    const seeded = seedTexts(fixture, ["one memory", "another memory"])
    const [first, second] = seeded.ids as [string, string]
    const one = insertMemoryProposal(fixture.db, {
      op: "retire",
      runId: "run-p",
      targets: [first],
      evidence: [second],
      payload: { ids: [first], evidence: [second] },
      now: NOW,
    })
    const two = insertMemoryProposal(fixture.db, {
      op: "promote",
      runId: "run-p",
      targets: [],
      evidence: [first],
      payload: { target: "profile", text: "prefer small commits", evidence: [first] },
      now: NOW,
    })
    assert.deepEqual(listMemoryProposals(fixture.db).map((entry) => entry.id).sort(), [one.id, two.id].sort())
    assert.equal(listMemoryProposals(fixture.db, "pending").length, 2)
    const rejected = rejectMemoryProposal(fixture.db, one.id, "not stale", NOW)
    assert.equal(rejected?.status, "rejected")
    assert.equal(rejected?.note, "not stale")
    assert.deepEqual(listMemoryProposals(fixture.db, "pending").map((entry) => entry.id), [two.id])
    assert.equal(stateOf(fixture, first), "raw")
    assert.equal(rejectMemoryProposal(fixture.db, one.id, "again", NOW), undefined, "a decided proposal stays decided")
    const missing = approveMemoryProposal(fixture.db, "mprop-nope", NOW)
    assert.equal(missing.ok, false)
    assert.match(String(missing.reason), /no memory proposal/)
  } finally {
    closeFixture(fixture)
  }
})

test("approving a promote proposal is refused: promotion belongs to the profile writer", () => {
  const fixture = newFixture("ctrl-compaction-proposals-")
  try {
    const seeded = seedTexts(fixture, ["run npm test before a commit"])
    const id = seeded.ids[0] as string
    const proposal = insertMemoryProposal(fixture.db, {
      op: "promote",
      targets: [],
      evidence: [id],
      payload: { target: "agents_md", section: "Testing", text: "run npm test before a commit", evidence: [id] },
      now: NOW,
    })
    const approved = approveMemoryProposal(fixture.db, proposal.id, NOW)
    assert.equal(approved.ok, false)
    assert.match(String(approved.reason), /profile writer/)
    assert.equal(getMemoryProposal(fixture.db, proposal.id)?.status, "rejected")
    assert.equal(opsRows(fixture).length, 0, "a refused approval writes no op")
    assert.equal(stateOf(fixture, id), "raw")
  } finally {
    closeFixture(fixture)
  }
})

test("a proposal is filed once per run, op and target even when three rounds ask for the same retire", async () => {
  const fixture = newFixture("ctrl-compaction-proposals-")
  try {
    const seeded = seedTexts(fixture, ["a pinned row", "the evidence row"])
    const [pinned, evidence] = seeded.ids as [string, string]
    fixture.db.prepare("UPDATE memories SET pinned = 1 WHERE id = ?").run(pinned)
    const harness = toolHarness(fixture, [pinned, evidence])
    const first = await runTool(harness, "memory_retire", { ids: [pinned], evidence: [evidence] })
    const second = await runTool(harness, "memory_retire", { ids: [pinned], evidence: [evidence] })
    const third = await runTool(harness, "memory_retire", { ids: [pinned], evidence: [evidence] })
    harness.close()
    assert.equal(first.ok, false)
    assert.equal(second.ok, false)
    assert.equal(third.ok, false)
    const ids = [first.ledger, second.ledger, third.ledger].map((ledger) => ledger as unknown as { proposalId?: string })
    assert.equal(ids[0]?.proposalId, ids[1]?.proposalId, "the second round reuses the pending proposal")
    assert.equal(ids[1]?.proposalId, ids[2]?.proposalId)
    const rows = fixture.db.prepare("SELECT * FROM memory_proposals").all() as Array<Record<string, unknown>>
    assert.equal(rows.length, 1, "three identical rounds file one proposal")
  } finally {
    closeFixture(fixture)
  }
})

test("a proposal whose payload cannot be replayed is rejected with the reason spelled out", () => {
  const fixture = newFixture("ctrl-compaction-proposals-")
  try {
    const seeded = seedTexts(fixture, ["a memory that will not be touched"])
    const id = seeded.ids[0] as string
    const proposal = insertMemoryProposal(fixture.db, {
      op: "retire",
      targets: [id],
      evidence: [],
      payload: { ids: [] },
      now: NOW,
    })
    const approved = approveMemoryProposal(fixture.db, proposal.id, NOW)
    assert.equal(approved.ok, false)
    assert.match(String(approved.reason), /cannot be replayed/)
    assert.equal(getMemoryProposal(fixture.db, proposal.id)?.status, "rejected")
    assert.match(String(getMemoryProposal(fixture.db, proposal.id)?.note), /cannot be replayed/)
    assert.equal(stateOf(fixture, id), "raw")
  } finally {
    closeFixture(fixture)
  }
})
