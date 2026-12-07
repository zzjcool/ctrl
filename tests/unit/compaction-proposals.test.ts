import assert from "node:assert/strict"
import { test } from "node:test"
import {
  approveMemoryProposal,
  insertMemoryProposal,
  listMemoryProposals,
  rejectMemoryProposal,
  getMemoryProposal,
} from "../../src/memory/compaction-proposals.ts"
import { createMemoryIndex } from "../../src/memory/index.ts"
import { getMemory } from "../../src/memory/memories.ts"
import { closeFixture, newFixture, opsRows, seedTexts, stateOf, toolHarness, runTool } from "./compaction-fixture.ts"

const NOW = new Date("2026-12-07T12:00:00.000Z")

test("a protected retire lands in memory_proposals, and approving it runs the same executor as actor human", async () => {
  const fixture = newFixture("ctrl-compaction-proposals-")
  const index = createMemoryIndex({ agentHome: fixture.home, eventsFile: `${fixture.home}/events.jsonl`, warn: () => undefined })
  try {
    const seeded = seedTexts(fixture, ["a decision worth keeping" , "the evidence memory"])
    const [decision, evidence] = seeded.ids as [string, string]
    fixture.db.prepare("UPDATE memories SET kind = 'decision' WHERE id = ?").run(decision)
    const harness = toolHarness(fixture, [decision, evidence])
    const retire = await runTool(harness, "memory_retire", { ids: [decision], evidence: [evidence], note: "looks stale" })
    harness.close()
    assert.equal(retire.ok, false)
    assert.equal(stateOf(fixture, decision), "raw", "the compactor never retires a decision on its own")
    const pending = listMemoryProposals(fixture.db, "pending")
    assert.equal(pending.length, 1)
    const proposal = pending[0]
    assert.ok(proposal !== undefined)
    assert.equal(proposal.op, "retire")
    assert.deepEqual(proposal.targets, [decision])
    assert.deepEqual(proposal.evidence, [evidence])
    assert.deepEqual(proposal.payload, { ids: [decision], evidence: [evidence], note: "looks stale" })

    const approved = approveMemoryProposal(fixture.db, proposal.id, NOW)
    assert.equal(approved.ok, true, JSON.stringify(approved))
    assert.equal(stateOf(fixture, decision), "retired")
    assert.equal(getMemory(fixture.db, decision)?.reason?.evidence[0], evidence)
    const decided = getMemoryProposal(fixture.db, proposal.id)
    assert.equal(decided?.status, "approved")
    assert.equal(decided?.decidedAt, NOW.toISOString())
    const humanRows = opsRows(fixture).filter((row) => row.actor === "human")
    assert.equal(humanRows.length, 1, "the approval is the only human actor")
    assert.equal(humanRows[0]?.op, "retire")
    assert.equal(Number(humanRows[0]?.accepted), 1)
    const again = approveMemoryProposal(fixture.db, proposal.id, NOW)
    assert.equal(again.ok, false)
    assert.match(String(again.reason), /already approved/)
  } finally {
    index.close()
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

test("approving a promote proposal records the decision and writes neither the profile nor AGENTS.md", () => {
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
    assert.equal(approved.ok, true, JSON.stringify(approved))
    assert.equal(getMemoryProposal(fixture.db, proposal.id)?.status, "approved")
    const rows = opsRows(fixture)
    assert.deepEqual(rows.map((row) => [row.op, Number(row.accepted), row.actor]), [["promote", 1, "human"]])
    assert.equal(stateOf(fixture, id), "raw")
  } finally {
    closeFixture(fixture)
  }
})

test("a proposal whose payload cannot be replayed stays pending and says why", () => {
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
    assert.equal(getMemoryProposal(fixture.db, proposal.id)?.status, "pending")
    assert.equal(stateOf(fixture, id), "raw")
  } finally {
    closeFixture(fixture)
  }
})
