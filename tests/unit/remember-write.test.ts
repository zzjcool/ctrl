import assert from "node:assert/strict"
import type { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import type { AgentMemory, MemoryEntry, SessionEvent } from "../../src/engine/types.ts"
import { rememberWrite } from "../../src/engine/remember-write.ts"
import { createSqliteAgentMemory } from "../../src/memory/agent-memory.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import { getMemory } from "../../src/memory/memories.ts"

function fresh(): DatabaseSync {
  return openMemoryDb(":memory:")
}

function writeEvent(seq: number): SessionEvent {
  return {
    id: `evt-${seq}`,
    seq,
    ts: "2026-01-01T00:00:00.000Z",
    type: "memory_write",
    data: { memoryId: "mem-x", kind: "fact", text: "a memory" },
  }
}

function onlyRowId(db: DatabaseSync): string {
  const row = db.prepare("SELECT id AS id FROM memories").get()
  assert.ok(row !== undefined, "the row exists")
  return String(row.id)
}

interface Sink {
  appendMemoryWrite(input: { memoryId: string; kind: string; text: string }): SessionEvent
}

function sinkAt(seq: number): Sink {
  return { appendMemoryWrite: () => writeEvent(seq) }
}

function failingSink(): Sink {
  return {
    appendMemoryWrite() {
      throw new Error("disk full while appending the memory_write event")
    },
  }
}

test("an event that cannot be appended fails the write and keeps the row at from..from", () => {
  const db = fresh()
  try {
    const memory = createSqliteAgentMemory({ db })
    const written: string[] = []
    const remember = rememberWrite({ memory, session: failingSink(), turnSeq: 4, written })
    assert.throws(() => remember({ kind: "fact", text: "a memory whose event never landed" }), /disk full/u)
    assert.deepEqual(written, [], "a row without its event is not reported as written")
    const row = getMemory(db, onlyRowId(db))
    assert.equal(row?.text, "a memory whose event never landed", "the row itself survives")
    assert.equal(row?.sourceFrom, 4, "the start is the turn's own seq")
    assert.equal(row?.sourceTo, 4, "the end stops at the start instead of pointing at an event that never existed")

    const repaired: string[] = []
    const retry = rememberWrite({ memory, session: sinkAt(12), turnSeq: 9, written: repaired })
    const entry = retry({ kind: "fact", text: "a memory whose event never landed" })
    assert.deepEqual(repaired, [entry.id])
    assert.equal(onlyRowId(db), entry.id, "the retry absorbed the same row")
    assert.equal(getMemory(db, entry.id)?.sourceFrom, 9, "the next write repairs the range")
    assert.equal(getMemory(db, entry.id)?.sourceTo, 12)
  } finally {
    db.close()
  }
})

test("a failed backfill still reports the memory as written, with the range from before the event", () => {
  const db = fresh()
  try {
    const memory = createSqliteAgentMemory({ db })
    const broken: AgentMemory = {
      remember: memory.remember,
      setSources() {
        throw new Error("the provenance backfill blew up")
      },
    }
    const written: string[] = []
    const remember = rememberWrite({ memory: broken, session: sinkAt(11), turnSeq: 7, written })
    const entry = remember({ kind: "fact", text: "a memory that lost its backfill" })
    assert.deepEqual(written, [entry.id], "the event landed, so the write counts")
    assert.equal(entry.id, onlyRowId(db))
    const row = getMemory(db, entry.id)
    assert.equal(row?.sourceFrom, 7, "remember() already stored the turn's start")
    assert.equal(row?.sourceTo, 7, "and the backfill failure leaves the start as the end")
  } finally {
    db.close()
  }
})

test("an unknown turn seq degrades to the write event's own seq instead of inventing one", () => {
  const db = fresh()
  try {
    const memory = createSqliteAgentMemory({ db })
    const written: string[] = []
    const remember = rememberWrite({ memory, session: sinkAt(11), turnSeq: Number.NaN, written })
    const entry = remember({ kind: "fact", text: "a memory written outside a turn" })
    assert.deepEqual(written, [entry.id])
    const row = getMemory(db, entry.id)
    assert.equal(row?.sourceFrom, 11, "the range is the real memory_write event")
    assert.equal(row?.sourceTo, 11)
    const stored = db.prepare("SELECT source_from AS f, source_to AS t FROM memories WHERE id = ?").get(entry.id)
    assert.equal(stored?.f, 11)
    assert.equal(stored?.t, 11)
  } finally {
    db.close()
  }
})

test("a known turn seq hands the write to the store before the event exists", () => {
  const db = fresh()
  try {
    const memory = createSqliteAgentMemory({ db })
    const seen: Array<MemoryEntry | undefined> = []
    const guarded: AgentMemory = {
      remember(input) {
        const entry = memory.remember(input)
        seen.push(entry)
        return entry
      },
      setSources: memory.setSources,
    }
    const remember = rememberWrite({ memory: guarded, session: sinkAt(6), turnSeq: 5, written: [] })
    const entry = remember({ kind: "fact", text: "a memory with a turn behind it" })
    assert.equal(seen.length, 1)
    assert.equal(seen[0]?.seq, 5, "the store already sees the turn's seq")
    assert.equal(entry.seq, 6, "and the entry the caller gets points at the write event")
  } finally {
    db.close()
  }
})
