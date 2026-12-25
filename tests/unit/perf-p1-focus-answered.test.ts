import assert from "node:assert/strict"
import { test } from "node:test"
import { element, loadApp, reply, requests, resetRequests, respondWith, type FakeElement } from "./app-module.ts"

const panel = (items: Array<Record<string, unknown>> = []) =>
  reply({ items, unreadCount: 0, finishedTotal: 0, workQueueLimit: 50 })

const counts = () =>
  reply({
    focus: { count: 0, known: true },
    workers: { count: 0, known: true },
    changes: { count: 0, known: true },
    memories: { count: 0, known: true },
    focusUnread: { count: 0, known: true },
  })

const inbox = () => reply({ items: [], pending: 0, limit: 8, consumedSeq: 0 })

function fallback(call: { path: string }) {
  if (call.path.startsWith("/api/v1/focus?view=panel")) return panel()
  if (call.path.startsWith("/api/v1/focus?view=finished")) return reply({ items: [], total: 0, nextCursor: null })
  if (call.path === "/api/v1/questions") return reply({ open: [], answered: [], count: 0 })
  if (call.path === "/api/v1/counts") return counts()
  if (call.path === "/api/v1/inbox") return inbox()
  if (call.path === "/api/v1/agent") return reply({})
  return reply({})
}

respondWith(fallback)
const app = await loadApp()
const store = (await import(new URL("../../src/web/public/store.js", import.meta.url).href)) as Record<string, any>
const focus = (await import(new URL("../../src/web/public/focus.js", import.meta.url).href)) as Record<string, any>
const polling = (await import(new URL("../../src/web/public/polling.js", import.meta.url).href)) as Record<string, any>
const state = store.state as Record<string, any>
const els = store.els as Record<string, any>

async function settle(rounds = 16): Promise<void> {
  for (let index = 0; index < rounds; index += 1) await new Promise((resolve) => setImmediate(resolve))
}

function pathCount(fragment: string): number {
  return requests.filter((call) => call.path === fragment || call.path.startsWith(`${fragment}?`)).length
}

function questionGets(): number {
  return requests.filter((call) => call.path === "/api/v1/questions" && (call.init.method ?? "GET") === "GET").length
}

function resetPanelState(): void {
  state.focus = []
  state.answered = []
  delete state.answeredLoaded
  state.focusLoaded = false
  state.focusError = false
  state.focusErrorText = ""
  state.focusPayloadSig = ""
  state.focusDoneOpen = false
  state.focusDoneLoaded = false
  state.focusDoneItems = []
  state.focusQuery = ""
  state.auth.locked = false
}

function fire(node: FakeElement, type: string): void {
  for (const handler of [...(node.handlers.get(type) ?? [])]) handler({ target: node, preventDefault: () => undefined })
}

test("default refreshFocus reads questions only on first need and not on repeated panel polls", async () => {
  resetPanelState()
  respondWith(fallback)
  resetRequests()
  assert.equal(await app.refreshFocus(), true)
  await settle()
  assert.equal(pathCount("/api/v1/focus"), 1)
  assert.equal(questionGets(), 1)
  resetRequests()
  assert.equal(await app.refreshFocus(), true)
  await settle()
  assert.equal(pathCount("/api/v1/focus"), 1)
  assert.equal(questionGets(), 0, "a repeated panel refresh with no answered change stays off /questions")
})

test("polling refreshPanel explicitly skips the answered archive", async () => {
  resetPanelState()
  state.answeredLoaded = true
  state.answered = [
    { id: "q-old", text: "旧问题", answer: "旧回答", options: [], askedAt: "2026-12-06T07:00:00.000Z", status: "answered", closedAt: "2026-12-06T07:30:00.000Z", closedReason: "answered", focusId: "", orphan: true },
  ]
  respondWith(fallback)
  resetRequests()
  polling.refreshPanel(true)
  await settle()
  polling.refreshPanel(true)
  await settle()
  assert.equal(pathCount("/api/v1/focus"), 2)
  assert.equal(questionGets(), 0, "polling passes answered:false, so it never storms /questions")
})

test("answering a question refreshes the orphan answered count", async () => {
  resetPanelState()
  state.answeredLoaded = true
  state.focusLoaded = true
  let answered: Array<Record<string, unknown>> = []
  respondWith((call) => {
    if (call.path === "/api/v1/questions/q-answer/answer" && call.init.method === "POST") {
      answered = [
        {
          id: "q-orphan",
          text: "要不要发布？",
          answer: "发布",
          options: [],
          askedAt: "2026-12-06T07:00:00.000Z",
          status: "answered",
          closedAt: "2026-12-06T07:30:00.000Z",
          closedReason: "answered",
          focusId: "",
          orphan: true,
        },
      ]
      return reply({ question: { id: "q-answer", status: "answered" } }, 202)
    }
    if (call.path === "/api/v1/questions") return reply({ open: [], answered, count: 0 })
    return fallback(call)
  })
  resetRequests()
  await focus.answerQuestion("q-answer", "发布", null)
  await settle()
  const post = requests.findIndex((call) => call.path === "/api/v1/questions/q-answer/answer" && call.init.method === "POST")
  const questions = requests.findIndex((call) => call.path === "/api/v1/questions")
  assert.ok(post >= 0, "the answer POST is sent")
  assert.ok(questions > post, "the answered archive is read after a successful answer")
  assert.equal(state.answered.length, 1)
  const toggle = element("focus-answered-toggle") as FakeElement
  assert.equal(toggle.textContent, "未归属问句 1 条")
  assert.equal((element("focus-answered") as FakeElement).hidden, false)
})

test("withdrawing a question also refreshes the answered archive", async () => {
  resetPanelState()
  state.answeredLoaded = true
  state.focusLoaded = true
  respondWith((call) => {
    if (call.path === "/api/v1/questions/q-withdraw/withdraw" && call.init.method === "POST") {
      return reply({ question: { id: "q-withdraw", status: "withdrawn" } }, 202)
    }
    if (call.path === "/api/v1/questions") return reply({ open: [], answered: [], count: 0 })
    return fallback(call)
  })
  resetRequests()
  await focus.withdrawQuestion("q-withdraw", null)
  await settle()
  const post = requests.findIndex((call) => call.path === "/api/v1/questions/q-withdraw/withdraw" && call.init.method === "POST")
  const questions = requests.findIndex((call) => call.path === "/api/v1/questions")
  assert.ok(post >= 0, "the withdraw POST is sent")
  assert.ok(questions > post, "the answered archive is read after a successful withdraw")
})

test("expanding the answered block refreshes it on demand", async () => {
  resetPanelState()
  state.answeredLoaded = true
  const answered = [
    { id: "q-open", text: "展开问题", answer: "回答", options: [], askedAt: "2026-12-06T07:00:00.000Z", status: "answered", closedAt: "2026-12-06T07:30:00.000Z", closedReason: "answered", focusId: "", orphan: true },
  ]
  state.answered = answered
  respondWith((call) => {
    if (call.path === "/api/v1/questions") return reply({ open: [], answered, count: 0 })
    return fallback(call)
  })
  focus.renderAnswered(state.answered)
  const toggle = element("focus-answered-toggle") as FakeElement
  const list = element("focus-answered-list") as FakeElement
  assert.equal(list.hidden, true)
  resetRequests()
  fire(toggle, "click")
  await settle()
  assert.equal(list.hidden, false, "one click unfolds the archive")
  assert.equal(questionGets(), 1, "unfolding reads the archive on demand")
  focus.renderAnswered([])
})
