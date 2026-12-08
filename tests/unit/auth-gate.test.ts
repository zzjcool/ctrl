import assert from "node:assert/strict"
import { test } from "node:test"
import { overlayDepth } from "../../src/web/public/overlay.js"
import { documentHandlersOf, element, loadApp } from "./app-module.ts"

const app = await loadApp()
const renderAuth = app.renderAuth as () => void
const auth = app.authState as { locked: boolean; required: boolean; busy: boolean }

interface KeyEvent {
  key: string
  cancelable: boolean
  prevented: boolean
  preventDefault: () => void
}

function escape(): KeyEvent {
  const event: KeyEvent = {
    key: "Escape",
    cancelable: true,
    prevented: false,
    preventDefault: () => {
      event.prevented = true
    },
  }
  for (const handler of documentHandlersOf("keydown")) handler(event)
  return event
}

function authState(locked: boolean, required = true): void {
  auth.locked = locked
  auth.required = required
  auth.busy = false
}

test("the auth gate opens on a locked server and closes once unlocked", () => {
  const drawer = element("auth-drawer")
  assert.ok(drawer, "index.html carries the auth drawer")

  authState(true)
  renderAuth()
  assert.equal(drawer.hidden, false, "a locked server shows the token gate")
  assert.equal(overlayDepth(), 1, "the gate is one layer of the stack")

  authState(false)
  renderAuth()
  assert.equal(drawer.hidden, true, "an unlocked server takes the gate away")
  assert.equal(overlayDepth(), 0)
})

test("the gate is not dismissed by escape, and eats the key instead", () => {
  authState(true)
  renderAuth()
  const drawer = element("auth-drawer")
  const event = escape()
  assert.equal(event.prevented, true)
  assert.equal(drawer?.hidden, false, "the token gate stays up")
  assert.equal(overlayDepth(), 1)

  authState(false)
  renderAuth()
})

test("a server that requires no token never opens the gate", () => {
  authState(true, false)
  renderAuth()
  assert.equal(element("auth-drawer")?.hidden, true)
  assert.equal(overlayDepth(), 0)
  authState(false, false)
})

test("the submit button is disabled only while a busy lock is being submitted", () => {
  const submit = element("auth-submit")
  authState(true)
  auth.busy = true
  renderAuth()
  assert.equal(submit?.disabled, true)
  auth.busy = false
  renderAuth()
  assert.equal(submit?.disabled, false, "an idle gate can be submitted again")
  authState(false)
})
