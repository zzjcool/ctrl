import assert from "node:assert/strict"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import { DatabaseSync } from "node:sqlite"
import {
  closeStore,
  createSession,
  openSession,
  resolvePaths,
  storeFile,
  type Session,
} from "../../src/engine/log.ts"
import type { SessionEvent } from "../../src/engine/types.ts"

const LOG_ID = "main"
const dirs: string[] = []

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
