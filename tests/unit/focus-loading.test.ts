import assert from "node:assert/strict"
import { test } from "node:test"
import { element, fakeElement, loadApp, requests, resetRequests, respondWith, type FakeElement } from "./app-module.ts"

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
  assert.ok(cards.length >= 2, `the panel holds card shaped placeholders, got ${cards.length}`)
  for (const row of cards) assert.equal(String(row.tagName).toLowerCase(), "li", "the cards are list items, never bare divs in a ul")
  for (const row of cards) assert.equal(row.dataset.card, "large", "each placeholder keeps the large card shape")
  for (const row of cards) assert.equal(row.getAttribute("aria-hidden"), "true", "the decorative card is hidden from assistive tech")
  assert.equal(node("focus-run").querySelectorAll(".is-skeleton").length, 1, "the running group starts with its visible card")
  assert.equal(node("focus-review").querySelectorAll(".is-skeleton").length, 1, "the review group keeps its own height too")
  assert.equal(node("focus-run-head").textContent, "在跑 —", "the running head stands before its cards")
  assert.equal(node("focus-review-head").textContent, "待复核 —", "the review head stands before its card")
  for (const head of ["focus-run-head", "focus-review-head"]) assert.equal(node(head).hidden, false)
  assert.equal(node("focus-list").querySelectorAll(".is-skeleton").length, 0, "the thin list skeleton is gone")
  assert.equal(node("focus-run").querySelectorAll(".focus-skeleton-stage").length, 1, "the running card keeps the stage bar")
  assert.equal(node("focus-run").querySelectorAll(".focus-skeleton-seg").length, 4, "the stage bar is split into four segments")
  assert.equal(node("focus-run").querySelectorAll(".focus-skeleton-worker").length, 2, "the first running card carries worker rows")
  assert.equal(node("focus-review").querySelectorAll(".focus-skeleton-worker").length, 0, "the review card stays compact")
  assert.equal(node("focus-run").querySelectorAll(".focus-skeleton-action").length, 2, "the card band keeps its action buttons")
  assert.equal(node("focus-review").querySelectorAll(".focus-skeleton-action").length, 2, "the review band keeps its action buttons")
  assert.equal(node("focus-empty").hidden, true, "a list still loading is not a list with nothing in it")
  assert.equal(node("focus-error").hidden, true, "nothing has failed yet")
})

test("the skeleton carries the sentence it stands in for, clipped out of view", () => {
  paint(false, false, [])
  const label = labels()
  assert.equal(label.length, 1, "one clipped label names what the bars are")
  assert.match(String(label[0].textContent), /正在读取 Focus/u)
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
  assert.equal(skeletonCards().length, 2, "the card placeholders return with the waiting state")
})

test("the focus skeleton grows to the viewport and trims when it shrinks", async () => {
  const focusSkeleton = await moduleOf("focus-skeleton.js")
  const panel = fakeElement("fit-panel")
  panel.getBoundingClientRect = () => ({ top: 0, bottom: 900, height: 900, width: 440, left: 0, right: 440 })
  const run = fakeElement("fit-run", "ul")
  const review = fakeElement("fit-review", "ul")
  const rectOf = () => {
    const bottom = 50 + run.childElementCount * 100 + review.childElementCount * 100
    return { top: 0, bottom, height: bottom, width: 400, left: 0, right: 400 }
  }
  run.getBoundingClientRect = rectOf
  review.getBoundingClientRect = rectOf
  run.replaceChildren(focusSkeleton.focusSkeletonCardEl(0, { workers: false }))
  review.replaceChildren(focusSkeleton.focusSkeletonCardEl(1, { workers: false }))
  const scope = globalThis as unknown as { window: { innerHeight: number } }
  const nativeInner = scope.window.innerHeight
  scope.window.innerHeight = 900
  try {
    focusSkeleton.fitFocusSkeleton(run, review, panel, true)
    assert.equal(run.childElementCount, 7, "the run group adds cards until the viewport is covered")
    assert.equal(review.childElementCount, 1, "the review group keeps its single card")
    scope.window.innerHeight = 450
    focusSkeleton.fitFocusSkeleton(run, review, panel, true)
    assert.equal(run.childElementCount, 3, "a shorter viewport trims the extra cards back to the cards that fit")
  } finally {
    scope.window.innerHeight = nativeInner
    focusSkeleton.fitFocusSkeleton(run, review, panel, false)
  }
})
