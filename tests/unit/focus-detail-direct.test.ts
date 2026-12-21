import assert from "node:assert/strict"
import { test } from "node:test"
import { element, flatText, loadApp, reply, requests, resetRequests, respondWith, type FakeElement } from "./app-module.ts"
import type { FetchCall } from "./app-module.ts"

const app = await loadApp()
const store = (await import(new URL("../../src/web/public/store.js", import.meta.url).href)) as Record<string, any>
const drawer = (await import(new URL("../../src/web/public/focus-detail.js", import.meta.url).href)) as Record<string, any>
const focusRead = (await import(new URL("../../src/web/public/focus-read.js", import.meta.url).href)) as Record<string, any>
const markdown = (await import(new URL("../../src/web/public/markdown.js", import.meta.url).href)) as Record<string, any>

const FOCUS_ID = "foc-direct-1"

const BASE_ITEM = {
  id: FOCUS_ID,
  text: "把直通工作台做出来",
  title: "直通工作台",
  state: "open",
  updatedAt: "2026-12-10T00:00:00.000Z",
  parent: null,
  children: [],
  blockedBy: [],
  jobs: [],
  revisions: [],
  actorState: "active",
  actorStatus: "running",
  stageSummary: "正在接路由",
  repo: "ctrl",
  deployRequired: true,
  tokenBudget: 5000,
  maxSteps: 9,
  checks: [
    { kind: "command", label: "单测", run: "npm test" },
    { kind: "file", path: "src/server/focus-actor-routes.ts" },
  ],
}

const GOAL = "## 目标\n\n- **做完** 详情页"
const STAGE = "正在 `接路由`"

function settled(): Promise<void> {
  return new Promise<void>((resolve) => setImmediate(resolve))
}

async function settleTwice(): Promise<void> {
  await settled()
  await settled()
}

function nodes(id: string): FakeElement {
  const found = element(id)
  assert.ok(found, `index.html lost #${id}`)
  return found as FakeElement
}

function body(): FakeElement {
  return nodes("focus-detail-body")
}

function eventGets(): FetchCall[] {
  return requests.filter((call) => call.init.method === "GET" && call.path.startsWith(`/api/v1/focus/${FOCUS_ID}/events`))
}

function clickRow(id: string): void {
  const row = (nodes("focus-list").children as FakeElement[]).find((entry) => entry.dataset.id === id)
  assert.ok(row, `the panel drew row ${id}`)
  fire(nodes("focus-list"), "click", { target: row })
}

function fire(node: FakeElement, type: string, event: Record<string, unknown> = {}): void {
  for (const handler of [...(node.handlers.get(type) ?? [])]) handler({ target: node, preventDefault: () => undefined, ...event })
}

function eventView(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ...BASE_ITEM,
    goal: GOAL,
    stageSummary: STAGE,
    usage: { calls: 2, promptTokens: 3000, completionTokens: 200, cachedTokens: 0, steps: 3 },
    model: "workbuddy/deepseek-v4.1-flash",
    messages: [],
    activity: [],
    ...extra,
  }
}

function prepare(view: Record<string, unknown> = eventView(), items: Array<Record<string, unknown>> = [{ ...BASE_ITEM }]): void {
  drawer.closeFocusDetail()
  resetRequests()
  respondWith((call: FetchCall) => {
    if (call.init.method === "GET" && call.path.startsWith(`/api/v1/focus/${FOCUS_ID}/events`)) return reply(view)
    if (call.path.startsWith("/api/v1/focus")) return reply({ items })
    if (call.path.startsWith("/api/v1/questions")) return reply({ open: [], answered: [], count: 0 })
    return reply({})
  })
  store.state.focus = items.map((entry) => ({ ...entry }))
}

async function openDetail(view: Record<string, unknown> = eventView()): Promise<void> {
  prepare(view)
  await (app.refreshFocus() as Promise<boolean>)
  resetRequests()
  clickRow(FOCUS_ID)
  await settleTwice()
}

test("focus-read keeps role id and name and defaults them to empty", () => {
  const parsed = focusRead.readFocus({ items: [{ ...BASE_ITEM, roleId: " role-1 ", roleName: " MQTT 专家 " }] }) as Array<Record<string, unknown>>
  assert.equal(parsed[0]?.roleId, "role-1")
  assert.equal(parsed[0]?.roleName, "MQTT 专家")
  const plain = focusRead.readFocus({ items: [{ id: "plain", text: "无角色", state: "open" }] }) as Array<Record<string, unknown>>
  assert.equal(plain[0]?.roleId, "")
  assert.equal(plain[0]?.roleName, "")
})

test("focus-read carries the actor state, stage, repo, budgets and deploy fields", async () => {
  const parsed = focusRead.readFocus({ items: [BASE_ITEM] }) as Array<Record<string, unknown>>
  assert.equal(parsed.length, 1)
  assert.equal(parsed[0]?.actorState, "active")
  assert.equal(parsed[0]?.actorStatus, "running")
  assert.equal(parsed[0]?.stageSummary, "正在接路由")
  assert.equal(parsed[0]?.deployRequired, true)
  assert.equal(parsed[0]?.tokenBudget, 5000)
  assert.equal(parsed[0]?.maxSteps, 9)
  const legacy = focusRead.readFocus({ items: [{ id: "legacy", text: "老条目", state: "open" }] }) as Array<Record<string, unknown>>
  assert.equal(Object.hasOwn(legacy[0] ?? {}, "actorStatus"), false, "missing optional fields stay omitted")
})

test("the detail page carries no embedded workbench and links to the agent conversation page", async () => {
  await openDetail()
  assert.equal(body().querySelectorAll(".focus-direct-section").length, 0, "the chat workbench left the detail page")
  assert.equal(body().querySelectorAll(".focus-direct-input").length, 0, "no inline composer on the info page")
  assert.equal(eventGets().length, 1, "the detail reads the events view for goal and checks")
  const link = nodes("focus-detail-agent").querySelector(".focus-agent-link") as FakeElement | null
  assert.ok(link, "the detail keeps the conversation entry")
  assert.equal(link.tagName, "A")
  assert.equal(link.href, `#/focus/${FOCUS_ID}/agent`, "the conversation lives one level deeper")
  assert.equal(link.dataset.focusId, FOCUS_ID)
  drawer.closeFocusDetail()
})

test("the detail renders goal, stage summary and checks with the prose renderer", async () => {
  await openDetail()
  const flat = flatText(body())
  for (const said of ["目标", "进度", "验收", "信息", "单测", "npm test", "src/server/focus-actor-routes.ts", "需要部署"]) {
    assert.ok(flat.includes(said), `the info page names ${said}: ${flat}`)
  }
  const blocks = body().querySelectorAll(".focus-md") as FakeElement[]
  const rendered = blocks.map((node) => String(node.innerHTML))
  assert.ok(rendered.includes(markdown.renderMarkdown(GOAL)), "the goal goes through the markdown renderer")
  assert.ok(rendered.includes(markdown.renderMarkdown(STAGE)), "the stage summary goes through the markdown renderer")
  const progress = body().querySelectorAll(".focus-detail-progress")[0] as FakeElement | undefined
  assert.ok(progress, "the progress section is drawn")
  const line = flatText(progress)
  for (const said of ["运行中", "3 步", "3.2k Token", "workbuddy/deepseek-v4.1-flash"]) {
    assert.ok(line.includes(said), `the progress line names ${said}: ${line}`)
  }
  const checks = body().querySelectorAll(".focus-detail-check") as FakeElement[]
  assert.equal(checks.length, 2, "one row per declared check")
  assert.equal(checks[0].dataset.kind, "command")
  assert.equal(checks[1].dataset.kind, "file")
  drawer.closeFocusDetail()
})

test("the detail names the focus title and folds long task text behind 任务全文", async () => {
  const long = { ...BASE_ITEM, text: `把移动端首屏做好。${"细".repeat(300)}`, title: "**长** 任务" }
  prepare(eventView({ text: long.text, title: long.title }), [long])
  await (app.refreshFocus() as Promise<boolean>)
  resetRequests()
  clickRow(FOCUS_ID)
  const title = nodes("focus-detail-title")
  assert.equal(String(title.innerHTML), markdown.renderMarkdownInline("**长** 任务"), "the title renders inline markdown")
  const fold = body().querySelector(".ui-fold") as FakeElement | null
  assert.ok(fold, "a long task text folds into a native details")
  assert.equal(fold.tagName, "DETAILS")
  assert.equal((fold.children[0] as FakeElement).textContent, "任务全文")
  assert.ok(String((fold.children[1] as FakeElement).innerHTML).includes("细"), "the fold carries the whole task text")
  assert.equal(nodes("focus-detail-text").hidden, true, "the unfolded text leaves the first screen")
  drawer.closeFocusDetail()
})

test("the detail streams live view frames and closes the source when it leaves", async () => {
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
  const scope = globalThis as unknown as Record<string, any>
  const previous = scope.window.EventSource
  scope.window.EventSource = FakeEventSource
  try {
    await openDetail()
    const source = FakeEventSource.open.at(-1)
    assert.ok(source, "the detail opens the focus stream")
    assert.equal(source.url, `/api/v1/focus/${FOCUS_ID}/stream`)
    const before = eventGets().length
    respondWith((call: FetchCall) => {
      if (call.init.method === "GET" && call.path.startsWith(`/api/v1/focus/${FOCUS_ID}/events`)) return reply(eventView({ goal: "## 新目标\n\n- 现场更新" }))
      return reply({})
    })
    source.emit("focus.update", JSON.stringify({ focusId: FOCUS_ID, kind: "progress" }))
    await settleTwice()
    assert.ok(eventGets().length > before, "a matching frame re-reads the events")
    const blocks = body().querySelectorAll(".focus-md") as FakeElement[]
    assert.ok(blocks.some((node) => String(node.innerHTML).includes("新目标")), "the refreshed goal reaches the page")
    drawer.closeFocusDetail()
    assert.equal(source.closed, true, "leaving the detail closes the stream")
  } finally {
    if (previous === undefined) delete scope.window.EventSource
    else scope.window.EventSource = previous
  }
})
