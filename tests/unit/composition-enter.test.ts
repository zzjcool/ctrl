import assert from "node:assert/strict"
import { test } from "node:test"
import { createCompositionEnterGuard, isComposingEnter, isEnterKey } from "../../src/web/public/web-utils.js"

interface FakeEvent {
  key: string
  keyCode?: number
  isComposing?: boolean
}

test("a composing Enter is an Enter the IME still owns", () => {
  assert.equal(isEnterKey({ key: "Enter", keyCode: 13 }), true)
  assert.equal(isEnterKey({ key: "Enter", keyCode: 229 }), true)
  assert.equal(isEnterKey({ key: "a", keyCode: 65 }), false)
  assert.equal(isEnterKey(null), false)
})

test("isComposing flags the Enter that confirms a candidate", () => {
  assert.equal(isComposingEnter({ key: "Enter", isComposing: true }), true)
  assert.equal(isComposingEnter({ key: "Enter", keyCode: 229, isComposing: false }), true)
  assert.equal(isComposingEnter({ key: "Enter", keyCode: 13, isComposing: false }), false)
  assert.equal(isComposingEnter({ key: "a", keyCode: 229, isComposing: true }), false)
  assert.equal(isComposingEnter(null), false)
})

test("the guard swallows the tail of a composing Enter and lets the next real Enter through", () => {
  const guard = createCompositionEnterGuard()
  guard.note({ key: "Enter", keyCode: 229, isComposing: true })
  assert.equal(guard.blocked({ key: "Enter", keyCode: 13, isComposing: false }), true, "the keyup of the composing press does not count")
  assert.equal(guard.blocked({ key: "Enter", keyCode: 13, isComposing: false }), false, "the next real Enter counts again")
})

test("the guard blocks an Enter that is still composing when it is judged", () => {
  const guard = createCompositionEnterGuard()
  assert.equal(guard.blocked({ key: "Enter", keyCode: 229, isComposing: true }), true)
  assert.equal(guard.blocked({ key: "Enter", keyCode: 13, isComposing: false }), true, "its tail is swallowed once composition ends")
  assert.equal(guard.blocked({ key: "Enter", keyCode: 13, isComposing: false }), false)
})

test("the guard leaves other keys and plain Enters alone", () => {
  const guard = createCompositionEnterGuard()
  assert.equal(guard.blocked({ key: "a", keyCode: 65 }), false)
  assert.equal(guard.blocked({ key: "Enter", keyCode: 13, isComposing: false }), false)
  guard.note({ key: "a", keyCode: 65, isComposing: true })
  assert.equal(guard.blocked({ key: "Enter", keyCode: 13, isComposing: false }), false, "a composing letter never arms the guard")
})

test("each guard instance keeps its own composed Enter", () => {
  const first = createCompositionEnterGuard()
  const second = createCompositionEnterGuard()
  first.note({ key: "Enter", keyCode: 229, isComposing: true })
  assert.equal(second.blocked({ key: "Enter", keyCode: 13, isComposing: false }), false)
  assert.equal(first.blocked({ key: "Enter", keyCode: 13, isComposing: false }), true)
})
