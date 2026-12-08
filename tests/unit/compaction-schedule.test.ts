import assert from "node:assert/strict"
import { test } from "node:test"
import {
  compactionDue,
  compactionGateNote,
  compactionStaleWaitMs,
} from "../../src/memory/compaction-gate.ts"
import {
  META_COMPACTION_CLAIM,
  claimCompaction,
  compactionClaimStale,
  describeCompactionClaim,
  readCompactionClaim,
  releaseCompactionClaim,
} from "../../src/memory/compaction-claim.ts"
import { compactionBackoffMs, recordCompactionFailure, clearCompactionFailure } from "../../src/memory/compaction-backoff.ts"
import {
  compactionBacklogSince,
  compactionDispatchAt,
  compactionLastRunAt,
  compactionWorkCounts,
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

function insertRun(fixture: { db: import("node:sqlite").DatabaseSync }, id: string, started: Date, ended: Date | null): void {
  fixture.db
    .prepare(
      "INSERT INTO compaction_runs(id, started_at, ended_at, batch, rounds, ops_accepted, ops_rejected, digested, " +
        "chars_in, chars_out, tokens_in, tokens_out, pending_at_start, stopped, error) VALUES (?, ?, ?, '[]', 1, 0, 0, 0, 0, 0, 0, 0, 0, 'done', NULL)",
    )
    .run(id, started.toISOString(), ended === null ? null : ended.toISOString())
}

test("the latest run is the one that finished last, not the one that started last", () => {
  const fixture = newFixture("ctrl-compaction-latest-")
  try {
    insertRun(fixture, "run-long", minutesAgo(90), minutesAgo(20))
    insertRun(fixture, "run-short", minutesAgo(30), minutesAgo(25))
    assert.equal(latestCompactionRun(fixture.db)?.runId, "run-long", "the run that ended last anchors the cooldown")
    assert.equal(compactionLastRunAt(fixture.db)?.getTime(), minutesAgo(20).getTime())

    insertRun(fixture, "run-in-flight", minutesAgo(1), null)
    assert.equal(latestCompactionRun(fixture.db)?.runId, "run-in-flight", "a run with no end yet falls back to its start")

    fixture.db.prepare("UPDATE compaction_runs SET ended_at = ? WHERE id = ?").run(minutesAgo(2).toISOString(), "run-in-flight")
    insertRun(fixture, "run-started-later", minutesAgo(4), null)
    assert.equal(
      latestCompactionRun(fixture.db)?.runId,
      "run-in-flight",
      "a run that started earlier but ended later outranks a fresher start that has not ended",
    )
  } finally {
    closeFixture(fixture)
  }
})

test("the gate stays shut with no raw memory, with automation off, and while the agent is active", () => {
  const idle = (over: Partial<Parameters<typeof compactionDue>[0]>) =>
    compactionDue({ rawCount: 3, lastEventAt: minutesAgo(1), lastDispatchAt: minutesAgo(1), now: NOW, idleMinutes: 10, ...over })

  assert.deepEqual(idle({ rawCount: 0 }), { due: false, reason: "no-raw" })
  assert.deepEqual(idle({ rawCount: 0, parkedCount: 2 }), { due: false, reason: "all-pending" })
  assert.match(compactionGateNote({ due: false, reason: "all-pending" }), /human proposal decision/u)
  assert.deepEqual(idle({ idleMinutes: 0 }), { due: false, reason: "auto-off" })
  assert.deepEqual(idle({}), { due: false, reason: "waiting" })
  assert.match(compactionGateNote({ due: false, reason: "auto-off" }), /manual request/u)
  assert.match(compactionGateNote({ due: false, reason: "no-raw" }), /nothing to compact/u)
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

test("an agent that never wrote an event waits for the stale window before it compacts its backlog", () => {
  const result = compactionDue({ rawCount: 1, lastEventAt: null, lastDispatchAt: null, now: NOW, idleMinutes: 10 })
  assert.deepEqual(result, { due: false, reason: "waiting" })
  const stale = compactionDue({
    rawCount: 1,
    lastEventAt: minutesAgo(1),
    lastDispatchAt: minutesAgo(180),
    now: NOW,
    idleMinutes: 10,
  })
  assert.deepEqual(stale, { due: true, reason: "stale" })
})

test("the stale window is three hours or twice the idle window, whichever is longer", () => {
  assert.equal(compactionStaleWaitMs(0), 3 * 60 * 60_000)
  assert.equal(compactionStaleWaitMs(10), 3 * 60 * 60_000)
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

test("the failure ledger walks five minutes, thirty minutes, then two hours and stops there", () => {
  assert.equal(compactionBackoffMs(0), 0)
  assert.equal(compactionBackoffMs(1), 5 * 60_000)
  assert.equal(compactionBackoffMs(2), 30 * 60_000)
  assert.equal(compactionBackoffMs(3), 2 * 60 * 60_000)
  assert.equal(compactionBackoffMs(9), 2 * 60 * 60_000)
})

test("an automatic run waits out a fifteen minute cooldown after the last run, and a manual one does not", () => {
  const cooling = compactionDue({
    rawCount: 2,
    lastEventAt: minutesAgo(30),
    lastDispatchAt: minutesAgo(30),
    lastRunAt: minutesAgo(5),
    now: NOW,
    idleMinutes: 10,
  })
  assert.deepEqual(cooling, { due: false, reason: "cooldown", retryAt: "2026-12-07T12:10:00.000Z" })
  assert.match(compactionGateNote(cooling), /12:10/u)
  const expired = compactionDue({
    rawCount: 2,
    lastEventAt: minutesAgo(30),
    lastDispatchAt: minutesAgo(30),
    lastRunAt: minutesAgo(15),
    now: NOW,
    idleMinutes: 10,
  })
  assert.deepEqual(expired, { due: true, reason: "idle" })
  const manual = compactionDue({
    rawCount: 2,
    lastEventAt: minutesAgo(30),
    lastDispatchAt: minutesAgo(30),
    lastRunAt: minutesAgo(1),
    now: NOW,
    idleMinutes: 10,
    trigger: "manual",
  })
  assert.deepEqual(manual, { due: true, reason: "idle" }, "a manual request is an explicit act and skips the cooldown")
})

test("the cooldown is anchored to the run's end and falls back to its start while it is still running", () => {
  const fixture = newFixture("ctrl-compaction-ended-")
  try {
    const seeded = seedTexts(fixture, ["a long run must not hand out a free cooldown"])
    fixture.db
      .prepare(
        "INSERT INTO compaction_runs(id, started_at, ended_at, batch, rounds, ops_accepted, ops_rejected, digested, " +
          "chars_in, chars_out, tokens_in, tokens_out, pending_at_start, stopped, error) VALUES (?, ?, ?, ?, 3, 2, 0, 1, 40, 30, 70, 9, 2, ?, NULL)",
      )
      .run("run-ended", minutesAgo(40).toISOString(), minutesAgo(2).toISOString(), JSON.stringify(seeded.ids), "batch-empty")
    assert.equal(compactionLastRunAt(fixture.db)?.getTime(), minutesAgo(2).getTime())
    const gate = compactionDue({
      rawCount: 1,
      lastEventAt: minutesAgo(30),
      lastDispatchAt: minutesAgo(40),
      lastRunAt: compactionLastRunAt(fixture.db) ?? null,
      now: NOW,
      idleMinutes: 10,
    })
    assert.deepEqual(gate, { due: false, reason: "cooldown", retryAt: new Date(minutesAgo(2).getTime() + 15 * 60_000).toISOString() })

    fixture.db.prepare("UPDATE compaction_runs SET ended_at = NULL WHERE id = ?").run("run-ended")
    assert.equal(compactionLastRunAt(fixture.db)?.getTime(), minutesAgo(40).getTime(), "a running run still counts from its start")
  } finally {
    closeFixture(fixture)
  }
})

test("a manual request still runs with automation switched off, and the gate reads odd idle windows instead of trusting them", () => {
  const manual = compactionDue({
    rawCount: 1,
    lastEventAt: minutesAgo(1),
    lastDispatchAt: minutesAgo(1),
    now: NOW,
    idleMinutes: 0,
    trigger: "manual",
  })
  assert.deepEqual(manual, { due: true, reason: "idle" }, "an idle window of zero makes any activity old enough for a manual run")
  const backoffStillBinds = compactionDue({
    rawCount: 1,
    lastEventAt: minutesAgo(1),
    lastDispatchAt: minutesAgo(1),
    now: NOW,
    idleMinutes: 0,
    trigger: "manual",
    retryAfter: minutesAgo(-1),
  })
  assert.equal(backoffStillBinds.reason, "backoff", "a manual request without force still honours the backoff ledger")
  assert.deepEqual(compactionDue({ rawCount: 0, now: NOW, idleMinutes: 0 }), { due: false, reason: "no-raw" })
  assert.equal(compactionDue({ rawCount: 1, now: NOW, idleMinutes: -5 }).reason, "auto-off")
  assert.equal(compactionDue({ rawCount: 1, now: NOW, idleMinutes: Number.NaN }).reason, "auto-off")
  const endless = compactionDue({
    rawCount: 1,
    lastEventAt: minutesAgo(1),
    lastDispatchAt: minutesAgo(240),
    now: NOW,
    idleMinutes: Number.POSITIVE_INFINITY,
  })
  assert.deepEqual(endless, { due: true, reason: "stale" }, "an infinite idle window never opens the idle branch, so the stale fallback carries it")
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
    assert.equal(second.kind, "held")
    assert.match(second.reason, /another compaction is running: pid 101/u)
    assert.equal(readCompactionClaim(fixture.db)?.token, first.claim.token, "the loser leaves the winner's claim alone")

    assert.equal(releaseCompactionClaim(fixture.db, "claim-somebody-else"), false)
    assert.equal(readCompactionClaim(fixture.db)?.token, first.claim.token, "a losing release leaves the winner's claim alone")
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
    const old = new Date(NOW.getTime() - 60 * 60_000 - 60_000)
    const first = claimCompaction(fixture.db, { now: old, pid: 101 })
    assert.equal(first.ok, true)
    if (!first.ok) return
    assert.equal(compactionClaimStale(first.claim, NOW), true)
    assert.equal(compactionClaimStale(first.claim, NOW, 10 * 60 * 60_000), false)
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
    assert.match(describeCompactionClaim({ token: "t", pid: 7, startedAt: "garbage" }, NOW), /an unknown time/u)
    fixture.db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)").run(META_COMPACTION_CLAIM, "not json")
    assert.equal(readCompactionClaim(fixture.db), undefined)
    assert.equal(readMeta(fixture.db, META_COMPACTION_CLAIM), "not json")
    assert.equal(compactionClaimStale({ token: "t", pid: 1, startedAt: "garbage" }, NOW), true)
  } finally {
    closeFixture(fixture)
  }
})

test("a write lock held by another handle is a busy database, not a claim somebody won", () => {
  const fixture = newFixture("ctrl-compaction-claim-")
  try {
    const other = openMemoryDb(memoryDbPath(fixture.home))
    try {
      other.exec("BEGIN IMMEDIATE")
      fixture.db.exec("PRAGMA busy_timeout = 0")
      const blocked = claimCompaction(fixture.db, { now: NOW, pid: 515 })
      assert.equal(blocked.ok, false)
      if (blocked.ok) return
      assert.equal(blocked.kind, "busy-db")
      assert.match(blocked.reason, /memory database is busy/u)
      assert.equal(readCompactionClaim(fixture.db), undefined)
      other.exec("ROLLBACK")
      const later = claimCompaction(fixture.db, { now: NOW, pid: 515 })
      assert.equal(later.ok, true, "once the writer lets go the claim goes through")
      if (later.ok) assert.equal(releaseCompactionClaim(fixture.db, later.claim.token), true)
    } finally {
      other.close()
    }
  } finally {
    closeFixture(fixture)
  }
})

test("the status view answers the backlog, the failure ledger, the claim and the last run", () => {
  const fixture = newFixture("ctrl-compaction-status-")
  try {
    assert.deepEqual(readCompactionStatus(fixture.db, NOW), { ...emptyCompactionStatus(), pendingProposals: 0 })
    assert.deepEqual(Object.keys(emptyCompactionStatus()).sort(), [
      "claim",
      "failures",
      "last",
      "needsAttention",
      "pendingProposals",
      "retryAfter",
      "running",
    ])
    const seeded = seedTexts(fixture, ["the cache TTL is 300 seconds", "deploy runs from /srv/app"])
    for (const id of seeded.ids) {
      fixture.db.prepare("UPDATE memories SET created_at = ? WHERE id = ?").run(minutesAgo(30).toISOString(), id)
    }
    assert.equal(rawMemoryCount(fixture.db), 2)
    assert.deepEqual(compactionWorkCounts(fixture.db), { batchable: 2, parked: 0 })
    assert.equal(latestCompactionRun(fixture.db), undefined)
    assert.equal(compactionLastRunAt(fixture.db), undefined)
    const backlog = compactionBacklogSince(fixture.db)
    assert.ok(backlog !== undefined)
    for (const id of seeded.ids) fixture.db.prepare("UPDATE memories SET created_at = ? WHERE id = ?").run(minutesAgo(30).toISOString(), id)
    assert.equal(compactionDispatchAt(fixture.db)?.getTime(), minutesAgo(30).getTime())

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
    assert.equal(status.running, true)
    assert.deepEqual(status.claim, { pid: 909, startedAt: NOW.toISOString() })
    assert.equal(status.failures, 2)
    assert.equal(status.needsAttention, false)
    assert.equal(status.retryAfter, new Date(minutesAgo(2).getTime() + 30 * 60_000).toISOString())
    assert.equal(status.last?.runId, "run-last")
    assert.equal(status.last?.stopped, "no-progress")
    assert.equal(status.last?.opsAccepted, 1)
    assert.equal(status.last?.tokensIn, 70)
    assert.equal(compactionLastRunAt(fixture.db)?.getTime(), minutesAgo(4).getTime(), "the cooldown walks from the moment the run ended")
    assert.equal(compactionDispatchAt(fixture.db)?.getTime(), minutesAgo(5).getTime(), "the last attempt is newer than the backlog")

    clearCompactionFailure(fixture.db)
    assert.equal(readCompactionStatus(fixture.db, NOW).retryAfter, null)
    addMemory(fixture.db, { text: "a third raw row" })
    assert.equal(rawMemoryCount(fixture.db), 3)
    assert.equal(readCompactionStatus(fixture.db, NOW).last?.runId, "run-last")
  } finally {
    closeFixture(fixture)
  }
})
