import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import type { EntryRecord } from "@earendil-works/pi-durable"
import type { EventDraft } from "../../src/engine/log.ts"
import { engineProjectionFile } from "../../src/engine/durable/paths.ts"
import { projectEntries, readProjectionState } from "../../src/engine/durable/project.ts"
import type { SessionEvent } from "../../src/engine/types.ts"

interface Sink {
  failOn?: string
  events(): SessionEvent[]
  append(event: EventDraft): SessionEvent
}

function sinkOf(): Sink {
  let seq = -1
  const events: SessionEvent[] = []
  const sink: Sink = {
    events: () => events,
    append: (event) => {
      const message = event.type === "error" ? event.data.message : ""
      if (sink.failOn !== undefined && message.includes(sink.failOn)) throw new Error("disk full")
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
