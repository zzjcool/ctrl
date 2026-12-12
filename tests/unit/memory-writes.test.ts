import assert from "node:assert/strict"
import { test } from "node:test"
import { rollbackCompactionOps } from "../../src/memory/compaction-rollback.ts"
import { listRecentMemoryWrites } from "../../src/memory/memory-op-history.ts"
import { deleteMemory } from "../../src/memory/memories.ts"
import { purgeMemory } from "../../src/memory/memory-tombstone.ts"
import { closeFixture, newFixture, opsRows, runTool, seedMemories, toolHarness } from "./compaction-fixture.ts"

const EVIDENCE = "always run npm test before a commit"

test("a promote shows up as a write with its file and its diff, and is rollbackable", async () => {
  const fixture = newFixture("ctrl-memory-writes-")
  const seeded = seedMemories(fixture, [{ text: EVIDENCE, kind: "lesson", importance: 0.8 }])
  const harness = toolHarness(fixture, seeded.ids)
  try {
    const promoted = await runTool(harness, "memory_promote", {
      target: "agents_md",
      section: "Testing",
      text: EVIDENCE,
      evidence: seeded.ids,
    })
    assert.equal(promoted.ok, true, promoted.output)
    const writes = listRecentMemoryWrites(fixture.db, 10)
    const row = writes.find((entry) => entry.op === "promote")
    assert.ok(row !== undefined)
    assert.equal(row?.file, `${fixture.home}/AGENTS.md`)
    assert.deepEqual(row?.diff, { added: ["## Testing", EVIDENCE], removed: [] })
    assert.equal(row?.rollbackable, true)
    assert.equal(row?.rolledBackAt, null)
    assert.deepEqual(row?.states, [], "a file write moves no memory state")
  } finally {
    harness.close()
    closeFixture(fixture)
  }
})

test("a retire shows the state it moved, and the rollback that undid it is a write of its own", async () => {
  const fixture = newFixture("ctrl-memory-writes-retire-")
  const seeded = seedMemories(fixture, [{ text: EVIDENCE, kind: "lesson", importance: 0.4 }, { text: "keep this evidence", kind: "fact" }])
  const harness = toolHarness(fixture, seeded.ids)
  try {
    const retired = await runTool(harness, "memory_retire", { ids: [seeded.ids[0]], evidence: [seeded.ids[1]] })
    assert.equal(retired.ok, true, retired.output)
    const opId = String(opsRows(fixture).find((row) => row.op === "retire")?.id)
    const afterRetire = listRecentMemoryWrites(fixture.db, 10)
    const retireRow = afterRetire.find((entry) => entry.id === opId)
    assert.deepEqual(retireRow?.states, [{ id: seeded.ids[0], from: "raw", to: "retired" }])
    assert.equal(retireRow?.rollbackable, true)

    const rolled = rollbackCompactionOps(fixture.db, { opId, agentHome: fixture.home })
    assert.equal(rolled.ok, true, JSON.stringify(rolled))
    const afterRollback = listRecentMemoryWrites(fixture.db, 10)
    const undone = afterRollback.find((entry) => entry.id === opId)
    assert.equal(undone?.rollbackable, false, "a rolled back op cannot be replayed from the panel")
    assert.notEqual(undone?.rolledBackAt, null)
    assert.equal(afterRollback[0]?.isRollback, true)
  } finally {
    harness.close()
    closeFixture(fixture)
  }
})

test("a hand delete is a write in the list and keeps its tombstone text", () => {
  const fixture = newFixture("ctrl-memory-writes-delete-")
  const seeded = seedMemories(fixture, [{ text: "a memory deleted by hand", kind: "fact", importance: 0.3 }])
  try {
    deleteMemory(fixture.db, seeded.ids[0] as string)
    const writes = listRecentMemoryWrites(fixture.db, 5)
    const row = writes.find((entry) => entry.op === "delete")
    assert.equal(row?.rollbackable, true, "a tombstone can be brought back")
    assert.equal(row?.actor, "human")
    assert.equal(row?.file, null)
    assert.deepEqual(row?.states, [{ id: seeded.ids[0], from: "raw", to: "deleted" }])
    assert.deepEqual(row?.targets, [seeded.ids[0]])
  } finally {
    closeFixture(fixture)
  }
})

test("a purge is listed but never offers an undo it cannot perform", () => {
  const fixture = newFixture("ctrl-memory-writes-purge-")
  const seeded = seedMemories(fixture, [{ text: "a tombstone purged for good", kind: "fact", importance: 0.3 }])
  try {
    deleteMemory(fixture.db, seeded.ids[0] as string)
    assert.equal(purgeMemory(fixture.db, seeded.ids[0] as string).ok, true)
    const writes = listRecentMemoryWrites(fixture.db, 5)
    const purge = writes.find((entry) => entry.op === "purge")
    assert.equal(purge?.rollbackable, false, "the row is gone, so the panel must not offer an undo")
    assert.equal(writes.find((entry) => entry.op === "delete")?.rollbackable, false, "the op behind it is settled")
  } finally {
    closeFixture(fixture)
  }
})

test("the write list is newest first and respects its limit", () => {
  const fixture = newFixture("ctrl-memory-writes-limit-")
  const seeded = seedMemories(fixture, [
    { text: "first", kind: "fact", importance: 0.2 },
    { text: "second", kind: "fact", importance: 0.2 },
    { text: "third", kind: "fact", importance: 0.2 },
  ])
  try {
    for (const id of seeded.ids) deleteMemory(fixture.db, id)
    const writes = listRecentMemoryWrites(fixture.db, 2)
    assert.equal(writes.length, 2)
    const all = listRecentMemoryWrites(fixture.db, 10).map((entry) => entry.targets[0])
    assert.deepEqual(all, [...seeded.ids].reverse(), "the newest write comes first")
  } finally {
    closeFixture(fixture)
  }
})
