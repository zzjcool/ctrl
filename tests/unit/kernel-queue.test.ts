import assert from "node:assert/strict"
import { test } from "node:test"
import {
  MAX_PENDING_TURNS,
  pendingAttemptNoted,
  pendingDropLine,
  pendingEviction,
  pendingEvictLine,
  pendingFullLine,
  pendingHttpBody,
  pendingRetained,
  pendingRetryable,
  pendingTurnCreated,
  pendingTurnSpent,
  pendingTurnsIn,
  pendingTurnsText,
} from "../../src/kernel/queue/pending.ts"
import type { PendingTurn } from "../../src/kernel/queue/pending.ts"
import { turnStateView, turnUsageView } from "../../src/kernel/queue/turns.ts"
import {
  PENDING_WAKE_WINDOW_MS,
  missingWakes,
  pendingWakeCap,
  pickPendingWakes,
  proposalWakeApplies,
  wakeExitSuffix,
  wakeHead,
  wakeNotified,
  wakeRecent,
} from "../../src/kernel/queue/wake.ts"

const QUOTA = "LLM request failed: HTTP 429 from http://fake.local/v1: {\"error\":{\"type\":\"insufficient_quota\"}}"

const permanent = (message: string | undefined): boolean => message === QUOTA

function turn(text: string, attempts: number, lastError = "fetch failed"): PendingTurn {
  return { text, origin: "turn", attempts, at: "2026-01-01T00:00:00.000Z", lastError }
}

test("only the well formed rows of a stored file survive the read", () => {
  const kept = pendingTurnsIn({ turns: [turn("a", 1), { text: "" }, { text: "b" }, null, turn("c", 2)] })
  assert.deepEqual(
    kept.map((entry) => entry.text),
    ["a", "c"],
  )
  assert.deepEqual(pendingTurnsIn({ turns: "not a list" }), [])
  assert.deepEqual(pendingTurnsIn(null), [])
  assert.deepEqual(pendingTurnsIn([turn("a", 1)]), [])
})

test("the file text is the one a restart can read back", () => {
  const turns = [turn("网络断了那条", 1), turn("同一条", 2)]
  assert.equal(
    pendingTurnsText(turns),
    `{"turns":${JSON.stringify(turns)}}\n`,
    "the file keeps the shape the reader parses",
  )
  assert.deepEqual(pendingTurnsIn(JSON.parse(pendingTurnsText(turns.slice(0, 1)))), turns.slice(0, 1))
})

test("the http body of a failure is unwrapped once, and a plain message is left alone", () => {
  assert.equal(pendingHttpBody("LLM request failed: HTTP 429 from http://x/v1: {\"error\":1}"), '{"error":1}')
  assert.equal(pendingHttpBody("fetch failed"), "fetch failed")
})

test("a turn is spent once it used every attempt or hit a permanent error", () => {
  assert.equal(pendingTurnSpent(turn("a", 2), 3, permanent), false)
  assert.equal(pendingTurnSpent(turn("a", 3), 3, permanent), true)
  assert.equal(pendingTurnSpent(turn("a", 1, QUOTA), 3, permanent), true)
  assert.equal(pendingTurnSpent(turn("a", 1, "fetch failed"), 3, permanent), false)
})

test("a dropped turn names the reason it was dropped for", () => {
  assert.equal(pendingDropLine(turn("a", 1, QUOTA), true), `dropping pending turn after a permanent error: ${QUOTA}`)
  assert.equal(pendingDropLine(turn("a", 1), false), "dropping pending turn after 1 attempt: fetch failed")
  assert.equal(pendingDropLine(turn("a", 3), false), "dropping pending turn after 3 attempts: fetch failed")
})

test("a retried turn counts the attempt before the queue decides to keep it", () => {
  const once = pendingAttemptNoted(turn("a", 1), "still down", "2026-01-02T00:00:00.000Z", 3, permanent)
  assert.equal(once.kept?.attempts, 2)
  assert.equal(once.kept?.at, "2026-01-02T00:00:00.000Z")
  assert.equal(once.kept?.lastError, "still down")
  assert.deepEqual(once.lines, [])

  const spent = pendingAttemptNoted(turn("a", 2), "still down", "2026-01-02T00:00:00.000Z", 3, permanent)
  assert.equal(spent.kept, undefined)
  assert.deepEqual(spent.lines, ["dropping pending turn after 3 attempts: still down"])
})

test("room is made by evicting an exhausted turn first, then the oldest retryable one", () => {
  const exhausted = [turn("a", 1), turn("b", 3), turn("c", 1)]
  assert.deepEqual(pendingEviction(exhausted, 3, permanent), { index: 1, exhausted: true })
  assert.deepEqual(pendingEviction([turn("a", 1), turn("b", 2)], 3, permanent), { index: 0, exhausted: false })
  assert.equal(pendingEviction([], 3, permanent), undefined)
  assert.equal(pendingEvictLine(turn("a", 3), true), "evicting an exhausted pending turn to make room: a")
  assert.equal(pendingEvictLine(turn("a", 1), false), "evicting the oldest retryable pending turn: a")
})

test("a full queue refuses a new interrupted turn instead of evicting one", () => {
  assert.equal(
    pendingFullLine(MAX_PENDING_TURNS, "新的一条"),
    `the queue already holds ${MAX_PENDING_TURNS} turns, so this one is not queued for retry: 新的一条`,
  )
})

test("a new turn starts at one attempt and the retry loop takes the first one under the limit", () => {
  const created = pendingTurnCreated("新的一条", "wake", "fetch failed", "2026-01-01T00:00:00.000Z")
  assert.deepEqual(created, {
    text: "新的一条",
    origin: "wake",
    attempts: 1,
    at: "2026-01-01T00:00:00.000Z",
    lastError: "fetch failed",
  })
  assert.equal(pendingRetryable([turn("a", 3), turn("b", 1)], 3)?.text, "b")
  assert.equal(pendingRetryable([turn("a", 3)], 3), undefined)
})

test("pruning keeps the order and reports what it dropped", () => {
  const turns = [turn("a", 1), turn("b", 3), turn("c", 1, QUOTA), turn("d", 2)]
  const { kept, dropped } = pendingRetained(turns, 3, permanent)
  assert.deepEqual(
    kept.map((entry) => entry.text),
    ["a", "d"],
  )
  assert.deepEqual(
    dropped.map((entry) => entry.text),
    ["b", "c"],
  )
})

test("usage with no span is refused, and a live reading keeps its zero steps", () => {
  assert.equal(turnUsageView({ outputTokens: 10, generatingMs: 0, steps: 1 }), undefined)
  assert.equal(turnUsageView({ outputTokens: 10, generatingMs: -5, steps: 1 }), undefined)
  assert.equal(turnUsageView({ outputTokens: Number.NaN, generatingMs: 10, steps: 1 }), undefined)
  assert.deepEqual(turnUsageView({ outputTokens: 380.4, generatingMs: 10_000.2, steps: 2.4 }), {
    outputTokens: 380,
    generatingMs: 10_000,
    steps: 2,
  })
  assert.deepEqual(turnUsageView({ outputTokens: 20, generatingMs: 300, steps: 0, live: true }), {
    outputTokens: 20,
    generatingMs: 300,
    steps: 0,
    live: true,
  })
  assert.deepEqual(turnUsageView({ outputTokens: -20, generatingMs: 300, steps: 0 }), {
    outputTokens: 0,
    generatingMs: 300,
    steps: 1,
  })
})

test("an empty turn state carries the keys the console reads and no placeholder ones", () => {
  assert.deepEqual(turnStateView(undefined), { running: false })
  const running = turnStateView({
    running: true,
    startedAt: "2026-01-01T00:00:00.000Z",
    requestStartedAt: "2026-01-01T00:00:00.000Z",
    partial: "",
    thinking: "",
    phase: "waiting",
    tool: "",
    aborted: false,
  })
  assert.deepEqual(running, {
    running: true,
    startedAt: "2026-01-01T00:00:00.000Z",
    requestStartedAt: "2026-01-01T00:00:00.000Z",
    phase: "waiting",
  })
  const busy = turnStateView({
    running: true,
    startedAt: "2026-01-01T00:00:00.000Z",
    requestStartedAt: "2026-01-01T00:00:05.000Z",
    partial: "half",
    thinking: "先想一想",
    phase: "tool",
    tool: "read",
    usage: { outputTokens: 12, generatingMs: 900, steps: 1 },
    aborted: false,
  })
  assert.deepEqual(busy, {
    running: true,
    startedAt: "2026-01-01T00:00:00.000Z",
    requestStartedAt: "2026-01-01T00:00:05.000Z",
    phase: "tool",
    tool: "read",
    partial: "half",
    thinking: "先想一想",
    usage: { outputTokens: 12, generatingMs: 900, steps: 1 },
  })
  assert.deepEqual(
    turnStateView({
      running: false,
      startedAt: "2026-01-01T00:00:00.000Z",
      requestStartedAt: "2026-01-01T00:00:05.000Z",
      partial: "",
      thinking: "",
      phase: "done",
      tool: "",
      error: "boom",
      aborted: true,
    }),
    { running: false, phase: "done", error: "boom", aborted: true },
  )
})

test("the wake head names the exit only when it was noisy", () => {
  assert.equal(wakeExitSuffix({ code: 0 }), "")
  assert.equal(wakeExitSuffix({ code: 3 }), ", exit 3")
  assert.equal(wakeExitSuffix({ code: null, signal: "SIGKILL" }), ", exit null")
  assert.equal(wakeExitSuffix({ signal: "SIGKILL" }), ", signal SIGKILL")
  assert.equal(wakeExitSuffix({ signal: "" }), "")
  assert.equal(
    wakeHead({ id: "job-1", state: "exited", code: 0 }, "1.5s"),
    "[ctrl] worker job-1 finished (exited, 1.5s) — report the result to the user.",
  )
  assert.equal(
    wakeHead({ id: "job-1", state: "killed", signal: "SIGKILL" }, "2s"),
    "[ctrl] worker job-1 finished (killed, signal SIGKILL, 2s) — report the result to the user.",
  )
})

test("the restart sweep keeps the recent unwoken jobs, newest first, and drops the rest", () => {
  const now = Date.parse("2026-01-02T00:00:00.000Z")
  const finished = {
    state: "exited",
    startedAt: "2026-01-01T00:00:00.000Z",
    exitedAt: "2026-01-01T23:00:00.000Z",
  }
  assert.equal(wakeRecent(finished, now), true)
  assert.equal(wakeRecent({ ...finished, state: "running" }, now), false)
  assert.equal(wakeRecent({ ...finished, state: "queued" }, now), false)
  assert.equal(wakeRecent(finished, now + PENDING_WAKE_WINDOW_MS + 60_000), false)
  assert.equal(wakeRecent({ state: "exited", startedAt: "not a date" }, now), false)

  assert.equal(wakeNotified({ notifiedAt: "2026-01-01T00:00:00.000Z" }), true)
  assert.equal(wakeNotified({ notifiedAt: "" }), false)
  assert.equal(wakeNotified({}), false)

  assert.equal(pendingWakeCap(Number.NaN), 50)
  assert.equal(pendingWakeCap(Number.POSITIVE_INFINITY), 50)
  assert.equal(pendingWakeCap(-3), 0)
  assert.equal(pendingWakeCap(2.9), 2)
  assert.deepEqual(pickPendingWakes(["a", "b", "c"], 2), ["c", "b"])
  assert.deepEqual(pickPendingWakes(["a"], 0), [])
  assert.deepEqual(missingWakes([{ id: "a" }, { id: "b" }], ["wake a"]), [{ id: "b" }])
})

test("only an open or failed proposal turns a job wake into a proposal wake", () => {
  assert.equal(proposalWakeApplies({ status: "open" }), true)
  assert.equal(proposalWakeApplies({ status: "failed" }), true)
  assert.equal(proposalWakeApplies({ status: "applied" }), false)
  assert.equal(proposalWakeApplies({ status: "discarded" }), false)
})
