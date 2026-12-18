import assert from "node:assert/strict"
import { test } from "node:test"
import { documentHandlersOf, element, flatText, loadApp, reply, requests, resetRequests, respondWith, type FakeElement } from "./app-module.ts"

const app = await loadApp()
const moduleOf = (name: string): Promise<Record<string, any>> =>
  import(new URL(`../../src/web/public/${name}`, import.meta.url).href) as Promise<Record<string, any>>
const store = await moduleOf("store.js")
const drawer = await moduleOf("focus-detail.js")
const agent = await moduleOf("focus-agent.js")
const work = await moduleOf("work.js")
const router = await moduleOf("router.js")

const NOW = "2026-12-18T08:00:00.000Z"
const DONE_ID = "foc-done-old"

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

function openItem(): Record<string, unknown> {
  return {
    id: "foc-open",
    text: "还在做的活",
    title: "主线任务",
    state: "open",
    updatedAt: NOW,
    parent: null,
    children: [],
  }
}

function doneItem(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: DONE_ID,
    text: "排查 compaction / worker 缓存命中率偏低的原因\n第二行细节",
    title: "排查 compaction / worker 缓存命中率偏低",
    state: "done",
    unread: false,
    updatedAt: NOW,
    deliveredAt: NOW,
    ackedAt: NOW,
    parent: null,
    children: [],
    ...extra,
  }
}

function resetState(): void {
  drawer.closeFocusDetail()
  agent.closeFocusAgent()
  work.closeWork()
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
  store.state.focusFetched = new Map()
  for (const id of ["focus-done-list", "focus-list", "focus-run", "focus-review", "focus-wait", "focus-unread", "focus-answered-list"]) {
    nodes(id).children.length = 0
  }
  const panel = nodes("focus-panel")
  panel.scrollHeight = 1000
  panel.clientHeight = 400
  panel.scrollTop = 0
}

function doneRows(): FakeElement[] {
  return (nodes("focus-done-list").children as FakeElement[]).filter((child) => child && typeof child === "object")
}

test("a completed focus loaded from the finished page opens detail from the card, the detail button and the chat link", async () => {
  resetState()
  const done = doneItem()
  respondWith((call) => {
    if (call.path === "/api/v1/focus?view=panel&finished=0") return reply({ items: [openItem()], unreadCount: 0, finishedTotal: 1 })
    if (call.path.startsWith("/api/v1/focus?view=finished")) return reply({ items: [done], total: 1, nextCursor: null })
    if (call.path === "/api/v1/questions") return reply({ answered: [] })
    if (call.path === `/api/v1/focus/${DONE_ID}/events`) return reply({ item: done, messages: [], activity: [] })
    return reply({})
  })
  assert.equal(await (app.refreshFocus() as Promise<boolean>), true)
  fire(nodes("focus-done-toggle"), "click")
  await settleTwice()
  assert.equal(doneRows().length, 1, "the done group paints the loaded finished card")
  assert.equal(store.state.focus.some((entry: Record<string, unknown>) => entry.id === DONE_ID), false, "the finished card is not in the active panel pool")

  const row = doneRows()[0]
  const title = (row.querySelector(".focus-title") ?? row) as FakeElement
  fire(nodes("focus-done-list"), "click", { target: title })
  assert.equal(drawer.isFocusDetailOpen(), true, "clicking the finished card body opens its detail")
  assert.equal(nodes("focus-detail").hidden, false)
  assert.equal(nodes("focus-panel").hidden, true)
  assert.equal(nodes("focus-detail-title").textContent, "排查 compaction / worker 缓存命中率偏低")
  assert.match(String(nodes("focus-detail-text").innerHTML), /排查 compaction/u)
  assert.deepEqual(work.addressState(), { page: "focus", id: DONE_ID, sub: null }, "the address names the opened finished focus")
  drawer.closeFocusDetail()

  const open = row.querySelector(".focus-detail-open") as FakeElement
  assert.equal(open.textContent, "详情")
  fire(nodes("focus-done-list"), "click", { target: open })
  assert.equal(drawer.isFocusDetailOpen(), true, "the 详情 button opens the same detail")
  drawer.closeFocusDetail()

  resetRequests()
  const link = row.querySelector(".focus-agent-link") as FakeElement
  assert.equal(link.textContent, "对话")
  for (const handler of documentHandlersOf("click")) {
    handler({ target: link, button: 0, preventDefault: () => undefined, stopPropagation: () => undefined })
  }
  await settleTwice()
  assert.equal(nodes("focus-agent").hidden, false, "the 对话 link opens the agent conversation for a finished focus")
  assert.equal(nodes("focus-detail").hidden, true)
  assert.deepEqual(work.addressState(), { page: "focus", id: DONE_ID, sub: "agent" })
  const events = requests.filter((call) => call.path.startsWith(`/api/v1/focus/${DONE_ID}/events`))
  assert.equal(events.length, 1, "the conversation reads the finished focus events")
  agent.closeFocusAgent()
  work.closeWork()
})

test("a cold link to a finished focus outside the loaded pages fetches its detail once", async () => {
  resetState()
  const done = doneItem()
  respondWith((call) => {
    if (call.path === "/api/v1/focus?view=panel&finished=0") return reply({ items: [openItem()], unreadCount: 0, finishedTotal: 394 })
    if (call.path === `/api/v1/focus/${DONE_ID}`) return reply({ item: done })
    if (call.path === "/api/v1/questions") return reply({ answered: [] })
    return reply({})
  })
  store.state.focus = [openItem()]
  store.state.focusLoaded = true
  store.state.focusError = false
  const scope = globalThis as unknown as { location: { hash: string } }
  scope.location.hash = `#/focus/${DONE_ID}`
  await router.applyAddress()
  assert.equal(drawer.isFocusDetailOpen(), true, "the deep link opens the fetched finished focus")
  assert.equal(nodes("focus-detail-title").textContent, "排查 compaction / worker 缓存命中率偏低")
  assert.equal(flatText(nodes("focus-detail-body")).includes(DONE_ID), false)
  scope.location.hash = ""
  drawer.closeFocusDetail()
  work.closeWork()
})

test("a failed focus list read names the cause in formal copy and its retry recovers", async () => {
  resetState()
  respondWith(() => reply({ error: "boom" }, 500))
  assert.equal(await (app.refreshFocus() as Promise<boolean>), false)
  const line = nodes("focus-error")
  assert.equal(line.hidden, false)
  const text = flatText(line)
  assert.match(text, /focus 列表加载失败：服务暂时异常（HTTP 500），请稍后重试。/u)
  assert.equal(/拉不到|还没接上|后端可能/u.test(text), false, "the failure copy is formal and never guesses about the backend")
  const retry = line.querySelectorAll(".ui-retry")[0] as FakeElement
  assert.equal(retry.textContent, "重试")
  assert.equal(retry.parentElement, line)

  respondWith((call) => {
    if (call.path === "/api/v1/focus?view=panel&finished=0") return reply({ items: [openItem()], unreadCount: 0, finishedTotal: 0 })
    if (call.path === "/api/v1/questions") return reply({ answered: [] })
    return reply({})
  })
  resetRequests()
  fire(retry, "click")
  await settleTwice()
  assert.equal(requests.some((call) => call.path === "/api/v1/focus?view=panel&finished=0"), true, "the retry asks the focus list again")
  assert.equal(store.state.focusError, false)
  assert.equal(line.hidden, true)
  assert.equal(store.state.focusLoaded, true)
})

test("focus list failures distinguish network, timeout, 404 and other statuses", async () => {
  resetState()
  const focus = await moduleOf("focus.js")
  assert.match(focus.focusLoadErrorText(new TypeError("Failed to fetch")), /暂时无法连接服务/u)
  assert.match(focus.focusLoadErrorText({ code: "timeout" }), /请求超时/u)
  assert.match(focus.focusLoadErrorText({ status: 404 }), /接口不存在（HTTP 404）/u)
  assert.match(focus.focusLoadErrorText({ status: 502 }), /服务暂时异常（HTTP 502）/u)
  assert.match(focus.focusLoadErrorText({ status: 403 }), /登录已失效/u)

  respondWith(() => Promise.reject(new TypeError("Failed to fetch")))
  assert.equal(await (app.refreshFocus() as Promise<boolean>), false)
  assert.match(flatText(nodes("focus-error")), /暂时无法连接服务/u)
  respondWith(() => reply({ error: "missing" }, 404))
  assert.equal(await (app.refreshFocus() as Promise<boolean>), false)
  assert.match(flatText(nodes("focus-error")), /接口不存在（HTTP 404）/u)
})
