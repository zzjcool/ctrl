import assert from "node:assert/strict"
import { copyFile, mkdtemp, readFile, rename, rm, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import { DatabaseSync } from "node:sqlite"
import {
  __resetEventsReadStatsForTests,
  __setEventsIncrementalForTests,
  closeStore,
  createSession,
  eventsReadStats,
  makeUserMessage,
  openSession,
  readSessionEvents,
  readSessionEventsWindow,
  resolvePaths,
  storeFile,
  storeIdentity,
  type Session,
} from "../../src/engine/log.ts"
import {
  __cachedAgentSessionCountForTests,
  __resetAgentSessionCacheForTests,
  __setAgentSessionCacheForTests,
  agentEvents,
  CACHED_SESSIONS_MAX,
  openSessionCached,
} from "../../src/server/agent-routes.ts"
import { MAX_EVENTS_PER_CALL, pageEvents, pageEventsAt, sinceWindow } from "../../src/server/routes.ts"
import type { EventPage, EventQuery } from "../../src/server/routes.ts"
import {
  __resetSlowOpForTests,
  __setSlowThresholdForTests,
  flushSlowOps,
  setSlowOpEnabled,
  setSlowOpSink,
} from "../../src/shared/slow-op.ts"
import type { SessionEvent } from "../../src/engine/types.ts"
import { rmTree } from "../support/scratch.ts"

const LOG_ID = "main"
const dirs: string[] = []
const captured: string[] = []

after(async () => {
  closeStore()
  for (const dir of dirs) await rmTree(dir)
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

function readLines(): string[] {
  return captured.filter((line) => line.startsWith("slow: events.read ") || line.startsWith("slow: events.read.incr "))
}

function opsOf(lines: string[]): string[] {
  return lines.map((line) => line.slice("slow: ".length, line.indexOf(" ", "slow: ".length)))
}

function capture<T>(fn: () => T): { result: T; meta: Record<string, string>; reads: number; ms: number; ops: string[] } {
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
    const lines = readLines()
    return { result, meta: parseMeta(lines.at(-1)), reads: lines.length, ms, ops: opsOf(lines) }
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

function externalTouch(home: string): void {
  externalExec(home, "UPDATE sessions SET updated_at = ? WHERE session_id = ?", new Date().toISOString(), LOG_ID)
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

  const reread = capture(() => session.events())
  assert.equal(reread.reads, 0, "the refreshed snapshot is answered from the cache alone")
  assert.deepStrictEqual(reread.result, incremental)

  assert.deepStrictEqual(incremental, coldEvents(home))
})

test("the incremental switch off returns the same array while reading every row again", async () => {
  const { home, session } = await seededHome()
  seed(session, 40)
  const warm = capture(() => session.events()).result
  session.appendUserMessage(bulky("grown"))
  const incremental = capture(() => session.events())
  assert.equal(incremental.meta.cache, "grow")
  assert.equal(incremental.meta.rows, "1")

  __setEventsIncrementalForTests(false)
  try {
    externalTouch(home)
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
  assert.deepEqual(
    after.result.map((event) => event.seq),
    warm.map((event) => event.seq).filter((seq) => seq !== 20),
    "the returned seq is the table seq, so the hole the delete left is visible instead of shifting every later event",
  )
  assert.deepStrictEqual(after.result, coldEvents(home))
})

test("a rewritten last cached row is caught by the tail probe instead of being served stale", async () => {
  const { home, session } = await seededHome()
  seed(session, 10)
  const warm = capture(() => session.events()).result
  const tail = warm.at(-1)!
  const retimed = "2020-01-01T00:00:00.000Z"
  const file = resolvePaths(home).eventsFile(LOG_ID)
  const lines = (await readFile(file, "utf8")).trimEnd().split("\n")
  lines[lines.length - 1] = JSON.stringify({ ...tail, id: "rewritten", ts: retimed, data: { text: "rewritten" } })
  await writeFile(file, `${lines.join("\n")}\n`)
  const after = capture(() => session.events())
  assert.equal(after.meta.cache, "miss", "the tail id/ts/type probe rejects the prefix")
  const rewritten = after.result.at(-1)!
  assert.equal(rewritten.ts, retimed, "the timestamp the table holds is what is returned")
  assert.notEqual(rewritten.id, tail.id)
  assert.ok(seqIsIndex(after.result))
  assert.deepStrictEqual(after.result, coldEvents(home))
})

test("a gap in the table seq is carried through instead of renumbering the returned events", async () => {
  const { home, session } = await seededHome()
  seed(session, 20)
  const warm = capture(() => session.events()).result
  const watermark = warm.length - 1
  externalAppend(home, watermark + 2, "after-the-gap")
  externalAppend(home, watermark + 3, "after-the-gap-two")
  const grown = capture(() => readSessionEvents(resolvePaths(home), LOG_ID, "grow", watermark)!)
  assert.deepEqual(grown.ops, ["events.read.incr"])
  assert.equal(grown.meta.rows, "2", "only the two rows past the watermark are read")
  assert.equal(grown.meta.afterSeq, String(watermark))
  assert.deepEqual(
    grown.result.events.map((event) => event.seq),
    [watermark + 2, watermark + 3],
    "the returned seq is the stored seq, so a hole in the table is never papered over by a position",
  )
  assert.equal(grown.result.maxTableSeq, watermark + 3)

  const cached = session.events()
  assert.equal(cached.length, warm.length + 2)
  assert.deepEqual(
    cached.map((event) => event.seq),
    [...warm.map((event) => event.seq), watermark + 2, watermark + 3],
    "the warm snapshot keeps the table seq of every row it holds",
  )
  assert.equal(has(cached, "after-the-gap-two"), true)
  assert.deepStrictEqual(cached, coldEvents(home))
})

test("an append to another session leaves this snapshot warm, because the log it watches did not change", async () => {
  const { home, session } = await seededHome()
  const bumper = createSession({ sessionId: "bumper", home })
  seed(session, 5)
  const warm = capture(() => session.events()).result
  bumper.appendUserMessage("bump")
  const idle = capture(() => session.events())
  assert.equal(idle.reads, 0, "a write to another session does not force this snapshot back through sql")
  assert.deepStrictEqual(idle.result, warm)
  assert.notEqual(idle.result, warm, "the caller still gets its own array")
  assert.equal(idle.result[0], warm[0], "nothing is parsed again")
  assert.deepStrictEqual(coldEvents(home), warm)
})

test("a touched log with no new rows parses zero rows and keeps the snapshot stable", async () => {
  const { home, session } = await seededHome()
  seed(session, 5)
  const warm = capture(() => session.events()).result
  const earlier = new Date(Date.now() - 3_600_000)
  await utimes(resolvePaths(home).eventsFile(LOG_ID), earlier, earlier)
  const idle = capture(() => session.events())
  assert.equal(idle.meta.cache, "grow")
  assert.equal(idle.meta.rows, "0", "the append-free read selects no rows at all")
  assert.equal(idle.meta.afterSeq, String(warm.length - 1))
  assert.deepStrictEqual(idle.result, warm)
  assert.notEqual(idle.result, warm, "the caller still gets its own array")
  assert.equal(idle.result[0], warm[0], "nothing is parsed again")

  const again = capture(() => session.events())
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

function eventsUrl(query: string): URL {
  return new URL(`http://127.0.0.1/api/agent/events${query}`)
}

function poll(home: string, query: string): ReturnType<typeof agentEvents> {
  return agentEvents(home, eventsUrl(query))
}

function pushedDownPage(session: Session, query: EventQuery): EventPage | undefined {
  const window = sinceWindow(query)
  if (window === undefined) return undefined
  const read = session.eventsPage(window.from, window.limit)
  if (read === undefined) return undefined
  return pageEventsAt(read.events, read.total, window.from)
}

function taggedJobMessage(text: string): ReturnType<typeof makeUserMessage> {
  const draft = makeUserMessage(text)
  const tagged = draft as typeof draft & { data: { kind?: string } }
  tagged.data.kind = "job"
  return draft
}

test("the read endpoint reuses one Session instance so back-to-back polls of an unchanged log run no SQL at all", async () => {
  const { home, session } = await seededHome()
  seed(session, 40)
  __resetAgentSessionCacheForTests()
  __resetEventsReadStatsForTests()

  const first = openSessionCached(home, LOG_ID)
  assert.equal(openSessionCached(home, LOG_ID), first, "the same home and session id hand back the same instance")

  const cold = capture(() => poll(home, "?since=0"))
  assert.deepEqual(cold.ops, ["events.read"], "a cold instance is filled by one whole-table statement")
  assert.equal(cold.meta.cache, "miss")
  assert.equal(cold.meta.rows, "41")
  assert.equal(cold.result.page.total, 41)
  assert.equal(cold.result.page.events.length, 41)

  const warm = capture(() => poll(home, "?since=41"))
  assert.equal(warm.reads, 0, "an unchanged log is answered from the shared snapshot without touching sqlite")
  assert.deepEqual(warm.result.page.events, [])
  assert.equal(warm.result.page.since, 41)
  assert.equal(warm.result.page.total, 41)

  const stats = eventsReadStats()
  assert.equal(stats.full.reads, 1)
  assert.equal(stats.full.rows, 41)
  assert.equal(stats.hit.reads, 1)
  assert.equal(stats.hit.rows, 0)
  assert.equal(stats.hit.ms, 0)
  assert.equal(stats.incr.reads, 0)
  assert.equal(stats.window.reads, 0)
})

test("a poll after a turn append is answered by the incremental statement on the shared instance so rows stays at one", async () => {
  const { home, session } = await seededHome()
  seed(session, 30)
  __resetAgentSessionCacheForTests()
  const warm = capture(() => poll(home, "?since=0"))
  assert.equal(warm.meta.cache, "miss")
  const total = warm.result.page.total

  const turn = openSession(LOG_ID, { home })
  turn.appendUserMessage(bulky("written by a turn"))

  const grown = capture(() => poll(home, `?since=${total}`))
  assert.deepEqual(grown.ops, ["events.read.incr"], "the shared instance grows its snapshot instead of replaying the log")
  assert.equal(grown.meta.cache, "grow")
  assert.equal(grown.meta.rows, "1", "only the appended row is selected")
  assert.equal(grown.result.page.total, total + 1, "the new event shows up in the total the counter reads")
  assert.equal(grown.result.page.events.length, 1)
  assert.equal(has(grown.result.page.events, "written by a turn"), true)

  const idle = capture(() => poll(home, `?since=${total + 1}`))
  assert.equal(idle.reads, 0, "the refreshed snapshot answers the next poll from memory alone")
  assert.equal(eventsReadStats().incr.reads, 1)
})

test("a replaced store.sqlite drops the cached Session so a rebuilt database is never answered from a stale array", async () => {
  const { home, session } = await seededHome()
  session.appendUserMessage(bulky("kept"))
  __resetAgentSessionCacheForTests()
  assert.equal(poll(home, "?since=0").page.total, 2)
  const original = openSessionCached(home, LOG_ID)
  const identity = storeIdentity(resolvePaths(home))

  const file = storeFile(resolvePaths(home))
  await copyFile(file, `${file}.next`)
  await rename(`${file}.next`, file)

  assert.notEqual(storeIdentity(resolvePaths(home)), identity, "the store file is a different file object now")
  const replaced = openSessionCached(home, LOG_ID)
  assert.notEqual(replaced, original, "a new store identity forces a fresh instance")
  assert.equal(openSessionCached(home, LOG_ID), replaced, "which is then cached in its turn")
  assert.equal(poll(home, "?since=0").page.total, 2, "the replaced store answers the same log")

  await rm(file, { force: true })
  await writeFile(
    resolvePaths(home).eventsFile(LOG_ID),
    `${JSON.stringify({ id: "file-only", seq: 2, ts: new Date().toISOString(), type: "user_message", data: { text: "from the log alone" } })}\n`,
    { flag: "a" },
  )
  const rebuilt = poll(home, "?since=0")
  assert.equal(rebuilt.page.total, 3, "the store is rebuilt from the log instead of the dropped snapshot")
  assert.equal(has(rebuilt.page.events, "from the log alone"), true)
})

test("two overlapping polls share one Session and both get a complete page, because a session read runs to completion without yielding", async () => {
  const { home, session } = await seededHome()
  seed(session, 60)
  __resetAgentSessionCacheForTests()
  const total = poll(home, "?since=0").page.total
  assert.equal(total, 61)
  assert.equal(__cachedAgentSessionCountForTests(), 1)

  const [tail, head] = await Promise.all([
    (async () => poll(home, `?since=${total - 5}`))(),
    (async () => poll(home, "?since=1"))(),
  ])

  assert.deepEqual(tail.page.events.map((event) => event.seq), [total - 5, total - 4, total - 3, total - 2, total - 1])
  assert.equal(tail.page.since, total - 5)
  assert.equal(tail.page.total, total)
  assert.equal(head.page.events.length, total - 1)
  assert.equal(head.page.since, 1)
  assert.equal(head.page.total, total)
  assert.equal(__cachedAgentSessionCountForTests(), 1, "both requests landed on the same instance")
  assert.deepEqual(poll(home, "?since=1").page.events, head.page.events, "and neither left the shared snapshot in a bad state")
})

test("the SQL window reproduces the in-memory since filter event for event at every cursor, so the push-down cannot drop or duplicate one", async () => {
  const { home, session } = await seededHome()
  seed(session, 320)
  const total = 321
  for (const since of ["1", "2", "199", "200", "201", "319", "320", "321", "322", "999"]) {
    const pushed = pushedDownPage(openSession(LOG_ID, { home }), { since })
    assert.notEqual(pushed, undefined, `since=${since} must take the pushed-down path`)
    const reference = pageEvents(openSession(LOG_ID, { home }).events(), { since })
    assert.deepStrictEqual(pushed, reference, `since=${since}`)
    assert.equal(pushed!.total, total, `since=${since} keeps the whole-log total the frontend counts`)
  }
})

test("the pushed-down read selects the page instead of the log and returns exactly what the whole-table read plus filter returns", async () => {
  const { home, session } = await seededHome()
  seed(session, 50)
  const query: EventQuery = { since: "48" }
  const pushed = capture(() => pushedDownPage(openSession(LOG_ID, { home }), query)!)
  const reference = capture(() => pageEvents(openSession(LOG_ID, { home }).events(), query))
  assert.deepStrictEqual(pushed.result, reference.result, "same page, same rows, same total, same cursor")
  assert.equal(pushed.meta.cache, "window")
  assert.equal(pushed.meta.rows, "3", "sqlite returns only the three rows past the cursor")
  assert.equal(reference.meta.cache, "miss")
  assert.equal(reference.meta.rows, "51", "the old shape parses every row of the log")
})

test("a log longer than one page is cut at exactly 200 rows by the SQL limit, matching the slice the old path took after filtering", async () => {
  const { home, session } = await seededHome()
  seed(session, 450)
  const total = 451
  assert.equal(MAX_EVENTS_PER_CALL, 200)
  const truncated = capture(() => pushedDownPage(openSession(LOG_ID, { home }), { since: "1" })!)
  assert.equal(truncated.meta.rows, "200", "the limit is applied by sqlite, not by taking the whole log first")
  for (const since of ["1", "250", "400"]) {
    const pushed = pushedDownPage(openSession(LOG_ID, { home }), { since })
    const reference = pageEvents(openSession(LOG_ID, { home }).events(), { since })
    assert.deepStrictEqual(pushed, reference, `since=${since}`)
    assert.equal(pushed!.events.length, Math.min(MAX_EVENTS_PER_CALL, total - Number(since)), `since=${since}`)
    assert.equal(pushed!.since, Number(since), `since=${since}`)
    assert.equal(pushed!.total, total, `since=${since}`)
  }
})

test("the conversation view still drops job lifecycle messages after paging, so the view narrows the page without moving its boundaries", async () => {
  const { home, session } = await seededHome()
  seed(session, 30)
  session.append(taggedJobMessage("[ctrl] worker job-9 finished"))
  __resetAgentSessionCacheForTests()
  const plain = poll(home, "?since=0")
  const view = poll(home, "?since=0&view=conversation")
  assert.equal(view.page.events.length, plain.page.events.length, "the view does not change the page sqlite hands out")
  assert.equal(view.page.total, plain.page.total, "nor the total")
  assert.equal(view.events.length, plain.events.length - 1, "only the tagged job wake disappears")
  assert.equal(view.events.some((event) => (event.data as { kind?: string }).kind === "job"), false)
})

test("the incremental statements log as events.read.incr and the whole-table read as events.read so a fixed hot path is visible", async () => {
  const { home } = await seededHome()
  const paths = resolvePaths(home)

  const full = capture(() => readSessionEvents(paths, LOG_ID))
  assert.deepEqual(full.ops, ["events.read"])
  assert.equal(full.meta.cache, "n/a")

  const grown = capture(() => readSessionEvents(paths, LOG_ID, "grow", 0))
  assert.deepEqual(grown.ops, ["events.read.incr"], "the grow statement gets its own op name")
  assert.equal(grown.meta.cache, "grow")

  const windowed = capture(() => readSessionEventsWindow(paths, LOG_ID, 0, 10))
  assert.deepEqual(windowed.ops, ["events.read.incr"], "the position window shares that op name")
  assert.equal(windowed.meta.cache, "window")
  assert.equal(windowed.meta.rows, "1")
})

test("the read counters separate zero-SQL hits from whole-table reads so the improvement is measurable without the slow log", async () => {
  const { home, session } = await seededHome()
  seed(session, 10)
  __resetAgentSessionCacheForTests()
  __resetEventsReadStatsForTests()

  poll(home, "?since=0")
  poll(home, "?since=11")
  openSession(LOG_ID, { home }).eventsPage(5, 200)
  readSessionEvents(resolvePaths(home), LOG_ID, "grow", 0)

  const stats = eventsReadStats()
  assert.equal(stats.full.reads, 1, "one cold whole-table read")
  assert.equal(stats.full.rows, 11)
  assert.equal(stats.hit.reads, 1, "one poll answered without sql")
  assert.equal(stats.hit.rows, 0)
  assert.equal(stats.window.reads, 1)
  assert.equal(stats.window.rows, 6, "seq 5 through seq 10")
  assert.equal(stats.incr.reads, 1, "the grow statement past seq 0")
  assert.equal(stats.incr.rows, 10)
  assert.equal(stats.hit.ms, 0)
  assert.equal(stats.hit.sqlMs, 0)
  assert.ok(stats.full.ms >= stats.full.sqlMs, "the wall time covers the sql time")
  assert.ok(stats.window.ms >= stats.window.sqlMs)
  assert.equal(stats.incremental, true)
})

test("each read names the statement that answered it, so a fresh store reads a window where a warm one reads a hit", async () => {
  const { home, session } = await seededHome()
  seed(session, 20)
  __resetAgentSessionCacheForTests()
  __resetEventsReadStatsForTests()

  const cold = poll(home, "?since=5")
  assert.equal(cold.read, "window", "a store with no snapshot yet answers the page from the window statement, not the whole table")
  assert.equal(cold.page.events.length, 16)

  const repaired = poll(home, "?since=5")
  assert.equal(repaired.read, "full", "the second miss repairs the snapshot with one whole-table read")
  assert.deepStrictEqual(repaired.page, cold.page, "the repair serves the same page the window did")

  const warm = poll(home, "?since=5")
  assert.equal(warm.read, "hit", "the repaired snapshot answers the next poll without sql")
  assert.deepStrictEqual(warm.page, cold.page)

  openSession(LOG_ID, { home }).appendUserMessage(bulky("named read"))
  const grown = poll(home, "?since=5")
  assert.equal(grown.read, "incr", "a row appended elsewhere is caught up by the incremental statement")
  assert.equal(grown.page.total, cold.page.total + 1)
  assert.equal(poll(home, "?since=5").read, "hit", "and the poll after the catch-up is a plain snapshot read again")

  __resetAgentSessionCacheForTests()
  assert.equal(poll(home, "?since=0").read, "full", "an unpaged poll on a cold instance names its whole-table read")
  assert.equal(poll(home, "?since=0").read, "hit", "and the next unpaged poll costs no sql")

  const stats = eventsReadStats()
  assert.equal(stats.window.reads, 1, "only the fresh page read went through the window statement")
  assert.equal(stats.hit.reads, 2, "two paged hits, since the counter only bills paged snapshot reads while the field names every one")
  assert.equal(stats.incr.reads, 1)
  assert.equal(stats.full.reads, 2, "the repair and the cold unpaged fill")
})

test("a page read that found no snapshot repairs one instead of falling back to the window statement forever", async () => {
  const { home, session } = await seededHome()
  seed(session, 40)
  __resetAgentSessionCacheForTests()
  __resetEventsReadStatsForTests()

  const cold = capture(() => poll(home, "?since=8"))
  assert.deepEqual(cold.ops, ["events.read.incr"], "nothing is cached yet, so the first page read is the window statement")
  assert.equal(cold.meta.cache, "window")
  assert.equal(eventsReadStats().window.reads, 1)
  assert.equal(eventsReadStats().hit.reads, 0)

  const repaired = capture(() => poll(home, "?since=8"))
  assert.deepEqual(repaired.ops, ["events.read"], "the second page read fills the snapshot instead of asking for another window")
  assert.equal(repaired.meta.cache, "miss")
  assert.equal(eventsReadStats().window.reads, 1, "the window statement is not used a second time")
  assert.deepStrictEqual(repaired.result.page, cold.result.page, "the repaired page carries the same rows, total and cursor")

  const warm = capture(() => poll(home, "?since=8"))
  assert.equal(warm.reads, 0, "the third page read needs no sql at all")
  assert.equal(eventsReadStats().hit.reads, 1, "and it is counted as a hit")
  assert.equal(eventsReadStats().window.reads, 1)
  assert.deepStrictEqual(warm.result.page, cold.result.page)
})

test("five page reads of an unchanged log replay the whole table at most once, so a repair cannot become a per-poll cost", async () => {
  const { home, session } = await seededHome()
  seed(session, 30)
  __resetAgentSessionCacheForTests()
  __resetEventsReadStatsForTests()

  const pages: EventPage[] = []
  for (let round = 0; round < 5; round++) pages.push(capture(() => poll(home, "?since=7")).result.page)

  const stats = eventsReadStats()
  assert.equal(stats.full.reads, 1, "one whole-table replay covers the five polls")
  assert.equal(stats.window.reads, 1, "the window statement runs on the first poll only")
  assert.equal(stats.hit.reads, 3, "the three polls after the repair are answered from memory")
  for (const page of pages) assert.deepStrictEqual(page, pages[0], "every poll hands out the same page")
})

test("the repaired page matches the window statement at every cursor and still shows a row appended after the repair", async () => {
  const { home, session } = await seededHome()
  seed(session, 260)
  const total = 261
  __resetAgentSessionCacheForTests()
  __resetEventsReadStatsForTests()
  poll(home, "?since=5")
  poll(home, "?since=5")

  for (const since of ["1", "5", "61", "260", "261", "262", "999"]) {
    const paged = poll(home, `?since=${since}`).page
    const reference = pageEvents(openSession(LOG_ID, { home }).events(), { since })
    assert.deepStrictEqual(paged, reference, `since=${since}`)
    assert.equal(paged.total, total, `since=${since} keeps the whole-log total`)
    assert.ok(paged.events.length <= MAX_EVENTS_PER_CALL, `since=${since} stays inside one page`)
  }
  assert.equal(poll(home, "?since=1").page.events.length, MAX_EVENTS_PER_CALL, "a long page is cut at one page, not the whole log")
  assert.equal(poll(home, `?since=${total + 1}`).page.since, total, "a cursor past the end is clamped, so a poller cannot spin")

  session.appendUserMessage(bulky("after the repair"))
  const afterAppend = poll(home, `?since=${total - 2}`).page
  assert.equal(afterAppend.total, total + 1, "the appended row is visible")
  assert.equal(afterAppend.events.length, 3)
  assert.equal(has(afterAppend.events, "after the repair"), true)
  assert.equal(eventsReadStats().window.reads, 1, "no cursor here needed the window statement")
})

test("an outside writer cannot turn every poll into a whole-table replay", async () => {
  const { home, session } = await seededHome()
  seed(session, 20)
  __resetAgentSessionCacheForTests()
  __resetEventsReadStatsForTests()
  poll(home, "?since=4")

  const started = Date.now()
  for (let round = 0; round < 5; round++) {
    externalTouch(home)
    assert.equal(poll(home, "?since=4").page.total, 21, `round ${round} still answers the page`)
  }
  const elapsed = Date.now() - started
  const stats = eventsReadStats()
  const allowed = 1 + Math.floor(elapsed / 1000)
  assert.ok(stats.full.reads <= allowed, `${stats.full.reads} whole-table replays in ${elapsed}ms, so a repair happened more than once per second`)
  assert.equal(stats.window.reads, 1, "an outside touch never sends a poll back to the window statement")
  assert.ok(stats.full.reads + stats.window.reads <= 1 + allowed, "the polls are answered from the snapshot")
})

test("the shared Session map is bounded so a process that reads many session ids cannot grow its snapshot cache without limit", async () => {
  const home = await tempHome()
  __resetAgentSessionCacheForTests()
  for (let index = 0; index < CACHED_SESSIONS_MAX + 3; index++) {
    const id = `s${index}`
    createSession({ sessionId: id, home, cwd: "/w", model: "m/one" })
    openSessionCached(home, id)
    assert.ok(__cachedAgentSessionCountForTests() <= CACHED_SESSIONS_MAX, `after ${id}`)
  }
  assert.equal(__cachedAgentSessionCountForTests(), CACHED_SESSIONS_MAX, "the oldest entry is evicted, not grown")
  const revived = openSessionCached(home, "s0")
  assert.equal(revived.sessionId, "s0", "an evicted instance is rebuilt on demand")
  assert.equal(__cachedAgentSessionCountForTests(), CACHED_SESSIONS_MAX)
})

test("a missing log still answers Session not found through the shared opener so the 404 contract survives the singleton", async () => {
  const home = await tempHome()
  __resetAgentSessionCacheForTests()
  assert.throws(() => openSessionCached(home, "nope"), /Session not found: nope/)
})

test("turning the shared instance and the incremental switch back off reproduces the old per-request whole-table read with the same page", async () => {
  const { home, session } = await seededHome()
  seed(session, 40)
  __resetAgentSessionCacheForTests()
  const warm = capture(() => poll(home, "?since=0"))
  assert.equal(warm.meta.rows, "41")
  const shared = capture(() => poll(home, "?since=2"))
  assert.equal(shared.reads, 0, "on the shared snapshot the poll needs no read at all")

  __setAgentSessionCacheForTests(false)
  __setEventsIncrementalForTests(false)
  try {
    const perRequest = capture(() => poll(home, "?since=2"))
    assert.deepStrictEqual(perRequest.result.page, shared.result.page, "same rows, same total, same cursor")
    assert.deepStrictEqual(perRequest.result.events, shared.result.events)
    assert.equal(perRequest.meta.cache, "miss", "one fresh Session per request means one whole-table read per request")
    assert.equal(perRequest.meta.rows, "41", "every row is parsed again, which is exactly what the fix removes")
  } finally {
    __setAgentSessionCacheForTests(true)
    __setEventsIncrementalForTests(true)
  }
})
