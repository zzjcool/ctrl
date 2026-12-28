import assert from "node:assert/strict"
import { test } from "node:test"
import { EVENT_TYPE_NAMES, EVENT_TYPES, isSessionEventShape } from "../../src/kernel/events/schema.ts"
import { EVENT_VERSION, EventVersionError, eventVersionOf, versionedEvent } from "../../src/kernel/events/version.ts"
import { maxTableSeqOf, parseRegion, recordLine } from "../../src/kernel/events/rows.ts"
import { resumePointOf } from "../../src/kernel/events/repair.ts"
import { LAZY_EVENT_DATA, isLazyEvent } from "../../src/kernel/events/lazy.ts"
import type { SessionEventType } from "../../src/engine/types.ts"

const ENVELOPE = { id: "evt-1", seq: 1, ts: "2026-12-01T00:00:00.000Z" }

const BODIES: Record<SessionEventType, unknown> = {
  session_created: { cwd: "/tmp", model: "workbuddy/hy4-preview-ioa" },
  user_message: { text: "看一下这一行" },
  queued_message: { text: "排队中的一行" },
  assistant_message: { text: "看完了" },
  assistant_pending: { model: "workbuddy/hy4-preview-ioa", step: 2 },
  tool_call: { callId: "call-1", name: "read", args: { path: "/tmp/x" } },
  tool_result: { callId: "call-1", name: "read", ok: true, output: "x" },
  memory_write: { memoryId: "mem-1", kind: "fact", text: "f" },
  memory_recall: { memoryIds: ["mem-1"], query: "f" },
  compaction: { summary: "so far", firstKeptSeq: 3 },
  focus_notice: {
    focusId: "foc-1",
    kind: "done",
    title: "把 cards 投影补上",
    summary: "worker 回来时只写一条 focus_notice",
    jobId: "20261201T000000Z-ab12cd",
    evidence: ["worker finished"],
  },
  error: { message: "boom", fatal: false },
}

function event(type: string, data: unknown, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { ...ENVELOPE, ...extra, type, data }
}

function regionOf(text: string) {
  const parsed = parseRegion(Buffer.from(text, "utf8"))
  return { ...parsed, records: parsed.records.length }
}

test("the guard accepts one well-formed event of every known type", () => {
  assert.deepEqual([...EVENT_TYPES].sort(), [...EVENT_TYPE_NAMES].sort(), "the set and the name list agree")
  assert.deepEqual(Object.keys(BODIES).sort(), [...EVENT_TYPE_NAMES].sort(), "every event type has a sample")
  for (const [type, data] of Object.entries(BODIES)) {
    assert.equal(isSessionEventShape(event(type, data)), true, `${type} is valid`)
  }
})

test("fields the guard does not know about ride along without failing it", () => {
  assert.equal(isSessionEventShape(event("user_message", { text: "hi", voice: "note", clientMessageId: "web-1" }, { trace: "t-1" })), true)
  assert.equal(isSessionEventShape(event("queued_message", { text: "hi", clientMessageId: "web-1" })), true)
  assert.equal(isSessionEventShape(event("error", { message: "m", fatal: true }, { v: undefined })), true)
  assert.equal(isSessionEventShape({ ...event("user_message", { text: "hi" }), data: { text: "hi", extra: [1, 2] } }), true)
})

test("a record that is short of a field, or mistypes one, is refused", () => {
  const withoutId = { id: undefined, seq: 1, ts: ENVELOPE.ts, type: "user_message", data: { text: "hi" } }
  const cases: Array<[string, unknown]> = [
    ["not an object", "user_message"],
    ["null", null],
    ["a number", 42],
    ["no id", withoutId],
    ["a numeric id", event("user_message", { text: "hi" }, { id: 1 })],
    ["a numeric seq", event("user_message", { text: "hi" }, { seq: "1" })],
    ["a seq of NaN", event("user_message", { text: "hi" }, { seq: Number.NaN })],
    ["no ts", { id: "evt-1", seq: 1, type: "user_message", data: { text: "hi" } }],
    ["an unknown type", event("tool_banter", { text: "hi" })],
    ["no data", { ...ENVELOPE, type: "user_message" }],
    ["null data", event("user_message", null)],
    ["a session without a model", event("session_created", { cwd: "/tmp" })],
    ["a user message without text", event("user_message", {})],
    ["a user message with an empty client id", event("user_message", { text: "hi", clientMessageId: "  " })],
    ["a pending turn without a step", event("assistant_pending", { model: "m" })],
    ["a tool call without args", event("tool_call", { callId: "c", name: "read" })],
    ["a tool result with a string ok", event("tool_result", { callId: "c", name: "read", ok: "yes", output: "" })],
    ["a memory write without a kind", event("memory_write", { memoryId: "m", text: "t" })],
    ["a recall with a numeric id", event("memory_recall", { memoryIds: [1], query: "q" })],
    ["a compaction with a NaN boundary", event("compaction", { summary: "s", firstKeptSeq: Number.NaN })],
    ["an error without fatal", event("error", { message: "m" })],
  ]
  for (const [label, value] of cases) assert.equal(isSessionEventShape(value), false, label)
})

test("a version this build cannot read is refused loudly, a missing one is read as one", () => {
  const legacy = event("user_message", { text: "hi" })
  assert.equal(isSessionEventShape(legacy), true, "a versionless record from an old file still passes")
  assert.equal(eventVersionOf(legacy), 1)
  assert.equal(eventVersionOf({ v: undefined }), 1)
  for (const bad of ["1", 0, -2, 1.5, null]) {
    assert.throws(() => eventVersionOf({ v: bad }), EventVersionError, `v: ${JSON.stringify(bad)} is refused`)
  }
  assert.throws(
    () => isSessionEventShape(event("user_message", { text: "hi" }, { v: EVENT_VERSION + 1 })),
    EventVersionError,
    "a record from a newer build stops the read instead of being skipped",
  )
  assert.throws(() => eventVersionOf({ v: EVENT_VERSION + 1 }), /unsupported event version/)
})

test("a version is stamped on and a seq is normalised to the slot it was read at", () => {
  assert.deepEqual(versionedEvent({ type: "error", data: {}, seq: 2.7 }, 9), { type: "error", data: {}, seq: 2, v: 1 })
  assert.equal(versionedEvent({ seq: -1 }, 4).seq, 4, "a negative seq falls back to the slot")
  assert.equal(versionedEvent({ seq: Number.NaN }, 4).seq, 4, "a seq that is not a number falls back to the slot")
  assert.equal(versionedEvent({ seq: "12" }, 4).seq, 12, "a numeric string is read as its number")
  assert.equal(versionedEvent({ seq: 5, v: 1 }, 0).v, EVENT_VERSION)
})

test("a lazy event passes the guard without materialising its data", () => {
  const lazy: Record<string, unknown> = { ...ENVELOPE, type: "user_message", v: 1 }
  Object.defineProperty(lazy, LAZY_EVENT_DATA, { value: true, enumerable: false })
  assert.equal(isLazyEvent(lazy), true)
  assert.equal(isSessionEventShape(lazy), true, "a lazy event still passes the shape guard")
  assert.equal(isLazyEvent({ id: "x" }), false)
  assert.equal(isLazyEvent(null), false)
  assert.equal(isSessionEventShape({ ...lazy, type: "tool_banter" }), false, "the type is still checked")
})

test("the guard counts the lines it walked past and the lines it kept", () => {
  assert.deepEqual(regionOf('{"a":1}\n{"b":2}\n'), {
    records: 2,
    skipped: 0,
    bodyBytes: 16,
    keepBytes: -1,
    tailRecord: undefined,
    hasTail: false,
    hasTornTail: false,
  })
  const midGarbage = regionOf('garbage\n{"b":2}\n')
  assert.equal(midGarbage.records, 1)
  assert.equal(midGarbage.skipped, 1, "a bad line in the middle is stepped over and counted")
  assert.equal(midGarbage.keepBytes, -1, "nothing is truncated for it")
  assert.deepEqual(regionOf("\n").records, 0)
  assert.deepEqual(regionOf("").records, 0)
})

test("a torn tail is either cut back or flagged, never counted as a record", () => {
  const cut = regionOf('{"a":1}\n{"b":2}\nhalf\n')
  assert.equal(cut.records, 2)
  assert.equal(cut.skipped, 0)
  assert.equal(cut.keepBytes, 16, "a half-written last line is truncated back to the last good line")
  assert.equal(cut.hasTornTail, false)
  const torn = regionOf('{"a":1}\n{"part')
  assert.equal(torn.records, 1)
  assert.equal(torn.keepBytes, -1)
  assert.equal(torn.hasTornTail, true, "a tail with no newline after it is torn, not repairable")
  assert.equal(torn.hasTail, false)
})

test("a whole record with no newline after it is read as the tail", () => {
  const tail = regionOf('{"a":1}\n{"b":2}')
  assert.equal(tail.records, 1)
  assert.equal(tail.hasTail, true)
  assert.deepEqual(tail.tailRecord, { b: 2 })
  assert.equal(tail.hasTornTail, false)
  assert.equal(tail.keepBytes, -1)
})

test("serialising a record and parsing it back gives the same record", () => {
  const line = recordLine({ id: "evt-1", data: { text: "多行\n文本" } })
  assert.equal(line.endsWith("\n"), true)
  assert.deepEqual(JSON.parse(line), { id: "evt-1", data: { text: "多行\n文本" } })
  const parsed = regionOf(line + line)
  assert.equal(parsed.records, 2)
  assert.equal(parsed.skipped, 0)
})

test("the highest table seq is the last row, or the mark that was passed in", () => {
  assert.equal(maxTableSeqOf([{ seq: 3 }, { seq: 7 }], undefined), 7)
  assert.equal(maxTableSeqOf([], 5), 5)
  assert.equal(maxTableSeqOf([{ seq: "x" }], undefined), undefined)
  assert.equal(maxTableSeqOf([{ seq: "9" }], undefined), 9)
})

function resumeEvent(type: string, seq: number, data: Record<string, unknown> = {}): { seq: number; type: string; data: Record<string, unknown> } {
  return { seq, type, data }
}

test("the resume point is read from open calls and an unanswered pending turn", () => {
  assert.deepEqual(resumePointOf([]), { kind: "empty" })
  const clean = [resumeEvent("user_message", 0, { text: "hi" }), resumeEvent("assistant_message", 1, { text: "ok" })]
  assert.deepEqual(resumePointOf(clean), { kind: "clean" })

  const answered = [
    resumeEvent("tool_call", 0, { callId: "a" }),
    resumeEvent("tool_result", 1, { callId: "a" }),
    resumeEvent("assistant_pending", 2, { model: "m", step: 1 }),
    resumeEvent("assistant_message", 3, { text: "done" }),
  ]
  assert.deepEqual(resumePointOf(answered), { kind: "clean" })

  const dangling = [
    resumeEvent("tool_call", 0, { callId: "a" }),
    resumeEvent("tool_result", 1, { callId: "a" }),
    resumeEvent("tool_call", 2, { callId: "b" }),
    resumeEvent("tool_call", 3, { callId: "c" }),
  ]
  const point = resumePointOf(dangling)
  assert.equal(point.kind, "dangling_tool_call")
  assert.deepEqual(point.kind === "dangling_tool_call" ? point.toolCall : undefined, { seq: 3, type: "tool_call", data: { callId: "c" } })

  const interrupted = [
    resumeEvent("assistant_pending", 0, { model: "m", step: 1 }),
    resumeEvent("assistant_pending", 1, { model: "m", step: 2 }),
  ]
  const waiting = resumePointOf(interrupted)
  assert.equal(waiting.kind, "interrupted_turn")
  assert.deepEqual(waiting.kind === "interrupted_turn" ? waiting.pending : undefined, { seq: 1, type: "assistant_pending", data: { model: "m", step: 2 } })
})
