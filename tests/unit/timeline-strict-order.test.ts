import assert from "node:assert/strict"
import { test } from "node:test"
import { FakeNode, loadApp, type FakeElement } from "./app-module.ts"

await loadApp()

Object.defineProperty(FakeNode.prototype, "parentNode", { get(this: any) { return this.parentElement ?? null } })

const moduleOf = (name: string): Promise<Record<string, any>> =>
  import(new URL(`../../src/web/public/${name}`, import.meta.url).href) as Promise<Record<string, any>>

const store = await moduleOf("store.js")
const timeline = await moduleOf("timeline.js")
const queue = await moduleOf("composer-queue.js")
const thinking = await moduleOf("thinking.js")
const order = await moduleOf("timeline-order.js")

const state = store.state as Record<string, any>
const els = store.els as Record<string, any>

function rowsNode(): FakeElement {
  const found = els.rows as FakeElement
  assert.ok(found)
  return found
}

function children(): FakeElement[] {
  return rowsNode().children.filter((child): child is FakeElement => Boolean(child) && typeof child === "object")
}

function hasClass(node: FakeElement, name: string): boolean {
  return String(node.className || "").split(/\s+/).includes(name)
}

function rowNodes(className: string): FakeElement[] {
  return children().filter((node) => hasClass(node, className))
}

function timelineRows(): FakeElement[] {
  return children().filter((node) => !hasClass(node, "sep"))
}

function labels(): string[] {
  return timelineRows().map((node) => {
    if (hasClass(node, "row-thinking")) return "thinking"
    if (hasClass(node, "row-optimistic")) return "optimistic"
    return `${node.dataset.type ?? "row"}:${node.dataset.seq ?? ""}`
  })
}

function installHost(host: FakeElement): void {
  host.appendChild = (child: any) => {
    if (child && child.parentElement) child.remove()
    host.children.push(child)
    if (child && typeof child === "object") child.parentElement = host
    return child
  }
  host.insertBefore = (node: any, reference: any) => {
    if (node && node.parentElement) node.remove()
    const at = reference === null || reference === undefined ? -1 : host.children.indexOf(reference)
    if (at < 0) host.children.push(node)
    else host.children.splice(at, 0, node)
    if (node && typeof node === "object") node.parentElement = host
    return node
  }
}

installHost(rowsNode())

function reset(): void {
  for (const entry of Array.isArray(state.optimisticRows) ? state.optimisticRows.slice() : []) queue.dropOptimisticUser(entry)
  queue.clearPartial(true)
  state.rows.length = 0
  state.tools.clear()
  state.seen.clear()
  state.since = 0
  state.oldest = null
  state.eventCount = 0
  state.turn = { running: false }
  state.partialEl = null
  state.thinkingEl = null
  state.thinkingBlocks = []
  state.thinkingDedupe = null
  state.frozenPartials = []
  state.toolStreamEntries = []
  state.toolStreamRows = []
  state.optimisticRows = []
  state.pendingNewCount = 0
  state.stickToBottom = true
  order.orderReset(state)
  const rows = rowsNode()
  for (const child of rows.children) {
    if (child && typeof child === "object") (child as FakeElement).parentElement = null
  }
  rows.children.length = 0
  thinking.wireThinking({ invalidatePillAnchor: () => {}, scheduleStickToBottom: () => {}, onRowToggle: () => {} })
}

test("an aborted thinking row cannot pull the next confirmed user line below its reply", () => {
  reset()
  state.turn = { running: true, startedAt: "2026-12-24T12:38:00.000Z", phase: "thinking", thinking: "上一轮想到一半停了" }
  thinking.syncThinking()
  assert.equal(labels().some((label) => label === "thinking"), true)
  thinking.settleThinking()
  state.turn = { running: false, phase: "done" }
  const staleThinking = rowNodes("row-thinking")[0] as FakeElement
  assert.ok(staleThinking)
  const optimistic = queue.insertOptimisticUser("第二条消息")
  assert.ok(optimistic)
  assert.deepEqual(labels(), ["optimistic", "thinking"], "the sent line lands above the settled draft, not below it")
  timeline.appendEvents([{ seq: 5, ts: "2026-12-24T12:39:37.700Z", type: "user_message", data: { text: "第二条消息" } }])
  timeline.appendEvents([{ seq: 6, ts: "2026-12-24T12:40:02.610Z", type: "assistant_message", data: { text: "第二轮回复" } }])
  assert.deepEqual(
    timelineRows().filter((node) => !hasClass(node, "row-thinking")).map((node) => `${node.dataset.type}:${node.dataset.seq}`),
    ["user_message:5", "assistant_message:6"],
  )
  assert.equal(children().includes(staleThinking), false, "settling the reply clears the stale draft")
  assert.deepEqual(state.rows.map((record: any) => record.seq), [5, 6])
})

test("an out-of-order batch with duplicates and a replay lands strictly by seq once", () => {
  reset()
  const ts = "2026-12-24T12:41:39.000Z"
  timeline.appendEvents([
    { seq: 62, ts, type: "assistant_message", data: { text: "后" } },
    { seq: 60, ts, type: "user_message", data: { text: "先" } },
    { seq: 61, ts, type: "assistant_message", data: { text: "中" } },
    { seq: 61, ts, type: "assistant_message", data: { text: "中" } },
    { seq: 60, ts, type: "user_message", data: { text: "先" } },
  ])
  timeline.appendEvents([
    { seq: 60, ts, type: "user_message", data: { text: "先" } },
    { seq: 61, ts, type: "assistant_message", data: { text: "中" } },
    { seq: 62, ts, type: "assistant_message", data: { text: "后" } },
  ])
  assert.deepEqual(labels(), ["user_message:60", "assistant_message:61", "assistant_message:62"])
  assert.deepEqual(state.rows.map((record: any) => record.seq), [60, 61, 62])
  assert.equal(rowNodes("row-user").length, 1)
  assert.equal(rowNodes("row-agent").length, 2)
})

test("a confirmed row keeps its place above a still-pending optimistic copy", () => {
  reset()
  queue.insertOptimisticUser("同一句", "web-1")
  queue.insertOptimisticUser("同一句", "web-2")
  timeline.appendEvents([{ seq: 11, ts: "2026-12-24T12:42:00.000Z", type: "user_message", data: { text: "同一句", clientMessageId: "web-1" } }])
  assert.deepEqual(labels(), ["user_message:11", "optimistic"])
  timeline.appendEvents([{ seq: 12, ts: "2026-12-24T12:42:01.000Z", type: "user_message", data: { text: "同一句", clientMessageId: "web-2" } }])
  assert.deepEqual(labels(), ["user_message:11", "user_message:12"])
  assert.deepEqual(state.optimisticRows, [])
  assert.equal(rowNodes("row-user").find((node) => node.dataset?.seq === "11")?.dataset.clientMessageId, "web-1")
  assert.equal(rowNodes("row-user").find((node) => node.dataset?.seq === "12")?.dataset.clientMessageId, "web-2")
})

test("a replayed user event with the same seq never renders a second row", () => {
  reset()
  const event = { seq: 21, ts: "2026-12-24T12:43:00.000Z", type: "user_message", data: { text: "只显示一次", clientMessageId: "web-once" } }
  timeline.appendEvents([event])
  timeline.appendEvents([event])
  timeline.appendEvents([{ seq: 22, ts: "2026-12-24T12:43:01.000Z", type: "assistant_message", data: { text: "收到" } }])
  assert.deepEqual(labels(), ["user_message:21", "assistant_message:22"])
  assert.equal(rowNodes("row-user").length, 1)
  assert.equal(state.rows.length, 2)
})
