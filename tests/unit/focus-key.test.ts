import assert from "node:assert/strict"
import { test } from "node:test"
import { openMemoryDb } from "../../src/memory/db.ts"
import { focusKeySlug } from "../../src/memory/focus-key.ts"
import { getFocus, listFocus, transitionFocus, upsertFocus } from "../../src/memory/focus.ts"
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

test("a key names the thing: a second live row under the same key is refused", () => {
  const db = openMemoryDb(":memory:")
  const first = upsertFocus(db, { text: "改侧栏", key: "rail-nav" })
  assert.equal(first.key, "rail-nav")
  assert.throws(
    () => upsertFocus(db, { text: "把侧栏改成单层导航", key: "rail-nav" }),
    /UNIQUE constraint failed: index 'focus_key'/u,
    "the database, not a comparison, is what refuses the twin",
  )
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
