import assert from "node:assert/strict"
import { test } from "node:test"
import { STALE_MS, isStale, normalizeFocusText } from "../../src/kernel/focus/state.ts"
import {
  EXITED_WITHOUT_CODE_DETAIL,
  UNDECLARED_EXIT_DETAIL,
  UNDECLARED_EXIT_WHY_TAIL,
  backfillTicketId,
  ticketOutcome,
  ticketText,
} from "../../src/kernel/focus/ticket.ts"
import { blockedRefKey, mergeTicketRefs, normalizeBlockedRefs } from "../../src/kernel/focus/graph.ts"
import { evidenceKey, mergeEvidence } from "../../src/kernel/focus/evidence.ts"
import type { FocusItem } from "../../src/kernel/focus/types.ts"

function item(state: FocusItem["state"], updatedAt: string): FocusItem {
  return { id: `foc-${state}`, text: state, state, updatedAt, evidence: [] }
}

test("staleness is computed from updatedAt and never persisted", () => {
  const now = new Date("2026-05-10T00:00:00.000Z")
  assert.equal(STALE_MS, 3 * 24 * 60 * 60 * 1000)
  assert.equal(isStale(item("open", "2026-05-08T00:00:00.000Z"), now), false)
  assert.equal(isStale(item("open", "2026-05-05T00:00:00.000Z"), now), true)
  assert.equal(isStale(item("doing", "2026-05-09T00:00:00.000Z"), now), false)
  assert.equal(isStale(item("doing", "2026-05-01T00:00:00.000Z"), now), true)
  assert.equal(isStale(item("blocked", "2026-05-01T00:00:00.000Z"), now), true)
  assert.equal(isStale(item("review", "2026-01-01T00:00:00.000Z"), now), false)
  assert.equal(isStale(item("done", "2026-01-01T00:00:00.000Z"), now), false)
  assert.equal(isStale(item("dropped", "2026-01-01T00:00:00.000Z"), now), false)
})

test("the ticket text is the body itself, never edited, cut at 200 characters", () => {
  assert.equal(ticketText("\n\n第一行\n第二行"), "第一行\n第二行", "the whole body is the work, not just its first line")
  assert.equal(ticketText("   "), "")
  assert.equal(ticketText("字".repeat(500)).length, 200)
  assert.equal(
    ticketText("看一眼 /Users/x/y.ts"),
    "看一眼 /Users/x/y.ts",
    "a path inside the work is the work, so nothing is guessed out of the body",
  )
  assert.equal(
    ticketText("/Users/x/y.ts"),
    "/Users/x/y.ts",
    "a body that is one absolute path stays whole, because no note reaches this layer",
  )
})

test("a ticket id and key are derived from the job, and the outcome from its exit", () => {
  assert.equal(backfillTicketId("20261201T000000Z-abcdef"), "foc-backfill-20261201T000000Z-abcdef")
  assert.deepEqual(ticketOutcome({ jobId: "j", state: "running" }), undefined)
  assert.deepEqual(ticketOutcome({ jobId: "j", state: "exited", code: 0, declaredOutcome: true }), {
    state: "done",
    detail: "exit=0",
    why: "",
  })
  assert.equal(ticketOutcome({ jobId: "j", state: "exited", code: 2 })?.state, "blocked")
  assert.equal(ticketOutcome({ jobId: "j", state: "killed", signal: "KILL" })?.detail, "killed signal=KILL")
  assert.equal(ticketOutcome({ jobId: "j", state: "lost" })?.detail, "lost")
})

test("an exit without a closing declaration is a review, never a done", () => {
  assert.deepEqual(ticketOutcome({ jobId: "j", state: "exited", code: 0 }), {
    state: "review",
    detail: UNDECLARED_EXIT_DETAIL,
    why: `worker j ${UNDECLARED_EXIT_WHY_TAIL}`,
  })
  assert.deepEqual(ticketOutcome({ jobId: "j", state: "exited", code: null, hasOutput: true }), {
    state: "review",
    detail: EXITED_WITHOUT_CODE_DETAIL,
    why: `worker j ${UNDECLARED_EXIT_WHY_TAIL}`,
  })
  assert.equal(ticketOutcome({ jobId: "j", state: "exited", code: 0, hasOutput: false })?.state, "review")
})

test("an orphaned job is blocked whatever its state, code or output says", () => {
  for (const facts of [
    { state: "exited", code: 0 },
    { state: "exited", code: null, hasOutput: true },
    { state: "exited", code: 0, declaredOutcome: true },
    { state: "killed", signal: "SIGKILL" },
  ]) {
    const outcome = ticketOutcome({ jobId: "j", orphaned: true, ...facts })
    assert.equal(outcome?.state, "blocked", `${JSON.stringify(facts)} must never settle as done`)
    assert.equal(outcome?.detail, "orphaned")
    assert.equal(outcome?.why, "worker j 在服务重启中中断（orphaned），未确认完成，等你确认或重派")
  }
  const explained = ticketOutcome({ jobId: "j", state: "exited", code: 0, orphaned: true, orphanReason: " server restarted " })
  assert.equal(explained?.detail, "orphaned：server restarted")
  assert.equal(explained?.why, "worker j 在服务重启中中断（orphaned），未确认完成，等你确认或重派")
  assert.deepEqual(ticketOutcome({ jobId: "j", state: "running", orphaned: true }), undefined)
})

test("refs and evidence merge by identity without losing the order they arrived in", () => {
  const refs = mergeTicketRefs([{ kind: "job", id: "a" }], [
    { kind: "job", id: "a" },
    { kind: "job", id: "b" },
  ])
  assert.deepEqual(refs, [{ kind: "job", id: "a" }, { kind: "job", id: "b" }])
  assert.equal(blockedRefKey({ kind: "signal", name: "wake", until: "2026-01-01T00:00:00.000Z" }), "signal:wake:2026-01-01T00:00:00.000Z")
  assert.deepEqual(normalizeBlockedRefs([{ kind: "focus", id: " foc-1 " }, { kind: "nope" }]), [
    { kind: "focus", id: "foc-1" },
  ])
  const evidence = mergeEvidence(["applied:x"], ["applied:x", { kind: "job", id: "j1" }])
  assert.deepEqual(evidence.map(evidenceKey), ["text:applied:x", "job:j1"])
})

test("focus text is folded the same way whichever surface writes it", () => {
  assert.equal(normalizeFocusText("  收尾  Focus。 "), "收尾 focus")
})
