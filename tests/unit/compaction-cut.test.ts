import assert from "node:assert/strict"
import { test } from "node:test"
import type { SessionEvent } from "../../src/engine/durable.ts"
import {
  COMPACTION_SUMMARY_HEADER,
  COMPACTION_SUMMARY_MAX_CHARS,
  COMPACTION_SUMMARY_TRUNCATION_MARK,
  buildHistory,
  buildHistoryWithStats,
  capCompactionSummary,
  latestCompactionSummary,
} from "../../src/engine/sdk-agent.ts"
import { windowStart } from "../../src/memory/window.ts"

function hasLoneSurrogate(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(index + 1)
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true
      index += 1
      continue
    }
    if (code >= 0xdc00 && code <= 0xdfff) return true
  }
  return false
}

function event(seq: number, type: string, data: unknown): SessionEvent {
  return { seq, ts: "2026-11-24T00:00:00.000Z", type, data } as SessionEvent
}

function textOf(message: { content: unknown } | undefined): string {
  if (message === undefined) return ""
  if (typeof message.content === "string") return message.content
  const parts = Array.isArray(message.content) ? message.content : []
  return parts.map((part) => (part as { text?: string }).text ?? "").join("")
}

test("an empty summary never pairs an old summary with a newer window", () => {
  const events = [
    event(1, "user_message", { text: "era one" }),
    event(2, "compaction", { summary: "OLD-SUMMARY", firstKeptSeq: 3 }),
    event(3, "user_message", { text: "era two" }),
    event(4, "compaction", { summary: "   ", firstKeptSeq: 5 }),
    event(5, "user_message", { text: "now" }),
  ]
  assert.equal(latestCompactionSummary(events), "OLD-SUMMARY")
  assert.equal(windowStart(events), 3, "the window follows the same record the summary comes from")
  const history = buildHistory(events)
  assert.equal(history.length, 3, "one summary plus the two messages the window kept")
  assert.deepEqual(
    history.slice(1).map((item) => item.seq),
    [3, 5],
    "the replay keeps exactly the window the injected summary describes",
  )
  assert.match(textOf(history[0]?.message), /OLD-SUMMARY/)
  assert.equal(
    (textOf(history[0]?.message).split(COMPACTION_SUMMARY_HEADER).length - 1),
    1,
    "one summary block, not a second empty one",
  )
})

test("a compaction with a non-finite window is ignored instead of poisoning the replay", () => {
  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    const events = [
      event(1, "user_message", { text: "before" }),
      event(2, "compaction", { summary: "BROKEN", firstKeptSeq: bad }),
      event(3, "user_message", { text: "after" }),
    ]
    assert.equal(latestCompactionSummary(events), undefined, `summary for ${bad}`)
    assert.equal(windowStart(events), 0, `window for ${bad}`)
    assert.deepEqual(
      buildHistory(events).map((item) => textOf(item.message)),
      ["before", "after"],
      "an unusable boundary replays the whole log",
    )
  }
  const garbage = [{ seq: 1, ts: "2026-11-24T00:00:00.000Z", type: "compaction", data: null }] as unknown as SessionEvent[]
  assert.equal(windowStart(garbage), 0)
  assert.deepEqual(buildHistory(garbage), [])
})

test("an orphan tool result at the window edge is filtered while paired results survive", () => {
  const paired = [
    event(4, "assistant_message", { text: "", toolCalls: [{ callId: "kept-1", name: "read", args: {} }] }),
    event(5, "tool_result", { callId: "kept-1", name: "read", ok: true, output: "first" }),
    event(6, "assistant_message", { text: "", toolCalls: [{ callId: "kept-2", name: "read", args: {} }] }),
    event(7, "tool_result", { callId: "kept-2", name: "read", ok: true, output: "second" }),
  ]
  const events = [
    event(1, "user_message", { text: "first" }),
    event(2, "assistant_message", { text: "", toolCalls: [{ callId: "orphan-1", name: "read", args: {} }] }),
    event(3, "compaction", { summary: "SUMMARY", firstKeptSeq: 4 }),
    ...paired,
  ]
  const windowed = buildHistoryWithStats(events)
  assert.equal(windowed.droppedToolResults, 0, "the cut kept both pairs, so nothing is orphaned")
  const results = windowed.history.filter((item) => item.message.role === "toolResult")
  assert.equal(results.length, 2, "both paired tool results are replayed")
  assert.deepEqual(
    results.map((item) => (item.message as { toolCallId: string }).toolCallId),
    ["kept-1", "kept-2"],
  )

  const mixed = [
    event(1, "user_message", { text: "first" }),
    event(2, "assistant_message", { text: "", toolCalls: [{ callId: "orphan-1", name: "read", args: {} }] }),
    event(3, "compaction", { summary: "SUMMARY", firstKeptSeq: 4 }),
    event(4, "tool_result", { callId: "orphan-1", name: "read", ok: true, output: "its call is gone" }),
    event(5, "assistant_message", { text: "", toolCalls: [{ callId: "kept-1", name: "read", args: {} }] }),
    event(6, "tool_result", { callId: "kept-1", name: "read", ok: true, output: "first" }),
    event(7, "assistant_message", { text: "", toolCalls: [{ callId: "kept-2", name: "read", args: {} }] }),
    event(8, "tool_result", { callId: "kept-2", name: "read", ok: true, output: "second" }),
  ]
  const filtered = buildHistoryWithStats(mixed)
  assert.equal(filtered.droppedToolResults, 1, "only the orphan is removed")
  const survivors = filtered.history.filter((item) => item.message.role === "toolResult")
  assert.equal(survivors.length, 2, "the paired results are untouched")
  assert.deepEqual(
    survivors.map((item) => (item.message as { toolCallId: string }).toolCallId),
    ["kept-1", "kept-2"],
  )
})

test("a summary truncated in the middle of an emoji keeps whole code points", () => {
  const emoji = "😀"
  const summary = `HEAD-${"A".repeat(COMPACTION_SUMMARY_MAX_CHARS - 3_000)}${emoji.repeat(4_000)}`
  const clipped = capCompactionSummary(summary)
  assert.ok(Array.from(clipped).length <= COMPACTION_SUMMARY_MAX_CHARS, "the cap holds in code points")
  assert.equal(Array.from(clipped).length, COMPACTION_SUMMARY_MAX_CHARS, "the whole budget is used")
  assert.ok(clipped.endsWith(COMPACTION_SUMMARY_TRUNCATION_MARK))
  assert.equal(hasLoneSurrogate(clipped), false, "no half surrogate pair may survive")
  assert.doesNotMatch(clipped, /\uFFFD/, "no replacement character may appear")
  assert.match(clipped, /^HEAD-/)
  const injected = latestCompactionSummary([event(1, "compaction", { summary, firstKeptSeq: 2 })])
  assert.equal(injected, clipped, "the replay applies the same code point safe cut")
  assert.equal(hasLoneSurrogate(injected ?? ""), false)
})
