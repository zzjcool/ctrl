import assert from "node:assert/strict"
import { test } from "node:test"
import { element, loadApp, requests, resetRequests, respondWith, type FakeElement } from "./app-module.ts"

await loadApp()

const moduleOf = (name: string): Promise<Record<string, any>> =>
  import(new URL(`../../src/web/public/${name}`, import.meta.url).href) as Promise<Record<string, any>>

const store = await moduleOf("store.js")
const focus = await moduleOf("focus.js")

const state = store.state as Record<string, any>

function node(id: string): FakeElement {
  const found = element(id)
  assert.ok(found, `index.html lost #${id}`)
  return found as unknown as FakeElement
}

const FOCUS_GROUPS = ["focus-wait", "focus-run", "focus-review", "focus-list"]

function bars(): FakeElement[] {
  return FOCUS_GROUPS.flatMap((id) => node(id).querySelectorAll(".skeleton-line") as FakeElement[])
}

function skeletonCards(): FakeElement[] {
  return FOCUS_GROUPS.flatMap((id) => node(id).querySelectorAll(".is-skeleton") as FakeElement[])
}

function labels(): FakeElement[] {
  return node("focus-panel").querySelectorAll(".skeleton-label") as FakeElement[]
}

function focusOf(id: string, stateName: string): Record<string, unknown> {
  return { id, text: `事项 ${id}`, state: stateName, updatedAt: "2026-12-04T10:00:00.000Z", parent: null }
}

function paint(loaded: boolean, error: boolean, rows: Array<Record<string, unknown>>): void {
  for (const id of FOCUS_GROUPS) node(id).children = []
  state.focus = rows
  state.focusLoaded = loaded
  state.focusError = error
  focus.renderFocus()
}

test("the focus panel waits with card skeletons inside the running and review groups", () => {
  paint(false, false, [])
  const drawn = bars()
  assert.ok(drawn.length >= 5, `a waiting panel draws bars, got ${drawn.length}`)
  const cards = skeletonCards()
  assert.ok(cards.length >= 6, `the panel holds card shaped placeholders, got ${cards.length}`)
  for (const row of cards) assert.equal(String(row.tagName).toLowerCase(), "li", "the cards are list items, never bare divs in a ul")
  for (const row of cards) assert.equal(row.dataset.card, "large", "each placeholder keeps the large card shape")
  assert.equal(node("focus-run").querySelectorAll(".is-skeleton").length, 6, "the running group shows the cards that land there")
  assert.equal(node("focus-review").querySelectorAll(".is-skeleton").length, 1, "the review group keeps its own height too")
  assert.equal(node("focus-run-head").textContent, "在跑 —", "the running head stands before its cards")
  assert.equal(node("focus-review-head").textContent, "待复核 —", "the review head stands before its card")
  for (const head of ["focus-run-head", "focus-review-head"]) assert.equal(node(head).hidden, false)
  assert.equal(node("focus-list").querySelectorAll(".is-skeleton").length, 0, "the thin list skeleton is gone")
  assert.equal(node("focus-run").querySelectorAll(".focus-skeleton-stage").length, 6, "each running card keeps the stage bar")
  assert.equal(node("focus-run").querySelectorAll(".focus-skeleton-seg").length, 24, "the stage bar is split into four segments")
  assert.equal(node("focus-run").querySelectorAll(".focus-skeleton-worker").length, 4, "the first cards carry worker rows")
  assert.equal(node("focus-review").querySelectorAll(".focus-skeleton-worker").length, 2, "the review card carries worker rows")
  assert.equal(node("focus-run").querySelectorAll(".focus-skeleton-action").length, 12, "the card band keeps its action buttons")
  assert.equal(node("focus-empty").hidden, true, "a list still loading is not a list with nothing in it")
  assert.equal(node("focus-error").hidden, true, "nothing has failed yet")
})

test("the skeleton carries the sentence it stands in for, clipped out of view", () => {
  paint(false, false, [])
  const label = labels()
  assert.equal(label.length, 1, "one clipped label names what the bars are")
  assert.match(String(label[0].textContent), /正在读取 focus/u)
  assert.equal(node("focus-panel").getAttribute("aria-busy"), "true")
})

test("the first reply takes every bar away", () => {
  paint(true, false, [focusOf("foc-1", "doing")])
  assert.equal(bars().length, 0, "a painted list keeps no placeholder")
  assert.equal(node("focus-panel").getAttribute("aria-busy"), null)
  assert.equal(node("focus-run").querySelectorAll(".focus-item").length, 1, "the real row is what is left, in 在跑")
  assert.equal(node("focus-review").querySelectorAll(".focus-item").length, 0, "the review group drops its placeholder")
  assert.equal(node("focus-list").querySelectorAll(".focus-item").length, 0, "a doing row never draws twice")
  assert.equal(node("focus-empty").hidden, true)
})

test("a reply holding no focus swaps the bars for the empty sentence", () => {
  paint(true, false, [])
  assert.equal(bars().length, 0)
  assert.equal(node("focus-empty").hidden, false, "an empty answer is a sentence, not a skeleton")
})

test("a failed refresh drops the bars and shows the failure line with a retry button", () => {
  paint(false, true, [])
  assert.equal(bars().length, 0, "bars and a failure line never share the list")
  assert.equal(node("focus-empty").hidden, true, "a failure is not an empty list")
  const errorLine = node("focus-error")
  assert.equal(errorLine.hidden, false)
  const retry = errorLine.querySelectorAll(".ui-retry") as FakeElement[]
  assert.equal(retry.length, 1, "the failure line carries its own way out")
  assert.equal(String(retry[0].tagName).toLowerCase(), "button", "the retry is a button, not a painted div")
  assert.equal(retry[0].type, "button", "a plain button never submits a form")
  assert.equal(String(retry[0].textContent), "重试")
})

test("the retry button asks again and puts the list back into waiting", () => {
  paint(false, true, [])
  const retry = (node("focus-error").querySelectorAll(".ui-retry") as FakeElement[])[0]
  const handlers = (retry.handlers.get("click") ?? []) as Array<() => void>
  assert.equal(handlers.length, 1, "the retry is wired")
  respondWith(() => new Promise(() => undefined))
  resetRequests()
  handlers[0]()
  assert.equal(state.focusError, false, "the old failure stops standing in front of the new ask")
  assert.equal(node("focus-error").hidden, true)
  assert.ok(requests.length >= 1, "the retry asks the focus API again")
  assert.ok(bars().length >= 5, "and the panel goes back to waiting rather than to blank")
  assert.equal(skeletonCards().length, 7, "the card placeholders return with the waiting state")
})
