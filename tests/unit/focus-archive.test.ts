import assert from "node:assert/strict"
import { test } from "node:test"
import { openMemoryDb } from "../../src/memory/db.ts"
import {
  FOCUS_ARCHIVE_AFTER_DAYS,
  archiveSettledFocus,
  archiveSettledFocusIfDue,
  ensureFocusArchiveTable,
  listArchivedFocus,
} from "../../src/memory/focus-archive.ts"
import { getFocus, listFocus, resolveRef, transitionFocus } from "../../src/memory/focus.ts"
import { createQuestion, getQuestion } from "../../src/memory/questions.ts"

const OLD = new Date("2026-10-01T00:00:00Z")
const NOW = new Date("2026-12-04T00:00:00Z")

function settle(db: ReturnType<typeof openMemoryDb>, id: string, at: Date): void {
  transitionFocus(db, { id, state: "done", evidence: ["e"], system: true, systemKind: "internal-migration", systemReason: "test", now: at })
}

test("a settled item nobody depends on is archived once it is old", () => {
  const db = openMemoryDb(":memory:")
  transitionFocus(db, { id: "foc-old", text: "普通活", state: "open", accept: "x", now: OLD })
  settle(db, "foc-old", OLD)
  transitionFocus(db, { id: "foc-new", text: "刚做完", state: "open", accept: "x", now: NOW })
  settle(db, "foc-new", NOW)
  const result = archiveSettledFocus(db, { now: NOW })
  assert.deepEqual(result.archived, ["foc-old"])
  assert.equal(getFocus(db, "foc-old"), undefined, "it left the live table")
  assert.equal(getFocus(db, "foc-new")?.state, "done", "a fresh item stays")
  assert.deepEqual(listArchivedFocus(db).map((item) => item.id), ["foc-old"])
  assert.equal(listArchivedFocus(db)[0]?.state, "done", "the archive keeps the state it settled in")
  assert.equal(listArchivedFocus(db)[0]?.text, "普通活", "and the words it carried")
  db.close()
})

test("an item another live item waits on is never archived, or the wait would never end", () => {
  const db = openMemoryDb(":memory:")
  transitionFocus(db, { id: "foc-blocker", text: "前置", state: "open", accept: "x", now: OLD })
  settle(db, "foc-blocker", OLD)
  transitionFocus(db, {
    id: "foc-wait",
    text: "等前置",
    state: "blocked",
    blockedBy: [{ kind: "focus", id: "foc-blocker" }],
    now: NOW,
  })
  const result = archiveSettledFocus(db, { now: NOW })
  assert.deepEqual(result.archived, [])
  assert.equal(result.held, 1)
  assert.equal(getFocus(db, "foc-blocker")?.state, "done", "the dependency is still resolvable")
  assert.equal(resolveRef(db, { kind: "focus", id: "foc-blocker" }, NOW.getTime()).met, true)
  db.close()
})

test("the parent of a live item and a scheduled item are both held back", () => {
  const db = openMemoryDb(":memory:")
  transitionFocus(db, { id: "foc-parent", text: "父", state: "open", accept: "x", now: OLD })
  settle(db, "foc-parent", OLD)
  transitionFocus(db, { id: "foc-child", text: "子", state: "open", accept: "x", parent: "foc-parent", now: NOW })
  transitionFocus(db, { id: "foc-cron", text: "每天站会", state: "open", accept: "x", schedule: "every 30m", now: OLD })
  settle(db, "foc-cron", OLD)
  const result = archiveSettledFocus(db, { now: NOW })
  assert.deepEqual(result.archived, [])
  assert.equal(result.held, 2)
  assert.equal(getFocus(db, "foc-parent")?.state, "done", "a chain keeps its parent")
  assert.equal(getFocus(db, "foc-cron")?.state, "done", "a re-arming item keeps its row")
  db.close()
})

test("an item that owns a question is held instead of leaving the question unowned", () => {
  const db = openMemoryDb(":memory:")
  transitionFocus(db, { id: "foc-asked", text: "被问过", state: "open", accept: "x", now: OLD })
  settle(db, "foc-asked", OLD)
  const question = createQuestion(db, { text: "问过", focusId: "foc-asked" })
  const result = archiveSettledFocus(db, { now: NOW })
  assert.deepEqual(result.archived, [])
  assert.equal(result.held, 1)
  assert.equal(getFocus(db, "foc-asked")?.state, "done", "the owning focus stays live")
  assert.equal(getQuestion(db, question.id)?.focusId, "foc-asked")
  db.close()
})

test("archiving twice moves nothing the second time", () => {
  const db = openMemoryDb(":memory:")
  transitionFocus(db, { id: "foc-old", text: "普通活", state: "open", accept: "x", now: OLD })
  settle(db, "foc-old", OLD)
  assert.deepEqual(archiveSettledFocus(db, { now: NOW }).archived, ["foc-old"])
  assert.deepEqual(archiveSettledFocus(db, { now: NOW }).archived, [])
  assert.equal(listArchivedFocus(db).length, 1, "no duplicate in the archive")
  db.close()
})

test("the sweep runs at most once a day", () => {
  const db = openMemoryDb(":memory:")
  transitionFocus(db, { id: "foc-old", text: "普通活", state: "open", accept: "x", now: OLD })
  settle(db, "foc-old", OLD)
  assert.notEqual(archiveSettledFocusIfDue(db, { now: NOW }), undefined, "the first sweep runs")
  assert.equal(archiveSettledFocusIfDue(db, { now: NOW }), undefined, "the next one is skipped")
  const tomorrow = new Date(NOW.getTime() + 25 * 60 * 60_000)
  assert.notEqual(archiveSettledFocusIfDue(db, { now: tomorrow }), undefined, "a day later it runs again")
  db.close()
})

test("the retention window is the knob, and the table follows the live columns", () => {
  const db = openMemoryDb(":memory:")
  transitionFocus(db, { id: "foc-old", text: "普通活", state: "open", accept: "x", now: OLD })
  settle(db, "foc-old", OLD)
  assert.deepEqual(archiveSettledFocus(db, { now: NOW, olderThanDays: 365 }).archived, [], "a year keeps it")
  assert.deepEqual(
    archiveSettledFocus(db, { now: NOW, olderThanDays: FOCUS_ARCHIVE_AFTER_DAYS }).archived,
    ["foc-old"],
  )
  ensureFocusArchiveTable(db)
  const columns = (db.prepare("PRAGMA table_info(focus_archive)").all() as Array<Record<string, unknown>>).map((row) =>
    String(row.name ?? ""),
  )
  for (const name of ["id", "text", "state", "key", "blocked_by", "archived_at"]) {
    assert.ok(columns.includes(name), `the archive carries ${name}`)
  }
  assert.equal(listFocus(db, { limit: "all" }).length, 0, "the live table is empty now")
  db.close()
})
