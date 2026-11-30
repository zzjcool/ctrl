import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import type { DatabaseSync } from "node:sqlite"
import { openMemoryDb, writeMeta } from "../../src/memory/db.ts"
import {
  DREAM_MAX_EVENTS,
  META_LAST_DREAM_SEQ,
  dreamBatch,
  lastDreamSeq,
  listDreamRuns,
  readDreamBatch,
  runDream,
  selectDreamEvents,
  type DreamLlm,
} from "../../src/memory/dream.ts"
import type { LogEvent } from "../../src/memory/events.ts"

const dirs: string[] = []

after(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true })
})

const TS = "2026-11-20T07:50:00.000Z"

async function tempHome(): Promise<string> {
  const home = await mkdtemp(path.join(tmpdir(), "ctrl-dream-incremental-"))
  dirs.push(home)
  return home
}

function clock(): () => Date {
  let at = Date.parse("2026-11-20T08:00:00.000Z")
  return () => new Date((at += 1_000))
}

function seed(db: DatabaseSync, events: LogEvent[]): void {
  const insert = db.prepare("INSERT OR REPLACE INTO events(seq, ts, type, data) VALUES (?, ?, ?, ?)")
  for (const event of events) insert.run(event.seq, event.ts ?? TS, event.type, JSON.stringify(event.data))
}

function prose(seq: number, text = `事件 ${seq}`): LogEvent {
  return { seq, ts: TS, type: "user_message", data: { text } }
}

function marker(seq: number, type = "assistant_pending"): LogEvent {
  return { seq, ts: TS, type, data: { turn: seq } }
}

function scripted(reply = "{}"): { llm: DreamLlm; prompts: string[]; calls: number[] } {
  const prompts: string[] = []
  const calls: number[] = []
  return {
    prompts,
    calls,
    llm: {
      async complete(request) {
        calls.push(1)
        prompts.push(request.messages.map((message) => message.content).join("\n\n"))
        return { text: reply }
      },
    },
  }
}

test("the dream reads only the events after its watermark, never the whole log", async () => {
  const db = openMemoryDb(":memory:")
  const agentHome = await tempHome()
  try {
    const all = Array.from({ length: 5_000 }, (_, seq) => prose(seq))
    seed(db, all)
    writeMeta(db, META_LAST_DREAM_SEQ, "4990")
    assert.equal(selectDreamEvents(db, 4990, 200).length, 9, "a SQL page stops at the end of the table")

    const { llm, prompts } = scripted()
    const result = await runDream({ db, agentHome, incremental: true, llm, now: clock() })

    assert.equal(result.error, undefined, `unexpected error: ${result.error}`)
    assert.equal(result.batchEvents, 9)
    assert.equal(result.fromSeq, 4991)
    assert.equal(result.toSeq, 4999)
    assert.match(prompts[0] ?? "", /事件 4991/)
    assert.doesNotMatch(prompts[0] ?? "", /事件 4990/, "the dreamt prefix is not in the prompt")
    assert.equal(lastDreamSeq(db), 4999)
  } finally {
    db.close()
  }
})

test("the incremental pull pages from the watermark and stops at the batch cap", () => {
  const db = openMemoryDb(":memory:")
  try {
    seed(db, Array.from({ length: 1_000 }, (_, seq) => prose(seq)))

    const first = readDreamBatch(db, -1, { pageSize: 2 })
    assert.equal(first.events.length, DREAM_MAX_EVENTS, "the cap still holds across pages")
    assert.equal(first.fromSeq, 0)
    assert.equal(first.toSeq, DREAM_MAX_EVENTS - 1)

    const later = readDreamBatch(db, 500, { pageSize: 7 })
    assert.equal(later.events.length, DREAM_MAX_EVENTS)
    assert.equal(later.fromSeq, 501)
    assert.equal(later.toSeq, 500 + DREAM_MAX_EVENTS)

    const tail = readDreamBatch(db, 990, { pageSize: 4 })
    assert.deepEqual(
      tail.events.map((event) => event.seq),
      [991, 992, 993, 994, 995, 996, 997, 998, 999],
      "only the events that exist come back",
    )
    assert.equal(tail.toSeq, 999)

    const shrunk = readDreamBatch(db, 990, { pageSize: 4, scale: 5 })
    assert.deepEqual(
      shrunk.events.map((event) => event.seq),
      [991, 992],
      "a shrunk batch still starts at the watermark",
    )
    assert.equal(shrunk.toSeq, 992)
  } finally {
    db.close()
  }
})

test("a marker-only tail reaches the watermark without a model call", async () => {
  const db = openMemoryDb(":memory:")
  const agentHome = await tempHome()
  try {
    seed(db, [marker(0), marker(1, "memory_recall"), marker(2)])
    const { llm, calls } = scripted()
    const result = await runDream({ db, agentHome, incremental: true, llm, now: clock() })

    assert.equal(calls.length, 0, "zero prose means zero token spend")
    assert.equal(result.skipped, true)
    assert.equal(result.batchEvents, 0)
    assert.equal(result.toSeq, 2)
    assert.equal(lastDreamSeq(db), 2, "the cursor still walks over the markers")
    assert.equal(listDreamRuns(db).length, 1)
  } finally {
    db.close()
  }
})

test("trailing markers after the last prose land in the same batch", async () => {
  const db = openMemoryDb(":memory:")
  const agentHome = await tempHome()
  try {
    seed(db, [prose(0), prose(1), marker(2), marker(3)])
    const { llm } = scripted()
    const result = await runDream({ db, agentHome, incremental: true, llm, now: clock() })
    assert.equal(result.batchEvents, 2)
    assert.equal(result.toSeq, 3)
    assert.equal(lastDreamSeq(db), 3)
    assert.equal(dreamBatch([prose(0), prose(1), marker(2), marker(3)], -1).toSeq, 3)
  } finally {
    db.close()
  }
})

test("a torn row in the event table is a marker, not a crash", async () => {
  const db = openMemoryDb(":memory:")
  const agentHome = await tempHome()
  try {
    db.prepare("INSERT INTO events(seq, ts, type, data) VALUES (?, ?, ?, ?)").run(0, TS, "user_message", "{not json")
    db.prepare("INSERT INTO events(seq, ts, type, data) VALUES (?, ?, ?, ?)").run(
      1,
      TS,
      "user_message",
      JSON.stringify({ text: "一整行真实的正文" }),
    )
    assert.deepEqual(selectDreamEvents(db, -1, 10).map((event) => event.seq), [0, 1])

    const { llm } = scripted()
    const result = await runDream({ db, agentHome, incremental: true, llm, now: clock() })
    assert.equal(result.error, undefined, `unexpected error: ${result.error}`)
    assert.equal(result.batchEvents, 1)
    assert.equal(result.toSeq, 1)
  } finally {
    db.close()
  }
})

test("an array-fed dream keeps working beside the incremental path", async () => {
  const db = openMemoryDb(":memory:")
  const agentHome = await tempHome()
  try {
    seed(db, [prose(0), prose(1), prose(2)])
    const { llm, prompts } = scripted()
    const result = await runDream({
      db,
      agentHome,
      events: [prose(7, "只存在于数组里的正文")],
      llm,
      now: clock(),
    })
    assert.equal(result.batchEvents, 1)
    assert.equal(result.fromSeq, 7)
    assert.equal(result.toSeq, 7)
    assert.match(prompts[0] ?? "", /只存在于数组里的正文/)
    assert.doesNotMatch(prompts[0] ?? "", /事件 0/, "the database was not read in array mode")
  } finally {
    db.close()
  }
})
