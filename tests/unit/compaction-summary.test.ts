import assert from "node:assert/strict"
import { test } from "node:test"
import {
  COMPACTION_SUMMARY_HEADER,
  COMPACTION_SUMMARY_MAX_CHARS,
  COMPACTION_SUMMARY_TRUNCATION_MARK,
  buildHistory,
  latestCompactionSummary,
} from "../../src/engine/sdk-agent.ts"
import type { SessionEvent } from "../../src/engine/types.ts"
import { windowStart } from "../../src/memory/window.ts"

function event(seq: number, type: string, data: unknown): SessionEvent {
  return { seq, ts: "2026-11-24T00:00:00.000Z", type, data } as SessionEvent
}

function textOf(message: { content: unknown } | undefined): string {
  if (message === undefined) return ""
  if (typeof message.content === "string") return message.content
  const parts = Array.isArray(message.content) ? message.content : []
  return parts.map((part) => (part as { text?: string }).text ?? "").join("")
}

function textsOf(history: { message: { content: unknown } }[]): string[] {
  return history.map((item) => textOf(item.message))
}

function headerCount(text: string): number {
  return text.split(COMPACTION_SUMMARY_HEADER).length - 1
}

const unplugged = [
  event(1, "user_message", { text: "port 7333" }),
  event(2, "memory_recall", { memoryIds: ["m1"], query: "port 7333", text: "Recalled memory:\n- [fact; m1] the port is 7333" }),
  event(3, "assistant_message", { text: "noted", toolCalls: [] }),
]

test("a log without compaction replays exactly the messages it replayed before", () => {
  const history = buildHistory(unplugged)
  assert.equal(history.length, 2, "no summary message may appear")
  assert.deepEqual(textsOf(history), ["port 7333\n\nRecalled memory:\n- [fact; m1] the port is 7333", "noted"])
  assert.deepEqual(
    history.map((item) => item.seq),
    [1, 3],
    "the plain replay keeps one entry per logged message",
  )
  assert.equal(latestCompactionSummary(unplugged), undefined)
})

test("a compaction summary leads the history so the model does not lose the story", () => {
  const events = [
    event(1, "user_message", { text: "old question" }),
    event(2, "assistant_message", { text: "old answer", toolCalls: [] }),
    event(3, "compaction", { summary: "EARLIER-FACT: the port is 7333", firstKeptSeq: 4 }),
    event(4, "user_message", { text: "what was the port?" }),
  ]
  const history = buildHistory(events)
  assert.equal(history.length, 2)
  assert.equal(history[0]?.message.role, "user")
  const head = textOf(history[0]?.message)
  assert.ok(head.startsWith(COMPACTION_SUMMARY_HEADER), "the summary must open with a stable heading")
  assert.match(head, /EARLIER-FACT: the port is 7333/, "the summary text itself must survive verbatim")
  assert.equal(textOf(history[1]?.message), "what was the port?", "the live turn follows the summary")
  assert.equal(history[1]?.seq, 4, "windowStart still starts the replay at firstKeptSeq")
})

test("only the newest compaction is injected, never the whole stack of them", () => {
  const events = [
    event(1, "user_message", { text: "first" }),
    event(2, "compaction", { summary: "OLD-SUMMARY about the first era", firstKeptSeq: 3 }),
    event(3, "user_message", { text: "second" }),
    event(4, "compaction", { summary: "NEW-SUMMARY about the second era", firstKeptSeq: 5 }),
    event(5, "user_message", { text: "third" }),
  ]
  const history = buildHistory(events)
  const joined = textsOf(history).join("\n")
  assert.equal(headerCount(joined), 1, "one summary message, not one per compaction")
  assert.match(joined, /NEW-SUMMARY about the second era/)
  assert.doesNotMatch(joined, /OLD-SUMMARY/, "the superseded summary must not be replayed")
  assert.equal(latestCompactionSummary(events), "NEW-SUMMARY about the second era")
})

test("an oversized summary is cut and says so", () => {
  const summary = `HEAD-${"x".repeat(COMPACTION_SUMMARY_MAX_CHARS + 4_000)}`
  const history = buildHistory([
    event(1, "compaction", { summary, firstKeptSeq: 2 }),
    event(2, "user_message", { text: "carry on" }),
  ])
  const head = textOf(history[0]?.message)
  assert.ok(head.includes(COMPACTION_SUMMARY_TRUNCATION_MARK), "the model must learn the summary is incomplete")
  assert.match(head, /HEAD-/, "the beginning of the summary is kept")
  const kept = head.split("x").length - 1
  assert.ok(kept <= COMPACTION_SUMMARY_MAX_CHARS, `summary payload too long: ${kept}`)
  assert.ok(kept > COMPACTION_SUMMARY_MAX_CHARS - 100, "almost the whole budget is used")
  assert.equal(latestCompactionSummary([event(1, "compaction", { summary, firstKeptSeq: 2 })])?.length, COMPACTION_SUMMARY_MAX_CHARS)
})

test("the injected summary is byte identical from turn to turn, so the cached prefix holds", () => {
  const events = [
    event(1, "user_message", { text: "old" }),
    event(2, "compaction", { summary: "STABLE-SUMMARY", firstKeptSeq: 3 }),
    event(3, "user_message", { text: "new" }),
  ]
  const first = buildHistory(events)
  const second = buildHistory(events)
  assert.deepEqual(textsOf(first), textsOf(second))
  assert.equal(
    first[0]?.message.timestamp,
    second[0]?.message.timestamp,
    "the summary timestamp comes from the log, not from the clock",
  )
  assert.doesNotMatch(textOf(first[0]?.message), /\d{4}-\d{2}-\d{2}/, "no timestamp may ride in the summary block")
})

test("a compaction without a summary injects nothing and never defines the window", () => {
  const events = [
    event(1, "user_message", { text: "kept out" }),
    event(2, "compaction", { summary: "", firstKeptSeq: 3 }),
    event(3, "user_message", { text: "kept in" }),
  ]
  const history = buildHistory(events)
  assert.equal(latestCompactionSummary(events), undefined, "an empty summary is not a summary")
  assert.equal(windowStart(events), 0, "the window follows the same record the summary comes from")
  assert.equal(headerCount(textsOf(history).join("\n")), 0, "no empty heading may be injected")
  assert.deepEqual(
    textsOf(history),
    ["kept out", "kept in"],
    "a record that cannot lead the replay cannot cut it either",
  )
})

test("a blank summary falls back to the last one that carried text", () => {
  const events = [
    event(1, "compaction", { summary: "REAL-SUMMARY", firstKeptSeq: 2 }),
    event(2, "compaction", { summary: "   ", firstKeptSeq: 3 }),
    event(3, "user_message", { text: "still here" }),
  ]
  assert.equal(latestCompactionSummary(events), "REAL-SUMMARY")
  assert.match(textOf(buildHistory(events)[0]?.message), /REAL-SUMMARY/)
})

test("the summary entry carries no log seq, so it cannot pollute the entry map", () => {
  const history = buildHistory([
    event(1, "user_message", { text: "old" }),
    event(2, "compaction", { summary: "SUMMARY", firstKeptSeq: 3 }),
    event(3, "user_message", { text: "new" }),
    event(4, "assistant_message", { text: "reply", toolCalls: [] }),
  ])
  assert.equal(history[0]?.seq, undefined, "a synthetic message has no seq to map")
  assert.deepEqual(
    history.slice(1).map((item) => item.seq),
    [3, 4],
    "logged messages keep their own seq",
  )
})
