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

test("appendEvents merges two notices for one focus across an assistant row and lands the card at the bottom", () => {
  reset()
  timeline.appendEvents([noticeEvent(7333, "foc-85", "failed", "第一次失败", "exit 1")])
  assert.equal(noticeRows().length, 1)
  assert.equal(noticeRows()[0].dataset.seq, "7333")
  assert.equal(noticeRows()[0].dataset.seqs, "7333")

  timeline.appendEvents([messageEvent(7334, "中间一句"), noticeEvent(7342, "foc-85", "done", "后来交付", "三个测试全绿")])

  const notices = noticeRows()
  assert.equal(notices.length, 1, "the second notice folds into the earlier card")
  assert.equal(notices[0].dataset.seq, "7342")
  assert.equal(notices[0].dataset.seqs, "7333 7342")
  const card = notices[0].querySelector(".notice-card")
  assert.ok(card)
  assert.equal(card.dataset.noticeCount, "2")
  assert.equal(card.querySelector(".notice-kinds")?.textContent, "2 条通知：failed → done")
  assert.equal(card.querySelector(".focus-head")?.querySelector(".notice-title")?.textContent, "后来交付")
  assert.equal(card.querySelector(".focus-band")?.querySelector(".notice-entry-seq")?.textContent, "seq 7342")
  assert.equal(notices[0].querySelectorAll(".notice-entry").length, 1, "the earlier notice stays in the compact list")
  const rows = store.state.rows
  assert.equal(rows.length, 2, "one assistant row and one merged notice row")
  assert.deepEqual(rows.map((row: any) => row.el.dataset.type), ["assistant_message", "focus_notice"])
  assert.equal(rows[1].seq, 7342)
  assert.deepEqual(rows[1].seqs, [7333, 7342])
  assert.equal(rows[1].el, notices[0], "state.rows and the DOM carry the same merged card")
  assert.equal(rowNodes()[rowNodes().length - 1], notices[0], "the merged card sits at the bottom")
  assert.equal(notices[0].parentElement, rowsNode())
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

test("merging a notice from an earlier day removes its orphan separator and keeps one day marker", () => {
  reset()
  const day1 = "2026-12-11T09:00:00.000Z"
  const day2 = "2026-12-12T09:00:00.000Z"
  timeline.appendEvents([noticeEvent(1, "foc-day", "failed", "第一天", "", day1)])
  timeline.appendEvents([messageEvent(2, "第二天的话", day2)])
  timeline.appendEvents([noticeEvent(3, "foc-day", "done", "第二天完成", "", day2)])

  const nodes = rowNodes()
  const seps = nodes.filter((node) => node.classList.contains("sep"))
  assert.equal(seps.length, 1, "the old day separator is cleaned and no duplicate separator is added")
  assert.equal(nodes[0], seps[0])
  assert.equal(seps[0].dataset.sep, store.state.rows[0].day)
  assert.equal(noticeRows().length, 1)
  assert.equal(noticeRows()[0].dataset.seqs, "1 3")
  assert.equal(noticeRows()[0], nodes[nodes.length - 1])
})

test("a later notice lands at the bottom while the reader is detached and bumps the pending count", () => {
  reset()
  timeline.appendEvents([noticeEvent(1, "foc-a", "failed", "a")])
  timeline.appendEvents([noticeEvent(2, "foc-a", "done", "a2")])
  store.state.stickToBottom = false
  timeline.appendEvents([noticeEvent(3, "foc-b", "done", "b")])
  assert.equal(store.state.pendingNewCount, 1)
  assert.equal(noticeRows().length, 2)
  assert.equal(noticeRows()[1].dataset.seq, "3")
  assert.equal(store.state.rows[store.state.rows.length - 1].seq, 3)
  assert.equal(rowNodes()[rowNodes().length - 1], noticeRows()[1])
})

test("timelineRowOf and jumpToTimelineSeq resolve every grouped seq to the merged card", async () => {
  reset()
  timeline.appendEvents([noticeEvent(7333, "foc-85", "failed", "第一次")])
  timeline.appendEvents([messageEvent(7334, "中间一句"), noticeEvent(7342, "foc-85", "done", "后来")])

  const cardNode = noticeRows()[0]
  const assistantNode = rowNodes().find((node) => node.dataset.type === "assistant_message")
  assert.equal(timeline.timelineRowOf(7333), cardNode, "the old seq finds the merged card")
  assert.equal(timeline.timelineRowOf(7342), cardNode, "the latest seq finds the merged card")
  assert.equal(timeline.timelineRowOf(7334), assistantNode)
  assert.equal(timeline.timelineRowOf(9999), null)

  const landedOld = await timeline.jumpToTimelineSeq(7333)
  assert.equal(landedOld, true)
  assert.equal(cardNode.classList.contains("is-located"), true)
  tick(timeline.LOCATE_HIGHLIGHT_MS)
  assert.equal(cardNode.classList.contains("is-located"), false)

  const landedNew = await timeline.jumpToTimelineSeq(7342)
  assert.equal(landedNew, true)
  assert.equal(cardNode.classList.contains("is-located"), true)
  tick(timeline.LOCATE_HIGHLIGHT_MS)
})

test("pruneTimeline deletes every grouped seq from seen", () => {
  reset()
  timeline.appendEvents([noticeEvent(10, "foc-p", "failed", "p1")])
  timeline.appendEvents([noticeEvent(11, "foc-p", "done", "p2")])
  timeline.appendEvents([noticeEvent(12, "foc-q", "done", "q1")])
  timeline.appendEvents([messageEvent(13, "后面一句")])
  assert.deepEqual(store.state.rows[0].seqs, [10, 11])
  for (const seq of [10, 11, 12, 13]) assert.equal(store.state.seen.has(seq), true)

  const outcome = timelineWindow.pruneTimeline(store.state, 2)
  assert.equal(outcome.removed.length, 1)
  assert.equal(outcome.droppedSeen, 2, "both seqs of the dropped group leave seen")
  assert.equal(store.state.seen.has(10), false)
  assert.equal(store.state.seen.has(11), false)
  assert.equal(store.state.seen.has(12), true)
  assert.equal(store.state.seen.has(13), true)
  assert.equal(store.state.rows.length, 2)
})

test("prependEvents merges a boundary-matching notice into the existing card instead of inserting a duplicate", () => {
  reset()
  timeline.appendEvents([noticeEvent(20, "foc-same", "done", "旧卡")])
  const oldNode = noticeRows()[0]
  timeline.prependEvents([noticeEvent(10, "foc-same", "failed", "更早的失败")])

  assert.equal(noticeRows().length, 1, "no second card is inserted")
  assert.equal(store.state.rows.length, 1)
  const merged = store.state.rows[0]
  assert.equal(merged.seq, 20)
  assert.deepEqual(merged.seqs, [10, 20])
  assert.notEqual(noticeRows()[0], oldNode)
  assert.equal(merged.el, noticeRows()[0])
  assert.equal(merged.el.parentElement, rowsNode())
  assert.equal(rowNodes()[0].classList.contains("sep"), true, "the day separator before the existing card stays")
  assert.equal(rowNodes()[1], merged.el)
  const entries = merged.el.querySelectorAll(".notice-entry")
  assert.deepEqual(entries.map((entry: FakeElement) => entry.dataset.seq), ["10"])
  assert.equal(merged.el.querySelector(".focus-band")?.querySelector(".notice-entry-seq")?.textContent, "seq 20")
})

test("prependEvents merges same-focus notices inside the batch and replaces the existing boundary card in place", () => {
  reset()
  timeline.appendEvents([messageEvent(30, "边界后的助手"), noticeEvent(31, "foc-pre", "done", "后来完成")])
  const existingCard = noticeRows()[0]

  timeline.prependEvents([
    noticeEvent(10, "foc-pre", "failed", "先失败"),
    messageEvent(11, "更早的助手"),
    noticeEvent(12, "foc-pre", "failed", "又失败"),
  ])

  assert.equal(noticeRows().length, 1)
  assert.equal(store.state.rows.length, 3)
  assert.deepEqual(store.state.rows.map((row: any) => row.seq), [11, 30, 31])
  const merged = store.state.rows[2]
  assert.equal(merged.seq, 31)
  assert.deepEqual(merged.seqs, [10, 12, 31])
  assert.equal(merged.el, noticeRows()[0])
  assert.notEqual(merged.el, existingCard)
  assert.deepEqual(rowNodes().filter((node) => node.dataset.type).map((node) => node.dataset.type), [
    "assistant_message",
    "assistant_message",
    "focus_notice",
  ])
  const card = merged.el.querySelector(".notice-card")
  assert.equal(card.dataset.noticeCount, "3")
  assert.equal(card.querySelector(".notice-kinds").textContent, "3 条通知：failed → failed → done")
  assert.equal(card.querySelector(".focus-band")?.querySelector(".notice-entry-seq")?.textContent, "seq 31")
  assert.deepEqual(merged.el.querySelectorAll(".notice-entry").map((entry: FakeElement) => entry.dataset.seq), ["10", "12"])
  assert.equal(rowNodes()[rowNodes().length - 1], merged.el)
})

test("jumpToTimelineSeq fetches an older grouped notice and lands on the merged card", async () => {
  reset()
  timeline.appendEvents([messageEvent(20, "现有消息"), noticeEvent(21, "foc-fold", "done", "已交付")])
  const before = noticeRows()[0]
  resetRequests()
  respondWith((call: any) => {
    if (String(call.path).startsWith("/api/v1/agent/events?before=11")) {
      return reply({ events: [noticeEvent(10, "foc-fold", "failed", "早先失败")], total: 30 })
    }
    return reply({})
  })
  const landed = await timeline.jumpToTimelineSeq(10)
  assert.equal(landed, true)
  assert.equal(store.state.rows.length, 2)
  const merged = store.state.rows[1]
  assert.deepEqual(merged.seqs, [10, 21])
  assert.notEqual(merged.el, before)
  assert.equal(merged.el, noticeRows()[0])
  assert.equal(merged.el.classList.contains("is-located"), true)
  assert.deepEqual(requests.map((call: any) => call.path), ["/api/v1/agent/events?before=11&tail=100&view=conversation"])
  tick(timeline.LOCATE_HIGHLIGHT_MS)
  respondWith(null)
})
