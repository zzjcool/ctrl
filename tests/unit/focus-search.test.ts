import assert from "node:assert/strict"
import { test } from "node:test"
import { element, loadApp, reply, requests, resetRequests, resetTimers, respondWith, tick, type FakeElement } from "./app-module.ts"

const app = await loadApp()

const moduleOf = (name: string): Promise<Record<string, any>> =>
  import(new URL(`../../src/web/public/${name}`, import.meta.url).href) as Promise<Record<string, any>>

const store = await moduleOf("store.js")
await moduleOf("focus.js")
const search = await moduleOf("focus-search.js")

const scope = globalThis as unknown as Record<string, any>

const NOW = "2026-12-19T08:00:00.000Z"

function settle(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

async function settleTwice(): Promise<void> {
  await settle()
  await settle()
}

function nodes(id: string): FakeElement {
  const found = element(id)
  assert.ok(found, `fake DOM is missing #${id}`)
  return found as FakeElement
}

function fire(node: FakeElement, type: string, event: Record<string, unknown> = {}): void {
  for (const handler of [...(node.handlers.get(type) ?? [])]) {
    handler({ target: node, preventDefault: () => undefined, stopPropagation: () => undefined, ...event })
  }
}

function rows(id: string): FakeElement[] {
  return (nodes(id).children as unknown[]).filter((child): child is FakeElement => Boolean(child) && typeof child === "object" && typeof (child as FakeElement).dataset === "object")
}

function rowIds(id: string): string[] {
  return rows(id).map((row) => String(row.dataset.id ?? ""))
}

function item(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "foc-base",
    title: "普通任务",
    text: "普通说明",
    state: "open",
    updatedAt: NOW,
    parent: null,
    children: [],
    jobs: [],
    blockedBy: [],
    ...extra,
  }
}

const liveDoing = item({
  id: "foc-live-mqtt",
  title: "部署 MQTT 网关",
  text: "给 MQTT 网关加检索",
  state: "doing",
  roleId: "role-mqtt",
  roleName: "MQTT 专家",
  stages: ["排查", "实现", "验收"],
  stageCurrent: "实现",
  stageSummary: "阶段摘要 MQTT",
  jobs: [{ id: "job-mqtt-1", state: "running", task: "跑 MQTT 测试" }],
})

const liveOpen = item({
  id: "foc-open-ui",
  title: "整理 Focus 搜索框",
  text: "给 Focus 面板加检索",
  state: "open",
  roleName: "前端工程师",
  stages: ["设计", "实现"],
  stageCurrent: "设计",
})

const liveUnread = item({
  id: "foc-unread-mqtt",
  title: "MQTT 交付回执",
  text: "已交付",
  state: "done",
  unread: true,
  deliveredAt: NOW,
  noticeSummary: "MQTT 测试全绿",
})

const finishedMqtt = item({
  id: "foc-finished-mqtt",
  title: "MQTT 发布说明",
  text: "发布说明正文",
  state: "done",
  unread: false,
})

const archivedMqtt = item({
  id: "foc-archived-mqtt",
  title: "MQTT 归档记录",
  text: "归档正文",
  state: "done",
  unread: false,
})

function finishedPayload(): Record<string, unknown>[] {
  return [finishedMqtt, liveDoing]
}

function archivePayload(): Record<string, unknown>[] {
  return [archivedMqtt, liveDoing]
}

function resetSearchState(): void {
  store.els.focusSearchInput.value = ""
  store.els.focusSearchInput.hidden = false
  store.els.focusSearch.hidden = false
  store.state.focus = []
  store.state.answered = []
  store.state.focusLoaded = false
  store.state.focusError = false
  store.state.focusErrorText = ""
  store.state.focusDoneOpen = false
  store.state.focusDoneItems = []
  store.state.focusDoneCursor = null
  store.state.focusDoneTotal = 0
  store.state.focusDoneLoaded = false
  store.state.focusDoneLoading = false
  store.state.focusDoneError = false
  store.state.focusQuery = ""
  store.state.focusSearchContext = null
  store.state.focusSearchFinished = []
  store.state.focusSearchArchived = []
  store.state.focusSearchHistoryLoaded = false
  store.state.focusSearchHistoryLoading = false
  store.state.focusSearchHistoryError = false
  for (const id of ["focus-list", "focus-wait", "focus-run", "focus-queued", "focus-review", "focus-unread", "focus-done-list", "focus-search-done-list", "focus-search-archive-list", "focus-answered-list"]) {
    nodes(id).children.length = 0
  }
}

function respond(): void {
  respondWith((call) => {
    if (call.path.startsWith("/api/v1/focus?view=panel")) return reply({ items: [liveDoing, liveOpen, liveUnread], unreadCount: 1, finishedTotal: 1 })
    if (call.path.startsWith("/api/v1/focus?view=finished")) return reply({ items: finishedPayload(), total: finishedPayload().length, nextCursor: null })
    if (call.path.startsWith("/api/v1/focus?archived=1")) return reply({ items: archivePayload(), total: archivePayload().length, nextCursor: null })
    if (call.path === "/api/v1/questions") return reply({ answered: [] })
    if (call.path === "/api/v1/counts") return reply({ focus: { count: 3, known: true }, workers: { count: 0, known: true }, changes: { count: 0, known: true }, memories: { count: 0, known: true }, focusUnread: { count: 1, known: true } })
    return reply({})
  })
}

async function paint(): Promise<void> {
  resetTimers()
  resetRequests()
  resetSearchState()
  respond()
  const ok = await (app.refreshFocus() as Promise<boolean>)
  assert.equal(ok, true, "the panel read succeeded")
  await settleTwice()
}

async function searchFor(value: string): Promise<void> {
  const input = nodes("focus-search-input")
  input.value = value
  fire(input, "input")
  tick(180)
  await settleTwice()
}

test("the matcher covers title, id, summary, role, stage, state, job and question fields", () => {
  assert.equal(search.focusMatchesQuery(liveDoing, "mqtt"), true)
  assert.equal(search.focusMatchesQuery(liveDoing, "MQTT 网关"), true)
  assert.equal(search.focusMatchesQuery(liveDoing, "live-mqtt"), true)
  assert.equal(search.focusMatchesQuery(liveDoing, "role-mqtt"), true)
  assert.equal(search.focusMatchesQuery(liveDoing, "MQTT 专家"), true)
  assert.equal(search.focusMatchesQuery(liveDoing, "实现"), true)
  assert.equal(search.focusMatchesQuery(liveDoing, "阶段摘要"), true)
  assert.equal(search.focusMatchesQuery(liveDoing, "在跑"), true)
  assert.equal(search.focusMatchesQuery(liveDoing, "doing"), true)
  assert.equal(search.focusMatchesQuery(liveDoing, "job-mqtt-1"), true)
  assert.equal(search.focusMatchesQuery(liveDoing, "跑 MQTT 测试"), true)
  assert.equal(search.focusMatchesQuery(liveDoing, "mqtt 实现"), true)
  assert.equal(search.focusMatchesQuery(liveDoing, "mqtt 前端"), false)
  assert.equal(search.focusMatchesQuery(liveDoing, "ＭＱＴＴ"), true)
  assert.equal(search.focusMatchesQuery({ ...liveDoing, noticeSummary: "交付摘要 独特词" }, "独特词"), true)
  assert.equal(search.focusMatchesQuery({ ...liveDoing, blockedBy: [{ kind: "user", id: "q1", question: { text: "要部署吗", options: ["先不部署"] }, met: false }] }, "先不部署"), true)
  assert.equal(search.focusMatchesQuery({ ...liveDoing, archived: true }, "归档"), true)
  assert.equal(search.focusMatchesQuery(liveDoing, "   "), true)
  assert.equal(search.focusMatchesQuery(liveDoing, "不存在的关键词"), false)
  assert.deepEqual(search.focusSearchTokens("  MQTT   实现  "), ["mqtt", "实现"])
  assert.doesNotThrow(() => search.focusSearchText(null))
})

test("typing filters every group, reads finished and archived history, and updates counts", async () => {
  const originalReplace = scope.history.replaceState
  const syncCalls: unknown[][] = []
  scope.history.replaceState = (...args: unknown[]) => {
    syncCalls.push(args)
  }
  try {
    await paint()
    assert.equal(nodes("focus-search-summary").hidden, true)
    assert.equal(nodes("focus-search-empty").hidden, true)
    assert.equal(nodes("focus-search-history").hidden, true)
    assert.equal(nodes("focus-search-clear").hidden, true)
    assert.deepEqual(rowIds("focus-list"), ["foc-open-ui"])
    assert.deepEqual(rowIds("focus-run"), ["foc-live-mqtt"])
    assert.deepEqual(rowIds("focus-unread"), ["foc-unread-mqtt"])

    resetRequests()
    const input = nodes("focus-search-input")
    input.value = "mqtt"
    fire(input, "input")
    tick(100)
    assert.equal(store.state.focusQuery, "", "the 180ms debounce has not fired yet")
    tick(80)
    assert.equal(store.state.focusQuery, "mqtt")
    await settleTwice()

    assert.ok(requests.some((call) => call.path === "/api/v1/focus?view=finished&limit=999"), "finished history is read at search time")
    assert.ok(requests.some((call) => call.path === "/api/v1/focus?archived=1&limit=999"), "archived history is read at search time")
    assert.deepEqual(rowIds("focus-run"), ["foc-live-mqtt"])
    assert.deepEqual(rowIds("focus-list"), [])
    assert.deepEqual(rowIds("focus-unread"), ["foc-unread-mqtt"])
    assert.deepEqual(rowIds("focus-search-done-list"), ["foc-finished-mqtt"])
    assert.deepEqual(rowIds("focus-search-archive-list"), ["foc-archived-mqtt"])
    assert.equal(nodes("focus-done-head").hidden, true, "normal finished controls hide while searching")
    assert.equal(nodes("focus-done-list").hidden, true)
    assert.equal(nodes("focus-search-history").hidden, false)
    assert.equal(nodes("focus-search-done-head").hidden, false)
    assert.equal(nodes("focus-search-done-head").textContent, "已完成 · 匹配 1")
    assert.equal(nodes("focus-search-archive-head").hidden, false)
    assert.equal(nodes("focus-search-archive-head").textContent, "已归档 · 匹配 1")
    assert.equal(nodes("focus-search-summary").hidden, false)
    assert.equal(nodes("focus-search-summary").textContent, "匹配 4 条")
    assert.equal(nodes("focus-search-clear").hidden, false)
    assert.equal(nodes("focus-empty").hidden, true)
    assert.equal(nodes("focus-search-empty").hidden, true)
    assert.equal(input.value, "mqtt")
    assert.ok(syncCalls.some((args) => String(args[2]).includes("q=mqtt")), "the query lands in the URL")

    resetRequests()
    input.value = "MQTT 实现"
    fire(input, "input")
    tick(180)
    await settleTwice()
    assert.equal(requests.some((call) => call.path.includes("view=finished")), false, "history is fetched once")
    assert.deepEqual(rowIds("focus-run"), ["foc-live-mqtt"])
    assert.deepEqual(rowIds("focus-list"), [])
    assert.deepEqual(rowIds("focus-unread"), [])
    assert.deepEqual(rowIds("focus-search-done-list"), [])
    assert.deepEqual(rowIds("focus-search-archive-list"), [])
    assert.equal(nodes("focus-search-history").hidden, true)
    assert.equal(nodes("focus-search-summary").textContent, "匹配 1 条")
  } finally {
    scope.history.replaceState = originalReplace
  }
})

test("no match paints the empty state and its clear button restores the full list", async () => {
  await paint()
  await searchFor("zzz-没有")
  assert.equal(nodes("focus-search-empty").hidden, false)
  assert.equal(nodes("focus-search-empty-text").textContent, "没有匹配“zzz-没有”的 Focus")
  assert.equal(nodes("focus-empty").hidden, true, "the search empty state replaces the empty-panel line")
  assert.deepEqual(rowIds("focus-run"), [])
  assert.deepEqual(rowIds("focus-list"), [])
  assert.deepEqual(rowIds("focus-unread"), [])
  assert.deepEqual(rowIds("focus-search-done-list"), [])
  assert.deepEqual(rowIds("focus-search-archive-list"), [])

  fire(nodes("focus-search-reset"), "click")
  assert.equal(nodes("focus-search-input").value, "")
  assert.equal(store.state.focusQuery, "")
  assert.equal(nodes("focus-search-empty").hidden, true)
  assert.equal(nodes("focus-search-summary").hidden, true)
  assert.equal(nodes("focus-search-clear").hidden, true)
  assert.equal(nodes("focus-done-head").hidden, false)
  assert.deepEqual(rowIds("focus-run"), ["foc-live-mqtt"])
  assert.deepEqual(rowIds("focus-list"), ["foc-open-ui"])
  assert.deepEqual(rowIds("focus-unread"), ["foc-unread-mqtt"])
})

test("clear button and Escape reset the query while keeping focus", async () => {
  await paint()
  await searchFor("mqtt")
  const input = nodes("focus-search-input")
  let focused = 0
  input.focus = () => {
    focused += 1
  }
  fire(nodes("focus-search-clear"), "click")
  assert.equal(input.value, "")
  assert.equal(store.state.focusQuery, "")
  assert.equal(focused, 1, "clear returns focus to the field")

  input.value = "open"
  fire(input, "input")
  tick(180)
  await settleTwice()
  assert.equal(store.state.focusQuery, "open")
  let prevented = false
  let stopped = false
  fire(input, "keydown", {
    key: "Escape",
    preventDefault: () => {
      prevented = true
    },
    stopPropagation: () => {
      stopped = true
    },
  })
  assert.equal(prevented, true)
  assert.equal(stopped, true)
  assert.equal(input.value, "")
  assert.equal(store.state.focusQuery, "")
  assert.equal(focused, 2)
})

test("IME composition waits for compositionend before filtering", async () => {
  await paint()
  const input = nodes("focus-search-input")
  input.value = "mq"
  fire(input, "compositionstart")
  fire(input, "input", { isComposing: true })
  tick(300)
  await settleTwice()
  assert.equal(store.state.focusQuery, "", "composition text does not trigger the search")
  fire(input, "compositionend")
  await settleTwice()
  assert.equal(store.state.focusQuery, "mq")
  assert.deepEqual(rowIds("focus-run"), ["foc-live-mqtt"])
})

test("slash focuses search only when no editable control owns the key", async () => {
  await paint()
  const input = nodes("focus-search-input")
  input.getBoundingClientRect = () => ({ top: 0, bottom: 44, height: 44, width: 320, left: 0, right: 320 })
  let focused = 0
  let selected = 0
  input.focus = () => {
    focused += 1
  }
  input.select = () => {
    selected += 1
  }
  let prevented = false
  search.focusSearchSlashKey({ key: "/", target: { closest: () => null }, preventDefault: () => { prevented = true } })
  assert.equal(prevented, true)
  assert.equal(focused, 1)
  assert.equal(selected, 1)
  search.focusSearchSlashKey({ key: "/", target: { closest: (selector: string) => (selector.includes("input") ? {} : null) }, preventDefault: () => { prevented = false } })
  assert.equal(focused, 1, "typing inside a field never steals the slash")
})

test("the query survives a URL round trip and clearing drops q", () => {
  const originalReplace = scope.history.replaceState
  const originalState = scope.history.state
  const calls: unknown[][] = []
  scope.history.replaceState = (stateArg: unknown, title: unknown, url: unknown) => {
    calls.push([stateArg, title, url])
  }
  scope.history.state = { depth: 2 }
  scope.location.href = "http://127.0.0.1/#/focus"
  scope.location.pathname = "/"
  scope.location.search = ""
  scope.location.hash = "#/focus"
  try {
    search.applyFocusQuery("MQTT 实现")
    assert.deepEqual(calls[0], [{ depth: 2 }, "", "/?q=MQTT+%E5%AE%9E%E7%8E%B0#/focus"])
    scope.location.search = "?q=MQTT+%E5%AE%9E%E7%8E%B0"
    assert.equal(search.focusSearchQueryFromUrl(), "MQTT 实现")
    search.clearFocusSearch(false)
    assert.equal(calls[1]?.[2], "/#/focus")
    scope.location.search = "?q=%E6%90%9C%E7%B4%A2"
    assert.equal(search.focusSearchQueryFromUrl(), "搜索")
    scope.location.search = ""
    assert.equal(search.focusSearchQueryFromUrl(), "")
  } finally {
    scope.history.replaceState = originalReplace
    scope.history.state = originalState
    scope.location.href = "http://127.0.0.1/"
    scope.location.pathname = "/"
    scope.location.search = ""
    scope.location.hash = ""
  }
})
