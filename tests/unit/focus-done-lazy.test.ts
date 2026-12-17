import assert from "node:assert/strict"
import { test } from "node:test"
import { element, flatText, loadApp, reply, requests, resetRequests, respondWith, tick, type FakeElement } from "./app-module.ts"

const app = await loadApp()
const moduleOf = (name: string): Promise<Record<string, any>> =>
  import(new URL(`../../src/web/public/${name}`, import.meta.url).href) as Promise<Record<string, any>>
const store = await moduleOf("store.js")
const doneModule = await moduleOf("focus-done.js")

const NOW = "2026-12-16T09:00:00.000Z"

function nodes(id: string): FakeElement {
  const found = element(id)
  assert.ok(found, `index.html lost #${id}`)
  return found as FakeElement
}

function fire(node: FakeElement, type: string, event: Record<string, unknown> = {}): void {
  for (const handler of [...(node.handlers.get(type) ?? [])]) {
    handler({ target: node, preventDefault: () => undefined, stopPropagation: () => undefined, ...event })
  }
}

function settle(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

async function settleTwice(): Promise<void> {
  await settle()
  await settle()
}

function doneRows(): FakeElement[] {
  return (nodes("focus-done-list").children as FakeElement[]).filter((child) => child && typeof child === "object")
}

function doneIds(): string[] {
  return doneRows().map((row) => String(row.dataset.id))
}

function findIn(holder: FakeElement, className: string): FakeElement | undefined {
  const hits = (holder.querySelectorAll(`.${className}`) as FakeElement[])
  return hits[0]
}

function item(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "foc-open",
    text: "还在做的活",
    title: "主线任务",
    state: "open",
    updatedAt: NOW,
    parent: null,
    children: [],
    ...extra,
  }
}

function finished(id: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return item({
    id,
    text: `做完的 ${id}`,
    title: `完成 ${id}`,
    state: "done",
    unread: false,
    updatedAt: NOW,
    ackedAt: NOW,
    ...extra,
  })
}

function panelItems(count: number, start = 0): Array<Record<string, unknown>> {
  return Array.from({ length: count }, (_, index) => finished(`foc-page1-${start + index}`))
}

function pages(count: number, prefix: string, start = 1): Array<Record<string, unknown>> {
  return Array.from({ length: count }, (_, index) => finished(`${prefix}-${String(start + index).padStart(2, "0")}`))
}

function resetFocusState(): void {
  store.state.focus = []
  store.state.focusLoaded = false
  store.state.focusError = false
  store.state.focusUnread = 0
  store.state.focusDoneOpen = false
  store.state.focusDoneItems = []
  store.state.focusDoneCursor = null
  store.state.focusDoneTotal = 0
  store.state.focusDoneLoaded = false
  store.state.focusDoneLoading = false
  store.state.focusDoneError = false
  for (const id of ["focus-done-list", "focus-list", "focus-run", "focus-review", "focus-wait", "focus-unread"]) {
    nodes(id).children.length = 0
  }
  const panel = nodes("focus-panel")
  panel.scrollHeight = 1000
  panel.clientHeight = 400
  panel.scrollTop = 0
}

function panelReply(items: Array<Record<string, unknown>>, finishedTotal: number, unreadCount = 0): Record<string, unknown> {
  return reply({ items, unreadCount, finishedTotal })
}

function respondPanel(state: { panelItems: Array<Record<string, unknown>>; finishedTotal: number; finished?: (call: any) => unknown }): void {
  respondWith((call) => {
    if (call.path === "/api/v1/focus?view=panel&finished=0") {
      return panelReply(state.panelItems, state.finishedTotal, state.panelItems.filter((entry) => entry.unread === true).length)
    }
    if (call.path.startsWith("/api/v1/focus?view=finished")) return state.finished ? state.finished(call) : reply({ items: [], total: state.finishedTotal, nextCursor: null })
    if (call.path === "/api/v1/questions") return reply({ answered: [] })
    if (call.path === "/api/v1/counts") return reply({})
    return reply({})
  })
}

function finishedCalls(): string[] {
  return requests.filter((call) => call.path.startsWith("/api/v1/focus?view=finished")).map((call) => call.path)
}

function clickToggle(): void {
  fire(nodes("focus-done-toggle"), "click")
}

async function paintPanel(items: Array<Record<string, unknown>>, finishedTotal: number, finished?: (call: any) => unknown): Promise<void> {
  resetRequests()
  respondPanel({ panelItems: items, finishedTotal, finished })
  assert.equal(await (app.refreshFocus() as Promise<boolean>), true)
  await settleTwice()
}

function nearBottom(): void {
  const panel = nodes("focus-panel")
  panel.scrollHeight = 1000
  panel.clientHeight = 400
  panel.scrollTop = 550
  fire(panel, "scroll")
}

test("done group starts collapsed and sends no finished request until the reader opens it", async () => {
  resetFocusState()
  await paintPanel([item(), finished("foc-unread", { unread: true })], 25, () => reply({ items: pages(20, "foc-a"), total: 25, nextCursor: "cur-2" }))
  const toggle = nodes("focus-done-toggle")
  assert.equal(nodes("focus-done-head").hidden, false)
  assert.equal(toggle.hidden, false)
  assert.equal(toggle.getAttribute("aria-expanded"), "false")
  assert.equal(toggle.getAttribute("aria-controls"), "focus-done-list")
  assert.equal(String(nodes("focus-done-title").textContent), "已完成 25")
  assert.equal(String(nodes("focus-done-mark").textContent), "展开")
  assert.equal(nodes("focus-done-list").hidden, true)
  assert.deepEqual(doneIds(), [], "a collapsed done group paints no finished cards")
  assert.equal(nodes("focus-done-status").hidden, true)
  assert.equal(nodes("focus-done-end").hidden, true)
  assert.equal(nodes("focus-done-sentinel").hidden, true)
  assert.deepEqual(finishedCalls(), [], "the first paint asks for no finished page")
  assert.equal(focusDoneMarkOf("展开"), "展开")
})

function focusDoneMarkOf(text: string): string {
  assert.equal(String(nodes("focus-done-mark").textContent), text)
  return text
}

test("the first click loads one page of twenty and shows the loading line while it waits", async () => {
  resetFocusState()
  let release = () => {}
  const waiting = new Promise<Record<string, unknown>>((resolve) => {
    release = () => resolve(reply({ items: pages(20, "foc-a"), total: 25, nextCursor: "cur-2" }))
  })
  await paintPanel([item()], 25, (call) => {
    if (call.path === "/api/v1/focus?view=finished&limit=20") return waiting
    return reply({})
  })
  resetRequests()
  clickToggle()
  await settle()
  assert.deepEqual(finishedCalls(), ["/api/v1/focus?view=finished&limit=20"], "the first click sends no cursor")
  assert.equal(String(nodes("focus-done-mark").textContent), "收起")
  assert.equal(nodes("focus-done-toggle").getAttribute("aria-expanded"), "true")
  assert.equal(nodes("focus-done-status").hidden, false)
  assert.equal(String(nodes("focus-done-status").textContent), "正在加载…")
  assert.equal(store.state.focusDoneLoading, true)
  release()
  await settleTwice()
  assert.equal(store.state.focusDoneLoaded, true)
  assert.equal(store.state.focusDoneLoading, false)
  assert.equal(doneIds().length, 20, "the first page paints all twenty rows")
  assert.equal(nodes("focus-done-list").hidden, false)
  assert.equal(nodes("focus-done-status").hidden, true)
  assert.equal(nodes("focus-done-end").hidden, true)
  assert.equal(nodes("focus-done-sentinel").hidden, false, "more pages keep the sentinel live")
  assert.equal(finishedCalls().length, 1)

  clickToggle()
  assert.equal(store.state.focusDoneOpen, false)
  assert.equal(String(nodes("focus-done-mark").textContent), "展开")
  assert.equal(nodes("focus-done-list").hidden, true)
  assert.deepEqual(doneIds(), [])
  assert.equal(finishedCalls().length, 1, "folding asks for nothing")
  clickToggle()
  await settle()
  assert.deepEqual(doneIds().length, 20, "reopening reuses the loaded page without resetting it")
  assert.equal(finishedCalls().length, 1, "reopening sends no second first-page request")
})

test("scrolling near the bottom loads the next page with the cursor, dedupes ids and stops at the end", async () => {
  resetFocusState()
  const firstPage = pages(20, "foc-a")
  const secondPage = [finished("foc-a-20"), ...pages(5, "foc-b", 21)]
  await paintPanel([item()], 25, (call) => {
    if (call.path === "/api/v1/focus?view=finished&limit=20") return reply({ items: firstPage, total: 25, nextCursor: "cur-2" })
    if (call.path === "/api/v1/focus?view=finished&limit=20&cursor=cur-2") return reply({ items: secondPage, total: 25, nextCursor: null })
    return reply({})
  })
  clickToggle()
  await settleTwice()
  resetRequests()
  const panel = nodes("focus-panel")
  panel.scrollTop = 0
  fire(panel, "scroll")
  await settleTwice()
  assert.deepEqual(finishedCalls(), [], "a scroll while far from the bottom asks for nothing")

  nearBottom()
  assert.equal(String(nodes("focus-done-status").textContent), "正在加载…")
  await settleTwice()
  assert.deepEqual(finishedCalls(), ["/api/v1/focus?view=finished&limit=20&cursor=cur-2"], "the scroll passes the previous nextCursor")
  const ids = doneIds()
  assert.equal(ids.length, 25, "the duplicate row is skipped instead of repeated")
  assert.equal(new Set(ids).size, 25, "every loaded row has one id")
  assert.equal(ids.includes("foc-a-20"), true, "the duplicate id keeps its loaded row")
  assert.equal(ids.includes("foc-b-25"), true, "the last new row is present")
  assert.equal(store.state.focusDoneCursor, null)
  assert.equal(nodes("focus-done-end").hidden, false)
  assert.equal(String(nodes("focus-done-end").textContent), "已全部加载")
  assert.equal(nodes("focus-done-sentinel").hidden, true)

  resetRequests()
  nearBottom()
  await settleTwice()
  assert.deepEqual(finishedCalls(), [], "the end stops requesting even when scrolled again")
})

test("polling keeps the open group, loaded pages, cursor and scrollTop, and reuses row nodes", async () => {
  resetFocusState()
  const first = pages(20, "foc-a")
  const second = pages(5, "foc-b", 21)
  const state = {
    panelItems: [item()],
    finishedTotal: 30,
    finished: (call: { path: string }) => {
      if (call.path === "/api/v1/focus?view=finished&limit=20") return reply({ items: first, total: 30, nextCursor: "cur-2" })
      if (call.path === "/api/v1/focus?view=finished&limit=20&cursor=cur-2") return reply({ items: second, total: 30, nextCursor: "cur-3" })
      return reply({})
    },
  }
  resetRequests()
  respondPanel(state)
  assert.equal(await (app.refreshFocus() as Promise<boolean>), true)
  await settleTwice()
  clickToggle()
  await settleTwice()
  nearBottom()
  await settleTwice()
  assert.equal(store.state.focusDoneItems.length, 25)
  assert.equal(store.state.focusDoneCursor, "cur-3")
  const panel = nodes("focus-panel")
  panel.scrollTop = 123
  const reused = doneRows().find((row) => row.dataset.id === "foc-b-25")
  assert.ok(reused, "the deep page row is loaded before the poll")

  const updatedFirst = [finished("foc-new", { title: "新结束的活" }), finished("foc-a-02", { title: "改过标题的活" }), ...pages(18, "foc-a", 3)]
  state.panelItems = [item(), item({ id: "foc-b-24", state: "open", title: "又开干了" }), finished("foc-b-23", { unread: true, title: "刚交付未读" })]
  state.finishedTotal = 28
  state.finished = (call: { path: string }) => {
    if (call.path === "/api/v1/focus?view=finished&limit=20") return reply({ items: updatedFirst, total: 28, nextCursor: "fresh-1" })
    return reply({})
  }
  resetRequests()
  assert.equal(await (app.refreshFocus() as Promise<boolean>), true)
  await settleTwice()
  assert.deepEqual(finishedCalls(), ["/api/v1/focus?view=finished&limit=20"], "the poll asks only for the fresh first page")
  assert.equal(store.state.focusDoneOpen, true, "the open state survives the poll")
  assert.equal(store.state.focusDoneCursor, "cur-3", "the deep cursor is never overwritten by the fresh head")
  assert.equal(store.state.focusDoneLoading, false)
  assert.equal(panel.scrollTop, 123, "the scroll position is untouched")
  const ids = doneIds()
  assert.equal(ids[0], "foc-new", "the new finished row lands at the head")
  assert.equal(ids.includes("foc-a-02"), true)
  assert.equal(ids.includes("foc-b-25"), true, "the old deep page is still loaded")
  assert.equal(ids.includes("foc-b-24"), false, "an item that opened again leaves the finished list")
  assert.equal(ids.includes("foc-b-23"), false, "an unread delivery leaves the read finished list")
  assert.equal(ids.length, 24, "one new row joins the twenty-five loaded rows after two stale rows are removed")
  assert.equal(String(nodes("focus-done-title").textContent), "已完成 28")
  const updated = doneRows().find((row) => row.dataset.id === "foc-a-02") as FakeElement
  assert.equal(findIn(updated, "focus-title")?.textContent, "改过标题的活", "the same id takes the fresh data")
  const kept = doneRows().find((row) => row.dataset.id === "foc-b-25")
  assert.equal(kept, reused, "an unchanged loaded row keeps its exact DOM node")
  assert.equal(flatText(kept as FakeElement).includes("做完的 foc-b-25"), true)
})

test("first load failure shows the retry line and retries on scroll or reopen", async () => {
  resetFocusState()
  let attempts = 0
  await paintPanel([item()], 2, (call) => {
    if (call.path === "/api/v1/focus?view=finished&limit=20") {
      attempts += 1
      if (attempts === 1) return reply({ error: "boom" }, 500)
      if (attempts === 2) return reply({ error: "boom" }, 500)
      return reply({ items: [finished("foc-ok-1"), finished("foc-ok-2")], total: 2, nextCursor: null })
    }
    return reply({})
  })
  clickToggle()
  await settleTwice()
  assert.equal(store.state.focusDoneLoaded, false)
  assert.equal(store.state.focusDoneError, true)
  assert.equal(nodes("focus-done-status").hidden, false)
  assert.equal(String(nodes("focus-done-status").textContent), "加载失败，向下滚动重试")
  assert.deepEqual(doneIds(), [])

  nearBottom()
  await settleTwice()
  assert.equal(attempts, 2, "scrolling at the bottom retries the first page")
  assert.equal(store.state.focusDoneError, true)
  clickToggle()
  await settleTwice()
  assert.equal(store.state.focusDoneOpen, false)
  clickToggle()
  await settleTwice()
  assert.equal(attempts, 3, "closing and opening again retries the failed first load")
  assert.equal(store.state.focusDoneLoaded, true)
  assert.equal(store.state.focusDoneError, false)
  assert.deepEqual(doneIds(), ["foc-ok-1", "foc-ok-2"])
  assert.equal(nodes("focus-done-end").hidden, false)
  assert.equal(String(nodes("focus-done-end").textContent), "已全部加载")
})

test("a fresh state returns to the collapsed default and the other groups still paint", async () => {
  resetFocusState()
  await paintPanel([
    item({ id: "foc-open", state: "open", title: "普通一条" }),
    item({ id: "foc-doing", state: "doing", title: "正在跑", updatedAt: NOW }),
    item({ id: "foc-blocked", state: "blocked", title: "等你" }),
    item({ id: "foc-review", state: "review", title: "待复核" }),
    finished("foc-read", { unread: false }),
  ], 7, () => reply({ items: pages(7, "foc-r"), total: 7, nextCursor: null }))
  assert.equal(store.state.focusDoneOpen, false)
  assert.equal(nodes("focus-done-head").hidden, false)
  assert.equal(String(nodes("focus-done-title").textContent), "已完成 7")
  assert.equal(String(nodes("focus-done-mark").textContent), "展开")
  assert.deepEqual(doneIds(), [])
  assert.deepEqual(finishedCalls(), [])
  const idsOf = (id: string): string[] => (nodes(id).children as FakeElement[]).filter((row) => row && row.dataset).map((row) => String(row.dataset.id))
  assert.deepEqual(idsOf("focus-list"), ["foc-open", "foc-blocked"], "the ordinary list still paints")
  assert.deepEqual(idsOf("focus-run"), ["foc-doing"], "the running group still paints")
  assert.deepEqual(idsOf("focus-review"), ["foc-review"], "the review group still paints")
  assert.deepEqual(idsOf("focus-wait"), [], "no grounded question leaves the waiting group empty")
  assert.equal(nodes("focus-done-list").hidden, true)

  resetFocusState()
  await paintPanel([item()], 0)
  assert.equal(nodes("focus-done-head").hidden, true, "zero finished hides the head")
  assert.equal(nodes("focus-done-toggle").hidden, true)
  assert.deepEqual(finishedCalls(), [])
  assert.equal(nodes("focus-empty").hidden, true, "the open row still keeps the panel non-empty")

  resetFocusState()
  await paintPanel([], 0)
  assert.equal(nodes("focus-empty").hidden, false, "an empty panel says so")
})

test("focusDonePageUrl omits an empty cursor and encodes an opaque one", () => {
  assert.equal(doneModule.focusDonePageUrl(null), "/api/v1/focus?view=finished&limit=20")
  assert.equal(doneModule.focusDonePageUrl(undefined), "/api/v1/focus?view=finished&limit=20")
  assert.equal(doneModule.focusDonePageUrl(""), "/api/v1/focus?view=finished&limit=20")
  assert.equal(doneModule.focusDonePageUrl("a/b c"), "/api/v1/focus?view=finished&limit=20&cursor=a%2Fb%20c")
  assert.equal(typeof doneModule.focusDoneNearBottom, "function")
  assert.equal(typeof doneModule.toggleFocusDone, "function")
  assert.equal(typeof doneModule.loadFocusDonePage, "function")
  assert.equal(typeof doneModule.refreshFocusDoneHead, "function")
})
