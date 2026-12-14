import assert from "node:assert/strict"
import { test } from "node:test"
import { STALE_MS, isStale, normalizeFocusText } from "../../src/kernel/focus/state.ts"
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
