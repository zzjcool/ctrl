import assert from "node:assert/strict"
import { test } from "node:test"
import type { MemorySnapshot } from "../../src/memory/compaction-ops.ts"
import type { ProfileOpSnapshot } from "../../src/memory/profile-promote.ts"
import {
  auditFailedReason,
  changedAgainReason,
  emptyRollbackSummary,
  humanHeldOps,
  humanKeptReason,
  isMemorySnapshot,
  mergedConflictReason,
  memorySnapshotsOf,
  noMatchReason,
  nothingReplayedReason,
  opTrimmedAway,
  parseErrorReason,
  planProfileUndo,
  planSnapshotRestore,
  profileMovedReason,
  profileSnapshotOf,
  profileWriteFailureReason,
  profileWritesFailedReason,
  promoteNeedsHomeReason,
  renderRollback,
  replayGuardReason,
  rollbackNeedsRef,
  rollbackOrder,
  snapshotMovedReason,
  snapshotRestoreReason,
  touchedMemoryIds,
  type CompactionOpRow,
  type RollbackSummary,
} from "../../src/memory/domain-rollback.ts"

function snapshot(id: string, over: Partial<MemorySnapshot> = {}): MemorySnapshot {
  return {
    snapshot: "memory",
    id,
    kind: "fact",
    state: "live",
    into_id: null,
    text: `${id} text`,
    tags: [],
    importance: 0.5,
    pinned: false,
    access_count: 0,
    last_recalled_at: null,
    source_from: null,
    source_to: null,
    ...over,
  }
}

function profileSnapshot(text: string, over: Partial<ProfileOpSnapshot> = {}): ProfileOpSnapshot {
  return {
    snapshot: "profile",
    path: "/home/profile.md",
    bytes: text.length,
    section: null,
    mode: null,
    text,
    ...over,
  }
}

function op(id: string, over: Partial<CompactionOpRow> = {}): CompactionOpRow {
  return {
    id,
    at: "2026-01-01T00:00:00.000Z",
    op: "keep",
    actor: "agent",
    targets: [],
    before: [],
    after: [],
    ...over,
  }
}

function summary(over: Partial<RollbackSummary> = {}): RollbackSummary {
  return { ...emptyRollbackSummary(), ...over }
}

test("a rollback replays the ops newest first, the reverse of the order they were accepted", () => {
  const accepted = [op("mop-1"), op("mop-2"), op("mop-3")]
  assert.deepEqual(
    rollbackOrder(accepted).map((entry) => entry.id),
    ["mop-3", "mop-2", "mop-1"],
  )
  assert.deepEqual(
    accepted.map((entry) => entry.id),
    ["mop-1", "mop-2", "mop-3"],
    "the input list is not mutated",
  )
  assert.deepEqual(rollbackOrder([]), [])
})

test("a rollback needs a runId or an opId", () => {
  assert.equal(rollbackNeedsRef({}), true)
  assert.equal(rollbackNeedsRef({ runId: "run-1" }), false)
  assert.equal(rollbackNeedsRef({ opId: "mop-1" }), false)
})

test("only a memory a human deleted by hand is held back from an agent's rollback", () => {
  const matched = [
    op("mop-a"),
    op("mop-del", { actor: "human", op: "delete" }),
    op("mop-retire", { actor: "human", op: "retire" }),
  ]
  assert.deepEqual(
    humanHeldOps(matched, { actor: "agent", humanActor: "human" }).map((entry) => entry.id),
    ["mop-del"],
  )
  assert.deepEqual(humanHeldOps(matched, { actor: "human", humanActor: "human" }), [])
  assert.equal(humanKeptReason(["mop-del"]), "op(s) mop-del deleted a memory by hand: only a human rolls one of those back")
})

test("the touched ids come from the before snapshots and skip the promote ops", () => {
  const ops = [
    op("mop-1", { before: [snapshot("mem-a", { text: "a" }), snapshot("mem-b")] }),
    op("mop-2", { before: [snapshot("mem-b"), snapshot("mem-a")] }),
    op("mop-3", { op: "promote", before: [snapshot("mem-c"), profileSnapshot("body")] }),
  ]
  assert.deepEqual(touchedMemoryIds(ops, "promote"), ["mem-a", "mem-b"])
  assert.equal(isMemorySnapshot(profileSnapshot("x")), false)
  assert.equal(isMemorySnapshot(snapshot("mem-a")), true)
  assert.equal(isMemorySnapshot(null), false)
  assert.deepEqual(
    memorySnapshotsOf(ops, "before").map((entry) => entry.id),
    ["mem-a", "mem-b", "mem-b", "mem-a", "mem-c"],
  )
  assert.equal(profileSnapshotOf(ops[2] as CompactionOpRow, "before")?.text, "body")
  assert.equal(profileSnapshotOf(ops[0] as CompactionOpRow, "before"), undefined)
})

test("an empty summary is a replay that touched nothing", () => {
  assert.deepEqual(summary(), {
    ok: false,
    replayed: 0,
    restored: [],
    deleted: [],
    edgesRemoved: 0,
    conflicts: [],
    missing: [],
    kept: [],
    profiles: [],
    profilesRemoved: [],
    agentsMd: [],
    agentsMdRemoved: [],
  })
  assert.equal(emptyRollbackSummary("why not").reason, "why not")
})

test("a replay that changed nothing says why", () => {
  assert.equal(
    nothingReplayedReason(0),
    "nothing to replay: every op of that run or opId was already rolled back or has moved on",
  )
  assert.equal(nothingReplayedReason(2), "nothing was replayed: 2 op(s) conflicted, see the conflict lines")
})

test("an op id older than the oldest kept row counts as trimmed away", () => {
  assert.equal(opTrimmedAway({ stamp: 10, oldest: 20 }), true)
  assert.equal(opTrimmedAway({ stamp: 20, oldest: 20 }), false)
  assert.equal(opTrimmedAway({ stamp: 30, oldest: 20 }), false)
  assert.equal(opTrimmedAway({ oldest: 20 }), false)
  assert.equal(opTrimmedAway({ stamp: 10 }), false)
})

test("the no-match reasons name the trimming that swallowed the op", () => {
  assert.equal(noMatchReason({ trimmed: 0, limit: 500 }), "no accepted op matches that runId or opId")
  assert.equal(
    noMatchReason({ trimmed: 3, limit: 500, opId: "mop-old", opIdTrimmedAway: false }),
    "no accepted op matches that runId or opId",
  )
  assert.equal(
    noMatchReason({ trimmed: 3, limit: 500, opId: "mop-old", opIdTrimmedAway: true }),
    "op mop-old is older than the 500 rows memory_ops keeps: 3 older op(s) were trimmed away, so it can no longer be replayed",
  )
  assert.equal(
    noMatchReason({ trimmed: 3, limit: 500, runId: "run-1" }),
    "no accepted op of run run-1 is left: memory_ops keeps the newest 500 rows and 3 older op(s) were trimmed away, " +
      "so a run that old can no longer be replayed",
  )
})

test("a promote is undone only while profile.md still holds the version it wrote", () => {
  const wrote = profileSnapshot("after body")
  const before = profileSnapshot("before body")
  assert.deepEqual(planProfileUndo({ opId: "mop-1" }), { kind: "skip" })
  assert.deepEqual(planProfileUndo({ opId: "mop-1", wrote, currentText: "after body" }), {
    kind: "skip",
    reason: promoteNeedsHomeReason("mop-1"),
  })
  assert.deepEqual(planProfileUndo({ opId: "mop-1", wrote, home: "/home", currentText: "edited" }), {
    kind: "skip",
    reason: profileMovedReason("mop-1", wrote.bytes),
  })
  assert.deepEqual(planProfileUndo({ opId: "mop-1", wrote, home: "/home" }), {
    kind: "skip",
    reason: profileMovedReason("mop-1", wrote.bytes),
  })
  assert.deepEqual(planProfileUndo({ opId: "mop-1", wrote, home: "/home", currentText: " after body\n" }), {
    kind: "remove",
  })
  assert.deepEqual(planProfileUndo({ opId: "mop-1", wrote, before, home: "/home", currentText: "after body" }), {
    kind: "restore",
    before,
  })
  const created = profileSnapshot("after body", { created: true })
  assert.deepEqual(planProfileUndo({ opId: "mop-1", wrote, before: created, home: "/home", currentText: "after body" }), {
    kind: "remove",
  })
})

test("a memory restored to an active state merges into the row that already holds its hash", () => {
  const target = snapshot("mem-a", { state: "live", into_id: null })
  assert.deepEqual(
    planSnapshotRestore({ snapshot: target, currentState: "retired", currentIntoId: null, activeHashHolder: "mem-b" }),
    { kind: "restore", state: "merged", intoId: "mem-b", mergedInto: "mem-b" },
  )
  assert.deepEqual(planSnapshotRestore({ snapshot: target, currentState: "retired", currentIntoId: null }), {
    kind: "restore",
    state: "live",
    intoId: null,
  })
  const retired = snapshot("mem-a", { state: "retired", into_id: "mem-b" })
  assert.deepEqual(
    planSnapshotRestore({ snapshot: retired, currentState: "merged", currentIntoId: "mem-b", activeHashHolder: "mem-c" }),
    { kind: "restore", state: "retired", intoId: "mem-b" },
    "a retired snapshot never needs the hash holder",
  )
})

test("a memory that moved on since the op is not overwritten", () => {
  const target = snapshot("mem-a", { state: "live", into_id: null })
  assert.deepEqual(
    planSnapshotRestore({
      snapshot: target,
      expectedAfter: { state: "merged", into_id: "mem-b" },
      currentState: "retired",
      currentIntoId: null,
    }),
    { kind: "conflict", reason: "mem-a is retired now but this op left it merged: not overwriting it" },
  )
  assert.equal(
    snapshotMovedReason("mem-a", "retired", "merged"),
    "mem-a is retired now but this op left it merged: not overwriting it",
  )
})

test("the restore reason records why the row was written back", () => {
  const target = snapshot("mem-a", { state: "live", into_id: null })
  assert.deepEqual(snapshotRestoreReason(target, "live", null), {
    op: "rollback",
    evidence: ["mem-a"],
    note: "restored from a memory_ops before snapshot",
  })
  assert.deepEqual(snapshotRestoreReason(target, "merged", "mem-b"), {
    op: "rollback",
    evidence: ["mem-b"],
    note: "hash held by mem-b",
  })
})

test("the conflict and failure wording names the op and what it left behind", () => {
  assert.equal(
    mergedConflictReason("mem-a", "mem-b"),
    "mem-a was restored as merged into mem-b: that row already holds the same hash",
  )
  assert.equal(changedAgainReason("mem-a"), "mem-a changed again before it could be restored")
  assert.equal(parseErrorReason("the before column is not valid JSON"), "the before column is not valid JSON, so it cannot be replayed")
  assert.match(profileWriteFailureReason("mop-1", "EACCES"), /promote op mop-1: EACCES/u)
  assert.match(profileWriteFailureReason("mop-1", "EACCES"), /the op stays replayable/u)
  assert.match(auditFailedReason(), /could not be written to memory_ops/u)
  assert.match(profileWritesFailedReason(2), /^2 profile write\(s\) failed/u)
})

test("an op that was already rolled back is refused rather than replayed twice", () => {
  const marks = [
    { at: "2026-01-01T00:00:00.000Z", runId: "run-2", targets: ["mop-7"] },
    { at: "", targets: [] },
  ]
  assert.equal(
    replayGuardReason({ runId: "run-2" }, marks),
    "run run-2 was already rolled back at 2026-01-01T00:00:00.000Z; replaying it twice would undo the later work",
  )
  assert.equal(
    replayGuardReason({ opId: "mop-7" }, marks),
    "op mop-7 was already rolled back at 2026-01-01T00:00:00.000Z; replaying it twice would undo the later work",
  )
  assert.equal(replayGuardReason({ opId: "mop-8" }, marks), undefined)
  assert.equal(
    replayGuardReason({ runId: "run-9" }, [{ at: "unknown", runId: "run-9", targets: [] }]),
    "run run-9 was already rolled back at unknown; replaying it twice would undo the later work",
  )
  assert.equal(
    replayGuardReason({ runId: "run-9" }, [{ at: "", runId: "run-9", targets: [] }]),
    "run run-9 was already rolled back at an unrecorded time; replaying it twice would undo the later work",
  )
})

test("a rollback that replayed nothing prints the guard and the conflicts", () => {
  const none = summary({
    conflicts: [{ id: "mem-a", activeId: "", reason: "mem-a is retired now but this op left it merged" }],
    missing: ["mem-b"],
    kept: ["mop-h"],
  })
  assert.deepEqual(renderRollback(none, "run run-1 was already rolled back at t").split("\n"), [
    "run run-1 was already rolled back at t",
    "conflict: mem-a is retired now but this op left it merged",
    "missing: mem-b is gone, so there was nothing to restore",
    "kept: mop-h deleted a memory by hand, so it stays as it is",
  ])
  assert.equal(renderRollback(summary()), "the rollback replayed nothing")
  assert.equal(renderRollback(summary({ reason: "nothing to replay" })), "nothing to replay")
})

test("a rollback that replayed ops prints the tallies and the lists", () => {
  const lines = renderRollback(
    summary({
      replayed: 2,
      restored: ["mem-a"],
      deleted: ["mem-b"],
      edgesRemoved: 3,
      agentsMd: ["mop-a"],
      agentsMdRemoved: ["mop-b"],
      profiles: ["mop-p"],
      profilesRemoved: ["mop-q"],
      reason: "note this",
    }),
  ).split("\n")
  assert.deepEqual(lines, [
    "rolled back 2 op(s): restored 1, deleted 1, edges removed 3, AGENTS.md rewrites 2, profile rewritten 2",
    "deleted: mem-b",
    "restored: mem-a",
    "AGENTS.md restored: mop-a",
    "AGENTS.md removed (those promotions created it): mop-b",
    "profile.md restored: mop-p",
    "profile.md removed (those promotions created it): mop-q",
    "note: note this",
  ])
  assert.deepEqual(renderRollback(summary({ replayed: 1, restored: ["mem-a"] })).split("\n"), [
    "rolled back 1 op(s): restored 1, deleted 0, edges removed 0, AGENTS.md rewrites 0, profile rewritten 0",
    "restored: mem-a",
  ])
})
