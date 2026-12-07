import assert from "node:assert/strict"
import { test } from "node:test"
import type { SessionEvent } from "../../src/engine/durable.ts"
import { RECALL_KEEP_TURNS, buildHistory, compactRecallReference } from "../../src/engine/sdk-agent.ts"

function textOf(message: { content: unknown } | undefined): string {
  if (message === undefined) return ""
  if (typeof message.content === "string") return message.content
  const parts = Array.isArray(message.content) ? message.content : []
  return parts.map((part) => (part as { text?: string }).text ?? "").join("")
}

function recallTurn(seq: number, text: string, ids: string[]): SessionEvent[] {
  return [
    { id: `u-${seq}`, seq, ts: "2026-01-01T00:00:00.000Z", type: "user_message", data: { text } },
    {
      id: `r-${seq}`,
      seq: seq + 1,
      ts: "2026-01-01T00:00:00.000Z",
      type: "memory_recall",
      data: { memoryIds: ids, query: text, text: `Recalled memory:\n- [fact; ${ids[0] ?? "none"}] remembered` },
    },
    { id: `a-${seq}`, seq: seq + 2, ts: "2026-01-01T00:00:00.000Z", type: "assistant_message", data: { text: "answer", toolCalls: [] } },
  ] as SessionEvent[]
}

test("a recall keeps its text for the live turns and folds into a reference after that", () => {
  const events = [
    ...recallTurn(1, "第一轮", ["m0"]),
    ...recallTurn(4, "第二轮", ["m1"]),
    ...recallTurn(7, "第三轮", ["m2"]),
    ...recallTurn(10, "第四轮", ["m3", "m4"]),
  ]
  const texts = buildHistory(events).map((item) => textOf(item.message))
  assert.equal(RECALL_KEEP_TURNS, 3)
  assert.equal(texts.length, 8)
  assert.equal(texts[0], "第一轮\n\n[recalled: m0]", "the oldest recall is a compact reference")
  assert.match(texts[2] ?? "", /Recalled memory:/u, "the second turn is inside the window")
  assert.match(texts[4] ?? "", /Recalled memory:/u)
  assert.match(texts[6] ?? "", /Recalled memory:/u, "the live turn keeps the block it was given")
})

test("a compact reference names only the ids that survive cleaning", () => {
  assert.equal(compactRecallReference(["m3", "m4"]), "[recalled: m3, m4]")
  assert.equal(compactRecallReference([]), "[recalled:]")
  assert.equal(compactRecallReference(undefined), "[recalled:]")
  assert.equal(compactRecallReference(["a", 7, "", "b"]), "[recalled: a, b]", "only non-empty ids survive")
})

test("folding an old recall never rewrites the prefix the cache already holds", () => {
  const three = [...recallTurn(1, "第一轮", ["m0"]), ...recallTurn(4, "第二轮", ["m1"]), ...recallTurn(7, "第三轮", ["m2"])]
  const four = [...three, ...recallTurn(10, "第四轮", ["m3"])]
  const prefix = buildHistory(three).map((item) => textOf(item.message))
  const grown = buildHistory(four).map((item) => textOf(item.message))
  assert.match(prefix[0] ?? "", /Recalled memory:/u, "three turns still carry the oldest recall in full")
  assert.equal(grown[0], "第一轮\n\n[recalled: m0]", "the fold lands exactly once, when the turn leaves the window")
  assert.deepEqual(grown.slice(1, prefix.length), prefix.slice(1), "every other byte is untouched")
  assert.match(grown[6] ?? "", /Recalled memory:/u, "the new turn gets the live recall block")
})
