import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { documentHandlersOf, element, flatText, loadApp, reply, requests, resetRequests, respondWith, type FakeElement } from "./app-module.ts"
import type { FetchCall } from "./app-module.ts"
import { formatHash, parseHash } from "../../src/web/public/route.js"

const app = await loadApp()
const store = (await import(new URL("../../src/web/public/store.js", import.meta.url).href)) as Record<string, any>
const drawer = (await import(new URL("../../src/web/public/focus-detail.js", import.meta.url).href)) as Record<string, any>
const agent = (await import(new URL("../../src/web/public/focus-agent.js", import.meta.url).href)) as Record<string, any>
const router = (await import(new URL("../../src/web/public/router.js", import.meta.url).href)) as Record<string, any>
const work = (await import(new URL("../../src/web/public/work.js", import.meta.url).href)) as Record<string, any>

const FOCUS_ID = "foc-agent-1"

const BASE_ITEM = {
  id: FOCUS_ID,
  text: "把 focus agent 对话页做出来\n第二行",
  title: "focus agent 对话页",
  state: "open",
  updatedAt: "2026-12-15T03:00:00.000Z",
  parent: null,
  children: [],
  blockedBy: [],
  jobs: [],
  revisions: [],
  actorState: "active",
  actorStatus: "idle",
  stageSummary: "正在接路由",
  repo: "ctrl",
  deployRequired: false,
}

const MESSAGES = [
  { id: "m1", seq: 1, sender: "main", mode: "normal", text: "先拆路由", createdAt: "2026-12-15T03:01:00.000Z" },
  { id: "m2", seq: 2, sender: "human", mode: "normal", text: "把 SSE 也接上", createdAt: "2026-12-15T03:02:00.000Z" },
  { id: "m3", seq: 3, sender: "system", mode: "normal", text: "好的，正在写", createdAt: "2026-12-15T03:03:00.000Z" },
]

const ACTIVITY = [
  { kind: "tool_call", ts: "2026-12-15T03:02:30.000Z", toolName: "bash", args: "{\"command\":\"npm test\"}" },
  { kind: "tool_result", ts: "2026-12-15T03:02:40.000Z", toolName: "bash", text: "3 passing" },
]

interface Harness {
  item: Record<string, unknown>
  events: Array<Record<string, unknown>>
  activity?: Array<Record<string, unknown>>
  postError?: { status: number; message: string }
  eventsError?: string
  previewFiles?: Record<string, number>
}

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

function fire(node: FakeElement, type: string, event: Record<string, unknown> = {}): void {
  for (const handler of [...(node.handlers.get(type) ?? [])]) handler({ target: node, preventDefault: () => undefined, ...event })
}

function h(): Harness {
  return { item: { ...BASE_ITEM }, events: [...MESSAGES], activity: [...ACTIVITY] }
}

function eventView(state: Harness): Record<string, unknown> {
  return {
    ...state.item,
    usage: { calls: 2, promptTokens: 120, completionTokens: 80, cachedTokens: 0, steps: 3 },
    model: "test-model",
    activity: state.activity ?? [],
    messages: state.events,
  }
}

function installResponder(state: Harness): void {
  respondWith((call: FetchCall) => {
    const method = String(call.init.method ?? "GET")
    if (method === "GET" && call.path.startsWith(`/api/v1/focus/${FOCUS_ID}/events`)) {
      if (state.eventsError !== undefined) return reply({ error: state.eventsError }, 500)
      return reply(eventView(state))
    }
    if (method === "GET" && call.path.startsWith("/api/v1/preview?path=") && call.path.endsWith("&meta=1")) {
      const name = decodeURIComponent(call.path.slice("/api/v1/preview?path=".length, -"&meta=1".length))
      const bytes = state.previewFiles !== undefined ? state.previewFiles[name] : undefined
      return reply(bytes === undefined ? { exists: false } : { exists: true, bytes })
    }
    if (method === "POST" && call.path === `/api/v1/focus/${FOCUS_ID}/messages`) {
      if (state.postError !== undefined) return reply({ error: state.postError.message }, state.postError.status)
      const sent = JSON.parse(String(call.init.body ?? "{}")) as Record<string, unknown>
      const message = { id: "m-sent", seq: state.events.length + 1, sender: "human", mode: String(sent.mode ?? "normal"), text: String(sent.text ?? ""), createdAt: "2026-12-15T03:05:00.000Z" }
      state.events = [...state.events, message]
      return reply({ ok: true, focusId: FOCUS_ID, item: state.item, message })
    }
    if (method === "GET" && call.path.startsWith("/api/v1/focus")) return reply({ items: [state.item] })
    if (method === "POST" && call.path.startsWith("/api/v1/focus")) return reply({ ok: true })
    return reply({})
  })
}

async function load(state: Harness): Promise<void> {
  agent.closeFocusAgent()
  drawer.closeFocusDetail()
  work.closeWork()
  resetRequests()
  installResponder(state)
  store.state.focus = [state.item]
  await (app.refreshFocus() as Promise<boolean>)
}

function rows(): FakeElement[] {
  return nodes("focus-agent-rows").querySelectorAll(".focus-agent-row") as FakeElement[]
}

async function openAgent(state: Harness): Promise<void> {
  await load(state)
  assert.equal(agent.openFocusAgent(FOCUS_ID), true, "the agent view opens for a known focus")
  await settleTwice()
}

test("the address carries the focus agent view beside the focus detail", () => {
  assert.deepEqual(parseHash("#/focus/foc-1/agent"), { page: "focus", id: "foc-1", sub: "agent", ok: true })
  assert.equal(formatHash("focus", "foc-1", "agent"), "#/focus/foc-1/agent")
  assert.equal(formatHash("job", "job-1", "agent"), "#/job/job-1")
  assert.equal(formatHash("worker", "job-1", "agent"), "")
  assert.equal(formatHash("focus", "", "agent"), "#/focus")
  assert.deepEqual(parseHash("#/focus/foc-1/extra"), { page: "focus", id: null, ok: false })
  assert.deepEqual(parseHash("#/job/job-1/agent"), { page: "job", id: null, ok: false })
})

test("a focus row and its detail carry the agent link", async () => {
  const state = h()
  await load(state)
  const row = (nodes("focus-list").children as FakeElement[]).find((entry) => entry.dataset.id === FOCUS_ID)
  assert.ok(row, "the panel drew the focus row")
  const link = row.querySelector(".focus-agent-link") as FakeElement | null
  assert.ok(link, "the row carries an agent link")
  assert.equal(link.tagName, "A")
  assert.equal(link.href, `#/focus/${FOCUS_ID}/agent`)
  assert.equal(link.dataset.focusId, FOCUS_ID)
  fire(nodes("focus-list"), "click", { target: row })
  await settleTwice()
  const detailLink = nodes("focus-detail-agent").querySelector(".focus-agent-link") as FakeElement | null
  assert.ok(detailLink, "the detail carries the same link")
  assert.equal(detailLink.href, `#/focus/${FOCUS_ID}/agent`)
  drawer.closeFocusDetail()
})

test("clicking the link switches the work column to the agent conversation", async () => {
  const state = h()
  await load(state)
  fire(nodes("focus-list"), "click", { target: (nodes("focus-list").children as FakeElement[]).find((entry) => entry.dataset.id === FOCUS_ID) })
  await settleTwice()
  const link = nodes("focus-detail-agent").querySelector(".focus-agent-link") as FakeElement
  let prevented = 0
  let stopped = 0
  for (const handler of documentHandlersOf("click")) {
    handler({ target: link, button: 0, preventDefault: () => (prevented += 1), stopPropagation: () => (stopped += 1) })
  }
  await settleTwice()
  assert.equal(prevented, 1, "the link handler takes the click instead of navigating")
  assert.equal(stopped, 1, "the row's own detail handler never sees this click")
  assert.equal(nodes("focus-agent").hidden, false, "the agent view is the focus page's second level")
  assert.equal(nodes("focus-panel").hidden, true)
  assert.equal(nodes("focus-detail").hidden, true, "the detail is not stacked underneath")
  assert.deepEqual(work.addressState(), { page: "focus", id: FOCUS_ID, sub: "agent" })
  assert.equal(nodes("focus-agent").getAttribute("role"), null, "the agent view is a page, never a dialog")
  const html = readFileSync(new URL("../../src/web/public/index.html", import.meta.url), "utf8")
  assert.equal((html.match(/role="dialog"/g) ?? []).length, 3, "still only the unlock gate, preview and onboarding are dialogs")
  agent.closeFocusAgent()
})

test("a report path in an agent message becomes a clickable preview card", async () => {
  const state = h()
  state.previewFiles = { "agent-report.html": 2048 }
  state.events = [
    ...MESSAGES,
    {
      id: "m4",
      seq: 4,
      sender: "main",
      mode: "normal",
      text: "报告已写入 /root/code/ctrl/.previews/agent-report.html（2,048 字节）",
      createdAt: "2026-12-15T03:04:00.000Z",
    },
  ]
  await openAgent(state)
  for (let index = 0; index < 6; index += 1) await settled()
  const cards = nodes("focus-agent-rows").querySelectorAll(".preview-card")
  assert.equal(cards.length, 1)
  assert.equal(cards[0].getAttribute("data-preview-path"), "agent-report.html")
  assert.ok(String(cards[0].innerHTML).includes("2,048 字节"))
  agent.closeFocusAgent()
})

test("the conversation lists question rows with sender, text and time", async () => {
  const state = h()
  state.item = { ...state.item, state: "doing", actorStatus: "running" }
  await openAgent(state)
  assert.equal(nodes("focus-agent").hidden, false)
  assert.equal(nodes("focus-agent-title").textContent, "focus agent 对话页")
  const status = String(nodes("focus-agent-status").textContent)
  assert.ok(status.includes("运行中"), `the status names the actor state: ${status}`)
  assert.ok(status.includes("3 步"), `the status names the steps: ${status}`)
  assert.ok(status.includes("200 Token"), `the status names the token total: ${status}`)
  assert.equal(nodes("focus-agent-empty").hidden, true)
  const drawn = rows()
  assert.equal(drawn.length, 4, "three messages and one tool card are drawn")
  const text = flatText(nodes("focus-agent-rows"))
  for (const said of ["main", "human", "system", "把 SSE 也接上"]) {
    assert.ok(text.includes(said), `the transcript names ${said}: ${text}`)
  }
  const systemRow = drawn.find((row) => row.dataset.sender === "system") as FakeElement
  const prose = systemRow.querySelector(".prose") as FakeElement | null
  assert.ok(prose, "the agent reply renders as prose")
  assert.ok(String(prose.innerHTML).includes("好的，正在写"), "the prose comes from the markdown renderer")
  const human = drawn.find((row) => row.dataset.sender === "human") as FakeElement
  assert.ok(String(human.className).includes("row-user"))
  const main = drawn.find((row) => row.dataset.sender === "main") as FakeElement
  assert.ok(String(main.className).includes("row-agent"))
  const mainProse = main.querySelector(".prose") as FakeElement | null
  assert.ok(mainProse, "main's line renders as prose like the main timeline")
  assert.ok(String(mainProse.innerHTML).includes("先拆路由"))
  const system = drawn.find((row) => row.dataset.sender === "system") as FakeElement
  assert.ok(String(system.className).includes("row-agent"))
  const times = drawn.map((row) => row.querySelector(".row-time") as FakeElement | null).filter((node) => node !== null)
  assert.equal(times.length, drawn.length, "every row carries its clock")
  assert.ok(times.every((node) => String(node.textContent).length > 0), "the clock is a display time")
  const toolRow = drawn.find((row) => String(row.className).includes("row-tool"))
  assert.ok(toolRow, "the tool activity reuses the main timeline's tool card")
  assert.ok(toolRow.querySelector(".tool"), "the card comes from cards.js")
  assert.ok(flatText(toolRow).includes("bash"))
})

test("sending a message posts normal mode and paints the human row right away", async () => {
  const state = h()
  await openAgent(state)
  resetRequests()
  nodes("focus-agent-input").value = "继续做路由"
  fire(nodes("focus-agent-form"), "submit")
  await settleTwice()
  const sent = requests.filter((call) => call.init.method === "POST" && call.path === `/api/v1/focus/${FOCUS_ID}/messages`)
  assert.equal(sent.length, 1, "one send reaches the focus messages endpoint")
  assert.deepEqual(JSON.parse(String(sent[0]?.init.body)), { text: "继续做路由", mode: "normal" })
  assert.equal(nodes("focus-agent-input").value, "", "a successful send clears the field")
  const last = rows().at(-1) as FakeElement
  assert.equal(last.dataset.sender, "human")
  assert.ok(flatText(last).includes("继续做路由"), "the sent line is already in the transcript")
  assert.equal(nodes("focus-agent-note").hidden, true)
})

test("enter sends and shift-enter keeps the newline", async () => {
  const state = h()
  await openAgent(state)
  resetRequests()
  const input = nodes("focus-agent-input")
  input.value = "回车发出去"
  let prevented = 0
  fire(input, "keydown", { key: "Enter", shiftKey: false, preventDefault: () => (prevented += 1) })
  await settleTwice()
  assert.equal(prevented, 1, "enter sends instead of inserting a newline")
  assert.equal(requests.filter((call) => call.init.method === "POST").length, 1)
  resetRequests()
  input.value = "换行"
  fire(input, "keydown", { key: "Enter", shiftKey: true, preventDefault: () => undefined })
  await settleTwice()
  assert.equal(requests.filter((call) => call.init.method === "POST").length, 0, "shift-enter stays in the field")
})

test("a failed send keeps the draft and says why", async () => {
  const state = h()
  state.postError = { status: 500, message: "boom" }
  await openAgent(state)
  nodes("focus-agent-input").value = "发不出去"
  fire(nodes("focus-agent-form"), "submit")
  await settleTwice()
  assert.equal(nodes("focus-agent-note").hidden, false)
  assert.match(String(nodes("focus-agent-note").textContent), /消息发送失败/)
  assert.equal(nodes("focus-agent-input").value, "发不出去", "the draft is kept for a retry")
})

test("a deep link opens the agent view through the same router", async () => {
  const state = h()
  await load(state)
  const scope = globalThis as unknown as { location: { hash: string } }
  scope.location.hash = `#/focus/${FOCUS_ID}/agent`
  await router.applyAddress()
  assert.equal(nodes("focus-agent").hidden, false, "the hash route lands on the agent conversation")
  assert.deepEqual(work.addressState(), { page: "focus", id: FOCUS_ID, sub: "agent" })
  scope.location.hash = ""
  agent.closeFocusAgent()
  work.closeWork()
})

test("the pending agent paints message rows and tool-card rows", () => {
  assert.equal(agent.openFocusAgentPending("foc-pending-agent"), true)
  const host = nodes("focus-agent")
  const list = nodes("focus-agent-rows")
  assert.equal(list.querySelectorAll(".focus-agent-row").length, 5, "five transcript rows stand in")
  assert.equal(list.querySelectorAll(".tool").length, 2, "every second row keeps the tool-card box")
  assert.equal(list.querySelectorAll(".row-tool").length, 2, "tool rows carry the timeline tool class")
  assert.equal(list.querySelectorAll(".row-agent").length, 3, "message rows stay plain agent rows")
  assert.equal(list.querySelectorAll(".focus-agent-meta").length, 3, "message rows keep their meta line")
  assert.equal(list.querySelectorAll(".skeleton-label").length, 0, "rows do not repeat the loading label")
  const labels = host.querySelectorAll(".skeleton-label") as FakeElement[]
  assert.deepEqual(labels.map((label) => label.textContent), ["正在读取对话"], "the placeholder says what the wait is about")
  assert.equal(host.getAttribute("aria-busy"), "true")
  agent.closeFocusAgent()
})
