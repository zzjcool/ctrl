import assert from "node:assert/strict"
import { test } from "node:test"
import { openMemoryDb } from "../../src/memory/db.ts"
import { FocusError, listFocus, writeFocus } from "../../src/memory/focus.ts"

function refusal(run: () => unknown): unknown {
  try {
    run()
  } catch (error) {
    return error
  }
  return undefined
}

function missingAccept(error: unknown): true {
  assert.ok(error instanceof FocusError, `expected a FocusError, got ${String(error)}`)
  assert.equal(error.code, "missing-field", "the code is what a client keys off")
  assert.equal(error.field, "accept")
  return true
}

test("an accept that is provided but blank is a missing field", () => {
  const db = openMemoryDb(":memory:")
  try {
    assert.ok(
      missingAccept(refusal(() => writeFocus(db, { text: "没有验收的项", title: "没有验收的项", accept: "" }))),
      "an empty accept is a client mistake, not a landed focus",
    )
    assert.ok(
      missingAccept(refusal(() => writeFocus(db, { text: "空白验收", title: "空白验收", accept: "   " }))),
      "whitespace is no more an accept than the empty string",
    )
    assert.equal(listFocus(db, { limit: "all" }).length, 0, "a refused write lands nothing")
    const landed = writeFocus(db, { text: "有验收的项", title: "有验收的项", accept: "验收在" })
    assert.ok(
      missingAccept(refusal(() => writeFocus(db, { id: landed.item.id, accept: "" }))),
      "an update that blanks the accept is refused too, whatever branch it would have taken",
    )
  } finally {
    db.close()
  }
})

test("an accept that is left out keeps whatever the row already said", () => {
  const db = openMemoryDb(":memory:")
  try {
    const created = writeFocus(db, { text: "写文档", title: "写文档", accept: "文档在" })
    assert.equal(created.item.accept, "文档在")
    const updated = writeFocus(db, { id: created.item.id, state: "doing", evidence: ["开工"] })
    assert.equal(updated.item.accept, "文档在", "omitting accept never clears it")
    const noAccept = writeFocus(db, { text: "从没写过验收", title: "从没写过验收", state: "doing", evidence: ["开工"] })
    assert.equal(noAccept.item.accept, undefined, "omitting accept is not a refusal")
  } finally {
    db.close()
  }
})
