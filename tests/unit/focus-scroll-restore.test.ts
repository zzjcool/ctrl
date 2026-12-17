import assert from "node:assert/strict"
import { test } from "node:test"
import { element, ensureElement, fakeElement, loadApp, resetRequests, respondWith, type FakeElement } from "./app-module.ts"

const app = await loadApp()
const store = (await import(new URL("../../src/web/public/store.js", import.meta.url).href)) as Record<string, any>
const drawer = (await import(new URL("../../src/web/public/focus-detail.js", import.meta.url).href)) as Record<string, any>
const work = (await import(new URL("../../src/web/public/work.js", import.meta.url).href)) as Record<string, any>

const FOCUS_ID = "foc-scroll-1"

function nodes(id: string): FakeElement {
  const found = element(id)
  assert.ok(found, `index.html lost #${id}`)
  return found as FakeElement
}

function item(): Record<string, unknown> {
  return {
    id: FOCUS_ID,
    text: "列表滚到 A 后进入详情把详情滚到底再返回",
    title: "滚动位置",
    state: "open",
    updatedAt: "2026-12-16T03:00:00.000Z",
    parent: null,
    children: [],
    blockedBy: [],
    jobs: [],
    revisions: [],
    repo: "ctrl",
  }
}

function phoneQuery(matches: boolean): void {
  const scope = globalThis as unknown as Record<string, any>
  const list = scope.window.matchMedia("(max-width: 919px)")
  if (typeof list.fire === "function") list.fire(matches)
  else list.matches = matches
}

function prepare(phone: boolean): { list: FakeElement; detail: FakeElement; sheet: FakeElement } {
  resetRequests()
  respondWith(null)
  work.closeWork()
  drawer.closeFocusDetail()
  phoneQuery(phone)
  const aside = ensureElement("aside", "aside")
  const sheet = fakeElement("sheet-scroll", "div")
  sheet.className = "aside-scroll"
  aside.replaceChildren(sheet)
  const list = ensureElement("focus-panel", "div")
  const detail = ensureElement("focus-detail", "div")
  list.hidden = false
  detail.hidden = true
  list.scrollTop = 0
  detail.scrollTop = 0
  sheet.scrollTop = 0
  store.state.focus = [item()]
  store.state.focusLoaded = true
  return { list, detail, sheet }
}

test("on a phone the shared sheet scroller starts the detail at the top and returns the list to A", () => {
  const { list, detail, sheet } = prepare(true)
  list.scrollTop = 180
  sheet.scrollTop = 180
  drawer.openFocusDetail(FOCUS_ID)
  assert.equal(detail.hidden, false, "the detail is open")
  assert.equal(list.hidden, true, "the list leaves the flow")
  assert.equal(sheet.scrollTop, 0, "the detail starts from the top instead of inheriting the list offset")
  sheet.scrollTop = 2755
  drawer.closeFocusDetail()
  assert.equal(list.hidden, false, "the list is back")
  assert.equal(detail.hidden, true, "the detail is gone")
  assert.equal(sheet.scrollTop, 180, "the list returns to the offset it had before entering the detail")
})

test("on desktop the list and detail scrollers stay independent and the list returns to A after scrolling the detail to the bottom", () => {
  const { list, detail } = prepare(false)
  list.scrollTop = 180
  detail.scrollTop = 900
  drawer.openFocusDetail(FOCUS_ID)
  assert.equal(detail.hidden, false, "the detail is open")
  assert.equal(detail.scrollTop, 0, "a fresh detail opens at its own top even if an older detail left an offset")
  detail.scrollTop = 2518
  assert.equal(list.scrollTop, 180, "scrolling the detail never writes into the list scroller")
  drawer.closeFocusDetail()
  assert.equal(list.hidden, false, "the list is back")
  assert.equal(detail.hidden, true, "the detail is gone")
  assert.equal(list.scrollTop, 180, "the list keeps the offset it had before entering the detail")
})

test("focus-agent shares the focus list's saved position without leaking detail scroll", () => {
  const { list, sheet } = prepare(true)
  sheet.scrollTop = 180
  drawer.openFocusDetail(FOCUS_ID)
  sheet.scrollTop = 2755
  work.openDetail("focus-agent", FOCUS_ID)
  assert.equal(sheet.scrollTop, 0, "the agent detail also opens at the top of the shared scroller")
  sheet.scrollTop = 1600
  work.closeDetail()
  assert.equal(list.hidden, false, "leaving the agent detail returns to the focus list")
  assert.equal(sheet.scrollTop, 180, "the focus list comes back to A")
})

test("a phone is recognised from the layout query, not from the sheet element existing", () => {
  const { list, sheet } = prepare(true)
  const aside = nodes("aside")
  aside.replaceChildren()
  list.scrollTop = 180
  sheet.scrollTop = 180
  work.openDetail("focus", FOCUS_ID)
  work.closeDetail()
  assert.equal(list.scrollTop, 180, "without a mounted sheet scroller the focus panel is still restored")
})
