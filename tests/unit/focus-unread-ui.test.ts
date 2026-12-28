import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { element, flatText, documentHandlersOf, loadApp, reply, requests, resetRequests, resetTimers, respondWith, tick, type FakeElement } from "./app-module.ts"

const app = await loadApp()

const moduleOf = (name: string): Promise<Record<string, any>> =>
  import(new URL(`../../src/web/public/${name}`, import.meta.url).href) as Promise<Record<string, any>>

const store = await moduleOf("store.js")
await moduleOf("focus.js")
const unread = await moduleOf("focus-unread.js")
const notify = await moduleOf("unread-notify.js")
const detail = await moduleOf("focus-detail.js")
const timeline = await moduleOf("timeline.js")
const counts = await moduleOf("counts.js")

const webDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../src/web/public")

const workCss = readFileSync(path.join(webDir, "work.css"), "utf8")

const questionCss = readFileSync(path.join(webDir, "focus-question.css"), "utf8")

const appModule = readFileSync(path.join(webDir, "app.js"), "utf8")

const scope = globalThis as unknown as Record<string, any>

const NOW = "2026-12-12T09:00:00.000Z"

function settle(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

function nodes(id: string): FakeElement {
  const found = element(id)
  assert.ok(found, `index.html lost #${id}`)
  return found as FakeElement
}

function unreadRows(): FakeElement[] {
  return (nodes("focus-unread").children as FakeElement[]).filter((child) => child && typeof child === "object")
}

function listedIds(): string[] {
  return (nodes("focus-list").children as FakeElement[]).filter((child) => child.dataset !== undefined).map((child) => String(child.dataset.id ?? ""))
}

function unreadIds(): string[] {
  return unreadRows().map((row) => String(row.dataset.id))
}

function doneRows(): FakeElement[] {
  return (nodes("focus-done-list").children as FakeElement[]).filter((child) => child && typeof child === "object")
}

function doneIds(): string[] {
  return doneRows().map((row) => String(row.dataset.id))
}

function item(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "foc-1",
    text: "把未读区做出来",
    title: "未读置顶区",
    state: "done",
    updatedAt: NOW,
    parent: null,
    children: [],
    unread: true,
    deliveredAt: "2026-12-12T09:00:00.000Z",
    noticeSeq: 41,
    noticeSummary: "三个测试全绿",
    ...extra,
  }
}

function readFinished(items: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  return items
    .filter((entry) => ["done", "dropped", "failed"].includes(String(entry.state)) && entry.unread !== true)
    .sort((left, right) => String(right.deliveredAt ?? right.updatedAt ?? "").localeCompare(String(left.deliveredAt ?? left.updatedAt ?? "")))
}

function resetDoneState(): void {
  store.state.focusDoneOpen = false
  store.state.focusDoneItems = []
  store.state.focusDoneCursor = null
  store.state.focusDoneTotal = 0
  store.state.focusDoneLoaded = false
  store.state.focusDoneLoading = false
  store.state.focusDoneError = false
}

async function openDone(): Promise<void> {
  fire(nodes("focus-done-toggle"), "click")
  await settle()
  await settle()
}

async function paint(items: Array<Record<string, unknown>>, unreadCount = 0): Promise<boolean> {
  resetDoneState()
  for (const id of ["focus-unread", "focus-list", "focus-wait", "focus-done-list"]) nodes(id).children.length = 0
  const finished = readFinished(items)
  resetRequests()
  respondWith((call) => {
    if (call.path.startsWith("/api/v1/focus?view=finished")) return reply({ items: finished, total: finished.length, nextCursor: null })
    if (call.path.startsWith("/api/v1/focus?view=panel")) return reply({ items, unreadCount, finishedTotal: finished.length })
    if (call.path === "/api/v1/questions") return reply({ answered: [] })
    if (call.path === "/api/v1/counts") return reply({ focus: { count: items.length, known: true }, workers: { count: 0, known: true }, changes: { count: 0, known: true }, memories: { count: 0, known: true }, focusUnread: { count: unreadCount, known: true } })
    return reply({})
  })
  return (await (app.refreshFocus() as Promise<boolean>))
}

function fire(node: FakeElement, type: string): void {
  for (const handler of [...(node.handlers.get(type) ?? [])]) handler({ target: node, preventDefault: () => undefined, stopPropagation: () => undefined })
}

function finishedRequests(): typeof requests {
  return requests.filter((call) => call.path.startsWith("/api/v1/focus?view=finished"))
}

function findIn(holder: FakeElement, className: string): FakeElement | undefined {
  return (holder.querySelectorAll(`.${className}`) as FakeElement[])[0]
}

function posts(): string[] {
  return requests.filter((call) => call.init.method === "POST").map((call) => call.path)
}

test("a delivered item lands in the pinned unread area, newest first, and never twice", async () => {
  const ok = await paint([
    item({ id: "foc-old", noticeSeq: 12, deliveredAt: "2026-12-12T08:00:00.000Z", noticeSummary: "先交的那条" }),
    item({ id: "foc-live", state: "open", unread: false, deliveredAt: undefined, noticeSeq: undefined, noticeSummary: undefined }),
    item({ id: "foc-new", state: "done", noticeSeq: null, deliveredAt: "2026-12-12T10:00:00.000Z", noticeSummary: "后交的那条" }),
  ])
  assert.equal(ok, true, "the panel read succeeded")
  assert.deepEqual(unreadIds(), ["foc-new", "foc-old"], "the newest delivery sits on top and only unread items are pinned")
  assert.equal(nodes("focus-unread-head").hidden, false, "the area names itself while it holds a row")
  assert.equal(String(nodes("focus-unread-title").textContent), "刚交付 · 未读 2")
  assert.deepEqual(listedIds(), ["foc-live"], "an item the area already shows is not drawn again below it")

  const first = unreadRows()[0]
  assert.equal(String(first.dataset.state), "done")
  assert.equal(first.dataset.card, "large", "a delivered row is the same large card the running group paints")
  assert.equal(first.className, "focus-item focus-unread-row", "the card keeps the focus row shell")
  assert.equal(first.tabIndex, 0, "the whole card stays keyboard reachable")
  assert.equal(findIn(first, "focus-dot"), undefined, "the chip carries the state mark now")
  assert.equal(findIn(first, "focus-title")?.textContent, "未读置顶区")
  assert.equal(findIn(first, "focus-text")?.textContent, "后交的那条", "the notice summary is the card summary")
  assert.equal(findIn(first, "focus-unread-flag"), undefined, "the separate unread flag pill is gone")
  assert.equal(findIn(first, "focus-state")?.textContent, "刚交付 · 未读", "the state chip carries the unread wording")
  assert.equal(findIn(first, "focus-state")?.getAttribute("data-chip"), "ok", "an unread delivery keeps the delivered tone")
  assert.equal(flatText(first).split("刚交付 · 未读").length - 1, 1, "未读 is said exactly once on the first card")
  const band = findIn(first, "focus-band")
  assert.ok(band !== undefined, "the hairline band closes the delivered card")
  assert.match(String(findIn(band, "focus-time")?.textContent), /\d{2}:\d{2}/u, "the band names when it landed")
  assert.equal(findIn(band, "focus-agent-link")?.dataset.focusId, "foc-new", "对话 names the focus it belongs to")
  assert.equal(findIn(band, "focus-unread-ack")?.textContent, "知道了")
  assert.equal(findIn(first, "focus-unread-jump"), undefined, "a delivery with no seq offers no 看对话")
  const second = unreadRows()[1]
  assert.equal(findIn(second, "focus-state")?.textContent, "刚交付 · 未读")
  assert.equal(findIn(second, "focus-state")?.getAttribute("data-chip"), "ok", "a delivered focus keeps the ok mark")
  assert.equal(findIn(second, "focus-unread-flag"), undefined, "a second delivery also carries no separate unread flag")
  assert.equal(flatText(second).split("刚交付 · 未读").length - 1, 1, "未读 is said exactly once on the second card")
  assert.equal(findIn(second, "focus-unread-jump")?.textContent, "看对话")
  assert.equal(String(findIn(second, "focus-unread-jump")?.dataset.seq), "12", "看对话 carries the conversation seq")
})

test("only unread deliveries never light up the panel's empty line", async () => {
  await paint([item()])
  assert.equal(nodes("focus-empty").hidden, true, "the panel holds a row, so it is not empty")

  await paint([])
  assert.equal(nodes("focus-empty").hidden, false, "an empty panel says so again")
  assert.equal(nodes("focus-unread-head").hidden, true, "an empty unread area draws nothing at all")
  assert.equal(nodes("focus-unread").hidden, true)
  assert.deepEqual(unreadIds(), [])
})

test("知道了 acknowledges one delivery and takes it out of the area", async () => {
  await paint([item(), item({ id: "foc-2", noticeSeq: 42, deliveredAt: "2026-12-12T08:30:00.000Z" })], 2)
  resetRequests()
  const readBack = item({ id: "foc-2", unread: false, ackedAt: "2026-12-12T10:05:00.000Z", noticeSeq: 42, deliveredAt: "2026-12-12T08:30:00.000Z" })
  respondWith((call) => {
    if (call.path === "/api/v1/focus/foc-2/ack") return reply({ item: { id: "foc-2", ackedAt: "2026-12-12T10:05:00.000Z" }, unreadCount: 1 })
    if (call.path === "/api/v1/counts") return reply({ focus: { count: 2, known: true }, workers: { count: 0, known: true }, changes: { count: 0, known: true }, memories: { count: 0, known: true }, focusUnread: { count: 1, known: true } })
    if (call.path.startsWith("/api/v1/focus?view=finished")) return reply({ items: [readBack], total: 1, nextCursor: null })
    if (call.path.startsWith("/api/v1/focus?view=panel")) return reply({ items: [item(), readBack], unreadCount: 1, finishedTotal: 1 })
    if (call.path === "/api/v1/questions") return reply({ answered: [] })
    return reply({})
  })
  const target = unreadRows().find((row) => row.dataset.id === "foc-2")
  assert.ok(target, "the older delivery is on the second row")
  const ack = findIn(target as FakeElement, "focus-unread-ack")
  assert.ok(ack, "the row carries 知道了")
  const mark = findIn(target as FakeElement, "focus-state")
  assert.ok(mark, "the row carries the state chip")
  assert.equal(findIn(target as FakeElement, "focus-unread-flag"), undefined, "the row carries no separate unread flag")
  fire(ack as FakeElement, "click")
  assert.equal(mark?.classList.contains("is-gone"), true, "知道了 fades the state chip immediately")
  assert.equal(store.state.focus.find((entry: any) => entry.id === "foc-2").unread, false, "the local ledger marks it read at once")
  assert.deepEqual(posts(), [], "the acknowledgement waits for the chip's exit motion")
  tick(220)
  await settle()
  await settle()

  assert.deepEqual(posts(), ["/api/v1/focus/foc-2/ack"], "one acknowledgement for one row")
  assert.deepEqual(unreadIds(), ["foc-1"], "the acknowledged row leaves the area")
  assert.equal(String(store.state.focus.find((entry: any) => entry.id === "foc-2").ackedAt), "2026-12-12T10:05:00.000Z")
  assert.equal(nodes("focus-unread-title").textContent, "刚交付 · 未读 1")
  assert.ok(requests.some((call) => call.path === "/api/v1/counts"), "the rail counters are re-read after the call")
  assert.equal(await (app.refreshFocus() as Promise<boolean>), true, "the next panel read brings the count")
  assert.equal(nodes("focus-done-head").hidden, false)
  assert.equal(String(nodes("focus-done-title").textContent), "已完成 1")
  assert.equal(String(nodes("focus-done-mark").textContent), "展开")
  assert.deepEqual(doneIds(), [], "the acknowledged row waits folded in the finished group")
  await openDone()
  assert.deepEqual(doneIds(), ["foc-2"], "opening the finished group paints the acknowledged row")
  const moved = doneRows()[0]
  assert.equal(findIn(moved, "focus-unread-ack"), undefined, "a read row offers no 知道了")
  assert.equal(findIn(moved, "focus-unread-flag"), undefined, "a read row carries no 未读 flag")
  assert.equal(findIn(moved, "focus-state")?.textContent, "已完成")
  assert.equal(flatText(moved).includes("刚交付 · 未读"), false, "a read row never wears unread wording")
  assert.equal(findIn(moved, "focus-agent-link")?.dataset.focusId, "foc-2")
  assert.equal(findIn(moved, "focus-detail-open")?.textContent, "详情")
})

test("知道了 marks the row read at once and a stale poll cannot bring it back", async () => {
  await paint([item(), item({ id: "foc-2", noticeSeq: 42, deliveredAt: "2026-12-12T08:30:00.000Z" })], 2)
  resetRequests()
  let releaseAck = () => {}
  const ackReply = new Promise((resolve) => {
    releaseAck = () => resolve(reply({ item: { id: "foc-2", ackedAt: "2026-12-12T10:05:00.000Z" }, unreadCount: 1 }))
  })
  const stale = item({ id: "foc-2", noticeSeq: 42, deliveredAt: "2026-12-12T08:30:00.000Z" })
  respondWith((call) => {
    if (call.path === "/api/v1/focus/foc-2/ack") return ackReply
    if (call.path === "/api/v1/counts") return reply({ focus: { count: 2, known: true }, workers: { count: 0, known: true }, changes: { count: 0, known: true }, memories: { count: 0, known: true }, focusUnread: { count: 1, known: true } })
    if (call.path.startsWith("/api/v1/focus?view=panel")) return reply({ items: [item(), stale], unreadCount: 2, finishedTotal: 0 })
    if (call.path === "/api/v1/questions") return reply({ answered: [] })
    return reply({})
  })
  const target = unreadRows().find((row) => row.dataset.id === "foc-2") as FakeElement
  const ack = findIn(target, "focus-unread-ack") as FakeElement
  const mark = findIn(target, "focus-state") as FakeElement
  fire(ack, "click")
  assert.equal(store.state.focus.find((entry: any) => entry.id === "foc-2").unread, false, "the row is read locally at click time")
  assert.equal(mark.classList.contains("is-gone"), true, "the state chip starts its one exit motion")
  assert.equal(await (app.refreshFocus() as Promise<boolean>), true, "a poll lands during the fade")
  assert.deepEqual(unreadIds(), ["foc-1"], "the stale unread payload does not paint the row back")
  tick(220)
  await settle()
  await settle()
  assert.deepEqual(posts(), ["/api/v1/focus/foc-2/ack"], "the ack still posts once after the exit motion")
  assert.deepEqual(unreadIds(), ["foc-1"], "the row stays gone while the ack is in flight")
  releaseAck()
  await settle()
  await settle()
  assert.deepEqual(unreadIds(), ["foc-1"], "the acknowledged row never returns")
  assert.equal(String(nodes("focus-unread-title").textContent), "刚交付 · 未读 1")
})

test("the exit motion finishes and the card leaves before the ack reply lands", async () => {
  await paint([item(), item({ id: "foc-2", noticeSeq: 42, deliveredAt: "2026-12-12T08:30:00.000Z" })], 2)
  resetRequests()
  let releaseAck = () => {}
  const ackReply = new Promise((resolve) => {
    releaseAck = () => resolve(reply({ item: { id: "foc-2", ackedAt: "2026-12-12T10:05:00.000Z" }, unreadCount: 1 }))
  })
  respondWith((call) => {
    if (call.path === "/api/v1/focus/foc-2/ack") return ackReply
    if (call.path === "/api/v1/counts") return reply({ focus: { count: 2, known: true }, workers: { count: 0, known: true }, changes: { count: 0, known: true }, memories: { count: 0, known: true }, focusUnread: { count: 1, known: true } })
    if (call.path === "/api/v1/questions") return reply({ answered: [] })
    return reply({})
  })
  const target = unreadRows().find((row) => row.dataset.id === "foc-2") as FakeElement
  fire(findIn(target, "focus-unread-ack") as FakeElement, "click")
  assert.deepEqual(unreadIds(), ["foc-1", "foc-2"], "the card stays for the exit motion")
  tick(220)
  await settle()
  assert.deepEqual(unreadIds(), ["foc-1"], "the card leaves without waiting for the server reply")
  assert.deepEqual(posts(), ["/api/v1/focus/foc-2/ack"], "the ack request is in flight")
  releaseAck()
  await settle()
  await settle()
  assert.deepEqual(unreadIds(), ["foc-1"], "the row stays gone after the reply")
})

test("a poll started before the ack reply cannot resurrect the row afterwards", async () => {
  await paint([item(), item({ id: "foc-2", noticeSeq: 42, deliveredAt: "2026-12-12T08:30:00.000Z" })], 2)
  resetRequests()
  let releasePanel = () => {}
  let panelStarted = false
  const stale = item({ id: "foc-2", noticeSeq: 42, deliveredAt: "2026-12-12T08:30:00.000Z" })
  respondWith((call) => {
    if (call.path === "/api/v1/focus/foc-2/ack") return reply({ item: { id: "foc-2", ackedAt: "2026-12-12T10:06:00.000Z" }, unreadCount: 1 })
    if (call.path === "/api/v1/counts") return reply({ focus: { count: 2, known: true }, workers: { count: 0, known: true }, changes: { count: 0, known: true }, memories: { count: 0, known: true }, focusUnread: { count: 1, known: true } })
    if (call.path.startsWith("/api/v1/focus?view=panel")) {
      panelStarted = true
      return new Promise((resolve) => {
        releasePanel = () => resolve(reply({ items: [item(), stale], unreadCount: 2, finishedTotal: 0 }))
      })
    }
    if (call.path === "/api/v1/questions") return reply({ answered: [] })
    return reply({})
  })
  const target = unreadRows().find((row) => row.dataset.id === "foc-2") as FakeElement
  fire(findIn(target, "focus-unread-ack") as FakeElement, "click")
  const poll = app.refreshFocus() as Promise<boolean>
  await settle()
  assert.equal(panelStarted, true, "the poll request is in flight before the ack commits")
  tick(220)
  await settle()
  await settle()
  assert.deepEqual(unreadIds(), ["foc-1"], "the row leaves as soon as the ack reply lands")
  assert.equal(String(store.state.focus.find((entry: any) => entry.id === "foc-2").ackedAt), "2026-12-12T10:06:00.000Z", "the reply updates the current ledger item")
  releasePanel()
  await poll
  await settle()
  assert.deepEqual(unreadIds(), ["foc-1"], "the older poll payload cannot resurrect the acknowledged row")
  assert.equal(store.state.focus.find((entry: any) => entry.id === "foc-2").unread, false, "the current ledger row stays read")
})

test("a failed acknowledgement restores the row and its unread tally", async () => {
  await paint([item(), item({ id: "foc-2", noticeSeq: 42, deliveredAt: "2026-12-12T08:30:00.000Z" })], 2)
  resetRequests()
  respondWith((call) => {
    if (call.path === "/api/v1/focus/foc-2/ack") return reply({ error: "后端睡了" }, 500)
    if (call.path === "/api/v1/counts") return reply({ focus: { count: 2, known: true }, workers: { count: 0, known: true }, changes: { count: 0, known: true }, memories: { count: 0, known: true }, focusUnread: { count: 2, known: true } })
    if (call.path === "/api/v1/questions") return reply({ answered: [] })
    return reply({})
  })
  const target = unreadRows().find((row) => row.dataset.id === "foc-2") as FakeElement
  fire(findIn(target, "focus-unread-ack") as FakeElement, "click")
  tick(220)
  await settle()
  await settle()
  assert.deepEqual(unreadIds(), ["foc-1", "foc-2"], "the row returns when the ack fails")
  assert.equal(String(nodes("focus-unread-title").textContent), "刚交付 · 未读 2")
  const restored = unreadRows().find((row) => row.dataset.id === "foc-2") as FakeElement
  const restoredState = findIn(restored, "focus-state")
  assert.equal(restoredState?.textContent, "刚交付 · 未读")
  assert.equal(restoredState?.classList.contains("is-gone"), false, "a failed ack restores the state chip")
  assert.equal(findIn(restored, "focus-unread-flag"), undefined, "the restored card carries no separate unread flag")
  assert.equal(findIn(restored, "focus-unread-ack")?.disabled, false)
})

test("acknowledged deliveries stay in 已完成 across a fresh panel read", async () => {
  const read = item({ id: "foc-read", unread: false, ackedAt: "2026-12-12T10:05:00.000Z", noticeSummary: "读过的交付" })
  await paint([read], 0)
  assert.equal(nodes("focus-done-head").hidden, false)
  assert.equal(String(nodes("focus-done-title").textContent), "已完成 1")
  assert.deepEqual(doneIds(), [], "the fresh read starts collapsed")
  await openDone()
  assert.deepEqual(doneIds(), ["foc-read"], "a read delivery is drawn in its own group once opened")
  const row = doneRows()[0]
  assert.equal(row.className, "focus-item focus-done-row")
  assert.equal(row.dataset.card, "large", "the read card keeps the large card shell")
  assert.equal(row.dataset.state, "done")
  assert.equal(findIn(row, "focus-title")?.textContent, "未读置顶区")
  assert.equal(findIn(row, "focus-text")?.textContent, "读过的交付")
  assert.equal(findIn(row, "focus-unread-flag"), undefined, "a read card carries no separate unread flag")
  assert.equal(findIn(row, "focus-state")?.textContent, "已完成", "a read card shows its finished state, never 未读")
  assert.equal(flatText(row).includes("刚交付 · 未读"), false, "a read card never wears unread wording")
  assert.equal(findIn(row, "focus-unread-ack"), undefined, "a read delivery is never acknowledged twice")
  assert.equal(findIn(row, "focus-unread-jump")?.textContent, "看对话")
  assert.equal(findIn(row, "focus-unread-jump")?.dataset.seq, "41")
  assert.equal(String(findIn(row, "focus-agent-link")?.href), "#/focus/foc-read/agent")
  assert.equal(findIn(row, "focus-detail-open")?.textContent, "详情")
  assert.equal(nodes("focus-empty").hidden, true, "a read delivery keeps the panel out of its empty state")

  await paint([read], 0)
  assert.equal(nodes("focus-done-head").hidden, false)
  assert.equal(String(nodes("focus-done-title").textContent), "已完成 1")
  assert.deepEqual(doneIds(), [], "a reload starts collapsed again")
  await openDone()
  assert.deepEqual(doneIds(), ["foc-read"], "a reload paints the same read delivery again")
})

test("the read group sorts newest first, loads on demand and folds again", async () => {
  const items = Array.from({ length: 12 }, (_, index) =>
    item({
      id: `foc-r${index}`,
      unread: false,
      ackedAt: "2026-12-12T10:05:00.000Z",
      deliveredAt: `2026-12-12T${String(8 + Math.floor(index / 2)).padStart(2, "0")}:${index % 2 === 0 ? "00" : "30"}:00.000Z`,
    }),
  )
  await paint(items, 0)
  assert.equal(String(nodes("focus-done-title").textContent), "已完成 12")
  assert.deepEqual(doneIds(), [], "the read group starts folded")
  const toggle = nodes("focus-done-toggle")
  assert.equal(toggle.hidden, false)
  assert.equal(String(nodes("focus-done-mark").textContent), "展开")
  assert.equal(toggle.getAttribute("aria-expanded"), "false")
  await openDone()
  assert.deepEqual(doneIds(), ["foc-r11", "foc-r10", "foc-r9", "foc-r8", "foc-r7", "foc-r6", "foc-r5", "foc-r4", "foc-r3", "foc-r2", "foc-r1", "foc-r0"])
  assert.deepEqual(finishedRequests().map((call: any) => call.path), ["/api/v1/focus?view=finished&limit=20"], "one request loads the whole first page")
  assert.equal(String(nodes("focus-done-mark").textContent), "收起")
  assert.equal(toggle.getAttribute("aria-expanded"), "true")
  assert.equal(nodes("focus-done-list").hidden, false)
  await openDone()
  assert.equal(String(nodes("focus-done-mark").textContent), "展开")
  assert.equal(toggle.getAttribute("aria-expanded"), "false")
  assert.deepEqual(doneIds(), [], "folding hides the cards again")
  assert.equal(finishedRequests().length, 1, "folding does not request a page")
})

test("the read group closes itself when the panel holds no read deliveries", async () => {
  await paint([item({ unread: true })], 1)
  assert.equal(nodes("focus-done-head").hidden, true)
  assert.equal(nodes("focus-done-list").hidden, true)
  assert.deepEqual(doneIds(), [])
  assert.equal(nodes("focus-done-toggle").hidden, true)
})

test("the read cards open their detail from the new list and wear the dim ink", async () => {
  await paint([item({ id: "foc-detail", unread: false, ackedAt: "2026-12-12T10:05:00.000Z" })], 0)
  detail.closeFocusDetail()
  await openDone()
  const row = doneRows()[0]
  for (const handler of [...(nodes("focus-done-list").handlers.get("click") ?? [])]) {
    handler({ target: row, preventDefault: () => undefined, stopPropagation: () => undefined })
  }
  await settle()
  assert.equal(nodes("focus-detail").hidden, false, "the read card opens its detail")
  assert.equal(nodes("focus-panel").hidden, true)
  assert.match(questionCss, /\.focus-item\[data-card="large"\]\.focus-done-row \.focus-title \{[^}]*color: var\(--fg-muted\)/u, "a read card dims its title one rung")
  assert.match(questionCss, /\.focus-item\[data-card="large"\]\.focus-done-row \.focus-text,\n\.focus-item\[data-card="large"\]\.focus-done-row \.focus-state,\n\.focus-item\[data-card="large"\]\.focus-done-row \.focus-band \{[^}]*color: var\(--fg-faint\)/u, "the body, state and band dim to the faint ink")
  assert.match(questionCss, /\.focus-done-list \{[^}]*gap: var\(--space-3\)/u, "the read cards keep the 12px track")
})

test("全部已读 acknowledges the whole area in one call and clears it", async () => {
  await paint([item(), item({ id: "foc-2", noticeSeq: 42, deliveredAt: "2026-12-12T08:30:00.000Z" })], 2)
  resetRequests()
  let releaseAll = () => {}
  let committed = false
  const allReply = new Promise((resolve) => {
    releaseAll = () => {
      committed = true
      resolve(reply({ acked: 2, unreadCount: 0 }))
    }
  })
  const stale = [item(), item({ id: "foc-2", noticeSeq: 42, deliveredAt: "2026-12-12T08:30:00.000Z" })]
  const read = [item({ unread: false, ackedAt: "2026-12-12T10:05:00.000Z" }), item({ id: "foc-2", unread: false, ackedAt: "2026-12-12T10:05:00.000Z", noticeSeq: 42, deliveredAt: "2026-12-12T08:30:00.000Z" })]
  respondWith((call) => {
    if (call.path === "/api/v1/focus/ack") return allReply
    if (call.path === "/api/v1/counts") return reply({ focus: { count: 2, known: true }, workers: { count: 0, known: true }, changes: { count: 0, known: true }, memories: { count: 0, known: true }, focusUnread: { count: committed ? 0 : 2, known: true } })
    if (call.path.startsWith("/api/v1/focus?view=panel")) return reply({ items: committed ? read : stale, unreadCount: committed ? 0 : 2 })
    if (call.path === "/api/v1/questions") return reply({ answered: [] })
    return reply({})
  })
  const all = nodes("focus-unread-all")
  fire(all, "click")
  assert.deepEqual(unreadIds(), [], "全部已读 empties the area at once")
  assert.equal(nodes("focus-unread-head").hidden, true)
  assert.equal(await (app.refreshFocus() as Promise<boolean>), true, "a stale poll lands while 全部已读 is in flight")
  assert.deepEqual(unreadIds(), [], "the stale unread rows stay gone")
  releaseAll()
  await settle()
  await settle()
  await settle()
  assert.ok(posts().includes("/api/v1/focus/ack"), "全部已读 posts to the batch route")
  assert.deepEqual(unreadIds(), [], "the area stays empty after the batch reply")
  assert.equal(nodes("focus-unread-head").hidden, true)
  assert.equal(all.disabled, false, "the control is usable again once the call settles")
})

test("a busy button keeps its node identity across a poll", async () => {
  const sync = await moduleOf("focus-sync.js")
  const button = (busy: boolean, disabled: boolean) => ({
    nodeType: 1,
    tagName: "BUTTON",
    className: busy ? "focus-unread-ack is-busy" : "focus-unread-ack",
    title: "",
    hidden: false,
    disabled,
    type: "button",
    value: "",
    dataset: {},
    style: {},
    childNodes: [],
    textContent: "知道了",
    getAttribute: () => null,
  })
  assert.equal(sync.focusNodeSignature(button(true, true)), sync.focusNodeSignature(button(false, false)), "a busy transient disabled flag does not force a rebuild")
  assert.notEqual(sync.focusNodeSignature(button(false, true)), sync.focusNodeSignature(button(false, false)), "a plain disabled state still differs")
})

test("opening an unread detail never marks it read", async () => {
  await paint([item({ state: "done" })])
  detail.closeFocusDetail()
  resetRequests()
  respondWith((call) => {
    if (call.path.startsWith("/api/v1/focus?view=panel")) return reply({ items: [item({ state: "done" })], unreadCount: 1 })
    if (call.path === "/api/v1/questions") return reply({ answered: [] })
    if (call.path === "/api/v1/counts") return reply({ focus: { count: 1, known: true }, workers: { count: 0, known: true }, changes: { count: 0, known: true }, memories: { count: 0, known: true }, focusUnread: { count: 1, known: true } })
    return reply({})
  })
  detail.openFocusDetail("foc-1")
  await settle()
  await settle()

  assert.deepEqual(posts(), [], "reading a detail posts nothing: only 知道了 acknowledges")
  assert.equal(store.state.focus.find((entry: any) => entry.id === "foc-1").unread, true, "the delivery stays unread")
  assert.deepEqual(unreadIds(), ["foc-1"], "the unread area still holds the item")
  detail.closeFocusDetail()
  await settle()
  assert.deepEqual(unreadIds(), ["foc-1"], "coming back from the detail keeps the item unread")
})

test("opening the panel and polling it never acknowledge an unread delivery", async () => {
  const polling = await moduleOf("polling.js")
  await paint([item({ state: "done" }), item({ id: "foc-2", noticeSeq: 42, deliveredAt: "2026-12-12T08:30:00.000Z" })], 2)
  const items = [item({ state: "done" }), item({ id: "foc-2", noticeSeq: 42, deliveredAt: "2026-12-12T08:30:00.000Z" })]
  resetRequests()
  respondWith((call) => {
    if (call.path.startsWith("/api/v1/focus?view=panel")) return reply({ items, unreadCount: 2 })
    if (call.path === "/api/v1/questions") return reply({ answered: [] })
    if (call.path === "/api/v1/counts") return reply({ focus: { count: 2, known: true }, workers: { count: 0, known: true }, changes: { count: 0, known: true }, memories: { count: 0, known: true }, focusUnread: { count: 2, known: true } })
    return reply({})
  })
  assert.equal(await (app.refreshFocus() as Promise<boolean>), true, "the panel read lands")
  nodes("focus-unread").children.length = 0
  polling.refreshPanel(true)
  await settle()
  await settle()
  polling.refreshPanel(true)
  await settle()
  await settle()

  assert.deepEqual(posts(), [], "no poll and no panel read posts an acknowledgement")
  nodes("focus-unread").children.length = 0
  assert.equal(await (app.refreshFocus() as Promise<boolean>), true, "a third read still lands")
  assert.deepEqual(unreadIds(), ["foc-1", "foc-2"], "both deliveries sit in the unread area after two polls")
  assert.equal(String(nodes("focus-unread-title").textContent), "刚交付 · 未读 2")
})

test("the delivered card's own actions never open the detail", () => {
  assert.match(appModule, /if \(target\.closest\("\.focus-unread-ack, \.focus-unread-jump"\)\) return/u, "知道了 and 看对话 bail before the card opens its detail")
})

test("the delivered card opens the detail the way the running card does", async () => {
  await paint([item({ state: "done" })])
  detail.closeFocusDetail()
  resetRequests()
  respondWith((call) => {
    if (call.path.startsWith("/api/v1/focus?view=panel")) return reply({ items: [item({ state: "done" })], unreadCount: 1 })
    if (call.path === "/api/v1/questions") return reply({ answered: [] })
    if (call.path === "/api/v1/counts") return reply({ focus: { count: 1, known: true }, workers: { count: 0, known: true }, changes: { count: 0, known: true }, memories: { count: 0, known: true }, focusUnread: { count: 1, known: true } })
    return reply({})
  })
  const row = unreadRows()[0]
  for (const handler of [...(nodes("focus-unread").handlers.get("click") ?? [])]) {
    handler({ target: row, preventDefault: () => undefined, stopPropagation: () => undefined })
  }
  await settle()
  await settle()

  assert.equal(nodes("focus-detail").hidden, false, "the whole delivered card opens the focus detail")
  assert.equal(nodes("focus-panel").hidden, true, "the list leaves the flow while the detail is up")
  assert.deepEqual(posts(), [], "opening an unread delivery posts nothing and leaves it unread")
})

test("看对话 hands the seq to the timeline and 对话 opens the agent conversation", async () => {
  await paint([item({ state: "done" })])
  const jumped: number[] = []
  unread.wireFocusDelivery({ openTimeline: (seq: number) => jumped.push(seq) })
  const row = unreadRows()[0]
  fire(findIn(row, "focus-unread-jump") as FakeElement, "click")
  assert.deepEqual(jumped, [41], "看对话 names the row's seq")

  const link = findIn(row, "focus-agent-link") as FakeElement
  assert.equal(link?.dataset.focusId, "foc-1", "对话 names its focus")
  let prevented = 0
  let stopped = 0
  for (const handler of documentHandlersOf("click")) {
    handler({ target: link, button: 0, preventDefault: () => (prevented += 1), stopPropagation: () => (stopped += 1) })
  }
  await settle()
  assert.equal(prevented, 1, "the link handler takes the click before the card opens the detail")
  assert.equal(stopped, 1, "the card's own detail handler never sees this click")
  assert.equal(nodes("focus-agent").hidden, false, "the delivered card's 对话 opens the agent conversation")
})

test("the detail names the delivery and offers the conversation", async () => {
  await paint([item({ state: "done", unread: false, ackedAt: "2026-12-12T09:30:00.000Z" })])
  detail.openFocusDetail("foc-1")
  await settle()
  const body = nodes("focus-detail-body")
  const jump = findIn(body, "focus-detail-jump")
  assert.ok(jump, "a delivery with a seq offers 看对话")
  assert.equal(String(jump?.dataset.seq), "41")
  assert.match(flatText(body), /已读 · 2026-12-12T09:00:00\.000Z · 2026-12-12T09:30:00\.000Z/u)
  const summary = body.querySelectorAll(".focus-detail-delivery-summary")[0] as FakeElement
  assert.ok(summary, "the delivery summary is drawn")
  assert.ok(String(summary.innerHTML).includes("三个测试全绿"), "the detail keeps the delivery summary")
})

test("a running focus never wears the unread flag or enters the tally", async () => {
  const running = item({ id: "foc-run", state: "doing", unread: true, deliveredAt: NOW, noticeSeq: 7, noticeSummary: "上一轮交付" })
  const done = item({ id: "foc-done", unread: true })
  await paint([running, done], 1)
  assert.deepEqual(unreadIds(), ["foc-done"])
  const row = (nodes("focus-run").children as FakeElement[]).find((child) => child.dataset && child.dataset.id === "foc-run")
  assert.ok(row, "the running card stays in the running group")
  assert.equal(findIn(row as FakeElement, "focus-unread-flag"), undefined, "a running card carries no unread capsule")
  assert.equal(findIn(row as FakeElement, "focus-state")?.textContent, "在跑")
  assert.equal(String(row?.dataset.unread), "0")
  assert.equal(store.state.focusUnread, 1, "the tally counts only the delivered terminal item")
  assert.equal(String(nodes("focus-unread-title").textContent), "刚交付 · 未读 1")
  const delivered = nodes("focus-unread").children[0] as FakeElement
  assert.equal(findIn(delivered, "focus-unread-flag"), undefined, "the delivered card carries no separate unread flag")
  assert.equal(findIn(delivered, "focus-state")?.textContent, "刚交付 · 未读", "the unread state lives once in the state chip")
})

test("the rail pill counts unread deliveries in an ink capsule, never the wait dot", async () => {
  const pill = nodes("focus-unread-pill")
  counts.renderCounts(store.els, { focus: { count: 3, known: true }, workers: { count: 0, known: true }, changes: { count: 0, known: true }, memories: { count: 0, known: true }, focusUnread: { count: 2, known: true } })
  assert.equal(pill.hidden, false)
  assert.equal(String(pill.textContent), "2", "the capsule carries the number without a 新 suffix")
  assert.equal(pill.dataset.count, "2")

  counts.renderCounts(store.els, { focus: { count: 3, known: true }, workers: { count: 0, known: true }, changes: { count: 0, known: true }, memories: { count: 0, known: true }, focusUnread: { count: 0, known: true } })
  assert.equal(pill.hidden, true, "a measured zero draws no badge")

  counts.renderCounts(store.els, { focus: { count: 3, known: true }, workers: { count: 0, known: true }, changes: { count: 0, known: true }, memories: { count: 0, known: true }, focusUnread: { count: null, known: true } })
  assert.equal(pill.hidden, false, "an unknown unread count still says so")
  assert.equal(String(pill.textContent), "—")

  const railCss = readFileSync(path.join(webDir, "rail.css"), "utf8")
  assert.match(railCss, /\.side-unread \{[^}]*background: var\(--fg\);[^}]*color: var\(--bg\)/u, "the unread capsule is ink on ground, separate from the red wait dot")
  assert.doesNotMatch(railCss, /\.side-unread \{[^}]*--danger/u, "the unread capsule never borrows the wait colour")
  assert.match(railCss, /\.side-unread \{[^}]*border-radius: var\(--radius-sm\)/u, "the number sits in a capsule")
  assert.equal(workCss.includes(".side-unread"), false, "the old muted note rule is gone")
  assert.doesNotMatch(questionCss, /\.focus-unread-flag\b/u, "the separate unread flag rule is gone")
  assert.match(questionCss, /\.focus-item\[data-card="large"\] \.focus-state\.is-gone \{[^}]*opacity: 0/u, "the state chip fades when acknowledged")
})

test("the document title carries 等你处理 plus 未读, and clears the badge at zero", () => {
  const doc = scope.document as Record<string, unknown>
  notify.syncDocumentTitle({ base: "ctrl", waiting: 1, unread: 2 })
  assert.equal(doc.title, "(3) ctrl", "the two counters add up in one place")

  notify.syncDocumentTitle({ base: "ctrl", waiting: 0, unread: 0 })
  assert.equal(doc.title, "ctrl", "a zero badge is no badge")

  notify.syncDocumentTitle({ base: "pi · ctrl", waiting: 0, unread: 1 })
  assert.equal(doc.title, "(1) pi · ctrl", "the agent name stays part of the base title")

  notify.syncDocumentTitle({ base: "pi · ctrl", waiting: 0, unread: 0 })
  assert.equal(doc.title, "pi · ctrl")
})

interface Sent {
  title: string
  options: Record<string, unknown>
  onclick: (() => void) | null
}

function installNotifications(permission: string): Sent[] {
  const sent: Sent[] = []
  class FakeNotification {
    static permission = permission
    static requestPermission = async () => "granted"
    title: string
    options: Record<string, unknown>
    onclick: (() => void) | null = null
    constructor(title: string, options: Record<string, unknown>) {
      this.title = title
      this.options = options
      sent.push(this as unknown as Sent)
    }
    close(): void {}
  }
  scope.Notification = FakeNotification
  scope.window.Notification = FakeNotification
  return sent
}

test("history replayed at boot never rings, and a hidden tab's new delivery does", () => {
  const doc = scope.document as Record<string, unknown>
  const win = scope.window as Record<string, unknown>
  const sent = installNotifications("granted")
  let focused = 0
  let opened = ""
  win.focus = () => {
    focused += 1
  }
  notify.wireUnreadNotify({ openFocus: (id: string) => (opened = id) })
  doc.hidden = true
  store.state.loaded = false

  const boot = { seq: 70, focusId: "foc-1", kind: "done", title: "未读置顶区", summary: "三个测试全绿" }
  assert.equal(notify.noteFocusNotice(boot), false, "the first read of the transcript is history, not news")
  assert.equal(sent.length, 0, "a reload must not ring for rows the reader already had")

  store.state.loaded = true
  doc.hidden = false
  assert.equal(notify.noteFocusNotice({ ...boot, seq: 71 }), false, "a visible tab has the row on screen, so it does not ring")
  assert.equal(sent.length, 0)

  doc.hidden = true
  assert.equal(notify.noteFocusNotice({ ...boot, seq: 72 }), true, "a hidden tab is told about the new delivery")
  assert.equal(sent.length, 1)
  assert.equal(sent[0]?.title, "未读置顶区")
  assert.equal(sent[0]?.options.body, "三个测试全绿")
  assert.equal(sent[0]?.options.tag, "foc-1", "the focus id is the tag, so a second delivery replaces the first")
  assert.equal(notify.noteFocusNotice({ ...boot, seq: 72 }), false, "one seq rings once")

  const posted = posts().length
  sent[0]?.onclick?.()
  assert.equal(focused, 1, "the click focuses the window")
  assert.equal(opened, "foc-1", "and opens the item, which stays unread until 知道了")
  assert.equal(posts().length, posted, "the notification click acknowledges nothing")

  doc.hidden = false
  installNotifications("default")
  assert.equal(notify.requestNotificationPermission() instanceof Promise, true, "permission is only ever asked for from a control the reader pressed")
})

test("a focus_notice row keeps its seq, so 看对话 can land on it and highlight it", async () => {
  resetTimers()
  store.state.rows.length = 0
  store.state.seen.clear()
  const el = nodes("rows")
  el.children.length = 0
  timeline.appendEvents([{ id: "evt-42", seq: 42, ts: NOW, type: "focus_notice", data: { focusId: "foc-1", kind: "done", title: "未读置顶区", summary: "三个测试全绿" } }])
  const row = (store.state.rows as Array<Record<string, any>>).find((entry) => entry.seq === 42)
  assert.ok(row, "the row is in the timeline")
  assert.equal(String(row?.el.dataset.seq), "42", "every row names its seq")

  const landed = await (timeline.jumpToTimelineSeq(42) as Promise<boolean>)
  assert.equal(landed, true, "a rendered seq is found without a fetch")
  assert.equal(row?.el.classList.contains("is-located"), true, "the row is marked for a moment")
  tick(timeline.LOCATE_HIGHLIGHT_MS)
  assert.equal(row?.el.classList.contains("is-located"), false, "the mark clears itself")
})

test("a seq older than the window is fetched before the jump, and a seq nobody has is one toast", async () => {
  store.state.rows.length = 0
  store.state.seen.clear()
  store.state.oldest = 500
  const fetched: string[] = []
  respondWith((call) => {
    if (call.path.startsWith("/api/v1/agent/events?before=")) {
      fetched.push(call.path)
      return reply({ events: [{ id: "evt-9", seq: 9, ts: NOW, type: "assistant_message", data: { text: "更早的一句" } }], total: 20 })
    }
    return reply({})
  })
  const landed = await (timeline.jumpToTimelineSeq(9) as Promise<boolean>)
  assert.equal(landed, true, "the older window is fetched and the row lands")
  assert.deepEqual(fetched, ["/api/v1/agent/events?before=10&tail=100&view=conversation"])

  resetRequests()
  store.state.rows.length = 0
  store.state.seen.clear()
  respondWith(() => reply({ events: [], total: 20 }))
  const missing = await (timeline.jumpToTimelineSeq(9) as Promise<boolean>)
  assert.equal(missing, false, "an absent seq is not a silent no-op")
  assert.deepEqual(
    requests.map((call) => call.path),
    ["/api/v1/agent/events?before=10&tail=100&view=conversation"],
  )
})

test("the delivered cards keep the big card track the running group uses", () => {
  assert.match(questionCss, /\.focus-wait,\n\.focus-run,\n\.focus-review,\n\.focus-unread,\n\.focus-answered-list,\n\.focus-list \{[^}]*gap: var\(--space-3\)/u, "the delivered cards sit 12px apart like the running ones")
  assert.match(workCss, /\.focus-unread \{[^}]*gap: var\(--space-2\)/u, "the base unread list keeps its base track before the override")
  assert.doesNotMatch(questionCss, /\.focus-unread-flag\b/u, "the separate unread flag rule is gone")
  assert.match(questionCss, /\.focus-item\[data-card="large"\] \.focus-state \{[^}]*transition: opacity var\(--motion-fast\) var\(--ease-out\), transform var\(--motion-fast\) var\(--ease-out\)/u, "the state chip fades on a motion token")
  assert.match(questionCss, /\.focus-item\[data-card="large"\] \.focus-state\.is-gone \{[^}]*opacity: 0/u, "the state chip fades as it leaves")
  assert.match(questionCss, /\.focus-item\[data-card="large"\] \.focus-state\.is-gone \{[^}]*transform: scale\(0\.6\)/u, "the state chip shrinks as it leaves")
  assert.match(questionCss, /\.focus-band \{[^}]*gap: 0 var\(--space-3\)/u, "the band keeps its rhythm")
  assert.match(questionCss, /\.focus-unread-ack,\n\.focus-unread-jump \{[^}]*color: color-mix\(in srgb, var\(--accent\) 85%, var\(--fg\)\)/u, "both actions ride the band like 详情")
  assert.match(questionCss, /\.focus-unread-ack,\n\.focus-unread-jump \{[^}]*font-family: var\(--font-mono\)/u, "the band speaks in one mono voice")
  assert.match(
    questionCss,
    /@media \(max-width: 900px\) \{\n  \.focus-detail-open,\n  \.focus-unread-ack,\n  \.focus-unread-jump \{[^}]*min-height: 44px/u,
    "the phone grows every band action to one thumb target",
  )
  assert.match(workCss, /\.row\.is-located \{[^}]*transition: background var\(--motion-slow\)/u, "the locator moves on a motion token")
})
