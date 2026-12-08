import assert from "node:assert/strict"
import { test } from "node:test"
import {
  HUMAN_ACTOR,
  approveMemoryProposal,
  getMemoryProposal,
  insertMemoryProposal,
} from "../../src/memory/compaction-proposals.ts"
import { rollbackCompactionOps } from "../../src/memory/compaction-rollback.ts"
import { addMemory } from "../../src/memory/memories.ts"
import { createMemoryRollbackTool } from "../../src/memory/rollback-tool.ts"
import { closeFixture, newFixture, opsRows, runTool, stateOf, textOf, toolHarness } from "./compaction-fixture.ts"

const DEPLOY = "deploy runs npm run deploy from /srv/app on port 8080"
const CACHE = "the cache TTL is 300 seconds in src/cache/ttl.ts"
const SWEEP = "the nightly sweep starts at 03:00 and writes /var/log/sweep.log"

function tool(fixture: ReturnType<typeof newFixture>) {
  return createMemoryRollbackTool({ db: fixture.db })
}

async function call(fixture: ReturnType<typeof newFixture>, args: Record<string, unknown>) {
  const result = await tool(fixture).execute(args, { cwd: "/w", allowBash: false, timeoutMs: 10_000, maxOutputChars: 8_000 })
  return result
}

async function mergedFixture(): Promise<ReturnType<typeof newFixture>> {
  const fixture = newFixture("ctrl-memory-rollback-")
  const seeded = seedRows(fixture, [DEPLOY, CACHE, SWEEP])
  const harness = toolHarness(fixture, seeded)
  const merge = await runTool(harness, "memory_merge", { ids: seeded.slice(0, 2), text: `${DEPLOY}; ${CACHE}` })
  assert.equal(merge.ok, true)
  assert.equal(merge.ledger.applied.length, 1)
  harness.close()
  return fixture
}

function seedRows(fixture: ReturnType<typeof newFixture>, texts: string[]): string[] {
  return texts.map((text) => addMemory(fixture.db, { text }).memory.id)
}

test("the tool names its two refs and refuses anything else", async () => {
  const fixture = newFixture("ctrl-memory-rollback-")
  try {
    const neither = await call(fixture, {})
    assert.equal(neither.ok, false)
    assert.equal(neither.output, "memory_rollback takes exactly one of runId or opId")
    const both = await call(fixture, { runId: "run-1", opId: "mop-1" })
    assert.equal(both.ok, false)
    assert.equal(both.output, "memory_rollback takes exactly one of runId or opId")
    const unavailable = await createMemoryRollbackTool({}).execute({ runId: "run-1" }, { cwd: "/w", allowBash: false, timeoutMs: 1_000, maxOutputChars: 1_000 })
    assert.equal(unavailable.ok, false)
    const unknown = await call(fixture, { runId: "run-does-not-exist" })
    assert.equal(unknown.ok, false)
    assert.match(unknown.output, /no accepted op matches that runId or opId/u)
  } finally {
    closeFixture(fixture)
  }
})

test("rolling back a whole run restores its members, drops the row it created and records the rollback", async () => {
  const fixture = await mergedFixture()
  try {
    const [op] = opsRows(fixture)
    assert.equal(op?.op, "merge")
    const createdId = String(op?.created_id)
    assert.equal(stateOf(fixture, createdId), "live", "a compaction-created row lands live")
    const result = await call(fixture, { runId: "run-test" })
    assert.equal(result.ok, true, result.output)
    assert.match(result.output, /rolled back 1 op\(s\): restored 2, deleted 1/u)
    assert.match(result.output, new RegExp(`deleted: ${createdId}`, "u"))
    assert.equal(stateOf(fixture, createdId), "missing", "the created row is gone")
    const rows = opsRows(fixture)
    const rollback = rows.at(-1)
    assert.equal(rollback?.op, "rollback")
    assert.equal(rollback?.actor, "agent")
    assert.deepEqual(JSON.parse(String(rollback?.targets)), [String(op?.id)])
    assert.equal(rows.length, 2, "the rollback itself is an audited op")
  } finally {
    closeFixture(fixture)
  }
})

test("rolling back one op by its id leaves the rest of the run alone", async () => {
  const fixture = newFixture("ctrl-memory-rollback-")
  try {
    const seeded = seedRows(fixture, [DEPLOY, CACHE, SWEEP])
    const harness = toolHarness(fixture, seeded)
    try {
      const merge = await runTool(harness, "memory_merge", { ids: seeded.slice(0, 2), text: `${DEPLOY}; ${CACHE}` })
      const supersede = await runTool(harness, "memory_supersede", {
        olds: [seeded[2] as string],
        kind: "fact",
        text: "the nightly sweep starts at 04:00 and writes /var/log/sweep.log",
        evidence: [seeded[2] as string],
      })
      assert.equal(merge.ok, true)
      assert.equal(supersede.ok, true)
    } finally {
      harness.close()
    }
    const ops = opsRows(fixture)
    assert.equal(ops.length, 2)
    const mergeOp = ops.find((row) => row.op === "merge")
    const result = await call(fixture, { opId: String(mergeOp?.id) })
    assert.equal(result.ok, true, result.output)
    assert.equal(stateOf(fixture, seeded[0] as string), "raw")
    assert.equal(stateOf(fixture, seeded[1] as string), "raw")
    assert.equal(stateOf(fixture, seeded[2] as string), "superseded", "the op nobody asked about stays applied")

    const again = await call(fixture, { opId: String(mergeOp?.id) })
    assert.equal(again.ok, false)
    assert.match(again.output, /was already rolled back at/u, "a repeat rollback says so instead of replaying twice")
  } finally {
    closeFixture(fixture)
  }
})

test("a restore that would collide with an active row of the same text lands as merged, and says so", async () => {
  const fixture = await mergedFixture()
  try {
    const [op] = opsRows(fixture)
    const createdId = String(op?.created_id)
    const afterMerge = textOf(fixture, createdId)
    assert.notEqual(afterMerge, "")
    const twin = addMemory(fixture.db, { text: DEPLOY }).memory
    assert.notEqual(twin.id, createdId)
    const result = await call(fixture, { runId: "run-test" })
    assert.equal(result.ok, true, result.output)
    assert.match(result.output, /conflict:/u, result.output)
    assert.match(result.output, new RegExp(`was restored as merged into ${twin.id}`, "u"), result.output)
    assert.match(result.output, /that row already holds the same hash/u)
    assert.equal(stateOf(fixture, twin.id), "raw", "the row that already held the text keeps its state")
  } finally {
    closeFixture(fixture)
  }
})

test("rolling the same run back twice says so instead of undoing the later work", async () => {
  const fixture = await mergedFixture()
  try {
    const first = await call(fixture, { runId: "run-test" })
    assert.equal(first.ok, true, first.output)
    const second = await call(fixture, { runId: "run-test" })
    assert.equal(second.ok, false)
    assert.match(second.output, /run run-test was already rolled back at/u)
  } finally {
    closeFixture(fixture)
  }
})

test("an op a human approved is a human decision, and the agent tool says so instead of undoing it", async () => {
  const fixture = newFixture("ctrl-memory-rollback-")
  try {
    const seeded = seedRows(fixture, [DEPLOY, CACHE])
    const [target, evidence] = seeded as [string, string]
    const proposal = insertMemoryProposal(fixture.db, {
      op: "retire",
      runId: "run-human",
      targets: [target],
      evidence: [evidence],
      payload: { ids: [target], evidence: [evidence] },
      now: new Date(),
    })
    const approved = approveMemoryProposal(fixture.db, proposal.id)
    assert.equal(approved.ok, true, JSON.stringify(approved))
    assert.equal(stateOf(fixture, target), "retired")
    const approvedOp = opsRows(fixture).find((row) => row.op === "retire")
    assert.equal(approvedOp?.actor, "human")

    const refusedByAgent = await call(fixture, { runId: "run-human" })
    assert.equal(refusedByAgent.ok, false)
    assert.match(refusedByAgent.output, /approved by a human, so an agent cannot undo them/u)
    assert.match(refusedByAgent.output, new RegExp(`kept: ${String(approvedOp?.id)} was approved by a human`, "u"))
    assert.equal(stateOf(fixture, target), "retired", "a model cannot overrule an approval")
    assert.equal(getMemoryProposal(fixture.db, proposal.id)?.status, "approved")

    const byHuman = rollbackCompactionOps(fixture.db, { runId: "run-human", actor: HUMAN_ACTOR, agentHome: fixture.home })
    assert.equal(byHuman.ok, true, JSON.stringify(byHuman))
    assert.equal(byHuman.replayed, 1)
    assert.equal(stateOf(fixture, target), "raw")
    assert.equal(getMemoryProposal(fixture.db, proposal.id)?.status, "pending")
    assert.equal(opsRows(fixture).at(-1)?.actor, "human", "the audit row names the human who rolled it back")
  } finally {
    closeFixture(fixture)
  }
})

test("a rollback the agent tool performs is audited as the agent", async () => {
  const fixture = await mergedFixture()
  try {
    const result = await call(fixture, { runId: "run-test" })
    assert.equal(result.ok, true, result.output)
    const rollback = opsRows(fixture).at(-1)
    assert.equal(rollback?.op, "rollback")
    assert.equal(rollback?.actor, "agent")
  } finally {
    closeFixture(fixture)
  }
})
