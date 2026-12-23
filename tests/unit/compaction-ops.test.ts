import assert from "node:assert/strict"
import { test } from "node:test"
import { applyCompactionOp } from "../../src/memory/compaction-exec.ts"
import type { MemorySnapshot } from "../../src/memory/compaction-ops.ts"
import { opTargets, parseCompactionOp } from "../../src/memory/compaction-request.ts"
import { addMemoryEdge, edgesFor } from "../../src/memory/edges.ts"
import { MAX_MEMORY_TEXT, MAX_MEMORY_TEXT_HARD } from "../../src/memory/domain.ts"
import { addMemory } from "../../src/memory/memories.ts"
import { getMemory } from "../../src/memory/memories.ts"
import { closeFixture, ftsHits, newFixture, opsRows, seedTexts, stateOf, textOf } from "./compaction-fixture.ts"

const NOW = new Date("2026-12-07T10:00:00.000Z")

function context(runId: string = "run-1"): { actor: string; runId: string; now: Date } {
  return { actor: "compactor", runId, now: NOW }
}

function snapshotsOf(row: Record<string, unknown> | undefined, which: "before" | "after"): MemorySnapshot[] {
  const raw = row?.[which]
  return typeof raw === "string" ? (JSON.parse(raw) as MemorySnapshot[]) : []
}

test("keep moves raw to live and audits one memory_ops row with before and after snapshots", () => {
  const fixture = newFixture("ctrl-compaction-ops-")
  try {
    const seeded = seedTexts(fixture, ["the deploy runs from scripts/deploy.sh"])
    const id = seeded.ids[0] as string
    const outcome = applyCompactionOp(fixture.db, { op: "keep", ids: [id] }, context())
    assert.equal(outcome.ok, true)
    assert.equal(stateOf(fixture, id), "live")
    const rows = opsRows(fixture)
    assert.equal(rows.length, 1)
    const row = rows[0] as Record<string, unknown>
    assert.equal(row.op, "keep")
    assert.equal(row.actor, "compactor")
    assert.equal(row.run_id, "run-1")
    assert.equal(Number(row.accepted), 1)
    assert.deepEqual(JSON.parse(String(row.targets)), [id])
    const before = snapshotsOf(row, "before")
    const after = snapshotsOf(row, "after")
    assert.deepEqual(Object.keys(before[0] as object).sort(), [
      "access_count",
      "id",
      "importance",
      "into_id",
      "kind",
      "last_recalled_at",
      "pinned",
      "snapshot",
      "source_from",
      "source_to",
      "state",
      "tags",
      "text",
    ])
    assert.equal(before[0]?.state, "raw")
    assert.equal(after[0]?.state, "live")
    assert.equal(after[0]?.text, "the deploy runs from scripts/deploy.sh")
    assert.equal(after[0]?.into_id, null)
    assert.equal(ftsHits(fixture, "deploy"), 1, "a kept row stays searchable")
  } finally {
    closeFixture(fixture)
  }
})

test("merge folds every member into one live row and marks the members merged into it", () => {
  const fixture = newFixture("ctrl-compaction-ops-")
  try {
    const seeded = seedTexts(fixture, ["deploy uses scripts/deploy.sh from /srv/app", "deploy script lives at scripts/deploy.sh"])
    const [first, second] = seeded.ids as [string, string]
    const text = "deploy runs scripts/deploy.sh from /srv/app"
    const outcome = applyCompactionOp(fixture.db, { op: "merge", ids: [first, second], text, tags: ["deploy"], importance: 0.7 }, context())
    assert.equal(outcome.ok, true)
    if (!outcome.ok) return
    const createdId = String(outcome.createdId)
    assert.equal(stateOf(fixture, first), "merged")
    assert.equal(stateOf(fixture, second), "merged")
    assert.equal(getMemory(fixture.db, first)?.intoId, createdId)
    assert.equal(stateOf(fixture, createdId), "live")
    assert.equal(textOf(fixture, createdId), text)
    assert.equal(getMemory(fixture.db, createdId)?.importance, 0.7)
    const row = opsRows(fixture)[0] as Record<string, unknown>
    assert.equal(row.op, "merge")
    assert.equal(row.created_id, createdId)
    assert.equal(snapshotsOf(row, "after").length, 3)
    assert.equal(ftsHits(fixture, "deploy"), 1, "only the surviving row is indexed")
  } finally {
    closeFixture(fixture)
  }
})

test("merge works when the merged text equals a member's own text, because members vacate the hash first", () => {
  const fixture = newFixture("ctrl-compaction-ops-")
  try {
    const text = "npm test runs the whole unit suite"
    const seeded = seedTexts(fixture, [text, "unit tests run through npm test"])
    const [first, second] = seeded.ids as [string, string]
    const outcome = applyCompactionOp(fixture.db, { op: "merge", ids: [first, second], text }, context())
    assert.equal(outcome.ok, true, `the unique index must not reject the merge: ${JSON.stringify(outcome)}`)
    assert.equal(stateOf(fixture, first), "merged")
    assert.equal(stateOf(fixture, second), "merged")
  } finally {
    closeFixture(fixture)
  }
})

test("a merge whose text collides with an unrelated live row is refused and leaves every member untouched", () => {
  const fixture = newFixture("ctrl-compaction-ops-")
  try {
    const seeded = seedTexts(fixture, ["alpha memory", "beta memory", "gamma memory"])
    const [first, second, third] = seeded.ids as [string, string, string]
    const outcome = applyCompactionOp(fixture.db, { op: "merge", ids: [first, second], text: textOf(fixture, third) }, context())
    assert.equal(outcome.ok, false)
    if (outcome.ok) return
    assert.match(outcome.reason, /memories_active_hash|normalized_hash|UNIQUE/i)
    assert.equal(stateOf(fixture, first), "raw")
    assert.equal(stateOf(fixture, second), "raw")
    const row = opsRows(fixture)[0] as Record<string, unknown>
    assert.equal(Number(row.accepted), 0)
    assert.match(String(row.reject_reason), /UNIQUE|memories_active_hash/i)
    assert.deepEqual(snapshotsOf(row, "after"), [])
  } finally {
    closeFixture(fixture)
  }
})

test("merge into an existing row rewrites it in place and leaves the survivor's own state alone", () => {
  const fixture = newFixture("ctrl-compaction-ops-")
  try {
    const seeded = seedTexts(fixture, ["keeper holds /srv/app and port 8080", "duplicate says /srv/app on port 8080"])
    const [keeper, duplicate] = seeded.ids as [string, string]
    const text = "keeper holds /srv/app on port 8080"
    const outcome = applyCompactionOp(fixture.db, { op: "merge", ids: [keeper, duplicate], into: keeper, text }, context())
    assert.equal(outcome.ok, true)
    if (!outcome.ok) return
    assert.equal(outcome.createdId, undefined, "a merge into an existing row creates nothing")
    assert.deepEqual([...outcome.targets].sort(), [keeper, duplicate].sort())
    assert.equal(stateOf(fixture, keeper), "raw")
    assert.equal(stateOf(fixture, duplicate), "merged")
    assert.equal(textOf(fixture, keeper), text)
    assert.equal(getMemory(fixture.db, duplicate)?.intoId, keeper)
  } finally {
    closeFixture(fixture)
  }
})

test("a merge into a row that is not a member lists that row as a target, so a rollback can restore it", () => {
  const fixture = newFixture("ctrl-compaction-ops-")
  try {
    const seeded = seedTexts(fixture, ["one: /srv/app on port 8080", "two: /srv/app on port 8080", "survivor: /srv/app"])
    const [one, two, survivor] = seeded.ids as [string, string, string]
    const text = "one and two: /srv/app on port 8080"
    const outcome = applyCompactionOp(fixture.db, { op: "merge", ids: [one, two], into: survivor, text }, context())
    assert.equal(outcome.ok, true)
    if (!outcome.ok) return
    assert.deepEqual([...outcome.targets].sort(), [one, two, survivor].sort())
    assert.equal(outcome.createdId, undefined)
    assert.equal(textOf(fixture, survivor), text)
    const row = opsRows(fixture)[0] as Record<string, unknown>
    assert.equal(row.created_id, null)
    assert.equal(snapshotsOf(row, "before").length, 3)
  } finally {
    closeFixture(fixture)
  }
})

test("supersede inserts the new row, points the olds at it and drops them from the full-text index", () => {
  const fixture = newFixture("ctrl-compaction-ops-")
  try {
    const seeded = seedTexts(fixture, ["port 8080 answered before the move to /srv/app"])
    const old = seeded.ids[0] as string
    const text = "port 8080 no longer answers after the move to /srv/app; restart ctrl"
    const outcome = applyCompactionOp(
      fixture.db,
      { op: "supersede", olds: [old], kind: "fact", text, tags: [], importance: 0.6, evidence: [old] },
      context(),
    )
    assert.equal(outcome.ok, true)
    if (!outcome.ok) return
    const newId = String(outcome.createdId)
    assert.equal(stateOf(fixture, old), "superseded")
    assert.equal(getMemory(fixture.db, old)?.intoId, newId)
    assert.equal(getMemory(fixture.db, old)?.reason?.evidence[0], old)
    assert.equal(ftsHits(fixture, "answered"), 0, "a superseded row is not searchable")
    assert.equal(ftsHits(fixture, "restart"), 1)
  } finally {
    closeFixture(fixture)
  }
})

test("retire is lossy, keeps the evidence on the row and removes it from the full-text index", () => {
  const fixture = newFixture("ctrl-compaction-ops-")
  try {
    const seeded = seedTexts(fixture, ["the old nightly job is gone", "kept because it explains the outage"])
    const [stale, evidence] = seeded.ids as [string, string]
    const outcome = applyCompactionOp(fixture.db, { op: "retire", ids: [stale], evidence: [evidence] }, context())
    assert.equal(outcome.ok, true)
    assert.equal(stateOf(fixture, stale), "retired")
    assert.equal(getMemory(fixture.db, stale)?.reason?.op, "retire")
    assert.deepEqual(getMemory(fixture.db, stale)?.reason?.evidence, [evidence])
    assert.equal(ftsHits(fixture, "nightly"), 0)
  } finally {
    closeFixture(fixture)
  }
})

test("a retire note lands on the row's reason instead of being parsed and dropped", () => {
  const fixture = newFixture("ctrl-compaction-ops-")
  try {
    const seeded = seedTexts(fixture, ["the nightly sweep is gone", "kept because it explains the outage"])
    const [stale, evidence] = seeded.ids as [string, string]
    const outcome = applyCompactionOp(
      fixture.db,
      { op: "retire", ids: [stale], evidence: [evidence], note: "replaced by the hourly job" },
      context(),
    )
    assert.equal(outcome.ok, true)
    assert.equal(getMemory(fixture.db, stale)?.reason?.note, "replaced by the hourly job")
  } finally {
    closeFixture(fixture)
  }
})

test("edge links two live rows and a second identical edge is refused without touching the first", () => {
  const fixture = newFixture("ctrl-compaction-ops-")
  try {
    const seeded = seedTexts(fixture, ["a memory about the scheduler", "a memory about the queue"])
    const [from, to] = seeded.ids as [string, string]
    const first = applyCompactionOp(fixture.db, { op: "edge", from, to, kind: "supports" }, context())
    assert.equal(first.ok, true)
    assert.deepEqual(edgesFor(fixture.db, from).map((edge) => [edge.fromId, edge.toId, edge.kind]), [[from, to, "supports"]])
    const again = applyCompactionOp(fixture.db, { op: "edge", from, to, kind: "supports" }, context())
    assert.equal(again.ok, false)
    assert.equal(edgesFor(fixture.db, from).length, 1)
    const rows = opsRows(fixture)
    assert.deepEqual(rows.map((row) => [row.op, Number(row.accepted)]), [["edge", 1], ["edge", 0]])
    assert.equal(addMemoryEdge(fixture.db, from, to, "contradicts"), true)
    assert.equal(edgesFor(fixture.db, from).length, 2)
  } finally {
    closeFixture(fixture)
  }
})

test("one failed op rolls back only itself: an earlier accepted op in the same run survives", () => {
  const fixture = newFixture("ctrl-compaction-ops-")
  try {
    const seeded = seedTexts(fixture, ["first memory", "second memory"])
    const [first, second] = seeded.ids as [string, string]
    assert.equal(applyCompactionOp(fixture.db, { op: "keep", ids: [first] }, context()).ok, true)
    const failed = applyCompactionOp(fixture.db, { op: "merge", ids: [second, "mem-ghost"], text: "one memory" }, context())
    assert.equal(failed.ok, false)
    if (!failed.ok) assert.match(failed.reason, /mem-ghost does not exist/)
    assert.equal(stateOf(fixture, first), "live")
    assert.equal(stateOf(fixture, second), "raw")
    assert.deepEqual(opsRows(fixture).map((row) => Number(row.accepted)), [1, 0])
  } finally {
    closeFixture(fixture)
  }
})

test("a remember of text a merge already folded in writes a new raw row instead of resurrecting the merged one", () => {
  const fixture = newFixture("ctrl-compaction-ops-")
  try {
    const seeded = seedTexts(fixture, ["the queue retries 3 times", "the queue retries three times with backoff"])
    const [first, second] = seeded.ids as [string, string]
    const text = "the queue retries 3 times with backoff"
    const outcome = applyCompactionOp(fixture.db, { op: "merge", ids: [first, second], text }, context())
    assert.equal(outcome.ok, true)
    const written = addMemory(fixture.db, { text: "the queue retries 3 times" })
    assert.equal(written.created, true, "a merged row never absorbs a fresh write")
    assert.equal(written.memory.state, "raw")
    assert.notEqual(written.memory.id, first)
    assert.equal(stateOf(fixture, first), "merged")
    assert.equal(stateOf(fixture, written.memory.id), "raw")
  } finally {
    closeFixture(fixture)
  }
})

test("every op request parses into targets and refuses malformed arguments with a reason", () => {
  const keep = parseCompactionOp("keep", { ids: ["mem-a", "mem-a", " "] })
  assert.deepEqual(keep, { op: "keep", ids: ["mem-a"] })
  assert.equal(opTargets(keep as never).length, 1)
  for (const length of [MAX_MEMORY_TEXT + 1, MAX_MEMORY_TEXT_HARD]) {
    const buffered = parseCompactionOp("merge", { ids: ["mem-a"], text: "x".repeat(length) })
    assert.equal("error" in buffered, false, JSON.stringify(buffered))
  }
  const textOver = MAX_MEMORY_TEXT_HARD + 1
  const badMerge = parseCompactionOp("merge", { ids: ["mem-a"], text: "x".repeat(textOver) })
  assert.ok("error" in badMerge)
  assert.ok((badMerge as { error: string }).error.includes(`merge: text 当前 ${textOver} 字，超过上限（提示上限 ${MAX_MEMORY_TEXT} 字，实际可接受至 ${MAX_MEMORY_TEXT_HARD} 字；超出 1 字）`), (badMerge as { error: string }).error)
  assert.ok((badMerge as { error: string }).error.includes(`has ${textOver} characters, hint max ${MAX_MEMORY_TEXT}, hard max ${MAX_MEMORY_TEXT_HARD}`), (badMerge as { error: string }).error)
  assert.ok((badMerge as { error: string }).error.includes(`≤${MAX_MEMORY_TEXT} 字`), (badMerge as { error: string }).error)
  assert.ok((badMerge as { error: string }).error.includes(`容错上限 ${MAX_MEMORY_TEXT_HARD} 字`), (badMerge as { error: string }).error)
  assert.ok((badMerge as { error: string }).error.includes(`拆成多条记忆再 merge`), (badMerge as { error: string }).error)
  const badEdge = parseCompactionOp("edge", { from: "mem-a", to: "mem-b", kind: "likes" })
  assert.match(String((badEdge as { error: string }).error), /kind must be/)
  const badPromote = parseCompactionOp("promote", { target: "readme", text: "hello" })
  assert.match(String((badPromote as { error: string }).error), /profile or agents_md/)
  const badKind = parseCompactionOp("supersede", { olds: ["mem-a"], kind: "rumour", text: "x", evidence: ["mem-a"] })
  assert.match(String((badKind as { error: string }).error), /kind must be one of/)
  const missingText = parseCompactionOp("keep", {})
  assert.match(String((missingText as { error: string }).error), /memory_keep needs ids/)
})

test("a merge folds the protection of every member into the new row", () => {
  const fixture = newFixture("ctrl-compaction-ops-")
  try {
    const seeded = seedTexts(fixture, ["pinned: the deploy uses /srv/app", "decided: we keep /srv/app read only"])
    const [pinned, decision] = seeded.ids as [string, string]
    fixture.db.prepare("UPDATE memories SET pinned = 1 WHERE id = ?").run(pinned)
    fixture.db.prepare("UPDATE memories SET kind = 'decision', importance = 0.95 WHERE id = ?").run(decision)
    const outcome = applyCompactionOp(
      fixture.db,
      { op: "merge", ids: [pinned, decision], text: "the deploy uses /srv/app, kept read only on purpose" },
      context(),
    )
    assert.equal(outcome.ok, true, JSON.stringify(outcome))
    if (!outcome.ok) return
    const created = getMemory(fixture.db, String(outcome.createdId))
    assert.equal(created?.pinned, true, "a pinned member keeps the survivor pinned")
    assert.equal(created?.kind, "decision", "a decision member keeps the survivor a decision")
    assert.equal(created?.importance, 0.95, "importance is the max of the members, never the default")
    assert.equal(created?.importance !== undefined && created.importance < 0.9, false)
  } finally {
    closeFixture(fixture)
  }
})

test("a merge into a keeper folds the members' protection onto the keeper", () => {
  const fixture = newFixture("ctrl-compaction-ops-")
  try {
    const seeded = seedTexts(fixture, ["keeper: /srv/app on port 8080", "duplicate: /srv/app on port 8080"])
    const [keeper, duplicate] = seeded.ids as [string, string]
    fixture.db.prepare("UPDATE memories SET pinned = 1, importance = 0.5 WHERE id = ?").run(duplicate)
    const outcome = applyCompactionOp(
      fixture.db,
      { op: "merge", ids: [keeper, duplicate], into: keeper, text: "keeper and duplicate: /srv/app on port 8080" },
      context(),
    )
    assert.equal(outcome.ok, true, JSON.stringify(outcome))
    const row = getMemory(fixture.db, keeper)
    assert.equal(row?.pinned, true)
    assert.equal(row?.importance, 0.5, "the default importance never pads the merged row")
    assert.equal(stateOf(fixture, duplicate), "merged")
  } finally {
    closeFixture(fixture)
  }
})

test("a supersede folds the protection of the olds into the new row", () => {
  const fixture = newFixture("ctrl-compaction-ops-")
  try {
    const seeded = seedTexts(fixture, ["decision: the cache is memory-cache-v1 on port 8080"])
    const old = seeded.ids[0] as string
    fixture.db.prepare("UPDATE memories SET kind = 'decision', pinned = 1, importance = 0.4 WHERE id = ?").run(old)
    const outcome = applyCompactionOp(
      fixture.db,
      { op: "supersede", olds: [old], kind: "fact", text: "the cache is memory-cache-v2 on port 9090", evidence: [old] },
      context(),
    )
    assert.equal(outcome.ok, true, JSON.stringify(outcome))
    if (!outcome.ok) return
    const created = getMemory(fixture.db, String(outcome.createdId))
    assert.equal(created?.pinned, true)
    assert.equal(created?.kind, "decision")
    assert.equal(created?.importance, 0.4)
    assert.equal(stateOf(fixture, old), "superseded")
  } finally {
    closeFixture(fixture)
  }
})

test("an op whose target moved under it is rejected by the compare-and-set guard and audited", () => {
  const fixture = newFixture("ctrl-compaction-ops-")
  try {
    const seeded = seedTexts(fixture, ["first row", "second row", "the evidence row"])
    const [first, second, evidence] = seeded.ids as [string, string, string]
    fixture.db.exec(
      `CREATE TRIGGER tamper_before AFTER UPDATE ON memories ` +
        `WHEN NEW.id = '${first}' BEGIN UPDATE memories SET updated_at = 'tampered' WHERE id = '${second}'; END`,
    )
    const outcome = applyCompactionOp(
      fixture.db,
      { op: "supersede", olds: [first, second], kind: "fact", text: "one row replaces both", evidence: [evidence] },
      context(),
    )
    assert.equal(outcome.ok, false)
    if (!outcome.ok) assert.match(outcome.reason, /changed while the/)
    assert.equal(stateOf(fixture, first), "raw", "the savepoint undid the row that had already moved")
    assert.equal(fixture.db.prepare("SELECT count(*) AS n FROM memories WHERE state = 'superseded'").get()?.n, 0)
    assert.equal(stateOf(fixture, second), "raw")
    const rows = opsRows(fixture)
    assert.equal(rows.length, 1)
    assert.equal(Number(rows[0]?.accepted), 0)
    assert.match(String(rows[0]?.reject_reason), /changed while the/)
  } finally {
    closeFixture(fixture)
  }
})

test("retiring a decision is refused by the executor even when the caller skips the tool guard", () => {
  const fixture = newFixture("ctrl-compaction-ops-")
  try {
    const seeded = seedTexts(fixture, ["we chose WAL because readers must not block", "the evidence row"])
    const [decision, evidence] = seeded.ids as [string, string]
    fixture.db.prepare("UPDATE memories SET kind = 'decision' WHERE id = ?").run(decision)
    const outcome = applyCompactionOp(fixture.db, { op: "retire", ids: [decision], evidence: [evidence] }, context())
    assert.equal(outcome.ok, false)
    if (!outcome.ok) assert.match(outcome.reason, /decision/)
    assert.equal(stateOf(fixture, decision), "raw")
  } finally {
    closeFixture(fixture)
  }
})
