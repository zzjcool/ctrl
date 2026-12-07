import assert from "node:assert/strict"
import { test } from "node:test"
import {
  COMPACTION_STALE_RUN_MS,
  compactionDue,
  compactionGateNote,
  compactionStaleWaitMs,
} from "../../src/memory/compaction-gate.ts"
import {
  COMPACTION_CLAIM_STALE_MS,
  META_COMPACTION_CLAIM,
  claimCompaction,
  compactionClaimStale,
  describeCompactionClaim,
  readCompactionClaim,
  releaseCompactionClaim,
} from "../../src/memory/compaction-claim.ts"
import { recordCompactionFailure, clearCompactionFailure } from "../../src/memory/compaction-backoff.ts"
import {
  compactionBacklogSince,
  compactionDispatchAt,
  emptyCompactionStatus,
  latestCompactionRun,
  rawMemoryCount,
  readCompactionStatus,
} from "../../src/memory/compaction-status.ts"
import { memoryDbPath, openMemoryDb, readMeta } from "../../src/memory/db.ts"
import { addMemory } from "../../src/memory/memories.ts"
import { closeFixture, newFixture, seedTexts } from "./compaction-fixture.ts"

const NOW = new Date("2026-12-07T12:00:00.000Z")

function minutesAgo(minutes: number): Date {
  return new Date(NOW.getTime() - minutes * 60_000)
}

test("the gate stays shut with no raw memory, with automation off, and while the agent is active", () => {
  const idle = (over: Partial<Parameters<typeof compactionDue>[0]>) =>
    compactionDue({ rawCount: 3, lastEventAt: minutesAgo(1), lastDispatchAt: minutesAgo(1), now: NOW, idleMinutes: 10, ...over })

  assert.deepEqual(idle({ rawCount: 0 }), { due: false, reason: "no-raw" })
  assert.deepEqual(idle({ idleMinutes: 0 }), { due: false, reason: "auto-off" })
  assert.deepEqual(idle({}), { due: false, reason: "waiting" })
  assert.match(compactionGateNote({ due: false, reason: "auto-off" }), /force/)
  assert.match(compactionGateNote({ due: false, reason: "no-raw" }), /nothing to compact/)
})

test("the gate opens once the agent has been idle past its window", () => {
  const result = compactionDue({
    rawCount: 1,
    lastEventAt: minutesAgo(10),
    lastDispatchAt: minutesAgo(10),
    now: NOW,
    idleMinutes: 10,
  })
  assert.deepEqual(result, { due: true, reason: "idle" })
})

test("an agent that never wrote an event still compacts its backlog", () => {
  const result = compactionDue({ rawCount: 1, lastEventAt: null, lastDispatchAt: null, now: NOW, idleMinutes: 10 })
  assert.deepEqual(result, { due: false, reason: "waiting" })
  const stale = compactionDue({
    rawCount: 1,
    lastEventAt: minutesAgo(1),
    lastDispatchAt: minutesAgo(COMPACTION_STALE_RUN_MS / 60_000),
    now: NOW,
    idleMinutes: 10,
  })
  assert.deepEqual(stale, { due: true, reason: "stale" })
})

test("the stale window is three hours or twice the idle window, whichever is longer", () => {
  assert.equal(compactionStaleWaitMs(0), COMPACTION_STALE_RUN_MS)
  assert.equal(compactionStaleWaitMs(10), COMPACTION_STALE_RUN_MS)
  assert.equal(compactionStaleWaitMs(120), 4 * 60 * 60_000)
  const busy = compactionDue({
    rawCount: 4,
    lastEventAt: minutesAgo(1),
    lastDispatchAt: minutesAgo(180),
    now: NOW,
    idleMinutes: 120,
  })
  assert.deepEqual(busy, { due: false, reason: "waiting" }, "a two hour idle window pushes the stale fallback out to four")
})

test("a retry stamp holds the gate shut until it passes, then opens it again", () => {
  const held = compactionDue({
    rawCount: 2,
    lastEventAt: minutesAgo(30),
    lastDispatchAt: minutesAgo(30),
    now: NOW,
    idleMinutes: 10,
    retryAfter: new Date(NOW.getTime() + 300_000),
  })
  assert.deepEqual(held, { due: false, reason: "backoff", retryAt: "2026-12-07T12:05:00.000Z" })
  assert.match(compactionGateNote(held), /12:05/u)
  const freed = compactionDue({
    rawCount: 2,
    lastEventAt: minutesAgo(30),
    lastDispatchAt: minutesAgo(30),
    now: NOW,
    idleMinutes: 10,
    retryAfter: minutesAgo(1),
  })
  assert.deepEqual(freed, { due: true, reason: "idle" })
})

test("a claim belongs to one process until it releases it or goes stale", () => {
  const fixture = newFixture("ctrl-compaction-claim-")
  try {
    const first = claimCompaction(fixture.db, { now: NOW, pid: 101 })
    assert.equal(first.ok, true)
    if (!first.ok) return
    assert.equal(first.claim.pid, 101)
    assert.equal(first.claim.startedAt, NOW.toISOString())
    assert.deepEqual(readCompactionClaim(fixture.db), first.claim)

    const second = claimCompaction(fixture.db, { now: NOW, pid: 202 })
    assert.equal(second.ok, false)
    if (second.ok) return
    assert.match(second.reason, /another compaction is running: pid 101/u)
    assert.equal(readCompactionClaim(fixture.db)?.token, first.claim.token, "the loser leaves the winner's claim alone")

    assert.equal(releaseCompactionClaim(fixture.db, "claim-somebody-else"), false)
    assert.equal(releaseCompactionClaim(fixture.db, first.claim.token), true)
    assert.equal(readCompactionClaim(fixture.db), undefined)
    assert.equal(claimCompaction(fixture.db, { now: NOW, pid: 202 }).ok, true)
  } finally {
    closeFixture(fixture)
  }
})

test("a second handle on the same database sees the claim the first one wrote", () => {
  const fixture = newFixture("ctrl-compaction-claim-")
  try {
    const other = openMemoryDb(memoryDbPath(fixture.home))
    try {
      const first = claimCompaction(fixture.db, { now: NOW, pid: 111 })
      assert.equal(first.ok, true)
      const blocked = claimCompaction(other, { now: NOW, pid: 222 })
      assert.equal(blocked.ok, false, "a claim is one row in one database, so every process reading it agrees")
      if (!blocked.ok) assert.match(blocked.reason, /pid 111/u)
      if (first.ok) assert.equal(releaseCompactionClaim(other, first.claim.token), true, "either handle can release by token")
      assert.equal(claimCompaction(other, { now: NOW, pid: 222 }).ok, true)
    } finally {
      other.close()
    }
  } finally {
    closeFixture(fixture)
  }
})

test("a claim older than the stale threshold is reclaimed instead of blocking the library", () => {
  const fixture = newFixture("ctrl-compaction-claim-")
  try {
    const old = new Date(NOW.getTime() - COMPACTION_CLAIM_STALE_MS - 60_000)
    const first = claimCompaction(fixture.db, { now: old, pid: 101 })
    assert.equal(first.ok, true)
    if (!first.ok) return
    assert.equal(compactionClaimStale(first.claim, NOW), true)
    assert.equal(compactionClaimStale(first.claim, NOW, COMPACTION_CLAIM_STALE_MS * 10), false)
    const reclaimed = claimCompaction(fixture.db, { now: NOW, pid: 202 })
    assert.equal(reclaimed.ok, true)
    if (!reclaimed.ok) return
    assert.equal(reclaimed.claim.pid, 202)
    assert.notEqual(reclaimed.claim.token, first.claim.token)
    assert.equal(releaseCompactionClaim(fixture.db, first.claim.token), false, "the stale owner cannot release the new claim")
  } finally {
    closeFixture(fixture)
  }
})

test("a claim written by a crashed process is described with its pid and age", () => {
  const fixture = newFixture("ctrl-compaction-claim-")
  try {
    fixture.db
      .prepare("INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)")
      .run(META_COMPACTION_CLAIM, JSON.stringify({ token: "claim-x", pid: 4242, startedAt: minutesAgo(7).toISOString() }))
    const claim = readCompactionClaim(fixture.db)
    assert.ok(claim !== undefined)
    assert.match(describeCompactionClaim(claim, NOW), /pid 4242 .*7m/u)
    fixture.db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)").run(META_COMPACTION_CLAIM, "not json")
    assert.equal(readCompactionClaim(fixture.db), undefined)
    assert.equal(readMeta(fixture.db, META_COMPACTION_CLAIM), "not json")
    assert.equal(compactionClaimStale({ token: "t", pid: 1, startedAt: "garbage" }, NOW), true)
  } finally {
    closeFixture(fixture)
  }
})

test("the status view answers the raw backlog, the failure ledger, the claim and the last run", () => {
  const fixture = newFixture("ctrl-compaction-status-")
  try {
    assert.deepEqual(readCompactionStatus(fixture.db, NOW), emptyCompactionStatus())
    const seeded = seedTexts(fixture, ["the cache TTL is 300 seconds", "deploy runs from /srv/app"])
    for (const id of seeded.ids) {
      fixture.db.prepare("UPDATE memories SET created_at = ? WHERE id = ?").run(minutesAgo(30).toISOString(), id)
    }
    assert.equal(rawMemoryCount(fixture.db), 2)
    assert.equal(latestCompactionRun(fixture.db), undefined)
    const backlog = compactionBacklogSince(fixture.db)
    assert.ok(backlog !== undefined)
    assert.deepEqual(compactionDispatchAt(fixture.db), backlog, "with no run yet the wait starts when the oldest raw row arrived")

    fixture.db
      .prepare(
        "INSERT INTO compaction_runs(id, started_at, ended_at, batch, rounds, ops_accepted, ops_rejected, digested, " +
          "chars_in, chars_out, tokens_in, tokens_out, pending_at_start, stopped, error) VALUES (?, ?, ?, ?, 2, 1, 0, 1, 40, 30, 70, 9, 2, ?, NULL)",
      )
      .run("run-last", minutesAgo(5).toISOString(), minutesAgo(4).toISOString(), JSON.stringify(seeded.ids), "no-progress")
    recordCompactionFailure(fixture.db, minutesAgo(3))
    recordCompactionFailure(fixture.db, minutesAgo(2))
    claimCompaction(fixture.db, { now: NOW, pid: 909 })

    const status = readCompactionStatus(fixture.db, NOW)
    assert.equal(status.raw, 2)
    assert.equal(status.running, true)
    assert.deepEqual(status.claim, { pid: 909, startedAt: NOW.toISOString() })
    assert.equal(status.failures, 2)
    assert.equal(status.needsAttention, false)
    assert.equal(status.retryAfter, new Date(minutesAgo(2).getTime() + 1_800_000).toISOString())
    assert.equal(status.last?.runId, "run-last")
    assert.equal(status.last?.stopped, "no-progress")
    assert.equal(status.last?.opsAccepted, 1)
    assert.equal(status.last?.tokensIn, 70)
    assert.deepEqual(compactionDispatchAt(fixture.db), minutesAgo(5), "the last attempt is newer than the backlog")

    clearCompactionFailure(fixture.db)
    assert.equal(readCompactionStatus(fixture.db, NOW).retryAfter, null)
    addMemory(fixture.db, { text: "a third raw row" })
    assert.equal(readCompactionStatus(fixture.db, NOW).raw, 3)
  } finally {
    closeFixture(fixture)
  }
})
