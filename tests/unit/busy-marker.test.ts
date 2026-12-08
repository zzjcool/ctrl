import assert from "node:assert/strict"
import { test } from "node:test"
import { fakeElement } from "./app-module.ts"

const utilUrl = new URL("../../src/web/public/web-utils.js", import.meta.url).href
const utils = (await import(utilUrl)) as { setBusy: (button: unknown, busy: unknown) => void }

test("a busy control keeps its label and its box, and says it is busy", () => {
  const button = fakeElement("btn", "button")
  button.textContent = "安装更新"
  utils.setBusy(button, true)
  assert.equal(button.disabled, true, "a busy control refuses a second click")
  assert.equal(button.textContent, "安装更新", "the label is not swapped, so the control cannot change width")
  assert.equal(button.getAttribute("aria-busy"), "true", "the wait is announced rather than only drawn")
  assert.ok(button.classList.contains("is-busy"), "the busy state has one class hook")
})

test("the same control leaves the busy state through the same call", () => {
  const button = fakeElement("btn", "button")
  button.textContent = "应用"
  utils.setBusy(button, true)
  utils.setBusy(button, false)
  assert.equal(button.disabled, false)
  assert.equal(button.getAttribute("aria-busy"), "false")
  assert.equal(button.classList.contains("is-busy"), false, "the hook comes off with the state")
  assert.equal(button.textContent, "应用")
})
