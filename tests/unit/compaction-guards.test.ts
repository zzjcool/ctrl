import assert from "node:assert/strict"
import { test } from "node:test"
import {
  anchorLosses,
  anchorReason,
  anchorTokens,
  evidenceProblems,
  missingMemoryIds,
  pendingBatchIds,
  pendingProposalTargets,
  protectionReason,
  visibilityIssues,
  type CompactionScope,
} from "../../src/memory/compaction-guards.ts"
import { selectMemoryBatch } from "../../src/memory/compaction.ts"
import { getMemory, setMemoryState } from "../../src/memory/memories.ts"
import { closeFixture, newFixture, seedTexts, stateOf } from "./compaction-fixture.ts"

const RETRY_TEXT = "npm run typecheck failed 3 times after the merge in src/memory/db.ts, port 8080 never answered"

function scopeOf(batch: string[], recall: string[] = [], created: string[] = []): CompactionScope {
  return { batch, recall: new Set(recall), created }
}


test("anchor tokens carry the numbers, paths and command lines a memory would lose if abstracted", () => {
  const anchors = anchorTokens(RETRY_TEXT)
  assert.deepEqual(anchors.numbers.sort(), ["3", "8080"])
  assert.deepEqual(anchors.paths, ["src/memory/db.ts"])
  assert.deepEqual(anchors.commands, ["npm"], "the command word alone is the anchor, not the words it is followed by")
  assert.deepEqual(anchors.dates, [])
})

test("a summary that keeps the numbers, paths and commands loses no anchor", () => {
  const kept = "端口 8080 没响应：npm run typecheck 在 src/memory/db.ts 改动后连挂 3 次"
  assert.deepEqual(anchorLosses([{ id: "mem-a", text: RETRY_TEXT }], kept), [])
  assert.equal(anchorReason(anchorLosses([{ id: "mem-a", text: RETRY_TEXT }], kept)), undefined)
})

test("a summary that abstracts away a number, a path or a command is refused with the anchor named", () => {
  const vague = "tests are flaky after a change"
  const losses = anchorLosses([{ id: "mem-a", text: RETRY_TEXT }], vague)
  const reason = anchorReason(losses)
  assert.ok(reason !== undefined)
  assert.match(String(reason), /number 3 \(mem-a\)/)
  assert.match(String(reason), /number 8080 \(mem-a\)/)
  assert.match(String(reason), /path src\/memory\/db\.ts \(mem-a\)/)
  assert.match(String(reason), /command npm \(mem-a\)/)
})

test("every member's anchors are checked, not only the first one", () => {
  const first = "the deploy script is scripts/deploy.sh"
  const second = "rollback is git revert 4a1b2c3"
  const merged = "the deploy script is scripts/deploy.sh"
  const losses = anchorLosses([{ id: "mem-a", text: first }, { id: "mem-b", text: second }], merged)
  assert.deepEqual(losses, ["command git (mem-b)"])
})

test("a command is not allowed to swallow the plain word that follows it", () => {
  assert.deepEqual(anchorTokens("npm test before a commit").commands, ["npm"])
  assert.deepEqual(anchorTokens("npm run typecheck").commands, ["npm"])
  assert.deepEqual(anchorLosses([{ id: "mem-a", text: "npm test before a commit" }], "npm test, before a commit"), [])
  assert.deepEqual(anchorTokens("tsc --noEmit").commands, ["tsc --noemit"], "a flag is worth keeping")
  assert.deepEqual(anchorTokens("node ./scripts/deploy.mjs").commands, ["node ./scripts/deploy.mjs"])
})

test("a ratio is not a path and an ISO date stays one anchor", () => {
  const anchors = anchorTokens("40/40 requests passed on 2026-12-07T10:00:00.000Z after 12/40 did not")
  assert.deepEqual(anchors.dates, ["2026-12-07t10:00:00.000z"])
  assert.deepEqual(anchors.numbers.sort(), ["12", "40"])
  assert.deepEqual(anchors.paths, [])
  assert.deepEqual(
    anchorLosses([{ id: "mem-a", text: "the run on 2026-12-07 failed" }], "the run yesterday failed"),
    ["date 2026-12-07 (mem-a)"],
    "a date is never split into three loose numbers",
  )
})

test("visibility accepts this batch, this round's recall hits and rows this run created", () => {
  const fixture = newFixture("ctrl-compaction-guards-")
  try {
    const seeded = seedTexts(fixture, ["a batch row", "a recalled row", "a created row", "an invisible row"])
    const [batchId, recalledId, createdId, invisibleId] = seeded.ids as [string, string, string, string]
    const scope = scopeOf([batchId], [recalledId], [createdId])
    assert.deepEqual(visibilityIssues(fixture.db, scope, [batchId, recalledId, createdId]), [])
    assert.deepEqual(visibilityIssues(fixture.db, scope, [invisibleId]), [
      { code: "visibility", text: `${invisibleId} is neither in this batch nor recalled this round` },
    ])
    assert.deepEqual(visibilityIssues(fixture.db, scope, ["mem-does-not-exist"]), [
      { code: "visibility", text: "mem-does-not-exist is neither in this batch nor recalled this round" },
    ])
    assert.deepEqual(visibilityIssues(fixture.db, scopeOf([batchId, "mem-vanished"]), ["mem-vanished"]), [
      { code: "invented", text: "mem-vanished does not exist" },
    ], "a scoped id with no row is an invented id, not a visibility problem")
  } finally {
    closeFixture(fixture)
  }
})

test("visibility refuses a rolled-up row even when it is visible, and names its state", () => {
  const fixture = newFixture("ctrl-compaction-guards-")
  try {
    const seeded = seedTexts(fixture, ["already merged away"])
    const id = seeded.ids[0] as string
    setMemoryState(fixture.db, id, "merged", { intoId: "mem-keeper" })
    assert.deepEqual(visibilityIssues(fixture.db, scopeOf([id]), [id]), [
      { code: "visibility", text: `${id} is merged, not raw or live` },
    ])
    assert.deepEqual(missingMemoryIds(fixture.db, [id, "mem-ghost"]), ["mem-ghost"])
  } finally {
    closeFixture(fixture)
  }
})

test("a batch never picks a row that already waits on a pending proposal", () => {
  const fixture = newFixture("ctrl-compaction-guards-")
  try {
    const seeded = seedTexts(fixture, ["a pinned row", "a plain raw row"])
    const [pinned, raw] = seeded.ids as [string, string]
    fixture.db
      .prepare(
        "INSERT INTO memory_proposals(id, run_id, at, op, actor, targets, evidence, payload, status) " +
          "VALUES ('mprop-x', 'run-x', '2026-12-07T00:00:00.000Z', 'retire', 'compactor', ?, '[]', '{}', 'pending')",
      )
      .run(JSON.stringify([pinned]))
    assert.deepEqual(pendingProposalTargets(fixture.db), new Set([pinned]))
    assert.deepEqual(selectMemoryBatch(fixture.db, 20), [raw])
    assert.equal(stateOf(fixture, pinned), "raw")
  } finally {
    closeFixture(fixture)
  }
})

test("the pending batch only holds ids still in raw", () => {
  const fixture = newFixture("ctrl-compaction-guards-")
  try {
    const seeded = seedTexts(fixture, ["kept row", "still raw row"])
    const [kept, raw] = seeded.ids as [string, string]
    setMemoryState(fixture.db, kept, "live")
    assert.deepEqual(pendingBatchIds(fixture.db, [...seeded.ids, "mem-gone"]), [raw])
    assert.equal(stateOf(fixture, kept), "live")
  } finally {
    closeFixture(fixture)
  }
})

test("protection covers pinned, high importance, decisions and keepers of a merge", () => {
  const fixture = newFixture("ctrl-compaction-guards-")
  try {
    const seeded = seedTexts(fixture, ["a pinned fact", "an important fact", "a decision", "a keeper", "a plain fact"])
    const [pinned, important, decision, keeper, plain] = seeded.ids as [string, string, string, string, string]
    fixture.db.prepare("UPDATE memories SET pinned = 1 WHERE id = ?").run(pinned)
    fixture.db.prepare("UPDATE memories SET importance = 0.95 WHERE id = ?").run(important)
    fixture.db.prepare("UPDATE memories SET kind = 'decision' WHERE id = ?").run(decision)
    setMemoryState(fixture.db, pinned, "merged", { intoId: keeper })
    const reasonOf = (id: string): string | undefined => {
      const row = getMemory(fixture.db, id)
      assert.ok(row !== undefined)
      return protectionReason(fixture.db, row)
    }
    assert.equal(reasonOf(pinned), "pinned")
    assert.match(String(reasonOf(important)), /importance 0\.95/)
    assert.equal(reasonOf(decision), "kind decision")
    assert.equal(reasonOf(keeper), `keeper of ${pinned}`)
    assert.equal(reasonOf(plain), undefined)
  } finally {
    closeFixture(fixture)
  }
})

test("evidence must be present, must exist and for a supersede must point at the olds", () => {
  const fixture = newFixture("ctrl-compaction-guards-")
  try {
    const seeded = seedTexts(fixture, ["old fact one", "old fact two", "an unrelated memory"])
    const [first, second, unrelated] = seeded.ids as [string, string, string]
    assert.deepEqual(evidenceProblems(fixture.db, [], [first]), ["evidence is required"])
    assert.deepEqual(evidenceProblems(fixture.db, [first], [first]), [])
    assert.deepEqual(evidenceProblems(fixture.db, [unrelated], [first]), [
      `evidence ${unrelated} is not one of the targets (${first})`,
    ])
    assert.deepEqual(evidenceProblems(fixture.db, ["mem-ghost"], undefined), ["evidence mem-ghost does not exist"])
    assert.deepEqual(evidenceProblems(fixture.db, [first, second], undefined), [])
  } finally {
    closeFixture(fixture)
  }
})
