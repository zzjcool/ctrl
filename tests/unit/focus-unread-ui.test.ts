import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { element, flatText, loadApp, reply, requests, resetRequests, resetTimers, respondWith, tick, type FakeElement } from "./app-module.ts"

const app = await loadApp()

const moduleOf = (name: string): Promise<Record<string, any>> =>
  import(new URL(`../../src/web/public/${name}`, import.meta.url).href) as Promise<Record<string, any>>

const store = await moduleOf("store.js")
const focus = await moduleOf("focus.js")
const unread = await moduleOf("focus-unread.js")
const notify = await moduleOf("unread-notify.js")
const detail = await moduleOf("focus-detail.js")
const timeline = await moduleOf("timeline.js")
const counts = await moduleOf("counts.js")

const webDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../src/web/public")

const workCss = readFileSync(path.join(webDir, "work.css"), "utf8")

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

async function paint(items: Array<Record<string, unknown>>, unreadCount = 0): Promise<boolean> {
  for (const id of ["focus-unread", "focus-list", "focus-wait"]) nodes(id).children.length = 0
  resetRequests()
  respondWith((call) => {
    if (call.path.startsWith("/api/v1/focus?view=panel")) return reply({ items, unreadCount })
    if (call.path === "/api/v1/questions") return reply({ answered: [] })
    if (call.path === "/api/v1/counts") return reply({ focus: { count: items.length, known: true }, workers: { count: 0, known: true }, changes: { count: 0, known: true }, memories: { count: 0, known: true }, focusUnread: { count: unreadCount, known: true } })
    return reply({})
  })
  return (await (app.refreshFocus() as Promise<boolean>))
}

function fire(node: FakeElement, type: string): void {
  for (const handler of [...(node.handlers.get(type) ?? [])]) handler({ target: node, preventDefault: () => undefined, stopPropagation: () => undefined })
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
    item({ id: "foc-new", state: "open", noticeSeq: null, deliveredAt: "2026-12-12T10:00:00.000Z", noticeSummary: "后交的那条" }),
  ])
  assert.equal(ok, true, "the panel read succeeded")
  assert.deepEqual(unreadIds(), ["foc-new", "foc-old"], "the newest delivery sits on top and only unread items are pinned")
  assert.equal(nodes("focus-unread-head").hidden, false, "the area names itself while it holds a row")
  assert.equal(String(nodes("focus-unread-title").textContent), "刚交付 · 未读 2")
  assert.deepEqual(listedIds(), ["foc-live"], "an item the area already shows is not drawn again below it")

  const first = unreadRows()[0]
  assert.equal(String(first.dataset.state), "open")
  assert.equal(flatText(first), "待做 未读置顶区 后交的那条 知道了", "one ink word, the title, one line of summary and 知道了")
  assert.equal(findIn(first, "focus-unread-jump"), undefined, "a delivery with no seq offers no 看对话")
  const second = unreadRows()[1]
  assert.equal(flatText(second), "已交付 未读置顶区 先交的那条 知道了 看对话")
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
  respondWith((call) => {
    if (call.path === "/api/v1/focus/foc-2/ack") return reply({ item: { id: "foc-2", ackedAt: "2026-12-12T10:05:00.000Z" }, unreadCount: 1 })
    if (call.path === "/api/v1/counts") return reply({ focus: { count: 2, known: true }, workers: { count: 0, known: true }, changes: { count: 0, known: true }, memories: { count: 0, known: true }, focusUnread: { count: 1, known: true } })
    return reply({})
  })
  const target = unreadRows().find((row) => row.dataset.id === "foc-2")
  assert.ok(target, "the older delivery is on the second row")
  const ack = findIn(target as FakeElement, "focus-unread-ack")
  assert.ok(ack, "the row carries 知道了")
  nodes("focus-unread").children.length = 0
  fire(ack as FakeElement, "click")
  await settle()
  await settle()

  assert.deepEqual(posts(), ["/api/v1/focus/foc-2/ack"], "one acknowledgement for one row")
  assert.deepEqual(unreadIds(), ["foc-1"], "the acknowledged row leaves the area")
  assert.equal(String(store.state.focus.find((entry: any) => entry.id === "foc-2").ackedAt), "2026-12-12T10:05:00.000Z")
  assert.equal(nodes("focus-unread-title").textContent, "刚交付 · 未读 1")
  assert.ok(requests.some((call) => call.path === "/api/v1/counts"), "the rail counters are re-read after the call")
})

test("全部已读 acknowledges the whole area in one call and clears it", async () => {
  await paint([item(), item({ id: "foc-2", noticeSeq: 42, deliveredAt: "2026-12-12T08:30:00.000Z" })], 2)
  resetRequests()
  respondWith((call) => {
    if (call.path === "/api/v1/focus/ack") return reply({ acked: 2, unreadCount: 0 })
    if (call.path === "/api/v1/counts") return reply({ focus: { count: 2, known: true }, workers: { count: 0, known: true }, changes: { count: 0, known: true }, memories: { count: 0, known: true }, focusUnread: { count: 0, known: true } })
    if (call.path.startsWith("/api/v1/focus?view=panel")) return reply({ items: [item({ unread: false }), item({ id: "foc-2", unread: false })], unreadCount: 0 })
    if (call.path === "/api/v1/questions") return reply({ answered: [] })
    return reply({})
  })
  const all = nodes("focus-unread-all")
  nodes("focus-unread").children.length = 0
  fire(all, "click")
  await settle()
  await settle()
  await settle()

  assert.ok(posts().includes("/api/v1/focus/ack"), "全部已读 posts to the batch route")
  assert.deepEqual(unreadIds(), [], "the area empties")
  assert.equal(nodes("focus-unread-head").hidden, true)
  assert.equal(all.disabled, false, "the control is usable again once the call settles")
})

test("opening an unread detail acknowledges it in the same act", async () => {
  await paint([item({ state: "open" })])
  detail.closeFocusDetail()
  resetRequests()
  respondWith((call) => {
    if (call.path === "/api/v1/focus/foc-1/ack") return reply({ item: { id: "foc-1", ackedAt: "2026-12-12T10:10:00.000Z" }, unreadCount: 0 })
    if (call.path === "/api/v1/counts") return reply({ focus: { count: 1, known: true }, workers: { count: 0, known: true }, changes: { count: 0, known: true }, memories: { count: 0, known: true }, focusUnread: { count: 0, known: true } })
    return reply({})
  })
  nodes("focus-unread").children.length = 0
  detail.openFocusDetail("foc-1")
  await settle()
  await settle()

  assert.deepEqual(posts(), ["/api/v1/focus/foc-1/ack"], "the read is the acknowledgement")
  assert.deepEqual(unreadIds(), [], "the item is no longer unread")

  resetRequests()
  detail.openFocusDetail("foc-1")
  await settle()
  assert.deepEqual(posts(), [], "a detail already read posts nothing the second time")
})

test("the unread row's title opens the detail and 看对话 hands the seq to the timeline", async () => {
  await paint([item({ state: "open" })])
  const opened: string[] = []
  const jumped: number[] = []
  unread.wireFocusDelivery({ openFocus: (id: string) => opened.push(id), openTimeline: (seq: number) => jumped.push(seq) })

  const row = unreadRows()[0]
  fire(findIn(row, "focus-unread-open") as FakeElement, "click")
  fire(findIn(row, "focus-unread-jump") as FakeElement, "click")

  assert.deepEqual(opened, ["foc-1"], "the title is the way into the detail")
  assert.deepEqual(jumped, [41], "看对话 names the row's seq")
})

test("the detail names the delivery and offers the conversation", async () => {
  await paint([item({ state: "open", unread: false, ackedAt: "2026-12-12T09:30:00.000Z" })])
  detail.openFocusDetail("foc-1")
  await settle()
  const body = nodes("focus-detail-body")
  const jump = findIn(body, "focus-detail-jump")
  assert.ok(jump, "a delivery with a seq offers 看对话")
  assert.equal(String(jump?.dataset.seq), "41")
  assert.match(flatText(body), /已读 · 2026-12-12T09:00:00\.000Z · 2026-12-12T09:30:00\.000Z/u)
  assert.match(flatText(body), /三个测试全绿/u, "the detail keeps the delivery summary")
})

test("the rail pill counts unread deliveries in ink and never borrows the failure dot", async () => {
  const pill = nodes("focus-unread-pill")
  counts.renderCounts(store.els, { focus: { count: 3, known: true }, workers: { count: 0, known: true }, changes: { count: 0, known: true }, memories: { count: 0, known: true }, focusUnread: { count: 2, known: true } })
  assert.equal(pill.hidden, false)
  assert.equal(String(pill.textContent), "2 新")

  counts.renderCounts(store.els, { focus: { count: 3, known: true }, workers: { count: 0, known: true }, changes: { count: 0, known: true }, memories: { count: 0, known: true }, focusUnread: { count: 0, known: true } })
  assert.equal(pill.hidden, true, "a measured zero draws no note")

  counts.renderCounts(store.els, { focus: { count: 3, known: true }, workers: { count: 0, known: true }, changes: { count: 0, known: true }, memories: { count: 0, known: true } })
  assert.equal(pill.hidden, true, "an unread count the server did not send draws no note")

  assert.equal(/\.side-unread \{[^}]*--fail/u.test(workCss), false, "the note is ink, never the failure colour")
  assert.match(workCss, /\.side-unread \{[^}]*var\(--fg-muted\)/u)
  assert.match(workCss, /\.focus-unread-dot \{[^}]*var\(--fg-dim\)/u, "the pinned dot is ink weight only")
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

  sent[0]?.onclick?.()
  assert.equal(focused, 1, "the click focuses the window")
  assert.equal(opened, "foc-1", "and opens the item, which acknowledges it")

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

test("the unread area keeps the flat track the pinned areas above it use", () => {
  assert.equal(/\.focus-unread \{[^}]*var\(--radius-md\)/u.test(workCss), false, "no card inside the panel")
  assert.match(workCss, /\.focus-unread-row \{[^}]*padding: var\(--space-2\)/u, "a row is padding on the 4px grid, not a box")
  assert.match(workCss, /\.focus-unread-ack,\n\.focus-unread-jump \{[^}]*height: 24px/u, "both inline actions are 24px boxes")
  assert.match(workCss, /\.focus-unread-ack::after,\n\.focus-unread-jump::after \{[^}]*inset: -8px/u, "the hit area grows on a pseudo element")
  assert.match(workCss, /\.row\.is-located \{[^}]*transition: background var\(--motion-slow\)/u, "the locator moves on a motion token")
})
