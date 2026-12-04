import assert from "node:assert/strict"
import { test } from "node:test"
import { openMemoryDb } from "../../src/memory/db.ts"
import { focusKeySlug } from "../../src/memory/focus-key.ts"
import { FocusError, getFocus, listFocus, transitionFocus, upsertFocus, writeFocus } from "../../src/memory/focus.ts"
import { isDuplicateFocusKey } from "../../src/memory/focus-row.ts"
import { findFocusByKey, focusIdsBlockedOnQuestion } from "../../src/memory/focus-lookup.ts"
import { createQuestion, questionNote } from "../../src/memory/questions.ts"

function settle(db: ReturnType<typeof openMemoryDb>, id: string): void {
  transitionFocus(db, { id, state: "done", evidence: ["settled"], system: true, systemReason: "test" })
}

test("a focus key is a slug, so spacing and case cannot fork it", () => {
  assert.equal(focusKeySlug("  Rail Nav  Single-Level "), "rail-nav-single-level")
  assert.equal(focusKeySlug("rail_nav__single_level"), "rail-nav-single-level")
  assert.equal(focusKeySlug("侧栏导航：单层？"), "侧栏导航-单层", "punctuation keeps the word boundary")
  assert.equal(focusKeySlug("!!!"), "")
})

test("a key names the thing: a second write under the same key lands on the same row", () => {
  const db = openMemoryDb(":memory:")
  const first = upsertFocus(db, { text: "改侧栏", key: "rail-nav" })
  assert.equal(first.key, "rail-nav")
  const again = writeFocus(db, { text: "把侧栏改成单层导航", key: "rail-nav", accept: "侧栏是单层" })
  assert.equal(again.outcome, "reused-key", "the key, not the text, is what names the row")
  assert.equal(again.item.id, first.id)
  assert.equal(again.item.text, "把侧栏改成单层导航")
  const live = listFocus(db, { limit: "all" }).filter((item) => item.key === "rail-nav")
  assert.equal(live.length, 1, "one live row per key, whatever the text says")
  db.close()
})

test("a key another live row already holds is refused, and the refusal names that row", () => {
  const db = openMemoryDb(":memory:")
  const holder = upsertFocus(db, { text: "甲", key: "rail-nav" })
  const other = upsertFocus(db, { text: "乙", key: "other" })
  assert.throws(
    () => upsertFocus(db, { id: other.id, key: "rail-nav" }),
    (error: unknown) =>
      error instanceof FocusError && error.code === "duplicate-key" && error.message.includes(holder.id),
    "the caller gets a focus error that names the holder, never the sqlite wording",
  )
  assert.equal(getFocus(db, other.id)?.key, "other", "a refused write changes nothing")
  assert.equal(isDuplicateFocusKey(new Error("UNIQUE constraint failed: index 'focus_key'")), true)
  assert.equal(isDuplicateFocusKey(new Error("UNIQUE constraint failed: focus.key")), true)
  assert.equal(isDuplicateFocusKey(new Error("CHECK constraint failed: state")), false)
  db.close()
})

test("a twin only exists inside its own parent", () => {
  const db = openMemoryDb(":memory:")
  const goal = upsertFocus(db, { text: "侧栏改版", kind: "goal" })
  const top = upsertFocus(db, { text: "改导航", accept: "导航改了" })
  const child = writeFocus(db, { text: "  改导航  ", parent: goal.id, accept: "导航改了" })
  assert.equal(child.outcome, "created", "the same words under another parent are another thing")
  assert.notEqual(child.item.id, top.id)
  assert.equal(child.item.parent, goal.id)
  const again = writeFocus(db, { text: "改导航", parent: goal.id, accept: "导航改了" })
  assert.equal(again.outcome, "reused-name")
  assert.equal(again.item.id, child.item.id)
  assert.equal(again.item.parent, goal.id, "reusing never rewrites the parent")
  assert.equal(getFocus(db, top.id)?.parent, undefined, "the row outside the goal keeps no parent")
  db.close()
})

test("every write says what it did with the row", () => {
  const db = openMemoryDb(":memory:")
  const created = writeFocus(db, { text: "写文档", accept: "文档在" })
  assert.equal(created.outcome, "created")
  const named = writeFocus(db, { text: "  写文档。", accept: "文档在" })
  assert.equal(named.outcome, "reused-name")
  assert.equal(named.item.id, created.item.id)
  const keyed = writeFocus(db, { text: "写 README", key: "readme", accept: "README 在" })
  assert.equal(keyed.outcome, "created")
  const byKey = writeFocus(db, { text: "写 README 第二版", key: "readme", accept: "README 在" })
  assert.equal(byKey.outcome, "reused-key")
  assert.equal(byKey.item.id, keyed.item.id)
  const updated = writeFocus(db, { id: created.item.id, state: "doing", evidence: ["开工"] })
  assert.equal(updated.outcome, "updated")
  assert.equal(getFocus(db, created.item.id)?.state, "doing")
  assert.equal(new Set([created.item.id, keyed.item.id]).size, 2, "two different things stay two rows")
  db.close()
})

test("a settled key may be opened again, because the same kind of work recurs", () => {
  const db = openMemoryDb(":memory:")
  const first = upsertFocus(db, { text: "只读侦察", key: "recon" })
  settle(db, first.id)
  const second = upsertFocus(db, { text: "只读侦察（第二次）", key: "recon" })
  assert.notEqual(second.id, first.id)
  const live = listFocus(db, { limit: "all" }).filter((item) => item.key === "recon" && item.state !== "done")
  assert.equal(live.length, 1, "one live row per key at a time")
  db.close()
})

test("the same key under two parents is two things", () => {
  const db = openMemoryDb(":memory:")
  const goal = upsertFocus(db, { text: "侧栏改版", kind: "goal" })
  const top = upsertFocus(db, { text: "改侧栏导航", key: "rail-nav" })
  const child = upsertFocus(db, { text: "改侧栏图标", key: "rail-nav", parent: goal.id })
  assert.notEqual(child.id, top.id, "the index is scoped per parent, so both may live")
  assert.equal(findFocusByKey(db, "rail-nav")?.id, top.id)
  assert.equal(findFocusByKey(db, "rail-nav", goal.id)?.id, child.id)
  db.close()
})

test("a focus without a key is never refused", () => {
  const db = openMemoryDb(":memory:")
  upsertFocus(db, { text: "甲" })
  upsertFocus(db, { text: "乙" })
  assert.equal(listFocus(db, { limit: "all" }).filter((item) => item.key === undefined).length, 2)
  db.close()
})

test("closing a question finds every ticket it holds, not just the one it names", () => {
  const db = openMemoryDb(":memory:")
  const question = createQuestion(db, { text: "要不要改图标" })
  for (const id of ["foc-a", "foc-b"]) {
    transitionFocus(db, {
      id,
      text: `${id} 的活`,
      state: "blocked",
      blockedBy: [{ kind: "user", id: question.id, note: questionNote(question) }],
    })
  }
  assert.deepEqual(focusIdsBlockedOnQuestion(db, question.id).sort(), ["foc-a", "foc-b"])
  assert.deepEqual(focusIdsBlockedOnQuestion(db, "ask-missing"), [])
  assert.equal(getFocus(db, "foc-a")?.state, "blocked", "finding them does not move them")
  db.close()
})

test("a condition ticket releases itself once the probe says so", async () => {
  const { mkdtempSync, writeFileSync } = await import("node:fs")
  const { tmpdir } = await import("node:os")
  const { join } = await import("node:path")
  const { evaluatePendingConditions } = await import("../../src/memory/conditions.ts")
  const { reconcileTickets } = await import("../../src/memory/focus.ts")
  const db = openMemoryDb(":memory:")
  const target = join(mkdtempSync(join(tmpdir(), "ctrl-cond-")), "flag")
  transitionFocus(db, {
    id: "foc-cond",
    text: "等文件出现",
    state: "blocked",
    blockedBy: [{ kind: "condition", id: "c1", check: "file", target }],
  })
  await evaluatePendingConditions(db)
  reconcileTickets({ db, agentHome: "/nonexistent-cond-home" })
  assert.equal(getFocus(db, "foc-cond")?.state, "blocked", "nothing to see yet")
  writeFileSync(target, "ok")
  await evaluatePendingConditions(db)
  reconcileTickets({ db, agentHome: "/nonexistent-cond-home" })
  assert.equal(getFocus(db, "foc-cond")?.state, "open", "the probe is what releases it")
  db.close()
})
