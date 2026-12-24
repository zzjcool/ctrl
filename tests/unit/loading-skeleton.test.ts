import assert from "node:assert/strict"
import { test } from "node:test"
import { element, loadApp, reply, requests, resetRequests, respondWith, tick } from "./app-module.ts"
import type { FakeElement } from "./app-module.ts"

const app = await loadApp()
const storeUrl = new URL("../../src/web/public/store.js", import.meta.url).href
const store = (await import(storeUrl)) as Record<string, unknown>

interface DrawerState {
  memories: unknown[]
  memoriesLoaded: boolean
  memoriesLoading: boolean
  memoriesError: string
  drawerQuery: string
}

interface ObserveView {
  data: unknown
  loaded: boolean
  error: boolean
}

function drawer(): DrawerState {
  return store.state as unknown as DrawerState
}

function observeView(): ObserveView {
  return app.observeView as ObserveView
}

function node(id: string): FakeElement {
  const found = element(id)
  assert.ok(found !== undefined, `index.html has no #${id}`)
  return found
}

function lines(id: string): FakeElement[] {
  return node(id).querySelectorAll(".skeleton-line") as FakeElement[]
}

function buttons(id: string): FakeElement[] {
  return node(id).querySelectorAll(".ui-retry") as FakeElement[]
}

function resetDrawer(): void {
  const current = drawer()
  current.memories = []
  current.memoriesLoaded = false
  current.memoriesError = ""
  resetRequests()
  respondWith(null)
}

function resetObserve(): void {
  const view = observeView()
  view.data = null
  view.loaded = false
  view.error = false
  const modules = app.observeModules as Record<string, { status: string; hasValue: boolean; value: unknown; error: boolean }>
  for (const key of Object.keys(modules)) {
    modules[key].status = "idle"
    modules[key].hasValue = false
    modules[key].value = null
    modules[key].error = false
  }
  resetRequests()
  respondWith(null)
}

test("the memory drawer draws a shaped skeleton while its first read is in flight", () => {
  resetDrawer()
  app.renderMemories()
  const rows = node("memory-list").querySelectorAll(".memory-skeleton") as FakeElement[]
  assert.ok(rows.length >= 3, "the drawer is not blank while the first read is in flight")
  assert.ok(lines("memory-list").length > 0, "the placeholder is built from the skeleton lines")
  assert.deepEqual(
    rows.map((row) => row.dataset.pinned),
    ["true", "false", "false", "false"],
    "the pinned row keeps its accent bar, so the list is not a column of identical bars",
  )
  for (const row of rows) {
    assert.equal(row.className.split(" ")[0], "memory-item", "a placeholder reuses the real row box")
    assert.ok((row.querySelectorAll(".memory-head") as FakeElement[]).length === 1)
    assert.ok((row.querySelectorAll(".memory-text") as FakeElement[]).length >= 1)
    assert.equal(row.querySelectorAll(".memory-flag").length, 1, "the head keeps the state chip")
    assert.equal(row.querySelectorAll(".memory-imp").length, 1, "the head keeps the importance slot")
    assert.equal(row.querySelectorAll(".memory-skeleton-action").length, 2, "the head keeps its two action buttons")
  }
  const labels = node("memory-panel").querySelectorAll(".skeleton-label") as FakeElement[]
  assert.deepEqual(labels.map((label) => label.textContent), ["正在读记忆"], "the placeholder says what the wait is about")
  assert.equal(node("memory-panel").getAttribute("aria-busy"), "true")
  assert.equal(node("memory-list").querySelectorAll(".skeleton-label").length, 0)
  assert.equal(node("memory-empty").hidden, true, "loading is not the empty state")
  assert.equal(node("memory-error").hidden, true)
})

test("the memory drawer lets the skeleton go once the list lands, empty or not", () => {
  resetDrawer()
  app.renderMemories()
  assert.ok(lines("memory-list").length > 0)
  drawer().memoriesLoaded = true
  app.renderMemories()
  assert.deepEqual(lines("memory-list"), [], "the skeleton leaves with the load")
  assert.equal(node("memory-panel").getAttribute("aria-busy"), null)
  assert.equal(node("memory-panel").querySelectorAll(".skeleton-label").length, 0)
  assert.equal(node("memory-empty").hidden, false, "a loaded empty list says so")
  drawer().memories = [{ id: "m1", text: "一条记忆", kind: "fact", createdAt: "", importance: 0.5, state: "raw", pinned: false }]
  app.renderMemories()
  assert.deepEqual(lines("memory-list"), [])
  assert.equal(node("memory-empty").hidden, true)
})

test("a failed memory read drops the skeleton, shows the error and offers a retry", () => {
  resetDrawer()
  app.renderMemories()
  assert.ok(lines("memory-list").length > 0)
  drawer().memoriesError = "拉不到记忆：后端没接上"
  app.renderMemories()
  assert.deepEqual(lines("memory-list"), [], "a fault is not a wait: no skeleton beside the error")
  assert.equal(node("memory-panel").getAttribute("aria-busy"), null)
  assert.equal(node("memory-panel").querySelectorAll(".skeleton-label").length, 0)
  assert.equal(node("memory-error").hidden, false)
  assert.equal(node("memory-empty").hidden, true)
  const retry = buttons("memory-error")
  assert.equal(retry.length, 1, "the error line carries one way back")
  assert.equal(retry[0].tagName, "BUTTON", "the retry is a button, so it is keyboard reachable")
  assert.equal(retry[0].textContent, "重试")
})

test("the memory retry clears the fault and puts the skeleton back while the read runs", () => {
  resetDrawer()
  drawer().memoriesError = "拉不到记忆：后端没接上"
  app.renderMemories()
  const retry = buttons("memory-error")[0]
  for (const handler of retry.handlers.get("click") ?? []) handler({ target: retry })
  assert.equal(drawer().memoriesError, "")
  assert.equal(node("memory-error").hidden, true)
  assert.ok(lines("memory-list").length > 0, "a retry is a fresh wait, so the skeleton returns")
})

test("the recent writes block waits with its own skeleton rows before the first reply lands", async () => {
  app.__resetMemoryDrawerForTests()
  resetRequests()
  let settleReply: (value: unknown) => void = () => undefined
  respondWith(() => new Promise((resolve) => { settleReply = resolve }))
  const pending = app.refreshMemoryWrites() as Promise<unknown>
  const host = node("memory-writes")
  assert.equal(host.hidden, false, "the waiting block holds its place instead of appearing later")
  assert.equal((host.querySelectorAll(".memory-write-skeleton") as FakeElement[]).length, 3, "three write rows stand in for the list")
  assert.ok(lines("memory-writes").length > 0, "the placeholder is built from the skeleton lines")
  assert.deepEqual(
    (host.querySelectorAll(".skeleton-label") as FakeElement[]).map((label) => label.textContent),
    ["正在读最近的写入"],
    "the placeholder says what the wait is about",
  )
  assert.equal(host.getAttribute("aria-busy"), "true")
  settleReply(reply({ count: 1, ops: [{ id: "mop-1", at: "2026-12-08T09:40:00.000Z", op: "promote", actor: "agent", targets: [], createdId: null, rolledBackAt: null, rollbackable: true, isRollback: false, file: "/a/AGENTS.md", diff: { added: ["x"], removed: [] }, states: [] }] }))
  await pending
  assert.deepEqual(host.querySelectorAll(".memory-write-skeleton") as FakeElement[], [], "the skeleton leaves once the writes land")
  assert.equal((host.querySelectorAll(".memory-write") as FakeElement[]).length, 1, "the real write replaces the placeholder")
  assert.equal(host.getAttribute("aria-busy"), null)
  assert.deepEqual(host.querySelectorAll(".skeleton-label") as FakeElement[], [])
  app.__resetMemoryDrawerForTests()
})

test("a memory search keeps the old rows and shows a skeleton row while the query runs", async () => {
  resetDrawer()
  const current = drawer()
  current.memories = [{ id: "m1", text: "旧的一条", kind: "fact", createdAt: "", importance: 0.5, state: "raw", pinned: false }]
  current.memoriesLoaded = true
  current.memoriesError = ""
  current.drawerQuery = "cache"
  current.memoriesLoading = true
  app.renderMemories()
  const rows = node("memory-list").querySelectorAll(".memory-item") as FakeElement[]
  assert.equal(rows[0]?.dataset.id, "m1", "the old row stays where it was while the search runs")
  assert.ok((node("memory-list").querySelectorAll(".memory-skeleton") as FakeElement[]).length >= 1, "a skeleton row stands beside the kept list")
  assert.deepEqual(
    (node("memory-panel").querySelectorAll(".skeleton-label") as FakeElement[]).map((label) => label.textContent),
    ["正在搜记忆"],
    "the waiting row names the search",
  )
  assert.equal(node("memory-panel").getAttribute("aria-busy"), "true")
  assert.equal(node("memory-list").querySelectorAll(".skeleton-label").length, 0)
  assert.match(String(node("drawer-sum").textContent), /正在搜记忆…/u, "the count line also says a search is running")
  current.memories = []
  current.memoriesLoading = false
  app.renderMemories()
  assert.deepEqual(node("memory-list").querySelectorAll(".memory-skeleton") as FakeElement[], [], "the skeleton leaves with the answer")
  assert.equal(node("memory-panel").getAttribute("aria-busy"), null)
  assert.equal(node("memory-panel").querySelectorAll(".skeleton-label").length, 0)
  assert.equal(node("memory-empty").hidden, false, "an empty answer says so")
  current.drawerQuery = ""
  resetDrawer()
})

test("the observe page draws skeletons over its charts and its rows while it loads", () => {
  resetObserve()
  app.renderObserve()
  for (const id of ["observe-chart", "observe-lag"]) {
    const plots = node(id).querySelectorAll(".observe-chart-plot") as FakeElement[]
    assert.equal(plots.length, 1, `#${id} keeps the chart box while the chart is missing`)
    assert.equal(plots[0].className.includes("is-skeleton"), true)
    assert.ok((plots[0].querySelectorAll(".skeleton-line") as FakeElement[]).length > 0, `#${id} stands in for the plot`)
  }
  assert.equal(node("observe-ring").querySelectorAll(".observe-chart-plot").length, 0, "memory is text, not a chart")
  const memorySays = node("observe-ring").querySelectorAll(".observe-say") as FakeElement[]
  assert.ok(memorySays.length > 0, "memory waits as real say lines")
  assert.equal(memorySays.every((line) => line.classList.contains("is-skeleton")), true)
  for (const id of ["observe-checks", "observe-storage", "observe-slow", "observe-trend", "observe-kinds"]) {
    assert.ok(lines(id).length > 0, `#${id} is a region and it waits as one`)
  }
  assert.equal(node("observe-host-today").querySelectorAll(".ui-stat").length, 4, "the host card keeps four stat cards")
  assert.equal(node("observe-checks").querySelectorAll(".observe-check").length, 4, "the checks list keeps four rows")
  assert.equal(node("observe-trend").querySelectorAll(".observe-trend-row").length, 2, "the trend table keeps two data rows")
  assert.equal(node("observe-chart").querySelectorAll(".observe-chart-bar").length, 7, "the chart waits with bars")
  assert.equal(node("observe-kinds").querySelectorAll(".observe-chart-bar").length, 5, "kinds keeps its own bar count")
  assert.equal(node("observe-ring").querySelectorAll(".observe-chart-bar").length, 0, "memory keeps no bars")
  assert.equal(node("observe-budget").querySelectorAll(".ui-track").length, 1, "the budget keeps its meter")
  assert.equal(node("observe-ticks").querySelectorAll(".observe-dist").length, 1, "the ticks keep their distribution block")
  assert.equal(node("observe-panel").querySelectorAll(".skeleton-label").length, 1, "one loading label covers the whole panel")
  assert.equal(node("observe-empty").hidden, true, "loading is not the empty state")
  assert.equal(node("observe-error").hidden, true)
})

test("the observe skeleton leaves when the load lands and when it fails", async () => {
  resetObserve()
  app.renderObserve()
  assert.ok(lines("observe-chart").length > 0)
  respondWith(() => reply({}))
  assert.equal(await app.refreshObserve(), true)
  assert.deepEqual(lines("observe-chart"), [], "the skeleton leaves with the load")
  assert.deepEqual(lines("observe-checks"), [])
  respondWith(() => reply({ error: "observe is down" }, 500))
  assert.equal(await app.refreshObserve(), false)
  assert.deepEqual(lines("observe-chart"), [], "a fault is not a wait: no skeleton beside the error")
  assert.equal(node("observe-error").hidden, false)
  const retry = buttons("observe-error")
  assert.equal(retry.length, 1)
  assert.equal(retry[0].tagName, "BUTTON")
  assert.equal(retry[0].textContent, "重试")
})

test("the observe retry clears the fault and asks the observe endpoint again", async () => {
  resetObserve()
  respondWith(() => reply({ error: "observe is down" }, 500))
  assert.equal(await app.refreshObserve(), false)
  assert.equal(node("observe-error").hidden, false)
  const retry = buttons("observe-error")[0]
  respondWith(() => reply({}))
  for (const handler of retry.handlers.get("click") ?? []) handler({ target: retry })
  assert.equal(observeView().error, false)
  assert.ok(lines("observe-chart").length > 0, "the retry shows the wait it starts")
  tick(0)
  await Promise.resolve()
  await Promise.resolve()
  const paths = requests.map((call) => String(call.path))
  assert.equal(paths.length >= 1, true, "the retry asks the server again")
  assert.equal(paths[0].startsWith("/api/v1/observe"), true, "the retry reads the panel, not the queue cache")
})
