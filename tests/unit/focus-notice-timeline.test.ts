import assert from "node:assert/strict"
import { test } from "node:test"
import { element, loadApp, reply, requests, resetRequests, resetTimers, respondWith, tick, type FakeElement } from "./app-module.ts"

await loadApp()

const moduleOf = (name: string): Promise<Record<string, any>> =>
  import(new URL(`../../src/web/public/${name}`, import.meta.url).href) as Promise<Record<string, any>>

const timeline = await moduleOf("timeline.js")
const store = await moduleOf("store.js")
const timelineWindow = await moduleOf("timeline-window.js")

const NOW = "2026-12-12T09:00:00.000Z"

function noticeEvent(seq: number, focusId: string, kind: string, title: string, summary = "", ts = NOW): Record<string, unknown> {
  return { id: `evt-${seq}`, seq, ts, type: "focus_notice", data: { focusId, kind, title, summary } }
}

function messageEvent(seq: number, text: string, ts = NOW): Record<string, unknown> {
  return { id: `evt-${seq}`, seq, ts, type: "assistant_message", data: { text } }
}

function rowsNode(): FakeElement {
  const found = element("rows")
  assert.ok(found, "index.html lost #rows")
  return found
}

function rowNodes(): FakeElement[] {
  return (rowsNode().children as FakeElement[]).filter((child) => child && typeof child === "object")
}

function noticeRows(): FakeElement[] {
  return rowNodes().filter((child) => child.dataset && child.dataset.type === "focus_notice")
}

function reset(): void {
  resetTimers()
  store.state.rows.length = 0
  store.state.seen.clear()
  store.state.tools.clear()
  store.state.oldest = null
  store.state.since = 0
  store.state.eventCount = 0
  store.state.exhausted = false
  store.state.loaded = true
  store.state.stickToBottom = true
  store.state.lastTimelineScrollTop = 0
  store.state.pendingNewCount = 0
  store.state.partialEl = null
  store.state.thinkingEl = null
  store.state.optimisticRows.length = 0
  rowsNode().children.length = 0
}

test("appendEvents keeps every focus notice as its own unified large card", () => {
  reset()
  timeline.appendEvents([noticeEvent(7333, "foc-85", "failed", "第一次失败", "exit 1")])
  assert.equal(noticeRows().length, 1)
  assert.equal(noticeRows()[0].dataset.seq, "7333")
  assert.equal(noticeRows()[0].dataset.seqs, "7333")

  timeline.appendEvents([messageEvent(7334, "中间一句"), noticeEvent(7342, "foc-85", "done", "后来交付", "三个测试全绿")])

  const notices = noticeRows()
  assert.equal(notices.length, 2, "the second notice gets its own card")
  assert.equal(notices[0].dataset.seq, "7333")
  assert.equal(notices[1].dataset.seq, "7342")
  assert.equal(notices[0].dataset.seqs, "7333")
  assert.equal(notices[1].dataset.seqs, "7342")
  for (const node of notices) {
    const card = node.querySelector(".notice-card")
    assert.ok(card)
    assert.equal(card.dataset.card, "large")
    assert.equal(card.dataset.noticeCount, "1")
    assert.equal(node.querySelector(".notice-group"), null)
    assert.equal(node.querySelector(".notice-kinds"), null)
    assert.equal(node.querySelector(".notice-entry"), null)
  }
  assert.equal(notices[0].querySelector(".notice-title")?.textContent, "第一次失败")
  assert.equal(notices[1].querySelector(".notice-title")?.textContent, "后来交付")
  const rows = store.state.rows
  assert.equal(rows.length, 3, "one notice, one assistant row and the second notice")
  assert.deepEqual(rows.map((row: any) => row.el.dataset.type), ["focus_notice", "assistant_message", "focus_notice"])
  assert.equal(rows[0].seq, 7333)
  assert.deepEqual(rows[0].seqs, [7333])
  assert.equal(rows[2].seq, 7342)
  assert.deepEqual(rows[2].seqs, [7342])
  assert.equal(rows[0].el, notices[0], "state.rows and the DOM carry the same cards")
  assert.equal(rows[2].el, notices[1])
  assert.equal(rowNodes()[rowNodes().length - 1], notices[1], "the new card sits at the bottom")
  assert.equal(notices[1].parentElement, rowsNode())
})

test("a historical focus notice never replays the entrance animation", () => {
  reset()
  const record = timeline.recordOf(noticeEvent(7333, "foc-85", "done", "历史交付", "已经做完"), { history: true, historical: true })
  assert.ok(record && record.el, "the history notice still builds a row")
  assert.equal(record.el.style.animation, "none", "history rows freeze their entrance animation")
  assert.equal(record.el.classList.contains("is-history"), true, "the row also carries the shared history class")
})

test("appendEvents keeps different focuses apart and leaves an A-B-A run as three cards", () => {
  reset()
  timeline.appendEvents([noticeEvent(1, "foc-a", "failed", "a1")])
  timeline.appendEvents([noticeEvent(2, "foc-b", "done", "b1")])
  timeline.appendEvents([noticeEvent(3, "foc-a", "done", "a2")])

  const notices = noticeRows()
  assert.equal(notices.length, 3)
  assert.deepEqual(notices.map((node) => node.dataset.seqs), ["1", "2", "3"])
  assert.deepEqual(notices.map((node) => node.querySelector(".notice-focus")?.textContent), ["foc-a", "foc-b", "foc-a"])
  assert.deepEqual(store.state.rows.map((row: any) => row.seq), [1, 2, 3])
})

test("a repeated seq replay draws no duplicate row or entry", () => {
  reset()
  const event = noticeEvent(10, "foc-r", "done", "一次")
  timeline.appendEvents([event])
  timeline.appendEvents([event])
  assert.equal(noticeRows().length, 1)
  assert.equal(store.state.rows.length, 1)
  assert.equal(noticeRows()[0].querySelectorAll(".notice-title").length, 1)
  assert.equal(noticeRows()[0].querySelectorAll(".notice-entry").length, 0)
  assert.equal(noticeRows()[0].dataset.seqs, "10")
})

test("a later notice on a new day keeps both cards and one day marker per day", () => {
  reset()
  const day1 = "2026-12-11T09:00:00.000Z"
  const day2 = "2026-12-12T09:00:00.000Z"
  timeline.appendEvents([noticeEvent(1, "foc-day", "failed", "第一天", "", day1)])
  timeline.appendEvents([messageEvent(2, "第二天的话", day2)])
  timeline.appendEvents([noticeEvent(3, "foc-day", "done", "第二天完成", "", day2)])

  const nodes = rowNodes()
  const seps = nodes.filter((node) => node.classList.contains("sep"))
  assert.equal(seps.length, 2, "one separator opens each day")
  assert.equal(noticeRows().length, 2)
  assert.deepEqual(noticeRows().map((node) => node.dataset.seqs), ["1", "3"])
  assert.equal(noticeRows()[0], nodes[1], "the first card stays under its own day marker")
  assert.equal(noticeRows()[1], nodes[nodes.length - 1])
})

test("a later notice lands at the bottom while the reader is detached and bumps the pending count", () => {
  reset()
  timeline.appendEvents([noticeEvent(1, "foc-a", "failed", "a")])
  timeline.appendEvents([noticeEvent(2, "foc-a", "done", "a2")])
  assert.equal(noticeRows().length, 2)
  store.state.stickToBottom = false
  timeline.appendEvents([messageEvent(3, "后来一句")])
  assert.equal(store.state.pendingNewCount, 1)
  assert.equal(noticeRows().length, 2)
  assert.equal(rowNodes()[rowNodes().length - 1].dataset.type, "assistant_message")
})

test("timelineRowOf and jumpToTimelineSeq resolve every notice seq to its own card", async () => {
  reset()
  timeline.appendEvents([noticeEvent(7333, "foc-85", "failed", "第一次")])
  timeline.appendEvents([messageEvent(7334, "中间一句"), noticeEvent(7342, "foc-85", "done", "后来")])

  const firstNode = noticeRows()[0]
  const secondNode = noticeRows()[1]
  const assistantNode = rowNodes().find((node) => node.dataset.type === "assistant_message")
  assert.equal(timeline.timelineRowOf(7333), firstNode, "the old seq finds its own card")
  assert.equal(timeline.timelineRowOf(7342), secondNode, "the new seq finds its own card")
  assert.equal(timeline.timelineRowOf(7334), assistantNode)
  assert.equal(timeline.timelineRowOf(9999), null)

  const landedOld = await timeline.jumpToTimelineSeq(7333)
  assert.equal(landedOld, true)
  assert.equal(firstNode.classList.contains("is-located"), true)
  assert.equal(secondNode.classList.contains("is-located"), false)
  tick(timeline.LOCATE_HIGHLIGHT_MS)
  assert.equal(firstNode.classList.contains("is-located"), false)

  const landedNew = await timeline.jumpToTimelineSeq(7342)
  assert.equal(landedNew, true)
  assert.equal(secondNode.classList.contains("is-located"), true)
  tick(timeline.LOCATE_HIGHLIGHT_MS)
})

test("pruneTimeline deletes each notice's own seq from seen", () => {
  reset()
  timeline.appendEvents([noticeEvent(10, "foc-p", "failed", "p1")])
  timeline.appendEvents([noticeEvent(11, "foc-p", "done", "p2")])
  timeline.appendEvents([noticeEvent(12, "foc-q", "done", "q1")])
  timeline.appendEvents([messageEvent(13, "后面一句")])
  for (const seq of [10, 11, 12, 13]) assert.equal(store.state.seen.has(seq), true)

  const outcome = timelineWindow.pruneTimeline(store.state, 2)
  assert.equal(outcome.removed.length, 2)
  assert.equal(outcome.droppedSeen, 2, "both dropped notice seqs leave seen")
  assert.equal(store.state.seen.has(10), false)
  assert.equal(store.state.seen.has(11), false)
  assert.equal(store.state.seen.has(12), true)
  assert.equal(store.state.seen.has(13), true)
  assert.equal(store.state.rows.length, 2)
})

test("prependEvents inserts an older notice as its own card without folding it into the newer one", () => {
  reset()
  timeline.appendEvents([noticeEvent(20, "foc-same", "done", "新卡")])
  const newNode = noticeRows()[0]
  timeline.prependEvents([noticeEvent(10, "foc-same", "failed", "更早的失败")])

  assert.equal(noticeRows().length, 2, "the older notice gets its own card")
  assert.equal(store.state.rows.length, 2)
  assert.deepEqual(store.state.rows.map((row: any) => row.seq), [10, 20])
  assert.deepEqual(store.state.rows.map((row: any) => row.seqs), [[10], [20]])
  const older = noticeRows()[0]
  assert.equal(older.dataset.seq, "10")
  assert.equal(older.querySelector(".notice-title")?.textContent, "更早的失败")
  assert.equal(newNode.dataset.seq, "20")
  assert.equal(noticeRows()[1], newNode, "the newer card stays in place")
  assert.equal(rowNodes()[0].classList.contains("sep"), true, "one day separator opens the earlier card")
  assert.equal(rowNodes()[1], older)
})

test("prependEvents keeps every existing row and day separator node intact", () => {
  reset()
  const day1 = "2026-12-11T09:00:00.000Z"
  const day2 = "2026-12-12T09:00:00.000Z"
  timeline.appendEvents([messageEvent(20, "新一", day2), messageEvent(21, "新二", day2)])
  const existing = rowNodes()
  const sepNode = existing[0]
  assert.equal(sepNode.classList.contains("sep"), true)
  timeline.prependEvents([messageEvent(10, "旧一", day1), messageEvent(11, "旧二", day1)])
  const nodes = rowNodes()
  assert.equal(existing.every((node) => nodes.includes(node)), true, "every existing node keeps its identity")
  assert.equal(nodes[0].classList.contains("sep"), true)
  assert.equal(nodes[0].dataset.sep, "2026-12-11")
  assert.equal(nodes[1].dataset.seq, "10")
  assert.equal(nodes[2].dataset.seq, "11")
  assert.equal(nodes[3], sepNode, "the existing day marker still opens the newer rows")
  assert.equal(nodes[4], existing[1])
  assert.equal(nodes[5], existing[2])
})

test("prependEvents reuses the leading same-day separator without moving any existing node", () => {
  reset()
  const day = "2026-12-12T09:00:00.000Z"
  timeline.appendEvents([messageEvent(20, "新一", day), messageEvent(21, "新二", day)])
  const existing = rowNodes()
  const sepNode = existing[0]
  timeline.prependEvents([messageEvent(10, "旧一", day), messageEvent(11, "旧二", day)])
  const nodes = rowNodes()
  assert.equal(nodes[0], sepNode, "the single leading separator stays in place")
  assert.equal(nodes.filter((node) => node.classList.contains("sep")).length, 1)
  assert.deepEqual(nodes.slice(1).map((node) => node.dataset.seq), ["10", "11", "20", "21"])
  assert.equal(existing.every((node) => nodes.includes(node)), true)
})

test("prependEvents keeps same-focus notices inside the older batch as separate cards", () => {
  reset()
  timeline.appendEvents([messageEvent(30, "边界后的助手"), noticeEvent(31, "foc-pre", "done", "后来完成")])
  const existingCard = noticeRows()[0]

  timeline.prependEvents([
    noticeEvent(10, "foc-pre", "failed", "先失败"),
    messageEvent(11, "更早的助手"),
    noticeEvent(12, "foc-pre", "failed", "又失败"),
  ])

  assert.equal(noticeRows().length, 3)
  assert.equal(store.state.rows.length, 5)
  assert.deepEqual(store.state.rows.map((row: any) => row.seq), [10, 11, 12, 30, 31])
  assert.equal(existingCard.dataset.seq, "31")
  assert.equal(noticeRows()[2], existingCard, "the existing card stays untouched")
  assert.deepEqual(noticeRows().map((node) => node.dataset.seqs), ["10", "12", "31"])
  for (const node of noticeRows()) {
    assert.equal(node.querySelector(".notice-card")?.dataset.noticeCount, "1")
    assert.equal(node.querySelector(".notice-entry"), null)
    assert.equal(node.querySelector(".notice-kinds"), null)
  }
  assert.equal(rowNodes()[rowNodes().length - 1].dataset.seq, "31")
})

test("jumpToTimelineSeq fetches an older notice and lands on its own card", async () => {
  reset()
  timeline.appendEvents([messageEvent(20, "现有消息"), noticeEvent(21, "foc-fold", "done", "已交付")])
  const existingCard = noticeRows()[0]
  resetRequests()
  respondWith((call: any) => {
    if (String(call.path).startsWith("/api/v1/agent/events?before=11")) {
      return reply({ events: [noticeEvent(10, "foc-fold", "failed", "早先失败")], total: 30 })
    }
    return reply({})
  })
  const landed = await timeline.jumpToTimelineSeq(10)
  assert.equal(landed, true)
  assert.equal(store.state.rows.length, 3)
  const older = store.state.rows[0]
  assert.deepEqual(older.seqs, [10])
  assert.equal(older.el.dataset.seq, "10")
  assert.equal(older.el.classList.contains("is-located"), true)
  assert.equal(existingCard.dataset.seq, "21")
  assert.equal(noticeRows()[1], existingCard, "the fetched notice does not rewrite the existing card")
  assert.deepEqual(requests.map((call: any) => call.path), ["/api/v1/agent/events?before=11&tail=100&view=conversation"])
  tick(timeline.LOCATE_HIGHLIGHT_MS)
  respondWith(null)
})
