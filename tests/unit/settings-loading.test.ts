import assert from "node:assert/strict"
import { test } from "node:test"
import { element, loadApp, requests, resetRequests, respondWith, type FakeElement } from "./app-module.ts"

await loadApp()

const moduleOf = (name: string): Promise<Record<string, any>> =>
  import(new URL(`../../src/web/public/${name}`, import.meta.url).href) as Promise<Record<string, any>>

const store = await moduleOf("store.js")
const settings = await moduleOf("settings.js")

const state = store.state as Record<string, any>

function node(id: string): FakeElement {
  const found = element(id)
  assert.ok(found, `index.html lost #${id}`)
  return found as unknown as FakeElement
}

function bars(): FakeElement[] {
  return node("settings-body").querySelectorAll(".skeleton-line") as FakeElement[]
}

function settingOf(key: string): Record<string, unknown> {
  return {
    key,
    group: "turn",
    block: "jobs",
    tier: "basic",
    kind: "int",
    value: 2,
    fallback: 1,
    label: key,
    notes: "",
    overridden: false,
    restartRequired: false,
    valueUnknown: false,
  }
}

function paint(loaded: boolean, error: string, rows: Array<Record<string, unknown>>): void {
  state.settings = rows
  state.settingsLoaded = loaded
  state.settingsError = error
  settings.renderSettings()
}

test("the settings body waits with skeleton rows instead of a blank page", () => {
  paint(false, "", [])
  const body = node("settings-body")
  const drawn = bars()
  assert.ok(drawn.length >= 8, `a waiting body draws a column of bars, got ${drawn.length}`)
  assert.ok(body.querySelectorAll(".setting-row").length >= 4, "the bars stand in for setting rows")
  assert.equal(body.querySelectorAll(".settings-group").length, 6, "the rows stand in for every real settings group")
  assert.equal(body.querySelectorAll(".settings-group-head").length, 6, "each group keeps the real group head")
  assert.equal(body.querySelectorAll(".settings-group-body").length, 6, "each group keeps the real group body")
  assert.equal(body.querySelectorAll(".settings-group-name").length, 6, "each group keeps its name slot")
  assert.equal(body.querySelectorAll(".settings-group-count").length, 6, "each group keeps its count slot")
  assert.equal(body.querySelectorAll(".settings-group-fold").length, 6, "each group keeps its fold control")
  assert.equal(body.querySelectorAll(".setting-row").length, 44, "the skeleton mirrors every real setting row")
  assert.equal(body.querySelectorAll(".settings-adv").length, 4, "advanced groups keep their real summary band")
  assert.equal(body.querySelectorAll(".setting-label-line").length >= 4, true, "each row keeps its label line")
  assert.equal(body.querySelectorAll(".setting-meta").length >= 4, true, "each row keeps its meta line")
  assert.equal(body.querySelectorAll(".setting-control").length >= 4, true, "each row keeps its control slot")
  const inputs = body.querySelectorAll(".setting-input") as FakeElement[]
  assert.equal(inputs.length >= 4, true, "each row keeps a real input box")
  for (const input of inputs) assert.equal(input.classList.contains("is-skeleton"), true)
  assert.equal(body.querySelectorAll(".setting-desc").length, 0, "the hidden description is not rendered")
  assert.equal(body.querySelectorAll(".setting-main").length, 0, "the old flat row shell is gone")
  assert.equal(body.querySelectorAll(".setting-bar").length, 0, "the old action band is gone")
  assert.equal(body.querySelectorAll(".panel-empty").length, 0, "a page still loading is not a page with nothing in it")
  assert.equal(node("settings-error").hidden, true, "nothing has failed yet")
  assert.equal(body.getAttribute("aria-busy"), "true", "the wait is announced")
})

test("the skeleton carries the sentence it stands in for, clipped out of view", () => {
  paint(false, "", [])
  const label = node("settings-body").querySelectorAll(".skeleton-label")
  assert.equal(label.length, 1, "one clipped label names what the bars are")
  assert.match(String(label[0].textContent), /正在读取设置/u)
})

test("the first reply takes every bar away", () => {
  paint(true, "", [settingOf("focusMaxConcurrent")])
  assert.equal(bars().length, 0, "a painted body keeps no placeholder")
  assert.equal(node("settings-body").querySelectorAll(".setting-row").length, 1, "the real rows are what is left")
  assert.equal(node("settings-body").getAttribute("aria-busy"), null, "the wait announcement leaves with the skeleton")
  assert.equal(node("settings-body").querySelectorAll(".skeleton-label").length, 0)
})

test("a reply holding no settings swaps the bars for the empty sentence", () => {
  paint(true, "", [])
  assert.equal(bars().length, 0)
  assert.equal(node("settings-body").querySelectorAll(".panel-empty").length, 1, "an empty answer is a sentence, not a skeleton")
  assert.equal(node("settings-body").getAttribute("aria-busy"), null)
})

test("a failed load drops the bars and shows the failure line with a retry button", () => {
  paint(false, "设置拉不到：boom", [])
  assert.equal(bars().length, 0, "bars and a failure line never share the body")
  assert.equal(node("settings-body").querySelectorAll(".panel-empty").length, 0, "a failure is not an empty list")
  assert.equal(node("settings-body").getAttribute("aria-busy"), null)
  assert.equal(node("settings-body").querySelectorAll(".skeleton-label").length, 0)
  const errorLine = node("settings-error")
  assert.equal(errorLine.hidden, false)
  const retry = errorLine.querySelectorAll(".ui-retry") as FakeElement[]
  assert.equal(retry.length, 1, "the failure line carries its own way out")
  assert.equal(String(retry[0].tagName).toLowerCase(), "button", "the retry is a button, not a painted div")
  assert.equal(retry[0].type, "button", "a plain button never submits a form")
  assert.equal(String(retry[0].textContent), "重试")
  assert.equal(errorLine.hidden, false, "the retry rides the failure line instead of a row of its own")
})

test("the retry button asks again and puts the body back into waiting", () => {
  paint(false, "设置拉不到：boom", [])
  const retry = (node("settings-error").querySelectorAll(".ui-retry") as FakeElement[])[0]
  const handlers = (retry.handlers.get("click") ?? []) as Array<() => void>
  assert.equal(handlers.length, 1, "the retry is wired")
  respondWith(() => new Promise(() => undefined))
  resetRequests()
  handlers[0]()
  assert.equal(state.settingsError, "", "the old failure stops standing in front of the new ask")
  assert.equal(node("settings-error").hidden, true)
  assert.ok(requests.length >= 1, "the retry asks the settings API again")
  assert.ok(bars().length >= 8, "and the body goes back to waiting rather than to blank")
})
