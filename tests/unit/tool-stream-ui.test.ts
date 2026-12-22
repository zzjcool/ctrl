import assert from "node:assert/strict"
import { test } from "node:test"
import { loadApp, type FakeElement } from "./app-module.ts"

await loadApp()

const moduleOf = (name: string): Promise<Record<string, any>> =>
  import(new URL(`../../src/web/public/${name}`, import.meta.url).href) as Promise<Record<string, any>>

const toolStream = await moduleOf("tool-stream.js")
const cards = await moduleOf("cards.js")
const store = await moduleOf("store.js")
const timeline = await moduleOf("timeline.js")
const queue = await moduleOf("composer-queue.js")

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

function toolFrame(tool: Record<string, unknown>): Record<string, unknown> {
  return { sessionId: "s1", text: "", kind: "tool", reset: false, tool }
}

function reset(): void {
  queue.clearPartial(true)
  toolStream.clearToolStreams()
  state.rows.length = 0
  state.tools.clear()
  state.seen.clear()
  state.turn = { running: false }
  state.partialEl = null
  state.thinkingEl = null
  state.toolStreamEntries = []
  state.toolStreamRows = []
  state.pendingNewCount = 0
  state.stickToBottom = true
  const rows = rowsNode()
  for (const child of rows.children) {
    if (child && typeof child === "object") (child as FakeElement).parentElement = null
  }
  rows.children.length = 0
}

test("the first tool slice mounts a streaming placeholder card immediately", () => {
  reset()
  toolStream.applyToolStreamFrame(toolFrame({ index: 0, callId: "c1", name: "", args: "", chars: 0 }))
  const rows = rowNodes("row-tool-stream")
  assert.equal(rows.length, 1)
  const row = rows[0] as FakeElement
  assert.equal(row.dataset.type, "tool_stream")
  const card = row.querySelector(".tool") as FakeElement
  assert.ok(card)
  assert.equal(hasClass(card, "is-streaming"), true)
  assert.equal(card.dataset.streamState, "streaming")
  assert.equal((card.querySelector(".tool-name") as FakeElement).textContent, "tool")
  const label = row.querySelector(".tool-stream-label") as FakeElement
  assert.equal(label.textContent, "正在调用工具…")
  const dots = row.querySelectorAll(".tool-stream-dot")
  assert.equal(dots.length, 3)
  for (const dot of dots) assert.equal(dot.getAttribute("aria-hidden"), "true")
  assert.equal((row.querySelector(".tool-stream-note") as FakeElement).textContent, "正在生成参数…")
  assert.equal((row.querySelector(".tool-stream-args") as FakeElement).textContent, "…")
  assert.equal(state.tools.get("c1"), cards.cardOf.get(card))
  assert.equal(state.toolStreamEntries.length, 1)
  assert.equal(state.toolStreamRows.length, 1)
})

test("a name update rewrites the same placeholder node in place", () => {
  reset()
  toolStream.applyToolStreamFrame(toolFrame({ index: 0, callId: "c1", name: "", args: "", chars: 0 }))
  const beforeRow = rowNodes("row-tool-stream")[0] as FakeElement
  const beforeCard = beforeRow.querySelector(".tool") as FakeElement
  const beforeLabel = beforeRow.querySelector(".tool-stream-label") as FakeElement
  toolStream.applyToolStreamFrame(toolFrame({ index: 0, callId: "c1", name: "bash", args: '{"cmd":', chars: 8 }))
  assert.equal(rowNodes("row-tool-stream").length, 1)
  const afterRow = rowNodes("row-tool-stream")[0] as FakeElement
  assert.equal(afterRow, beforeRow)
  assert.equal(afterRow.querySelector(".tool"), beforeCard)
  assert.equal(afterRow.querySelector(".tool-stream-label"), beforeLabel)
  assert.equal(beforeLabel.textContent, "正在调用 bash…")
  assert.equal((beforeCard.querySelector(".tool-name") as FakeElement).textContent, "bash")
  assert.equal((afterRow.querySelector(".tool-stream-args") as FakeElement).textContent, '{"cmd":')
})

test("argument tails update the preview and done switches the note", () => {
  reset()
  toolStream.applyToolStreamFrame({ index: 0, callId: "c1", name: "bash", args: '{"cmd":"ec', chars: 11, done: false })
  const row = rowNodes("row-tool-stream")[0] as FakeElement
  const args = row.querySelector(".tool-stream-args") as FakeElement
  const note = row.querySelector(".tool-stream-note") as FakeElement
  const card = row.querySelector(".tool") as FakeElement
  assert.equal(args.textContent, '{"cmd":"ec')
  assert.equal(note.textContent, "正在生成参数…")
  assert.equal(card.dataset.streamState, "streaming")
  toolStream.applyToolStreamFrame(toolFrame({ index: 0, callId: "c1", name: "bash", args: '{"cmd":"echo hi"}', chars: 16, done: true }))
  assert.equal(args.textContent, '{"cmd":"echo hi"}')
  assert.equal(note.textContent, "参数已生成，等待执行…")
  assert.equal(card.dataset.streamState, "ready")
  assert.equal(rowNodes("row-tool-stream").length, 1)
  assert.equal(state.tools.get("c1").root, card)
})

test("official tool events reuse the placeholder row and card without a second card", () => {
  reset()
  toolStream.applyToolStreamFrame(toolFrame({ index: 0, callId: "c1", name: "bash", args: '{"cmd":"echo hi"}', chars: 16 }))
  const placeholderRow = rowNodes("row-tool-stream")[0] as FakeElement
  const placeholderCard = placeholderRow.querySelector(".tool") as FakeElement
  timeline.appendEvents([{ seq: 42, ts: "2026-11-21T12:00:00.000Z", type: "tool_call", data: { callId: "c1", name: "bash", args: { cmd: "echo hi" } } }])
  assert.equal(rowNodes("row-tool-stream").length, 0)
  assert.equal(hasClass(placeholderRow, "row-tool-stream"), false)
  assert.equal(placeholderRow.dataset.type, "tool_call")
  assert.equal(placeholderRow.querySelector(".tool"), placeholderCard)
  assert.equal(placeholderRow.querySelector(".tool-stream"), null)
  assert.equal(hasClass(placeholderCard, "is-streaming"), false)
  assert.equal(placeholderCard.dataset.streamState, undefined)
  assert.equal((placeholderCard.querySelector(".tool-name") as FakeElement).textContent, "bash")
  assert.equal((placeholderCard.querySelector(".tool-arg-val") as FakeElement).textContent, "echo hi")
  assert.equal(placeholderRow.querySelector(".tool-pre"), placeholderCard.querySelector(".tool-pre"))
  assert.equal(state.tools.get("c1"), cards.cardOf.get(placeholderCard))
  assert.equal(state.toolStreamEntries.length, 0)
  assert.equal(state.toolStreamRows.length, 0)
  assert.equal(state.rows.length, 1)
  assert.equal(state.rows[0].seq, 42)
  assert.equal(state.rows[0].reused, true)
  assert.equal(state.rows[0].el, placeholderRow)
  assert.ok(placeholderRow.querySelector(".row-time"))
  assert.equal(rowsNode().querySelectorAll(".tool").length, 1)
  timeline.appendEvents([{ seq: 43, ts: "2026-11-21T12:00:01.000Z", type: "tool_result", data: { callId: "c1", name: "bash", ok: true, output: "hi\n" } }])
  assert.equal(state.rows.length, 1)
  assert.equal((placeholderCard.querySelector(".tool-pre") as FakeElement).textContent, "hi")
  assert.equal(placeholderCard.dataset.state, "ok")
  assert.equal(rowNodes("row-tool-stream").length, 0)
  assert.equal(rowsNode().querySelectorAll(".tool").length, 1)
})

test("parallel placeholders stay independent and each official call switches its own row", () => {
  reset()
  toolStream.applyToolStreamFrame(toolFrame({ index: 0, callId: "c1", name: "bash", args: "{}", chars: 2 }))
  toolStream.applyToolStreamFrame(toolFrame({ index: 1, callId: "c2", name: "read", args: "{}", chars: 2 }))
  const streams = rowNodes("row-tool-stream")
  assert.equal(streams.length, 2)
  const firstRow = streams[0] as FakeElement
  const secondRow = streams[1] as FakeElement
  assert.equal(state.tools.get("c1").root, firstRow.querySelector(".tool"))
  assert.equal(state.tools.get("c2").root, secondRow.querySelector(".tool"))
  assert.equal(state.toolStreamRows[0], firstRow)
  assert.equal(state.toolStreamRows[1], secondRow)
  timeline.appendEvents([{ seq: 1, ts: "2026-11-21T12:00:00.000Z", type: "tool_call", data: { callId: "c1", name: "bash", args: { cmd: "ls" } } }])
  assert.equal(rowNodes("row-tool-stream").length, 1)
  assert.equal(rowNodes("row-tool-stream")[0], secondRow)
  assert.equal(firstRow.dataset.type, "tool_call")
  assert.equal(hasClass(secondRow.querySelector(".tool") as FakeElement, "is-streaming"), true)
  assert.equal(state.toolStreamEntries.length, 1)
  assert.equal(state.toolStreamEntries[0].callId, "c2")
  timeline.appendEvents([{ seq: 2, ts: "2026-11-21T12:00:01.000Z", type: "tool_call", data: { callId: "c2", name: "read", args: { path: "/tmp/a" } } }])
  assert.equal(rowNodes("row-tool-stream").length, 0)
  assert.equal(secondRow.dataset.type, "tool_call")
  assert.equal(state.toolStreamRows.length, 0)
  assert.equal(state.rows.length, 2)
  assert.deepEqual(state.rows.map((record: any) => record.seq), [1, 2])
  assert.equal(state.rows.every((record: any) => record.reused === true), true)
  assert.equal(rowNodes("row-tool").length, 2)
  assert.equal(rowsNode().querySelectorAll(".tool").length, 2)
})

test("cancel and clear remove placeholder rows, panels and tool mappings", () => {
  reset()
  toolStream.applyToolStreamFrame(toolFrame({ index: 0, callId: "c1", name: "bash", args: "", chars: 0 }))
  toolStream.applyToolStreamFrame(toolFrame({ index: 1, callId: "c2", name: "read", args: "", chars: 0 }))
  assert.equal(rowNodes("row-tool-stream").length, 2)
  toolStream.applyToolStreamFrame(toolFrame({ index: 0, callId: "c1", name: "bash", args: "", chars: 0, cancelled: true }))
  assert.equal(rowNodes("row-tool-stream").length, 1)
  assert.equal(state.tools.has("c1"), false)
  assert.equal(state.tools.has("c2"), true)
  assert.equal(state.toolStreamEntries.length, 1)
  const remainingRow = rowNodes("row-tool-stream")[0] as FakeElement
  const remainingCard = remainingRow.querySelector(".tool") as FakeElement
  toolStream.clearToolStreams()
  assert.equal(rowNodes("row-tool-stream").length, 0)
  assert.equal(rowsNode().children.includes(remainingRow), false)
  assert.equal(state.tools.has("c2"), false)
  assert.equal(state.tools.size, 0)
  assert.equal(state.toolStreamEntries.length, 0)
  assert.equal(state.toolStreamRows.length, 0)
  assert.equal(hasClass(remainingCard, "is-streaming"), false)
  assert.equal(remainingCard.dataset.streamState, undefined)
  assert.equal(remainingRow.querySelector(".tool-stream"), null)
  toolStream.clearToolStreams()
  assert.equal(rowsNode().children.length, 0)
})

test("the partial answer sits above a tool placeholder after syncPartial", () => {
  reset()
  toolStream.applyToolStreamFrame(toolFrame({ index: 0, callId: "c1", name: "bash", args: "", chars: 0 }))
  const toolRow = rowNodes("row-tool-stream")[0] as FakeElement
  state.turn = { running: true, partial: "写着半句" }
  queue.syncPartial()
  const partial = rowNodes("row-partial")
  assert.equal(partial.length, 1)
  const partialRow = partial[0] as FakeElement
  const order = children()
  assert.ok(order.indexOf(partialRow) >= 0)
  assert.ok(order.indexOf(toolRow) >= 0)
  assert.ok(order.indexOf(partialRow) < order.indexOf(toolRow))
})
