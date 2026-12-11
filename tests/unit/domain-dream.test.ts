import assert from "node:assert/strict"
import { test } from "node:test"
import {
  COMPACTION_COOLDOWN_MS,
  COMPACTION_DEFAULT_BATCH,
  COMPACTION_MAX_BATCH,
  COMPACTION_STALE_RUN_MS,
  compactionCount,
  compactionDue,
  compactionGateNote,
  compactionRowLine,
  compactionSelectCap,
  compactionStaleWaitMs,
  nextRoundStop,
  renderCompactionRoundInput,
  roundProgress,
} from "../../src/memory/domain-dream.ts"

const NOW = new Date("2026-01-01T12:00:00.000Z")
const MINUTE = 60_000

function due(over: Record<string, unknown> = {}): ReturnType<typeof compactionDue> {
  return compactionDue({ rawCount: 3, now: NOW, idleMinutes: 30, ...over })
}

test("a dream needs raw memory to work on before anything else", () => {
  assert.deepEqual(due({ rawCount: 0 }), { due: false, reason: "no-raw" })
  assert.deepEqual(due({ rawCount: 0, parkedCount: 2 }), { due: false, reason: "all-pending" })
})

test("an automatic dream stays off at zero idle minutes, a manual one does not", () => {
  assert.deepEqual(due({ idleMinutes: 0 }), { due: false, reason: "auto-off" })
  assert.equal(due({ idleMinutes: 0, trigger: "manual" }).reason, "waiting", "no idle stamp, so nothing to compare")
  assert.equal(due({ idleMinutes: 0, trigger: "manual", lastEventAt: new Date(NOW.getTime() - 30 * MINUTE) }).reason, "idle")
})

test("a failing dream backs off until its retry stamp", () => {
  const retryAt = new Date(NOW.getTime() + MINUTE)
  assert.deepEqual(due({ retryAfter: retryAt }), { due: false, reason: "backoff", retryAt: retryAt.toISOString() })
  assert.equal(due({ retryAfter: new Date(NOW.getTime() - MINUTE), lastEventAt: new Date(NOW.getTime() - 30 * MINUTE) }).due, true)
})

test("a dream that just ran waits out its cooldown, which only holds for automatic runs", () => {
  const lastRunAt = new Date(NOW.getTime() - 1_000)
  assert.deepEqual(due({ lastRunAt }), {
    due: false,
    reason: "cooldown",
    retryAt: new Date(lastRunAt.getTime() + COMPACTION_COOLDOWN_MS).toISOString(),
  })
  assert.equal(
    due({ lastRunAt, trigger: "manual", lastEventAt: new Date(NOW.getTime() - 30 * MINUTE) }).reason,
    "idle",
    "a manual run ignores the cooldown",
  )
  assert.equal(
    due({
      lastRunAt: new Date(NOW.getTime() - COMPACTION_COOLDOWN_MS - 1),
      lastEventAt: new Date(NOW.getTime() - 30 * MINUTE),
    }).due,
    true,
  )
})

test("an idle agent is the first reason to run, a stale dispatch is the second", () => {
  assert.deepEqual(due({ lastEventAt: new Date(NOW.getTime() - 30 * MINUTE) }), { due: true, reason: "idle" })
  assert.deepEqual(due({ lastEventAt: new Date(NOW.getTime() - MINUTE) }), { due: false, reason: "waiting" })
  assert.deepEqual(due({ lastDispatchAt: new Date(NOW.getTime() - COMPACTION_STALE_RUN_MS) }), {
    due: true,
    reason: "stale",
  })
  assert.deepEqual(due({ lastDispatchAt: new Date(NOW.getTime() - MINUTE) }), { due: false, reason: "waiting" })
})

test("the stale wait is twice the idle window but never under the floor", () => {
  assert.equal(compactionStaleWaitMs(0), COMPACTION_STALE_RUN_MS)
  assert.equal(compactionStaleWaitMs(1), COMPACTION_STALE_RUN_MS)
  assert.equal(compactionStaleWaitMs(30), COMPACTION_STALE_RUN_MS)
  assert.equal(compactionStaleWaitMs(600), 2 * 600 * MINUTE)
})

test("every gate reason has its own wording", () => {
  assert.match(compactionGateNote({ due: false, reason: "auto-off" }), /dreamIdleMinutes = 0/u)
  assert.match(compactionGateNote({ due: false, reason: "all-pending" }), /human proposal decision/u)
  assert.match(compactionGateNote({ due: false, reason: "backoff", retryAt: "t1" }), /waits until t1/u)
  assert.match(compactionGateNote({ due: false, reason: "cooldown", retryAt: "t2" }), /waits until t2/u)
  assert.equal(compactionGateNote({ due: false, reason: "waiting" }), "the agent is still active and the backlog is young; force runs it now")
})

test("a batch cap falls back to the default and stays inside the hard limits", () => {
  assert.equal(compactionSelectCap(undefined), COMPACTION_DEFAULT_BATCH)
  assert.equal(compactionSelectCap("junk"), COMPACTION_DEFAULT_BATCH)
  assert.equal(compactionSelectCap(0), 1)
  assert.equal(compactionSelectCap(-5), 1)
  assert.equal(compactionSelectCap(7.9), 7)
  assert.equal(compactionSelectCap(1_000), COMPACTION_MAX_BATCH)
})

test("a count clamps between its bounds and falls back on junk", () => {
  assert.equal(compactionCount("12", 5, 1), 12)
  assert.equal(compactionCount("junk", 5, 1), 5)
  assert.equal(compactionCount(0, 5, 1), 1)
  assert.equal(compactionCount(9_999, 5, 1, 100), 100)
  assert.equal(compactionCount(3, 5, 1), 3)
})

test("a round stops for an empty batch first, then the round cap, then the token budget", () => {
  const base = { pending: 4, rounds: 1, roundCap: 12, tokensIn: 10, tokensOut: 10, tokenBudget: 400_000 }
  assert.equal(nextRoundStop(base), undefined)
  assert.equal(nextRoundStop({ ...base, pending: 0, rounds: 99, tokensIn: 999_999 }), "batch-empty")
  assert.equal(nextRoundStop({ ...base, rounds: 12, tokensIn: 999_999 }), "round-cap")
  assert.equal(nextRoundStop({ ...base, tokensIn: 399_990, tokensOut: 10 }), "budget")
  assert.equal(nextRoundStop({ ...base, tokensIn: 1, tokensOut: 1, tokenBudget: 4 }), undefined)
})

test("a round that accepts nothing and drains nothing has made no progress", () => {
  assert.deepEqual(roundProgress({ acceptedBefore: 2, acceptedAfter: 3, pendingBefore: 5, pendingAfter: 4 }), {
    digested: 1,
    noProgress: false,
  })
  assert.deepEqual(roundProgress({ acceptedBefore: 2, acceptedAfter: 2, pendingBefore: 5, pendingAfter: 5 }), {
    digested: 0,
    noProgress: true,
  })
  assert.deepEqual(roundProgress({ acceptedBefore: 2, acceptedAfter: 2, pendingBefore: 5, pendingAfter: 6 }), {
    digested: 0,
    noProgress: true,
  })
  assert.deepEqual(roundProgress({ acceptedBefore: 2, acceptedAfter: 2, pendingBefore: 5, pendingAfter: 4 }), {
    digested: 1,
    noProgress: false,
  })
})

test("a batch row is one flattened, clipped line", () => {
  const row = { id: "mem-1", kind: "fact", importance: 0.9, text: "one\ntwo   three" }
  assert.equal(compactionRowLine(row, 200), "[mem-1 fact imp 0.90] one two three")
  assert.equal(
    compactionRowLine({ ...row, text: "中文".repeat(10) }, 4),
    "[mem-1 fact imp 0.90] 中文中文…",
  )
})

test("the round prompt lists the batch, what this run created and the last rejections", () => {
  const lines = renderCompactionRoundInput({
    round: 2,
    pending: 3,
    budgetLine: "budget line",
    previewLimit: 40,
    rows: ["[mem-1 fact imp 0.50] a"],
    createdIds: ["mem-9"],
    feedback: [{ op: "memory_merge", ids: ["mem-1", "mem-2"], reason: "a number went missing" }],
    omitted: 2,
  }).split("\n")
  assert.deepEqual(lines, [
    "round 2: 3 unprocessed raw memories are left in this batch.",
    "budget line",
    "unprocessed raw (40 at most):",
    "[mem-1 fact imp 0.50] a",
    "…(2 more, read them with recall)",
    "created this run: mem-9",
    "",
    "rejected last round — fix the reason and try again:",
    "- memory_merge [mem-1, mem-2]: a number went missing",
    "- …and 2 more rejections withheld to keep this prompt small",
  ])
})

test("a round prompt with nothing to list says so and keeps its wording singular", () => {
  const lines = renderCompactionRoundInput({
    round: 1,
    pending: 0,
    budgetLine: "budget line",
    previewLimit: 40,
    rows: [],
    createdIds: [],
    feedback: [{ op: "memory_retire", ids: ["mem-1"], reason: "no evidence" }],
    omitted: 1,
  }).split("\n")
  assert.deepEqual(lines, [
    "round 1: 0 unprocessed raw memories are left in this batch.",
    "budget line",
    "unprocessed raw (40 at most):",
    "(none)",
    "",
    "rejected last round — fix the reason and try again:",
    "- memory_retire [mem-1]: no evidence",
    "- …and 1 more rejection withheld to keep this prompt small",
  ])
})
