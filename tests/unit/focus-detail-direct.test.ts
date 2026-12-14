import assert from "node:assert/strict"
import { test } from "node:test"
import { element, flatText, loadApp, reply, requests, resetRequests, respondWith, type FakeElement } from "./app-module.ts"
import type { FetchCall } from "./app-module.ts"

const app = await loadApp()
const store = (await import(new URL("../../src/web/public/store.js", import.meta.url).href)) as Record<string, any>
const drawer = (await import(new URL("../../src/web/public/focus-detail.js", import.meta.url).href)) as Record<string, any>
const focusRead = (await import(new URL("../../src/web/public/focus-read.js", import.meta.url).href)) as Record<string, any>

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
    { kind: "command", run: "npm test" },
    { kind: "file", path: "src/server/focus-actor-routes.ts" },
  ],
}

const MESSAGES = [
  { id: "m1", seq: 1, sender: "main", mode: "normal", text: "先拆路由", createdAt: "2026-12-10T00:01:00.000Z" },
  { id: "m2", seq: 2, sender: "human", mode: "normal", text: "把 SSE 也接上", createdAt: "2026-12-10T00:02:00.000Z" },
  { id: "m3", seq: 3, sender: "system", mode: "normal", text: "正在写代码", createdAt: "2026-12-10T00:03:00.000Z" },
  { id: "m4", seq: 4, sender: "subagent", mode: "normal", text: "单测过了", createdAt: "2026-12-10T00:04:00.000Z" },
]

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

function direct(): FakeElement | null {
  return (body().querySelector(".focus-direct-section") as FakeElement | null) ?? null
}

function directInput(): FakeElement {
  const found = direct()?.querySelector(".focus-direct-input") as FakeElement | null
  assert.ok(found, "the direct input is drawn")
  return found
}

function directButton(className: string): FakeElement {
  const found = direct()?.querySelector(`.${className}`) as FakeElement | null
  assert.ok(found, `the ${className} button is drawn`)
  return found
}

function directNote(): FakeElement {
  const found = direct()?.querySelector(".focus-direct-note") as FakeElement | null
  assert.ok(found, "the direct note is drawn")
  return found
}

function fire(node: FakeElement, type: string, event: Record<string, unknown> = {}): void {
  for (const handler of [...(node.handlers.get(type) ?? [])]) handler({ target: node, preventDefault: () => undefined, ...event })
}

function panelPosts(): Array<{ path: string; body: Record<string, unknown> }> {
  return requests
    .filter((call) => call.path.startsWith("/api/v1/focus") && call.init.method === "POST")
    .map((call) => ({ path: call.path, body: JSON.parse(String(call.init.body ?? "{}")) as Record<string, unknown> }))
}

function eventGets(): FetchCall[] {
  return requests.filter((call) => call.init.method === "GET" && call.path === `/api/v1/focus/${FOCUS_ID}/events`)
}

function clickRow(id: string): void {
  const row = (nodes("focus-list").children as FakeElement[]).find((entry) => entry.dataset.id === id)
  assert.ok(row, `the panel drew row ${id}`)
  fire(nodes("focus-list"), "click", { target: row })
}

function eventView(h: Harness, messages: Array<Record<string, unknown>> = h.events): Record<string, unknown> {
  return {
    ...h.item,
    activeSubagents: ["job-1"],
    usage: h.usage ?? { calls: 2, promptTokens: 10, completionTokens: 20, cachedTokens: 0, steps: 3 },
    ...(h.model === undefined ? {} : { model: h.model }),
    activity: h.activity ?? [],
    messages,
  }
}

interface Harness {
  item: Record<string, unknown>
  events: Array<Record<string, unknown>>
  postReply: (body: Record<string, unknown>) => Record<string, unknown>
  activity?: Array<Record<string, unknown>>
  model?: string
  usage?: Record<string, unknown>
  eventsError?: string
  postError?: { status: number; message: string }
}

function installResponder(h: Harness): void {
  respondWith((call: FetchCall) => {
    const method = String(call.init.method ?? "GET")
    if (method === "GET" && call.path === `/api/v1/focus/${FOCUS_ID}/events`) {
      if (h.eventsError !== undefined) return reply({ error: h.eventsError }, 500)
      return reply(eventView(h))
    }
    if (method === "POST" && call.path === `/api/v1/focus/${FOCUS_ID}/abort`) {
      h.item = { ...h.item, actorStatus: "idle" }
      return reply({ ok: true, focusId: FOCUS_ID })
    }
    if (method === "POST" && call.path === `/api/v1/focus/${FOCUS_ID}/messages`) {
      if (h.postError !== undefined) return reply({ error: h.postError.message }, h.postError.status)
      const sent = JSON.parse(String(call.init.body ?? "{}")) as Record<string, unknown>
      const message = { id: `m${h.events.length + 1}`, seq: h.events.length + 1, sender: "human", mode: String(sent.mode ?? "normal"), text: String(sent.text ?? "") }
      h.events = [...h.events, message]
      return reply(h.postReply(sent))
    }
    if (method === "GET" && call.path.startsWith("/api/v1/focus")) return reply({ items: [h.item] })
    if (method === "POST" && call.path.startsWith("/api/v1/focus")) return reply({ ok: true })
    return reply({})
  })
}

function prepare(h: Harness): void {
  drawer.closeFocusDetail()
  resetRequests()
  installResponder(h)
  store.state.focus = [h.item]
}

function h(): Harness {
  return {
    item: { ...BASE_ITEM },
    events: [...MESSAGES],
    postReply: (sent) => ({
      ok: true,
      focusId: FOCUS_ID,
      ack: { ok: true, disposition: "started" },
      item: { ...BASE_ITEM, actorStatus: "running" },
      message: { id: `m${MESSAGES.length + 1}`, seq: MESSAGES.length + 1, sender: "human", mode: String(sent.mode ?? "normal"), text: String(sent.text ?? "") },
    }),
  }
}

async function openDirect(h: Harness): Promise<void> {
  prepare(h)
  await (app.refreshFocus() as Promise<boolean>)
  resetRequests()
  clickRow(FOCUS_ID)
  await settleTwice()
}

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

test("opening the detail fetches events and paints the actor workbench and message stream", async () => {
  const state = h()
  await openDirect(state)
  assert.equal(eventGets().length, 1, "the detail fetches the events endpoint")
  const section = direct()
  assert.ok(section, "the direct workbench section is in the detail body")
  const text = flatText(section)
  for (const said of ["直通工作台", "运行中", "ctrl", "正在接路由", "npm test", "src/server/focus-actor-routes.ts"]) {
    assert.ok(text.includes(said), `the workbench names ${said}: ${text}`)
  }
  const rows = section.querySelectorAll(".focus-direct-message") as FakeElement[]
  assert.equal(rows.length, 4)
  assert.deepEqual(
    rows.map((row) => row.dataset.sender),
    ["main", "human", "focus", "subagent"],
  )
  for (const said of ["先拆路由", "把 SSE 也接上", "正在写代码", "单测过了"]) {
    assert.ok(text.includes(said), `the stream shows ${said}`)
  }
  const input = directInput()
  assert.equal(input.placeholder, "直接对这个 Focus 说…")
  assert.equal(directButton("focus-direct-send").textContent, "发送")
  assert.equal(directButton("focus-direct-redirect").textContent, "改方向")
})

test("sending posts normal mode, clears the field and refreshes in place", async () => {
  const state = h()
  await openDirect(state)
  resetRequests()
  directInput().value = "继续做路由"
  fire(directButton("focus-direct-send"), "click")
  await settleTwice()
  const sent = panelPosts()
  assert.equal(sent.length, 1)
  assert.equal(sent[0]?.path, `/api/v1/focus/${FOCUS_ID}/messages`)
  assert.deepEqual(sent[0]?.body, { text: "继续做路由", mode: "normal" })
  assert.equal(directInput().value, "", "a successful send clears the field")
  assert.equal(directNote().hidden, true)
  assert.ok(eventGets().length >= 1, "the stream refreshes from the events endpoint after sending")
  const text = flatText(direct())
  assert.ok(text.includes("继续做路由"), `the sent message is in the stream: ${text}`)
  const rows = direct()?.querySelectorAll(".focus-direct-message") as FakeElement[]
  assert.equal(rows.length, 5)
})

test("改方向 posts redirect mode through the same direct endpoint", async () => {
  const state = h()
  await openDirect(state)
  resetRequests()
  directInput().value = "换个方向"
  fire(directButton("focus-direct-redirect"), "click")
  await settleTwice()
  const sent = panelPosts()
  assert.equal(sent.length, 1)
  assert.deepEqual(sent[0]?.body, { text: "换个方向", mode: "redirect" })
  const last = direct()?.querySelectorAll(".focus-direct-message").at(-1) as FakeElement | undefined
  assert.equal(last?.dataset.mode, "redirect")
  assert.ok(flatText(last).includes("换个方向"))
})

test("a blank send writes nothing and shows the standing note", async () => {
  const state = h()
  await openDirect(state)
  resetRequests()
  directInput().value = "   "
  fire(directButton("focus-direct-send"), "click")
  await settled()
  assert.deepEqual(panelPosts(), [])
  assert.equal(directNote().hidden, false)
  assert.equal(directNote().getAttribute("role"), "alert")
  assert.match(String(directNote().textContent), /先写一句/u)
})

test("a failed events read stands in the direct note instead of an empty stream", async () => {
  const state = h()
  state.eventsError = "events exploded"
  await openDirect(state)
  assert.equal(directNote().hidden, false)
  assert.match(String(directNote().textContent), /拉不到：events exploded/u)
})

test("a refused send keeps the words and reports the server error", async () => {
  const state = h()
  await openDirect(state)
  resetRequests()
  state.postError = { status: 409, message: "focus is done" }
  installResponder(state)
  directInput().value = "还能发吗"
  fire(directButton("focus-direct-send"), "click")
  await settleTwice()
  assert.equal(directInput().value, "还能发吗", "the draft survives a failed send")
  assert.equal(directNote().hidden, false)
  assert.match(String(directNote().textContent), /没发上：focus is done/u)
  assert.equal(directButton("focus-direct-send").disabled, false, "the button is usable again")
})

test("the detail streams actor frames and closes the source when it leaves", async () => {
  const state = h()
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
    await openDirect(state)
    const source = FakeEventSource.open.at(-1)
    assert.ok(source, "the detail opens the focus stream")
    assert.equal(source.url, `/api/v1/focus/${FOCUS_ID}/stream`)
    resetRequests()
    state.events = [...state.events, { id: "m9", seq: 9, sender: "subagent", mode: "normal", text: "现场更新" }]
    source.emit("focus.actor.event", JSON.stringify({ focusId: FOCUS_ID, seq: 9, kind: "progress" }))
    await settleTwice()
    assert.equal(eventGets().length, 1, "a matching frame re-reads the events")
    assert.ok(flatText(direct()).includes("现场更新"))
    drawer.closeFocusDetail()
    assert.equal(source.closed, true, "leaving the detail closes the stream")
  } finally {
    if (previous === undefined) delete scope.window.EventSource
    else scope.window.EventSource = previous
  }
})

test("the workbench names the live status, steps, tokens, model and activity timeline", async () => {
  const state = h()
  state.usage = { calls: 3, promptTokens: 9000000, completionTokens: 600000, cachedTokens: 0, steps: 91 }
  state.model = "workbuddy/deepseek-v4.1-flash"
  state.activity = [
    { kind: "thinking", text: "先看现状" },
    { kind: "tool_call", toolName: "bash", args: "npm test" },
    { kind: "tool_result", toolName: "bash", text: "ok" },
    { kind: "text", text: "做完了" },
  ]
  await openDirect(state)
  const status = direct()?.querySelector(".focus-direct-status") as FakeElement | null
  assert.ok(status, "the workbench carries a compact status bar")
  const statusText = flatText(status)
  for (const said of ["运行中", "91 步", "9.6M Token", "workbuddy/deepseek-v4.1-flash"]) {
    assert.ok(statusText.includes(said), `the status bar names ${said}: ${statusText}`)
  }
  assert.ok(status.querySelector(".focus-direct-stop"), "a running actor offers 停止")
  const rows = direct()?.querySelectorAll(".focus-direct-activity-row") as FakeElement[]
  assert.equal(rows.length, 4)
  assert.deepEqual(
    rows.map((row) => row.dataset.kind),
    ["thinking", "tool_call", "tool_result", "text"],
  )
  assert.match(flatText(rows[0]), /思考/u)
  assert.match(flatText(rows[1]), /工具/u)
  assert.ok(flatText(rows[1]).includes("bash: npm test"))
  assert.match(flatText(rows[2]), /结果/u)
  assert.match(flatText(rows[3]), /回复/u)
  assert.ok(flatText(rows[3]).includes("做完了"))
})

test("live frames append to the activity stream and 停止 aborts the running turn", async () => {
  const state = h()
  state.item = { ...state.item, actorStatus: "idle" }
  class FakeEventSource {
    static open: FakeEventSource[] = []
    url: string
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
      return
    }
  }
  const scope = globalThis as unknown as Record<string, any>
  const previous = scope.window.EventSource
  scope.window.EventSource = FakeEventSource
  try {
    await openDirect(state)
    assert.equal(direct()?.querySelector(".focus-direct-stop"), null, "an idle actor draws no 停止")
    const source = FakeEventSource.open.at(-1)
    assert.ok(source, "the detail opens the focus stream")
    resetRequests()
    source.emit("focus.actor.event", JSON.stringify({ focusId: FOCUS_ID, kind: "turn_start", data: {} }))
    source.emit("focus.actor.event", JSON.stringify({ focusId: FOCUS_ID, kind: "tool_call", data: { toolName: "bash", args: { command: "ls" } } }))
    source.emit("focus.actor.event", JSON.stringify({ focusId: FOCUS_ID, kind: "thinking", data: { text: "想一想" } }))
    await settleTwice()
    assert.equal(eventGets().length, 0, "activity frames paint without a re-read")
    const rows = direct()?.querySelectorAll(".focus-direct-activity-row") as FakeElement[]
    assert.deepEqual(
      rows.map((row) => row.dataset.kind),
      ["tool_call", "thinking"],
    )
    assert.ok(flatText(rows[0]).includes('bash: {"command":"ls"}'))
    assert.ok(flatText(rows[1]).includes("想一想"))
    const running = direct()?.querySelector(".focus-direct-status") as FakeElement | null
    assert.ok(running && flatText(running).includes("运行中"))
    const stop = direct()?.querySelector(".focus-direct-stop") as FakeElement | null
    assert.ok(stop, "turn_start brings the stop control")
    resetRequests()
    fire(stop as FakeElement, "click")
    await settleTwice()
    await settleTwice()
    const abort = panelPosts().find((call) => call.path === `/api/v1/focus/${FOCUS_ID}/abort`)
    assert.ok(abort, "停止 posts the abort endpoint")
    const idle = direct()?.querySelector(".focus-direct-status") as FakeElement | null
    assert.ok(idle && flatText(idle).includes("空闲"))
    assert.equal(direct()?.querySelector(".focus-direct-stop"), null, "an aborted actor draws no 停止")
    source.emit("focus.actor.event", JSON.stringify({ focusId: FOCUS_ID, kind: "turn_end", data: {} }))
    await settleTwice()
    drawer.closeFocusDetail()
  } finally {
    if (previous === undefined) delete scope.window.EventSource
    else scope.window.EventSource = previous
  }
})

test("long task text folds behind 任务全文 and the workbench sits first", async () => {
  const state = h()
  state.item = { ...state.item, text: `把移动端首屏做好。${"细".repeat(300)}` }
  await openDirect(state)
  const first = body().children[0] as FakeElement
  assert.ok(String(first.className).includes("focus-direct-section"), "the workbench is the first block under the badge")
  const fold = direct()?.parentElement?.querySelector(".ui-fold") as FakeElement | null
  assert.ok(fold, "a long task text folds into a native details")
  assert.equal(fold.tagName, "DETAILS")
  const summary = fold.children[0] as FakeElement
  assert.equal(summary.tagName, "SUMMARY")
  assert.equal(summary.textContent, "任务全文")
  const prose = fold.children[1] as FakeElement
  assert.ok(String(prose.innerHTML).includes("细"), "the fold carries the whole task text")
  assert.equal(nodes("focus-detail-text").hidden, true, "the unfolded text leaves the first screen")
  assert.equal(nodes("focus-detail-text").children.length, 0, "the unfolded text is not drawn above the fold")
})
