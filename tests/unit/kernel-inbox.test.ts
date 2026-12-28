import assert from "node:assert/strict"
import { test } from "node:test"
import {
  DEFAULT_MAX_INBOX_PENDING,
  INBOX_IDEMPOTENCY_WINDOW,
  coalesceInboxMessages,
  inboxBackpressureReached,
  inboxCancellationsIn,
  inboxCancellationsKept,
  inboxCancellationsOf,
  inboxCancellationsText,
  inboxCursorIn,
  inboxIdempotencyHit,
  inboxIdempotencyIn,
  inboxIdempotencyKept,
  inboxIdempotencyOf,
  inboxIdempotencyRecorded,
  inboxIdempotencyText,
  inboxMessagesIn,
  inboxTailSeq,
  isInboxQueuedMessage,
  isInboxUserMessage,
} from "../../src/kernel/queue/inbox.ts"
import type { InboxEvent, InboxMessage } from "../../src/kernel/queue/inbox.ts"

function event(seq: number, text: string, extra: Record<string, unknown> = {}): InboxEvent {
  return { id: `ev-${seq}`, seq, ts: `2026-01-01T00:00:0${seq}.000Z`, type: "user_message", data: { text, ...extra } }
}

function message(seq: number, text: string): InboxMessage {
  return { id: `ev-${seq}`, seq, ts: `2026-01-01T00:00:0${seq}.000Z`, text }
}

test("only a human user message waits in the inbox", () => {
  const events: InboxEvent[] = [
    { id: "a", seq: 0, ts: "t", type: "session_created", data: { cwd: "/w", model: "m" } },
    event(1, "hello"),
    event(2, "[ctrl] worker job-1 finished"),
    event(3, "a job note", { kind: "job" }),
    event(4, "a heartbeat note", { kind: "heartbeat" }),
    event(5, "   "),
    { id: "b", seq: 6, ts: "t", type: "assistant_message", data: { text: "answer" } },
    event(7, "again"),
  ]
  assert.equal(isInboxUserMessage(events[1] as InboxEvent), true)
  assert.equal(isInboxUserMessage(events[2] as InboxEvent), false, "a [ctrl] line is the system talking")
  assert.equal(isInboxUserMessage(events[3] as InboxEvent), false, "a tagged background message is not the human")
  assert.equal(isInboxUserMessage(events[5] as InboxEvent), false, "an empty message is nothing to consume")
  assert.deepEqual(
    inboxMessagesIn(events, { consumedSeq: -1 }).map((entry) => entry.text),
    ["hello", "again"],
  )
})

test("the window starts after the consumed cursor and skips cancelled rows", () => {
  const events = [event(0, "old"), event(1, "consumed"), event(2, "cancelled"), event(3, "waiting")]
  assert.deepEqual(
    inboxMessagesIn(events, { consumedSeq: 1, cancelled: [2] }).map((entry) => entry.seq),
    [3],
  )
  assert.deepEqual(inboxMessagesIn(events, { consumedSeq: 3 }).map((entry) => entry.text), [])
})

test("a queued message waits as a queue event and its consumed conversation row is never queued again", () => {
  const queued: InboxEvent = { id: "q1", seq: 1, ts: "t", type: "queued_message", data: { text: "still waiting", clientMessageId: "web-q1" } }
  const delivered: InboxEvent = {
    id: "u2",
    seq: 2,
    ts: "t",
    type: "user_message",
    data: { text: "still waiting", inboxConsumed: true, inboxQueuedSeq: 1, clientMessageId: "web-q1" },
  }
  const legacy = event(3, "old queue row")
  assert.equal(isInboxQueuedMessage(queued), true)
  assert.equal(isInboxUserMessage(queued), false)
  assert.equal(isInboxUserMessage(delivered), false, "the materialized conversation row never becomes a queue row")
  assert.deepEqual(
    inboxMessagesIn([queued, delivered, legacy], { consumedSeq: 0 }).map((entry) => [entry.seq, entry.text, entry.source]),
    [[1, "still waiting", "queued"], [3, "old queue row", "legacy"]],
  )
  assert.equal(inboxMessagesIn([queued, delivered, legacy], { consumedSeq: 0 })[0]?.clientMessageId, "web-q1")
  assert.deepEqual(inboxMessagesIn([queued, delivered, legacy], { consumedSeq: 1 }).map((entry) => entry.seq), [3])
})

test("the cursor starts at the tail of a log that never carried one, so history is not replayed", () => {
  assert.deepEqual(inboxCursorIn(undefined, 12), { consumedSeq: 12 }, "an old library starts where its log ends")
  assert.deepEqual(inboxCursorIn(undefined, -1), { consumedSeq: -1 }, "an empty log consumes nothing yet")
  assert.deepEqual(inboxCursorIn("7", 12), { consumedSeq: 7 }, "a stored cursor wins over the tail")
  assert.deepEqual(inboxCursorIn(" 9 ", 12), { consumedSeq: 9 })
  assert.deepEqual(inboxCursorIn("nonsense", 12), { consumedSeq: 12 }, "a broken row falls back to the tail")
  assert.equal(inboxTailSeq([]), -1)
  assert.equal(inboxTailSeq([{ seq: 3 }, { seq: 8 }, { seq: 5 }]), 8)
})

test("one message is handed over as it was typed", () => {
  const batch = coalesceInboxMessages([message(4, "look at [image:/tmp/a.png]")])
  assert.deepEqual(batch, {
    ids: ["ev-4"],
    seqs: [4],
    toSeq: 4,
    toId: "ev-4",
    text: "look at [image:/tmp/a.png]",
    single: true,
  })
})

test("several messages merge into one input that keeps every seq, stamp and attachment marker", () => {
  const batch = coalesceInboxMessages([
    message(7, "the third [file:/tmp/c.txt]"),
    message(3, "the first [image:/tmp/a.png]"),
    message(5, "the second [image:/tmp/b.png]"),
  ])
  assert.ok(batch !== undefined)
  assert.equal(batch.single, false)
  assert.deepEqual(batch.seqs, [3, 5, 7], "oldest first, whatever order they were handed over in")
  assert.deepEqual(batch.ids, ["ev-3", "ev-5", "ev-7"])
  assert.equal(batch.toSeq, 7)
  assert.equal(batch.toId, "ev-7")
  assert.match(batch.text, /^3 messages arrived/)
  for (const [seq, text] of [
    [3, "the first [image:/tmp/a.png]"],
    [5, "the second [image:/tmp/b.png]"],
    [7, "the third [file:/tmp/c.txt]"],
  ] as const) {
    assert.ok(batch.text.includes(`[seq ${seq} · 2026-01-01T00:00:0${seq}.000Z]\n${text}`), `${seq} keeps its stamp and text`)
  }
  assert.ok(batch.text.indexOf("[seq 3") < batch.text.indexOf("[seq 5"), "the merged text reads oldest first")
  assert.ok(batch.text.indexOf("[seq 5") < batch.text.indexOf("[seq 7"))
  assert.equal(coalesceInboxMessages([]), undefined)
})

test("the pressure rule refuses the message that would pass the limit", () => {
  assert.equal(inboxBackpressureReached(0, 32), false)
  assert.equal(inboxBackpressureReached(31, 32), false)
  assert.equal(inboxBackpressureReached(32, 32), true)
  assert.equal(inboxBackpressureReached(33, 32), true)
  assert.equal(inboxBackpressureReached(5, 0), false, "no limit means no refusal")
  assert.equal(DEFAULT_MAX_INBOX_PENDING, 32)
})

test("an idempotency key lands on the seq it already queued", () => {
  const first = inboxIdempotencyRecorded([], "k1", 4, 0)
  assert.deepEqual(first, [{ key: "k1", seq: 4 }])
  assert.deepEqual(inboxIdempotencyHit(first, "k1"), { key: "k1", seq: 4 })
  assert.equal(inboxIdempotencyHit(first, "k2"), undefined)
  assert.equal(inboxIdempotencyHit(first, undefined), undefined)
  assert.equal(inboxIdempotencyHit(first, ""), undefined)
  assert.deepEqual(inboxIdempotencyRecorded(first, "k1", 9, 0), [{ key: "k1", seq: 9 }], "a key holds one seq")
  assert.deepEqual(inboxIdempotencyRecorded(first, undefined, 9, 0), first, "no key changes nothing")
})

test("the idempotency window drops consumed keys and cannot grow past its cap", () => {
  const entries = [
    { key: "gone", seq: 1 },
    { key: "live", seq: 5 },
  ]
  assert.deepEqual(inboxIdempotencyKept(entries, 3), [{ key: "live", seq: 5 }])
  const many = Array.from({ length: INBOX_IDEMPOTENCY_WINDOW + 10 }, (_, index) => ({ key: `k${index}`, seq: index }))
  const kept = inboxIdempotencyKept(many, -1)
  assert.equal(kept.length, INBOX_IDEMPOTENCY_WINDOW)
  assert.equal(kept[0]?.key, "k10", "the newest keys survive")
  assert.equal(inboxIdempotencyKept(many, -1, 3).length, 3)
})

test("the stored records survive a round trip and shrug off junk", () => {
  assert.deepEqual(inboxIdempotencyOf(inboxIdempotencyText([{ key: "a", seq: 2 }])), [{ key: "a", seq: 2 }])
  assert.deepEqual(inboxIdempotencyOf(undefined), [])
  assert.deepEqual(inboxIdempotencyOf("not json"), [])
  assert.deepEqual(inboxIdempotencyIn([{ key: "", seq: 1 }, { key: "b" }, { key: "c", seq: 3 }, 7]), [
    { key: "c", seq: 3 },
  ])
  assert.deepEqual(inboxCancellationsOf(inboxCancellationsText([5, 3, 5])), [3, 5])
  assert.deepEqual(inboxCancellationsOf(undefined), [])
  assert.deepEqual(inboxCancellationsIn(["3", 4, Number.NaN]), [4])
  assert.deepEqual(inboxCancellationsKept([2, 6, 9], 6), [9], "a consumed cancellation is dropped")
})
