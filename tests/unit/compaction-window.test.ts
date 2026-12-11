import assert from "node:assert/strict"
import { test } from "node:test"
import type { SessionEvent } from "../../src/engine/durable.ts"
import { latestCompactionBoundary, windowStart } from "../../src/memory/window.ts"

function event(seq: number, type: string, data: unknown): SessionEvent {
  return { seq, ts: "2026-11-24T00:00:00.000Z", type, data } as SessionEvent
}

function user(seq: number, text: string): SessionEvent {
  return event(seq, "user_message", { text })
}

function compaction(seq: number, summary: string, firstKeptSeq: unknown): SessionEvent {
  return event(seq, "compaction", { summary, firstKeptSeq })
}

test("the newest usable compaction defines the window, a blank one never does", () => {
  const events = [user(1, "era one"), compaction(2, "OLD-SUMMARY", 3), user(3, "era two"), compaction(4, "   ", 5), user(5, "now")]
  const boundary = latestCompactionBoundary(events)
  assert.equal(boundary?.summary, "OLD-SUMMARY")
  assert.equal(boundary?.firstKeptSeq, 3)
  assert.equal(boundary?.seq, 2, "the boundary names the record it came from, not the blank one")
  assert.equal(windowStart(events), 3, "the window follows the same record the summary comes from")
})

test("a compaction without a summary is not a boundary and cannot cut the window", () => {
  const events = [user(1, "kept out"), compaction(2, "", 3), user(3, "kept in")]
  assert.equal(latestCompactionBoundary(events), undefined, "an empty summary is not a summary")
  assert.equal(windowStart(events), 0, "a record that cannot lead the read cannot cut it either")
})

test("a compaction with a non-finite window is ignored instead of poisoning the read", () => {
  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, "3", null, undefined]) {
    const events = [user(1, "before"), compaction(2, "BROKEN", bad), user(3, "after")]
    assert.equal(latestCompactionBoundary(events), undefined, `boundary for ${String(bad)}`)
    assert.equal(windowStart(events), 0, `window for ${String(bad)}`)
  }
})

test("a window past the record it came from is clamped to the next seq", () => {
  const beyond = latestCompactionBoundary([user(1, "a"), compaction(2, "FAR", 99), user(3, "b")])
  assert.equal(beyond?.firstKeptSeq, 3, "a kept seq can never point past the record that declared it")
  const negative = latestCompactionBoundary([user(1, "a"), compaction(2, "NEG", -5), user(3, "b")])
  assert.equal(negative?.firstKeptSeq, 0)
})

test("garbage event data is skipped instead of crashing the read", () => {
  const garbage = [{ seq: 1, ts: "2026-11-24T00:00:00.000Z", type: "compaction", data: null }] as unknown as SessionEvent[]
  assert.equal(latestCompactionBoundary(garbage), undefined)
  assert.equal(windowStart(garbage), 0)
  assert.equal(windowStart([]), 0)
})
