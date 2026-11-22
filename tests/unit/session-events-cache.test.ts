import assert from "node:assert/strict"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import { DatabaseSync } from "node:sqlite"
import {
  __setEventsIncrementalForTests,
  closeStore,
  createSession,
  openSession,
  resolvePaths,
  storeFile,
  syncEvent,
  type Session,
} from "../../src/engine/log.ts"
import {
  __resetSlowOpForTests,
  __setSlowThresholdForTests,
  flushSlowOps,
  setSlowOpEnabled,
  setSlowOpSink,
} from "../../src/server/slow-op.ts"
import type { SessionEvent } from "../../src/engine/types.ts"

const LOG_ID = "main"
const dirs: string[] = []
const captured: string[] = []

after(async () => {
  closeStore()
  for (const dir of dirs) await rm(dir, { recursive: true, force: true })
})

async function tempHome(): Promise<string> {
  const home = await mkdtemp(path.join(tmpdir(), "ctrl-events-cache-"))
  dirs.push(home)
  return home
}

function texts(events: SessionEvent[]): string[] {
  return events.map((event) => (event.type === "user_message" ? event.data.text : event.type))
}

function externalAppend(home: string, seq: number, text: string): void {
  const db = new DatabaseSync(storeFile(resolvePaths(home)))
  try {
    db.prepare(
      "INSERT INTO events(session_id, seq, id, ts, type, data_json) VALUES (?, ?, ?, ?, ?, ?)",
    ).run(LOG_ID, seq, `external-${seq}`, new Date().toISOString(), "user_message", JSON.stringify({ text }))
  } finally {
    db.close()
  }
}

async function seededHome(): Promise<{ home: string; session: Session }> {
  const home = await tempHome()
  return { home, session: createSession({ sessionId: LOG_ID, home, cwd: "/w", model: "m/one" }) }
}

function parseMeta(line: string | undefined): Record<string, string> {
  const meta: Record<string, string> = {}
  if (line === undefined) return meta
  const at = line.indexOf("ms ")
  if (at < 0) return meta
  for (const part of line.slice(at + 3).split(" ")) {
    const split = part.indexOf("=")
    if (split > 0) meta[part.slice(0, split)] = part.slice(split + 1)
  }
  return meta
}

function capture<T>(fn: () => T): { result: T; meta: Record<string, string>; reads: number; ms: number } {
  __resetSlowOpForTests()
  captured.length = 0
  setSlowOpSink((line) => captured.push(line))
  __setSlowThresholdForTests(0)
  setSlowOpEnabled(true)
  try {
    const started = process.hrtime.bigint()
    const result = fn()
    const ms = Number(process.hrtime.bigint() - started) / 1e6
    flushSlowOps()
    const lines = captured.filter((line) => line.startsWith("slow: events.read "))
    return { result, meta: parseMeta(lines.at(-1)), reads: lines.length, ms }
  } finally {
    __resetSlowOpForTests()
  }
}

function bulky(label: string): string {
  return `${label} ${"z".repeat(1200)}`
}

function seed(session: Session, count: number): void {
  for (let index = 0; index < count; index++) session.appendUserMessage(bulky(`seed-${index}`))
}

function ids(events: SessionEvent[]): string[] {
  return events.map((event) => event.id)
}

function has(events: SessionEvent[], prefix: string): boolean {
  return events.some((event) => event.type === "user_message" && event.data.text.startsWith(prefix))
}

function seqIsIndex(events: SessionEvent[]): boolean {
  return events.every((event, index) => event.seq === index)
}

function externalExec(home: string, sql: string, ...values: (string | number)[]): void {
  const db = new DatabaseSync(storeFile(resolvePaths(home)))
  try {
    db.prepare(sql).run(...values)
  } finally {
    db.close()
  }
}

function localWrite(home: string, sessionId: string, seq: number, text: string, ts = new Date().toISOString()): void {
  syncEvent(resolvePaths(home), sessionId, {
    id: `local-${seq}`,
    seq,
    ts,
    type: "user_message",
    data: { text },
  })
}

function coldEvents(home: string, sessionId = LOG_ID): SessionEvent[] {
  closeStore()
  return openSession(sessionId, { home }).events()
}

test("a local append is visible through events() right away", async () => {
  const { session } = await seededHome()
  session.events()
  session.appendUserMessage("first")
  assert.deepEqual(texts(session.events()), ["session_created", "first"], "the snapshot is dropped on append")
  session.appendUserMessage("second")
  assert.deepEqual(texts(session.events()), ["session_created", "first", "second"])
})

test("an event written by another sqlite connection is visible through events()", async () => {
  const { home, session } = await seededHome()
  const before = session.events()
  assert.deepEqual(texts(before), ["session_created"])

  externalAppend(home, before.length, "from another process")
  assert.deepEqual(texts(session.events()), ["session_created", "from another process"])
  assert.deepEqual(texts(openSession(LOG_ID, { home }).events()), ["session_created", "from another process"])
})

test("an event appended to the log file alone is visible through events()", async () => {
  const { home, session } = await seededHome()
  const before = session.events()
  const record = {
    id: "file-only",
    seq: before.length,
    ts: new Date().toISOString(),
    type: "user_message",
    data: { text: "written straight to the log" },
  }
  await writeFile(resolvePaths(home).eventsFile(LOG_ID), `${JSON.stringify(record)}\n`, { flag: "a" })
  assert.deepEqual(texts(session.events()), ["session_created", "written straight to the log"])
})

test("an unchanged log is served from the cache instead of being replayed", async () => {
  const { session } = await seededHome()
  session.appendUserMessage("cached")
  const first = session.events()
  const second = session.events()
  assert.deepEqual(second, first, "content is identical")
  assert.notEqual(second, first, "each call hands out its own array")
  assert.equal(second[0], first[0], "the same event objects are reused, so the log was not re-read")
})

test("a caller that rearranges or extends the result cannot poison the cache", async () => {
  const { session } = await seededHome()
  session.appendUserMessage("one")
  session.appendUserMessage("two")
  const expected = texts(session.events())

  const handedOut = session.events()
  handedOut.reverse()
  handedOut.push({ ...handedOut[0]! })
  handedOut.splice(0, 1)
  handedOut[0] = handedOut[handedOut.length - 1]!

  assert.deepEqual(texts(session.events()), expected)
  assert.deepEqual(texts(session.events()), expected)
})

test("a cache hit carries the same events as a cold replay", async () => {
  const { home, session } = await seededHome()
  session.appendUserMessage("before")
  session.events()
  session.appendUserMessage("after")

  const hit = session.events()
  assert.ok(texts(hit).includes("after"))
  assert.ok(texts(session.events()).includes("after"))

  closeStore()
  const cold = openSession(LOG_ID, { home })
  assert.deepEqual(cold.events(), hit, "the cached snapshot matches a freshly replayed log")
})

test("meta() is cheap and does not disturb the events snapshot", async () => {
  const { home, session } = await seededHome()
  session.appendUserMessage("kept")
  const events = session.events()
  const meta = session.meta()
  assert.equal(meta.eventCount, 2)
  assert.equal(meta.lastSeq, 1)
  assert.equal(meta.model, "m/one")
  assert.equal(meta.cwd, "/w")
  assert.deepEqual(texts(session.events()), texts(events), "writing meta.json does not invalidate the snapshot")
  const written = JSON.parse(await readFile(resolvePaths(home).metaFile(LOG_ID), "utf8"))
  assert.equal(written.eventCount, 2)
  assert.equal(written.sessionId, LOG_ID)
})

test("an incremental read matches a full replay row for row and only parses the appended rows", async () => {
  const { home, session } = await seededHome()
  seed(session, 320)
  const first = capture(() => session.events())
  assert.equal(first.reads, 1)
  assert.equal(first.meta.cache, "miss")
  assert.equal(first.meta.rows, "321")
  assert.equal(first.meta.afterSeq, "none")
  const full = first.result

  let incremental = full
  for (let round = 0; round < 3; round++) {
    const step = capture(() => {
      session.appendUserMessage(bulky(`fresh-${round}`))
      return session.events()
    })
    assert.equal(step.meta.cache, "grow", "the append is answered by the incremental statement")
    assert.equal(step.meta.rows, "1", "the incremental read only selects the appended row")
    assert.equal(step.meta.afterSeq, String(incremental.length - 1))
    assert.equal(step.result.length, incremental.length + 1)
    assert.equal(step.result[0], full[0], "the cached rows are reused instead of being parsed again")
    assert.equal(has(step.result, `fresh-${round}`), true)
    incremental = step.result
  }

  assert.ok(seqIsIndex(incremental))
  assert.deepStrictEqual(incremental.slice(0, full.length), full)
  assert.deepStrictEqual(incremental, coldEvents(home))
})

test("the incremental switch off returns the same array while reading every row again", async () => {
  const { home, session } = await seededHome()
  const bumper = createSession({ sessionId: "bumper", home })
  seed(session, 40)
  const warm = capture(() => session.events()).result
  session.appendUserMessage(bulky("grown"))
  bumper.appendUserMessage("bump")
  const incremental = capture(() => session.events())
  assert.equal(incremental.meta.cache, "grow")
  assert.equal(incremental.meta.rows, "1")

  __setEventsIncrementalForTests(false)
  try {
    bumper.appendUserMessage("bump-again")
    const off = capture(() => session.events())
    assert.equal(off.meta.cache, "miss", "the switch forces the whole-table statement")
    assert.equal(off.meta.afterSeq, "none")
    assert.equal(off.meta.rows, String(warm.length + 1))
    assert.deepStrictEqual(off.result, incremental.result)
  } finally {
    __setEventsIncrementalForTests(true)
  }
  assert.deepStrictEqual(coldEvents(home), incremental.result)
})

test("a row deleted from the middle of the cached range forces a full replay instead of stale data", async () => {
  const { home, session } = await seededHome()
  seed(session, 40)
  const warm = capture(() => session.events()).result
  const victim = warm[20]!
  externalExec(home, "DELETE FROM events WHERE session_id = ? AND seq = ?", LOG_ID, 20)
  const after = capture(() => session.events())
  assert.equal(after.meta.cache, "miss", "the count check rejects the prefix and the whole table is read")
  assert.equal(after.result.length, warm.length - 1)
  assert.equal(ids(after.result).includes(victim.id), false, "the deleted row is not served from the snapshot")
  assert.ok(seqIsIndex(after.result))
  assert.deepStrictEqual(after.result, coldEvents(home))
})

test("a rewritten last cached row is caught by the tail probe instead of being served stale", async () => {
  const { home, session } = await seededHome()
  const bumper = createSession({ sessionId: "bumper", home })
  seed(session, 10)
  const warm = capture(() => session.events()).result
  const tail = warm.at(-1)!
  const retimed = "2020-01-01T00:00:00.000Z"
  localWrite(home, LOG_ID, tail.seq, "rewritten", retimed)
  bumper.appendUserMessage("bump")
  const after = capture(() => session.events())
  assert.equal(after.meta.cache, "miss", "the tail id/ts/type probe rejects the prefix")
  const rewritten = after.result.at(-1)!
  assert.equal(rewritten.ts, retimed, "the timestamp the table holds is what is returned")
  assert.notEqual(rewritten.id, tail.id)
  assert.ok(seqIsIndex(after.result))
  assert.deepStrictEqual(after.result, coldEvents(home))
})

test("a gap in the table seq never shifts the returned seq index", async () => {
  const { home, session } = await seededHome()
  const bumper = createSession({ sessionId: "bumper", home })
  seed(session, 20)
  const warm = capture(() => session.events()).result
  const watermark = warm.length - 1
  localWrite(home, LOG_ID, watermark + 2, "after-the-gap")
  localWrite(home, LOG_ID, watermark + 3, "after-the-gap-two")
  bumper.appendUserMessage("bump")
  const grown = capture(() => session.events())
  assert.equal(grown.meta.cache, "grow")
  assert.equal(grown.meta.rows, "2", "only the two rows past the watermark are read")
  assert.equal(grown.meta.afterSeq, String(watermark))
  assert.equal(grown.result.length, warm.length + 2)
  assert.equal(grown.result[0], warm[0])
  assert.ok(seqIsIndex(grown.result), "positions stay contiguous although the table seq has a gap")
  assert.equal(grown.result[warm.length]!.seq, warm.length, "the returned seq is the position, not the table column")
  assert.deepStrictEqual(grown.result, coldEvents(home))
})

test("a read with no new rows reports zero parsed rows and keeps the snapshot stable", async () => {
  const { home, session } = await seededHome()
  const bumper = createSession({ sessionId: "bumper", home })
  seed(session, 5)
  const warm = capture(() => session.events()).result
  bumper.appendUserMessage("bump")
  const idle = capture(() => session.events())
  assert.equal(idle.meta.cache, "grow")
  assert.equal(idle.meta.rows, "0", "the append-free read selects no rows at all")
  assert.equal(idle.meta.afterSeq, String(warm.length - 1))
  assert.deepStrictEqual(idle.result, warm)
  assert.notEqual(idle.result, warm, "the caller still gets its own array")
  assert.equal(idle.result[0], warm[0], "nothing is parsed again")

  const again = capture(() => session.events())
  assert.equal(again.reads, 0, "the refreshed snapshot is answered from the cache alone")
  assert.deepStrictEqual(again.result, warm)
  assert.deepStrictEqual(coldEvents(home), warm)
})

test("the array handed out after an incremental read cannot poison the snapshot", async () => {
  const { home, session } = await seededHome()
  seed(session, 5)
  session.events()
  session.appendUserMessage(bulky("one"))
  const grown = session.events()
  const expected = texts(grown)
  grown.reverse()
  grown.push({ ...grown[0]! })
  grown[0] = grown[grown.length - 1]!
  assert.deepStrictEqual(texts(session.events()), expected)
  assert.deepStrictEqual(texts(coldEvents(home)), expected)
})

test("two sessions appending in turn never pick up each other's rows", async () => {
  const home = await tempHome()
  const session = createSession({ sessionId: LOG_ID, home, cwd: "/w", model: "m/one" })
  const other = createSession({ sessionId: "other", home, cwd: "/w", model: "m/one" })
  seed(session, 5)
  other.appendUserMessage(bulky("other-one"))
  const first = capture(() => session.events())
  assert.equal(has(first.result, "other-one"), false)
  other.appendUserMessage(bulky("other-two"))
  session.appendUserMessage(bulky("mine-two"))
  const second = capture(() => session.events())
  assert.equal(second.meta.cache, "grow")
  assert.equal(second.meta.rows, "1")
  assert.equal(second.meta.afterSeq, String(first.result.length - 1))
  assert.equal(has(second.result, "mine-two"), true)
  assert.equal(has(second.result, "other-"), false)
  assert.deepStrictEqual(second.result, coldEvents(home))
  const otherEvents = coldEvents(home, "other")
  assert.deepStrictEqual(texts(otherEvents).slice(0, 1), ["session_created"])
  assert.deepStrictEqual(texts(otherEvents).slice(1), [bulky("other-one"), bulky("other-two")])
  assert.equal(has(otherEvents, "mine-two"), false)
})
