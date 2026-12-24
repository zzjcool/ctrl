import assert from "node:assert/strict"
import { test } from "node:test"
import { documentHandlersOf, element, flatText, loadApp, reply, requests, resetRequests, resetTimers, flushTimers, respondWith, type FakeElement } from "./app-module.ts"
import type { FetchCall } from "./app-module.ts"

const app = await loadApp()
const store = (await import(new URL("../../src/web/public/store.js", import.meta.url).href)) as Record<string, any>
const drawer = (await import(new URL("../../src/web/public/focus-detail.js", import.meta.url).href)) as Record<string, any>
const fields = (await import(new URL("../../src/web/public/focus-deck-fields.js", import.meta.url).href)) as Record<string, any>

const FOCUS_ID = "foc-deck-1"

function base(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: FOCUS_ID,
    text: "任务全文",
    title: "指挥台详情",
    goal: "任务全文",
    state: "doing",
    actorState: "active",
    actorStatus: "running",
    source: "focus_actor",
    updatedAt: "2026-12-24T12:00:00.000Z",
    stages: ["读设计", "落地", "验收"],
    stageCurrent: "落地",
    stageSummary: "正在落地 C",
    parent: null,
    children: [],
    blockedBy: [],
    jobs: [],
    questions: [],
    evidence: [],
    checks: [],
    ...extra,
  }
}

function view(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ...base(),
    goal: "任务全文",
    usage: { steps: 3, calls: 5, promptTokens: 1200, completionTokens: 300, cachedTokens: 900, totalTokens: 1500, cacheRate: 0.75, durationMs: 60000, avgMs: 12000 },
    model: "test-model",
    messages: [{ id: "m1", sender: "human", mode: "normal", text: "你好", createdAt: "2026-12-24T12:01:00.000Z" }],
    activity: [],
    limits: {},
    ...extra,
  }
}

function nodes(id: string): FakeElement {
  const found = element(id)
  assert.ok(found, `index.html lost #${id}`)
  return found as FakeElement
}

function flat(node: FakeElement): FakeElement[] {
  const out: FakeElement[] = []
  for (const child of node.children as FakeElement[]) {
    if (!child || typeof child.className !== "string") continue
    out.push(child)
    out.push(...flat(child))
  }
  return out
}

function byClass(node: FakeElement, name: string): FakeElement[] {
  return flat(node).filter((child) => child.className.split(" ").includes(name))
}

function first(node: FakeElement, name: string): FakeElement | undefined {
  return byClass(node, name)[0]
}

function fire(node: FakeElement, type: string, event: Record<string, unknown> = {}): void {
  for (const handler of [...(node.handlers.get(type) ?? [])]) handler({ target: node, preventDefault: () => undefined, stopPropagation: () => undefined, ...event })
}

function settle(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

async function settleAsync(): Promise<void> {
  for (let index = 0; index < 10; index += 1) await settle()
}

class FakeEventSource {
  static open: FakeEventSource[] = []
  url: string
  closed = false
  handlers = new Map<string, Array<(event: Record<string, unknown>) => void>>()
  constructor(url: string) {
    this.url = url
    FakeEventSource.open.push(this)
  }
  addEventListener(type: string, handler: (event: Record<string, unknown>) => void): void {
    const list = this.handlers.get(type) ?? []
    list.push(handler)
    this.handlers.set(type, list)
  }
  emit(type: string, data: string): void {
    for (const handler of this.handlers.get(type) ?? []) handler({ data })
  }
  close(): void {
    this.closed = true
  }
}

function installSource(): void {
  const scope = globalThis as unknown as Record<string, any>
  FakeEventSource.open = []
  scope.window.EventSource = FakeEventSource
}

function prepare(item: Record<string, unknown>, viewData: Record<string, unknown> = view()): void {
  drawer.closeFocusDetail()
  resetRequests()
  resetTimers()
  installSource()
  store.state.focus = [{ ...item }]
  store.state.focusLoaded = true
  store.state.focusError = false
  store.state.focusErrorText = ""
  store.state.answered = []
  respondWith((call: FetchCall) => {
    if (call.init.method === "GET" && call.path.includes(`/api/v1/focus/${FOCUS_ID}/events`)) return reply(viewData)
    if (call.init.method === "GET" && call.path === `/api/v1/focus/${FOCUS_ID}`) return reply({ item })
    if (call.path.startsWith("/api/v1/focus?view=panel")) return reply({ items: [item], unreadCount: 0, finishedTotal: 0 })
    if (call.path.startsWith("/api/v1/questions")) return reply({ open: [], answered: [], count: 0 })
    return reply({})
  })
  drawer.openFocusDetail(FOCUS_ID)
}

function badge(): string {
  return String(nodes("focus-detail-badge").textContent)
}

function actorButtons(): FakeElement[] {
  return byClass(nodes("focus-detail-body"), "focus-deck-act")
}

async function waitFor(check: () => boolean): Promise<void> {
  for (let index = 0; index < 30; index += 1) {
    if (check()) return
    await settle()
  }
  assert.fail("condition never became true")
}

test("the fields drawer carries all 64 canonical fields with groups and dialog semantics", async () => {
  prepare(base(), view())
  await settleAsync()
  const open = first(nodes("focus-deck-top"), "focus-deck-fields-open")
  assert.ok(open, "the topbar carries the fields trigger")
  fire(open, "click")
  const layer = first(nodes("body"), "fd-drawer-layer")
  assert.ok(layer, "the drawer layer is mounted")
  const panel = first(layer, "fd-drawer")
  assert.equal(panel?.getAttribute("role"), "dialog")
  assert.equal(panel?.getAttribute("aria-modal"), "true")
  const fieldNodes = byClass(layer, "fd-field")
  const canonical = fieldNodes.map((node) => node.dataset.field).filter((key) => key !== undefined)
  assert.equal(new Set(canonical).size, 64, "all canonical fields exist once")
  assert.deepEqual([...new Set(canonical)].sort(), [...fields.CANONICAL_FIELD_KEYS].sort())
  const groups = byClass(layer, "fd-group")
  assert.ok(groups.length >= 11, "fields are grouped")
  const close = first(layer, "fd-drawer-close")
  assert.ok(close)
  fire(close, "click")
  assert.equal(first(nodes("body"), "fd-drawer-layer"), undefined, "closing removes the drawer")
  drawer.closeFocusDetail()
})

test("an actor focus offers real actor actions and only opens routes that exist", async () => {
  const item = base()
  let current = { ...item }
  prepare(q(item), view({ ...current }))
  respondWith((call: FetchCall) => {
    if (call.init.method === "POST" && call.path.endsWith("/complete")) {
      current = { ...current, actorState: "done", actorStatus: "hibernated", state: "done", updatedAt: "2026-12-24T12:05:00.000Z" }
      return reply({ ok: true })
    }
    if (call.init.method === "GET" && call.path.includes(`/api/v1/focus/${FOCUS_ID}/events`)) return reply(view(current))
    if (call.init.method === "GET" && call.path === `/api/v1/focus/${FOCUS_ID}`) return reply({ item: current })
    if (call.path.startsWith("/api/v1/focus?view=panel")) return reply({ items: [current], unreadCount: 0, finishedTotal: 0 })
    if (call.path.startsWith("/api/v1/questions")) return reply({ open: [], answered: [], count: 0 })
    return reply({})
  })
  await settleAsync()
  const actions = actorButtons().map((node) => node.dataset.actorAction)
  assert.deepEqual(actions, ["complete", "abort", "drop"])
  assert.equal(byClass(nodes("focus-detail-body"), "focus-detail-move").length, 0, "legacy state targets are not painted for an actor focus")
  const complete = actorButtons().find((node) => node.dataset.actorAction === "complete")
  assert.ok(complete)
  fire(complete, "click")
  await waitFor(() => requests.some((call) => call.init.method === "POST" && call.path === `/api/v1/focus/${FOCUS_ID}/complete`))
  await waitFor(() => badge() === "已完成")
  assert.equal(actorButtons().some((node) => node.dataset.actorAction === "reopen"), true, "a done actor offers reopen")
  assert.equal(actorButtons().some((node) => node.dataset.actorAction === "complete"), false)
  drawer.closeFocusDetail()
})

function q(item: Record<string, unknown>): Record<string, unknown> {
  return item
}

test("drop asks for a reason and reopen posts the real actor endpoints", async () => {
  let current = base()
  prepare(q(current), view(current))
  respondWith((call: FetchCall) => {
    if (call.init.method === "POST" && call.path.endsWith("/drop")) {
      current = { ...current, actorState: "dropped", actorStatus: "dead", state: "dropped", updatedAt: "2026-12-24T12:05:00.000Z" }
      return reply({ ok: true })
    }
    if (call.init.method === "POST" && call.path.endsWith("/reopen")) {
      current = { ...current, actorState: "active", actorStatus: "running", state: "doing", unread: false, updatedAt: "2026-12-24T12:06:00.000Z" }
      return reply({ ok: true })
    }
    if (call.init.method === "GET" && call.path.includes(`/api/v1/focus/${FOCUS_ID}/events`)) return reply(view(current))
    if (call.init.method === "GET" && call.path === `/api/v1/focus/${FOCUS_ID}`) return reply({ item: current })
    if (call.path.startsWith("/api/v1/focus?view=panel")) return reply({ items: [current], unreadCount: 0, finishedTotal: 0 })
    if (call.path.startsWith("/api/v1/questions")) return reply({ open: [], answered: [], count: 0 })
    return reply({})
  })
  await settleAsync()
  const drop = actorButtons().find((node) => node.dataset.actorAction === "drop")
  assert.ok(drop)
  fire(drop, "click")
  const input = first(nodes("focus-detail-body"), "focus-detail-ask-input")
  assert.ok(input, "drop opens the reason form")
  input.value = "不需要了"
  const send = first(nodes("focus-detail-body"), "focus-detail-ask-send")
  assert.ok(send)
  fire(send, "click")
  await waitFor(() => requests.some((call) => call.init.method === "POST" && call.path === `/api/v1/focus/${FOCUS_ID}/drop`))
  const dropCall = requests.find((call) => call.init.method === "POST" && call.path === `/api/v1/focus/${FOCUS_ID}/drop`)
  assert.deepEqual(JSON.parse(String(dropCall?.init.body)), { reason: "不需要了" })
  await waitFor(() => badge() === "已放弃")
  const reopen = actorButtons().find((node) => node.dataset.actorAction === "reopen")
  assert.ok(reopen)
  fire(reopen, "click")
  await waitFor(() => requests.some((call) => call.init.method === "POST" && call.path === `/api/v1/focus/${FOCUS_ID}/reopen`))
  await waitFor(() => badge() === "在跑")
  drawer.closeFocusDetail()
})

test("a focus.update SSE frame refreshes the state badge and actor controls", async () => {
  let current = base()
  prepare(q(current), view(current))
  respondWith((call: FetchCall) => {
    if (call.init.method === "GET" && call.path.includes(`/api/v1/focus/${FOCUS_ID}/events`)) return reply(view(current))
    if (call.path.startsWith("/api/v1/focus?view=panel")) return reply({ items: [current], unreadCount: 0, finishedTotal: 0 })
    if (call.path.startsWith("/api/v1/questions")) return reply({ open: [], answered: [], count: 0 })
    return reply({})
  })
  await settleAsync()
  assert.equal(badge(), "在跑")
  current = { ...current, actorState: "done", actorStatus: "hibernated", state: "done", updatedAt: "2026-12-24T12:05:00.000Z" }
  const source = FakeEventSource.open[0]
  assert.ok(source, "the actor detail opens one stream")
  source.emit("focus.update", JSON.stringify({ id: FOCUS_ID, actorEvent: "completed" }))
  await settleAsync()
  assert.equal(badge(), "已完成", "the header follows the actor ledger state")
  assert.equal(actorButtons().some((node) => node.dataset.actorAction === "reopen"), true, "the controls follow the new state")
  assert.equal(actorButtons().some((node) => node.dataset.actorAction === "complete"), false)
  drawer.closeFocusDetail()
})

test("goal equal to task text is not painted twice and evidence folds past four rows", async () => {
  const text = "同一段任务全文。".repeat(40)
  const evidence = ["证据一", "证据二", "证据三", "证据四", "证据五", "证据六"]
  const item = base({ state: "done", actorState: "done", actorStatus: "hibernated", text, goal: text, deliverable: "产出", evidence })
  prepare(q(item), view({ ...item, deliverable: "产出", evidence }))
  await settleAsync()
  const sections = first(nodes("focus-detail-body"), "focus-detail-sections")
  assert.ok(sections)
  const kinds = (sections.children as FakeElement[]).map((child) => child.dataset?.section)
  assert.equal(kinds.includes("goal"), false, "the goal is skipped when it equals the task text")
  assert.equal(kinds.filter((kind) => kind === "fold").length, 1)
  const rows = byClass(sections, "focus-detail-evidence")
  assert.equal(rows.length, 6)
  assert.equal(rows.slice(4).every((row) => row.hidden), true, "rows past four start folded")
  const more = first(sections, "fd-evidence-more")
  assert.ok(more)
  fire(more, "click")
  assert.equal(rows.slice(4).every((row) => row.hidden === false), true, "the toggle reveals every evidence row")
  drawer.closeFocusDetail()
})

test("a collapsed worker panel is inert and aria-hidden until opened", async () => {
  const jobs = [{ id: "job-1", state: "exited", task: "跑单测" }, { id: "job-2", state: "exited", task: "写报告" }]
  const item = base({ state: "done", actorState: "done", actorStatus: "hibernated", jobs, deliverable: "产出" })
  prepare(q(item), view({ ...item, jobs, deliverable: "产出" }))
  await settleAsync()
  const panel = first(nodes("focus-detail-body"), "focus-detail-workers-panel")
  assert.ok(panel)
  assert.equal(panel.inert, true, "the collapsed worker panel is inert")
  assert.equal(panel.getAttribute("aria-hidden"), "true")
  const toggle = first(nodes("focus-detail-body"), "focus-detail-workers-toggle")
  assert.ok(toggle)
  fire(toggle, "click")
  assert.equal(panel.inert, false, "opening the workers removes inert")
  assert.equal(panel.getAttribute("aria-hidden"), "false")
  drawer.closeFocusDetail()
})

test("the topbar copies the focus id and the drawer source rows include provenance", async () => {
  const item = base({ source: "focus_actor" })
  prepare(q(item), view(item))
  await settleAsync()
  const copy = first(nodes("focus-deck-top"), "fd-top-btn")
  assert.ok(copy)
  let copied = ""
  const scope = globalThis as unknown as Record<string, any>
  scope.navigator = { clipboard: { writeText: async (text: string) => { copied = text } } }
  fire(copy, "click")
  await settleAsync()
  assert.equal(copied, FOCUS_ID)
  const meta = flatText(nodes("focus-deck-headmeta"))
  assert.ok(meta.includes("focus_actor"), "provenance is visible in the headline meta")
  drawer.closeFocusDetail()
})
