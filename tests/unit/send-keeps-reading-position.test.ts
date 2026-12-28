import assert from "node:assert/strict"
import { test } from "node:test"
import { moduleSlice, moduleText } from "./app-source.ts"
import { FakeNode, ensureElement, fakeElement, loadApp, reply, resetRequests, resetTimers, respondWith, tick, type FakeElement } from "./app-module.ts"

const app = await loadApp()

const scroll = (await import(new URL("../../src/web/public/scroll.js", import.meta.url).href)) as Record<string, any>
const store = (await import(new URL("../../src/web/public/store.js", import.meta.url).href)) as Record<string, any>
const composer = (await import(new URL("../../src/web/public/composer.js", import.meta.url).href)) as Record<string, any>
const state = store.state as Record<string, any>
const els = store.els as Record<string, any>

Object.defineProperty(FakeNode.prototype, "parentNode", {
  configurable: true,
  get(this: FakeElement): FakeElement | null {
    return (this.parentElement as FakeElement | null) ?? null
  },
})

const doc = (globalThis as Record<string, any>).document
const originalCreateElement = doc.createElement.bind(doc)
const ROW_RECT = { top: 1500, bottom: 1600, height: 100, left: 0, right: 520, width: 520 }
const EMPTY_RECT = { top: 0, bottom: 0, height: 0, left: 0, right: 0, width: 0 }

function installRectFactory(): void {
  doc.createElement = (tag: string): FakeElement => {
    const node = originalCreateElement(tag) as FakeElement
    node.getBoundingClientRect = () => {
      const names = String(node.className ?? "").split(/\s+/)
      if (names.includes("row") || names.includes("sep")) return ROW_RECT
      return EMPTY_RECT
    }
    return node
  }
}

function seedRow(seq: number, top: number): Record<string, unknown> {
  const node = fakeElement(`seed-${seq}`, "div")
  node.className = "row row-user"
  node.dataset.seq = String(seq)
  node.getBoundingClientRect = () => ({ top, bottom: top + 100, height: 100, left: 0, right: 520, width: 520 })
  els.rows.appendChild(node)
  const record = { seq, date: new Date("2026-12-24T00:00:00.000Z"), day: "2026-12-24", el: node, callIds: [] }
  state.rows.push(record)
  return record
}

function resetSendScene(options: { detached: boolean; scrollTop?: number }): void {
  resetRequests()
  resetTimers()
  scroll.setBooting(false)
  const scrollTop = options.scrollTop ?? 400
  els.timeline.scrollTop = scrollTop
  els.timeline.scrollHeight = 9000
  els.timeline.clientHeight = 641
  els.timeline.getBoundingClientRect = () => ({ top: 0, bottom: 641, height: 641, left: 0, right: 900, width: 900 })
  els.rows.replaceChildren()
  els.rows.getBoundingClientRect = () => ({ top: -scrollTop, bottom: 9000 - scrollTop, height: 9000, left: 0, right: 900, width: 900 })
  state.rows = []
  state.seen = new Set()
  seedRow(1, 1000)
  seedRow(2, 1300)
  state.seen.add(1)
  state.seen.add(2)
  state.since = 3
  state.oldest = 1
  state.partialEl = null
  state.optimisticRows = []
  state.sending = false
  state.turn = { running: false }
  state.stickToBottom = !options.detached
  state.pendingNewCount = 0
  state.lastTimelineScrollTop = scrollTop
  state.pillAnchorTop = null
  state.jumpPillFrame = 0
  state.loaded = true
  els.input.value = "保持阅读位置"
  els.input.focus = () => undefined
  els.send.disabled = false
  const pill = ensureElement("jump-pill", "button")
  pill.hidden = true
  const count = ensureElement("jump-pill-count", "span")
  count.textContent = ""
  els.jumpPill = pill
  els.jumpPillCount = count
  installRectFactory()
}

function responder(calls: Array<Record<string, any>>, messagesReply: () => unknown): (call: Record<string, any>) => unknown {
  return (call) => {
    calls.push(call)
    if (call.path.endsWith("/messages")) return messagesReply()
    if (call.path.endsWith("/inbox")) return reply({ items: [], pending: 0, limit: 8, consumedSeq: 0 })
    if (call.path.includes("/events")) return reply({ events: [], total: 0 })
    if (call.path.includes("/reading-position")) {
      return reply({
        sessionId: "main",
        revision: 0,
        anchor: null,
        atBottom: true,
        scrollRatio: null,
        updatedAt: null,
        origin: { deviceId: "", tabId: "" },
      })
    }
    if (call.path.includes("/auth/status")) return reply({ required: false, authenticated: true })
    return reply({})
  }
}

test("sendMessage never turns the bottom stick back on or calls scrollToBottom", () => {
  const send = moduleSlice("composer.js", "async function sendMessage", "async function abortTurn")
  assert.equal(/stickToBottom\s*=/.test(send), false, "sending must not rewrite stickToBottom")
  assert.equal(/scrollToBottom\s*\(/.test(send), false, "sending must not pin the timeline directly")
  assert.match(send, /insertOptimisticUser\(text, key\)/, "the optimistic row still lands before the POST")
  assert.match(send, /scheduleStickToBottom\(\)/, "docked sends still let the guarded follow hook run")
  assert.equal(/reading-position/.test(send), false, "sending never calls the reading-position module")
  assert.equal(/reading-position/.test(moduleText("composer-queue.js")), false, "optimistic rows never write the reading-position cursor")
})

test("a detached send keeps scrollTop, the reading anchor and the jump pill without pulling to the bottom", async () => {
  resetSendScene({ detached: true, scrollTop: 400 })
  const calls: Array<Record<string, any>> = []
  respondWith(responder(calls, () => reply({ accepted: true, running: false, seq: 3 })))
  await composer.sendMessage()
  tick(40)
  assert.equal(state.stickToBottom, false, "a detached reader must stay detached through the POST and the follow frame")
  assert.equal(els.timeline.scrollTop, 400, "sending must leave the viewport exactly where it was")
  assert.equal(state.pendingNewCount, 0, "the optimistic send is the reader's own message, not unread")
  assert.equal(els.jumpPillCount.textContent, "", "the pill keeps no count for the reader's own message")
  assert.equal(els.jumpPill.hidden, false, "the jump pill stays reachable while reading above")
  assert.equal(state.optimisticRows.length, 1, "the optimistic row exists below the reading viewport")
  assert.equal(state.optimisticRows[0].record.el.dataset.localSend, "true", "the local send is marked so the unread counter excludes it")

  const userEvent = appEvent(3, "user_message", { text: "保持阅读位置" })
  app.appendEvents([userEvent])
  tick(40)
  assert.equal(state.optimisticRows.length, 0, "the server copy claims the optimistic row")
  assert.equal(state.rows.at(-1)?.el.dataset.localSend, "true", "the claimed row keeps the local-send marker")
  assert.equal(state.pendingNewCount, 0, "claiming the row still does not count the reader's own message")
  assert.equal(els.timeline.scrollTop, 400, "claiming the row does not move the reader")

  app.appendEvents([appEvent(4, "assistant_message", { text: "安静追加的回复" })])
  tick(40)
  assert.equal(state.pendingNewCount, 1, "the settled reply adds one unread row, never the local user message")
  assert.equal(els.jumpPillCount.textContent, "1 条新消息 · ")
  assert.equal(els.timeline.scrollTop, 400, "content landing below the viewport never moves the reader")
  assert.equal(state.stickToBottom, false)

  const click = (els.jumpPill.handlers.get("click") ?? [])[0]
  assert.equal(typeof click, "function", "the jump pill click handler is wired")
  click({})
  assert.equal(state.stickToBottom, true, "jumping to latest restores bottom following")
  assert.equal(state.pendingNewCount, 0)
  assert.equal(els.timeline.scrollTop, 9000, "jumping to latest lands on the newest row")
  assert.equal(els.jumpPill.hidden, true)
})

test("a detached send that fails rolls back the optimistic row and the pending count", async () => {
  resetSendScene({ detached: true, scrollTop: 700 })
  const calls: Array<Record<string, any>> = []
  respondWith(responder(calls, () => reply({ error: "服务器忙" }, 500)))
  await composer.sendMessage()
  tick(40)
  assert.equal(state.stickToBottom, false)
  assert.equal(els.timeline.scrollTop, 700, "a failed send leaves the reader in place")
  assert.equal(state.pendingNewCount, 0, "the rolled back own message was never counted")
  assert.equal(els.jumpPillCount.textContent, "")
  assert.equal(state.optimisticRows.length, 0, "the optimistic row is removed on failure")
  assert.equal(els.input.value, "保持阅读位置", "the draft comes back to the composer")
})

test("a docked send keeps following the newest row without any extra stick toggle", async () => {
  resetSendScene({ detached: false, scrollTop: 8359 })
  const calls: Array<Record<string, any>> = []
  respondWith(responder(calls, () => reply({ accepted: true, running: false, seq: 3 })))
  await composer.sendMessage()
  assert.equal(state.stickToBottom, true, "a reader already at the bottom stays following")
  assert.equal(state.pendingNewCount, 0, "docked sends never count pending rows")
  for (let index = 0; index < 20; index += 1) tick(16)
  assert.equal(els.timeline.scrollTop, 8359, "the guarded smooth follow lands on the newest row's exact max scrollTop")
  assert.equal(els.jumpPill.hidden, true, "the jump pill stays hidden while docked")
})

function appEvent(seq: number, type: string, data: Record<string, unknown>): Record<string, unknown> {
  return { seq, ts: "2026-12-24T00:00:01.000Z", type, data }
}
