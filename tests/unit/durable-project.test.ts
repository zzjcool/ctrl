import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import type { EntryRecord } from "@earendil-works/pi-durable"
import type { EventDraft } from "../../src/engine/log.ts"
import { engineProjectionFile } from "../../src/engine/durable/paths.ts"
import { PROJECTION_VERSION, projectEntries, readProjectionState, writeProjectionState } from "../../src/engine/durable/project.ts"
import type { SessionEvent } from "../../src/engine/types.ts"

interface Sink {
  failOn?: string
  failOnSuffix?: string
  fullScans: number
  windows: number[]
  events(): SessionEvent[]
  eventsFrom(from: number): SessionEvent[]
  lastSeq(): number
  append(event: EventDraft): SessionEvent
}

function sinkOf(): Sink {
  let seq = -1
  const events: SessionEvent[] = []
  const sink: Sink = {
    fullScans: 0,
    windows: [],
    events: () => {
      sink.fullScans += 1
      return events
    },
    eventsFrom: (from) => {
      sink.windows.push(from)
      return events.filter((event) => event.seq >= from)
    },
    lastSeq: () => events.reduce((max, event) => Math.max(max, event.seq), -1),
    append: (event) => {
      const message = event.type === "error" ? event.data.message : ""
      if (sink.failOn !== undefined && message.includes(sink.failOn)) throw new Error("disk full")
      if (sink.failOnSuffix !== undefined && String(event.id).endsWith(sink.failOnSuffix)) throw new Error("disk full")
      seq += 1
      const full = {
        ...event,
        id: event.id ?? `evt-${seq}`,
        seq,
        at: new Date(0).toISOString(),
        sessionId: "unit",
      } as unknown as SessionEvent
      events.push(full)
      return full
    },
  }
  return sink
}

function entry(id: number, message: string): EntryRecord {
  return { id, kind: "ctrl.error", data: { message, fatal: false } } as unknown as EntryRecord
}

function assistantEntry(id: number, text: string, callId: string): EntryRecord {
  return {
    id,
    kind: "pi.assistant",
    model: [
      {
        role: "assistant",
        content: [
          { type: "text", text },
          { type: "toolCall", id: callId, name: "echo", arguments: { text } },
        ],
      },
    ],
  } as unknown as EntryRecord
}

function compactionEntry(id: number, head: number, summary: string): EntryRecord {
  return {
    id,
    kind: "pi.compaction",
    head,
    model: [{ role: "user", content: [{ type: "text", text: summary }], timestamp: 2 }],
    data: { summary, firstKeptSeq: 0 },
  } as unknown as EntryRecord
}

function userEntry(id: number, text: string, logged: string): EntryRecord {
  return {
    id,
    kind: "ctrl.user",
    data: { text, logged },
  } as unknown as EntryRecord
}

test("a compaction whose head is an already logged user entry maps to that user event", () => {
  const home = mkdtempSync(path.join(tmpdir(), "ctrl-project-"))
  const sink = sinkOf()
  const earlier = userEntry(1, "the earlier question", "logged-earlier")
  const first = projectEntries({ home, entries: [earlier], target: sink })
  assert.equal(first.errors.length, 0)
  const userEvent = sink.events()[0]
  assert.ok(userEvent !== undefined && userEvent.type === "user_message")
  assert.equal(userEvent.id, "logged-earlier")

  const second = projectEntries({
    home,
    entries: [earlier, compactionEntry(3, 1, "the summary")],
    target: sink,
  })

  assert.equal(second.errors.length, 0, "the logged user head is found without a projected id")
  assert.equal(second.appended, 1)
  assert.equal(second.state.durableSeq, 3)
  const compaction = sink.events().find((event) => event.type === "compaction")
  assert.ok(compaction !== undefined)
  assert.deepEqual(compaction.type === "compaction" ? compaction.data : null, {
    summary: "the summary",
    firstKeptSeq: userEvent.seq,
  })
})

test("a compaction head in an earlier entry still maps after an incremental cursor", () => {
  const home = mkdtempSync(path.join(tmpdir(), "ctrl-project-"))
  const sink = sinkOf()
  projectEntries({ home, entries: [entry(1, "kept entry")], target: sink })

  sink.fullScans = 0
  sink.windows.length = 0
  const result = projectEntries({ home, entries: [entry(1, "kept entry"), compactionEntry(2, 1, "the summary")], target: sink })

  assert.equal(result.errors.length, 0, "the compaction head is found across the whole log")
  assert.equal(result.appended, 1)
  assert.equal(result.state.durableSeq, 2)
  assert.equal(sink.fullScans, 1, "a pending compaction rescans the log for its head")
  assert.deepEqual(sink.windows, [])
  const compaction = sink.events().find((event) => event.type === "compaction")
  assert.ok(compaction)
  assert.deepEqual(compaction.type === "compaction" ? compaction.data : null, { summary: "the summary", firstKeptSeq: 0 })
})

test("a failed projection keeps the high-water mark before the failed entry", () => {
  const home = mkdtempSync(path.join(tmpdir(), "ctrl-project-"))
  const sink = sinkOf()
  sink.failOn = "boom"
  const entries = [entry(1, "one"), entry(2, "boom"), entry(3, "three")]

  const first = projectEntries({ home, entries, target: sink })

  assert.equal(first.errors.length, 1)
  assert.equal(first.appended, 2)
  assert.equal(first.state.durableSeq, 1)
  assert.deepEqual(
    sink.events().map((event) => event.type === "error" && event.data.message),
    ["one", "three"],
  )
  assert.equal(readProjectionState(engineProjectionFile(home)).durableSeq, 1)
})

test("a retry after the failure projects the failed entry once and advances", () => {
  const home = mkdtempSync(path.join(tmpdir(), "ctrl-project-"))
  const sink = sinkOf()
  const entries = [entry(1, "one"), entry(2, "boom"), entry(3, "three")]
  sink.failOn = "boom"
  projectEntries({ home, entries, target: sink })

  sink.failOn = undefined
  const second = projectEntries({ home, entries, target: sink })

  assert.equal(second.errors.length, 0)
  assert.equal(second.appended, 1)
  assert.equal(second.skipped, 1)
  assert.equal(second.state.durableSeq, 3)
  assert.deepEqual(
    sink.events().map((event) => event.type === "error" && event.data.message),
    ["one", "three", "boom"],
  )
  assert.deepEqual(
    sink.events().map((event) => event.seq),
    [0, 1, 2],
  )
})

test("a second projection reads only the events past the cursor", () => {
  const home = mkdtempSync(path.join(tmpdir(), "ctrl-project-"))
  const sink = sinkOf()
  projectEntries({ home, entries: [entry(1, "one")], target: sink })

  const first = readProjectionState(engineProjectionFile(home))
  assert.equal(first.goodSeq, 0, "the cursor sits on the last projected event")
  assert.equal(sink.fullScans, 1, "the first pass has to read the log once")

  sink.fullScans = 0
  sink.windows.length = 0
  const second = projectEntries({ home, entries: [entry(1, "one"), entry(2, "two")], target: sink })

  assert.equal(second.appended, 1)
  assert.deepEqual(sink.windows, [first.goodSeq + 1], "the pass starts right after the cursor")
  assert.equal(sink.fullScans, 0, "the log is not scanned from the top again")
  assert.equal(readProjectionState(engineProjectionFile(home)).goodSeq, 1, "the cursor moved to the new event")

  sink.windows.length = 0
  const third = projectEntries({ home, entries: [entry(1, "one"), entry(2, "two")], target: sink })
  assert.equal(third.appended, 0, "nothing new is projected twice")
  assert.deepEqual(sink.windows, [2], "an idle pass asks for the empty tail only")
})

test("a cursor past the end of the log rescans instead of appending a second copy", () => {
  const home = mkdtempSync(path.join(tmpdir(), "ctrl-project-"))
  const sink = sinkOf()
  projectEntries({ home, entries: [entry(1, "one")], target: sink })
  writeProjectionState(engineProjectionFile(home), {
    version: PROJECTION_VERSION,
    token: "stale",
    durableSeq: 1,
    entrySeq: 99,
    goodSeq: 99,
  })

  sink.windows.length = 0
  sink.fullScans = 0
  const result = projectEntries({ home, entries: [entry(1, "one")], target: sink })

  assert.equal(sink.fullScans, 1, "a cursor beyond the log is a stale cursor: read the whole log")
  assert.deepEqual(sink.windows, [], "no window is read from a cursor that outruns the log")
  assert.equal(result.appended, 0)
  assert.equal(sink.events().length, 1, "the projected event is not written twice")
  assert.equal(readProjectionState(engineProjectionFile(home)).goodSeq, 0, "the cursor is clamped to the log")
})

test("a half-written entry holds the cursor so its drafts are not repeated", () => {
  const home = mkdtempSync(path.join(tmpdir(), "ctrl-project-"))
  const sink = sinkOf()
  const entries = [assistantEntry(1, "thinking out loud", "c1")]
  sink.failOnSuffix = "-call-c1"

  const first = projectEntries({ home, entries, target: sink })

  assert.equal(first.errors.length, 1)
  assert.equal(sink.events().length, 1, "only the assistant draft landed")
  assert.equal(readProjectionState(engineProjectionFile(home)).goodSeq, -1, "the cursor stays behind the half-written entry")

  sink.failOnSuffix = undefined
  const second = projectEntries({ home, entries, target: sink })

  assert.equal(second.appended, 1, "the missing draft is written now")
  assert.equal(second.skipped, 1, "the draft that already landed is recognised, not repeated")
  assert.deepEqual(
    sink.events().map((event) => event.id.replace(/^durable-[a-z0-9]+-/u, "")),
    ["1", "1-call-c1"],
    "the assistant draft exists once",
  )
  assert.equal(readProjectionState(engineProjectionFile(home)).goodSeq, 1)
})
