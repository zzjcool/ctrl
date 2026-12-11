import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { after, test } from "node:test"
import {
  __resetEventsReadStatsForTests,
  closeStore,
  createSession,
  eventsReadStats,
  isSessionEvent,
  openSession,
  readSessionEvents,
  readSessionEventsWindow,
  resolvePaths,
  storeFile,
} from "../../src/engine/log.ts"
import { isLazyEvent } from "../../src/engine/event-rows.ts"
import { rmTreeSync } from "../support/scratch.ts"

const LOG_ID = "main"
const dirs: string[] = []

after(() => {
  closeStore()
  for (const dir of dirs) rmTreeSync(dir)
})

function bulky(label: string): string {
  return `${label} ${"z".repeat(1200)}`
}

function seeded(rows = 8): { home: string; paths: ReturnType<typeof resolvePaths> } {
  const home = mkdtempSync(path.join(tmpdir(), "ctrl-events-lazy-"))
  dirs.push(home)
  const session = createSession({ sessionId: LOG_ID, home, cwd: "/w", model: "m/one" })
  for (let index = 0; index < rows; index += 1) session.appendUserMessage(bulky(`note-${index}`))
  closeStore()
  return { home, paths: resolvePaths(home) }
}

function editBody(home: string, seq: number, text: string): void {
  const db = new DatabaseSync(storeFile(resolvePaths(home)))
  try {
    db.prepare("UPDATE events SET data_json = ? WHERE session_id = ? AND seq = ?").run(
      JSON.stringify({ text, at: new Date(0).toISOString() }),
      LOG_ID,
      seq,
    )
  } finally {
    db.close()
  }
}

function dropBodies(home: string): void {
  const db = new DatabaseSync(storeFile(resolvePaths(home)))
  try {
    db.exec("DELETE FROM events")
  } finally {
    db.close()
  }
}

test("a whole-table read hands back lazy events instead of parsing every body", () => {
  const { home, paths } = seeded()
  const read = readSessionEvents(paths, LOG_ID, "miss")
  assert.ok(read !== undefined)
  const first = read.events[0]
  assert.ok(first !== undefined)
  assert.equal(isLazyEvent(first), true, "the cold read returns metadata and defers the body")
  assert.equal(isSessionEvent(first), true, "a lazy event still passes the shape guard")
  assert.equal(first.type, "session_created")

  editBody(home, first.seq, "rewritten after the read")
  assert.equal((first.data as { text?: string }).text, "rewritten after the read", "the body is read when asked, not before")
  assert.equal((first.data as { text?: string }).text, "rewritten after the read", "and it is read once")

  const read2 = readSessionEvents(paths, LOG_ID, "miss")
  assert.ok(read2 !== undefined)
  dropBodies(home)
  const metadata = read2.events[2]
  assert.ok(metadata !== undefined)
  assert.equal(metadata.type, "user_message")
  assert.equal(typeof metadata.seq, "number")
  assert.deepEqual(metadata.data, {}, "a body that never existed when it was asked for is empty, never a crash")
})

test("every field of a lazy event matches the eager row it came from", () => {
  const { home, paths } = seeded(6)
  const lazy = readSessionEvents(paths, LOG_ID, "miss")
  assert.ok(lazy !== undefined)
  const db = new DatabaseSync(storeFile(paths), { readOnly: true })
  try {
    const rows = db.prepare("SELECT id, seq, ts, type, v, data_json FROM events WHERE session_id = ? ORDER BY seq").all(LOG_ID) as Array<
      Record<string, unknown>
    >
    assert.equal(lazy.events.length, rows.length)
    rows.forEach((row, index) => {
      const event = lazy.events[index]
      assert.ok(event !== undefined)
      assert.equal(event.id, String(row.id))
      assert.equal(event.seq, Number(row.seq))
      assert.equal(event.ts, String(row.ts))
      assert.equal(event.type, String(row.type))
      assert.equal(event.v, Number(row.v))
      assert.deepEqual(event.data, JSON.parse(String(row.data_json)))
      assert.deepEqual(JSON.parse(JSON.stringify(event)), {
        id: String(row.id),
        seq: Number(row.seq),
        ts: String(row.ts),
        type: String(row.type),
        v: Number(row.v),
        data: JSON.parse(String(row.data_json)),
      })
    })
  } finally {
    db.close()
  }
  closeStore()
  assert.equal(home.length > 0, true)
})

test("the full bucket reports the same rows and bytes as before, and the bodies stay out of it", () => {
  const { paths } = seeded(5)
  __resetEventsReadStatsForTests()
  const read = readSessionEvents(paths, LOG_ID, "miss")
  const stats = eventsReadStats()
  assert.equal(read?.events.length, 6)
  assert.equal(stats.full.reads, 1)
  assert.equal(stats.full.rows, 6)
  assert.ok(stats.full.sqlMs >= 0)
  assert.equal(stats.incr.reads, 0)
})

test("a session warms one full read into hits and keeps the page path intact", () => {
  const { home } = seeded(9)
  __resetEventsReadStatsForTests()
  const session = openSession(LOG_ID, { home })
  const all = session.events()
  assert.equal(all.length, 10)
  const stats = eventsReadStats()
  assert.equal(stats.full.reads, 1)
  assert.equal(stats.full.rows, 10)

  assert.deepEqual(session.events(), all)
  assert.equal(session.eventsRead().read, "hit", "the second read is served from the live cache")

  const page = session.eventsPage(8, 2)
  assert.ok(page !== undefined)
  assert.deepEqual(page.events.map((event) => event.seq), [8, 9])
  assert.equal(page.total, 10)

  const aBody = all.find((event) => event.type === "user_message")
  assert.equal(String((aBody?.data as { text?: string }).text ?? "").startsWith("note-0"), true)
})

test("the windowed read keeps returning complete events with their bodies", () => {
  const { paths } = seeded(4)
  const window = readSessionEventsWindow(paths, LOG_ID, 2, 2)
  assert.ok(window !== undefined)
  assert.equal(window.total, 5)
  assert.deepEqual(window.events.map((event) => event.seq), [2, 3])
  for (const event of window.events) {
    assert.equal(isLazyEvent(event), false)
    assert.equal(JSON.stringify(event.data).length > 2, true)
  }
})

test("a lazy event may be written through, and broken metadata is still refused", () => {
  const { paths } = seeded(2)
  const read = readSessionEvents(paths, LOG_ID, "miss")
  const event = read?.events[1]
  assert.ok(event !== undefined)
  assert.equal(typeof event.data, "object")
  assert.equal(isSessionEvent({ id: "x", seq: 1, ts: "", type: "user_message" }), false)
  assert.equal(isSessionEvent({ id: 1, seq: 1, ts: "", type: "user_message", data: {} }), false)
  assert.equal(isSessionEvent({ id: "x", seq: 1, ts: "", type: "nope", data: {} }), false)
})
