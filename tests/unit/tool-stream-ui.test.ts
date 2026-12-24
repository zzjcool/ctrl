import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { loadApp, mediaQuery, type FakeElement } from "./app-module.ts"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const toolCss = readFileSync(path.join(repoRoot, "src/web/public/tool-stream.css"), "utf8")

await loadApp()

const moduleOf = (name: string): Promise<Record<string, any>> =>
  import(new URL(`../../src/web/public/${name}`, import.meta.url).href) as Promise<Record<string, any>>

const toolStream = await moduleOf("tool-stream.js")
const cards = await moduleOf("cards.js")
const store = await moduleOf("store.js")
const timeline = await moduleOf("timeline.js")
const queue = await moduleOf("composer-queue.js")
const thinking = await moduleOf("thinking.js")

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

function fadeText(node: FakeElement): string {
  const track = node.querySelector(".thinking-track") as FakeElement | null
  if (!track) return String(node.textContent || "")
  if (track.children.length === 0) return String(track.textContent || "")
  return track.children.map((child) => String((child as FakeElement).textContent || "")).join("")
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
  state.thinkingBlocks = []
  state.thinkingDedupe = null
  state.toolStreamEntries = []
  state.toolStreamRows = []
  state.frozenPartials = []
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
  const mark = card.querySelector(".tool-mark") as FakeElement
  assert.equal((String(mark.innerHTML).match(/tool-stream-dot"/g) ?? []).length, 3)
  assert.match(String(mark.innerHTML), /class="tool-stream-dots" aria-hidden="true"/)
  assert.equal((card.querySelector(".tool-out-streaming") as FakeElement).textContent, "正在生成参数…")
  assert.equal(card.dataset.state, "streaming")
  assert.equal((card.querySelector(".tool-state") as FakeElement).textContent, "生成中")
  assert.equal(card.getAttribute("aria-busy"), "true")
  const args = row.querySelector(".tool-stream-args") as FakeElement
  assert.ok(args.querySelector(".tool-stream-track"))
  assert.equal(fadeText(args), "…")
  const dur = row.querySelector(".tool-dur") as FakeElement
  assert.equal(dur.getAttribute("data-text"), "0ms")
  assert.equal(dur.textContent, "0ms")
  assert.equal(cards.cardOf.get(card).duration.running, true)
  assert.match(toolCss, /\.tool\.is-streaming \.tool-name \{[^}]*display:\s*none/)
  assert.match(toolCss, /\.tool\.is-streaming \.tool-stream-label \{[^}]*display:\s*inline-block/)
  assert.match(toolCss, /\.tool \.tool-stream-label \{[^}]*display:\s*none/)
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
  assert.equal(fadeText(afterRow.querySelector(".tool-stream-args") as FakeElement), '{"cmd":')
})

test("argument tails update the preview and done switches the note", () => {
  reset()
  toolStream.applyToolStreamFrame({ index: 0, callId: "c1", name: "bash", args: '{"cmd":"ec', chars: 11, done: false })
  const row = rowNodes("row-tool-stream")[0] as FakeElement
  const args = row.querySelector(".tool-stream-args") as FakeElement
  const note = row.querySelector(".tool-stream-note") as FakeElement
  const card = row.querySelector(".tool") as FakeElement
  assert.equal(fadeText(args), '{"cmd":"ec')
  assert.equal(note.textContent, "正在生成参数…")
  assert.equal(card.dataset.streamState, "streaming")
  toolStream.applyToolStreamFrame(toolFrame({ index: 0, callId: "c1", name: "bash", args: '{"cmd":"echo hi"}', chars: 16, done: true }))
  assert.equal(fadeText(args), '{"cmd":"echo hi"}')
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
  assert.equal((placeholderCard.querySelector(".tool-args-value") as FakeElement).textContent, "cmd: echo hi")
  assert.equal((placeholderCard.querySelector(".tool-args-value") as FakeElement).title, "cmd: echo hi")
  assert.equal((placeholderCard.querySelector(".tool-out-streaming") as FakeElement).textContent, "等待执行…")
  assert.equal((placeholderCard.querySelector(".tool-state") as FakeElement).textContent, "准备中")
  assert.equal(placeholderCard.dataset.state, "streaming")
  assert.equal((placeholderCard.querySelector(".tool-dur") as FakeElement).getAttribute("data-text"), "0ms")
  assert.equal(placeholderCard.querySelector(".tool-out"), null)
  assert.equal(placeholderCard.querySelector(".tool-arg-val"), null)
  assert.equal(placeholderCard.querySelector(".tool-pre"), null)
  assert.equal(placeholderCard.querySelector(".tool-args-line") !== null, true)
  assert.equal(placeholderCard.querySelector(".tool-out-row") !== null, true)
  assert.equal(placeholderCard.children.length, 3)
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
  assert.equal((placeholderCard.querySelector(".tool-out-text") as FakeElement).textContent, "hi")
  assert.equal(cards.cardOf.get(placeholderCard).outputFullText, "hi")
  assert.equal(placeholderCard.dataset.state, "ok")
  assert.equal((placeholderCard.querySelector(".tool-state") as FakeElement).textContent, "已完成")
  assert.equal((placeholderCard.querySelector(".tool-dur") as FakeElement).getAttribute("data-text"), "1.0s")
  assert.equal((placeholderCard.querySelector(".tool-dur") as FakeElement).textContent, "1.0s")
  assert.equal(placeholderCard.getAttribute("aria-busy"), "false")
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
  const cancelledCard = state.tools.get("c1")
  assert.equal(cancelledCard.duration.running, true)
  toolStream.applyToolStreamFrame(toolFrame({ index: 0, callId: "c1", name: "bash", args: "", chars: 0, cancelled: true }))
  assert.equal(rowNodes("row-tool-stream").length, 1)
  assert.equal(state.tools.has("c1"), false)
  assert.equal(state.tools.has("c2"), true)
  assert.equal(state.toolStreamEntries.length, 1)
  assert.equal(cancelledCard.duration.running, false)
  assert.equal(cancelledCard.duration.text, "")
  assert.equal(cancelledCard.durEl.getAttribute("data-text"), null)
  assert.equal(cancelledCard.durEl.getAttribute("aria-label"), null)
  assert.equal(cancelledCard.durEl.textContent, "")
  const remainingRow = rowNodes("row-tool-stream")[0] as FakeElement
  const remainingCard = remainingRow.querySelector(".tool") as FakeElement
  const remainingState = state.tools.get("c2")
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
  assert.equal(remainingState.duration.running, false)
  assert.equal(remainingState.duration.text, "")
  assert.equal(remainingState.durEl.getAttribute("data-text"), null)
  assert.equal(remainingState.durEl.textContent, "")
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

function timelineRows(): FakeElement[] {
  return children().filter((node) => !hasClass(node, "sep"))
}

test("a user message stays above a tool placeholder upgraded in the same batch", () => {
  reset()
  timeline.appendEvents([{ seq: 10, ts: "2026-12-22T13:08:13.000Z", type: "assistant_message", data: { text: "before" } }])
  toolStream.applyToolStreamFrame(toolFrame({ index: 0, callId: "c1", name: "focus_message", args: '{"text":"补充"}', chars: 13, done: false }))
  const placeholderRow = rowNodes("row-tool-stream")[0] as FakeElement
  timeline.appendEvents([
    { seq: 11, ts: "2026-12-22T13:08:16.000Z", type: "user_message", data: { text: "用户的话" } },
    { seq: 12, ts: "2026-12-22T13:08:22.000Z", type: "assistant_message", data: { text: "" } },
    { seq: 13, ts: "2026-12-22T13:08:22.000Z", type: "tool_call", data: { callId: "c1", name: "focus_message", args: { text: "补充" } } },
    { seq: 14, ts: "2026-12-22T13:08:25.000Z", type: "assistant_message", data: { text: "完成" } },
  ])
  assert.deepEqual(
    timelineRows().map((node) => `${node.dataset.type}:${node.dataset.seq ?? ""}`),
    ["assistant_message:10", "user_message:11", "tool_call:13", "assistant_message:14"],
  )
  assert.equal(timelineRows()[2], placeholderRow, "the streaming row keeps its identity and moves under the user line")
  assert.deepEqual(state.rows.map((record: any) => record.seq), [10, 11, 13, 14])
})

test("a late user event lands above an already upgraded tool card and parallel tools keep start order", () => {
  reset()
  timeline.appendEvents([{ seq: 10, ts: "2026-12-22T13:08:13.000Z", type: "assistant_message", data: { text: "before" } }])
  toolStream.applyToolStreamFrame(toolFrame({ index: 0, callId: "c1", name: "read", args: "{}", chars: 2 }))
  toolStream.applyToolStreamFrame(toolFrame({ index: 1, callId: "c2", name: "bash", args: "{}", chars: 2 }))
  timeline.appendEvents([{ seq: 13, ts: "2026-12-22T13:08:22.000Z", type: "tool_call", data: { callId: "c1", name: "read", args: {} } }])
  timeline.appendEvents([{ seq: 11, ts: "2026-12-22T13:08:16.000Z", type: "user_message", data: { text: "迟到确认" } }])
  timeline.appendEvents([{ seq: 14, ts: "2026-12-22T13:08:22.100Z", type: "tool_call", data: { callId: "c2", name: "bash", args: {} } }])
  assert.deepEqual(
    timelineRows().map((node) => `${node.dataset.type}:${node.dataset.seq ?? ""}`),
    ["assistant_message:10", "user_message:11", "tool_call:13", "tool_call:14"],
  )
  assert.deepEqual(state.rows.map((record: any) => record.seq), [10, 11, 13, 14])
})

test("a late user message goes above live partial and thinking rows", () => {
  reset()
  state.turn = { running: true, partial: "半句", startedAt: "2026-12-22T13:08:20.000Z", thinking: "先想想" }
  thinking.wireThinking({ invalidatePillAnchor: () => {}, scheduleStickToBottom: () => {}, onRowToggle: () => {} })
  thinking.syncThinking()
  queue.syncPartial()
  toolStream.applyToolStreamFrame(toolFrame({ index: 0, callId: "c1", name: "focus_message", args: "", chars: 0 }))
  const before = timelineRows().map((node) => node.className)
  assert.ok(before.some((name) => name.includes("row-thinking")))
  assert.ok(before.some((name) => name.includes("row-partial")))
  assert.ok(before.some((name) => name.includes("row-tool-stream")))
  timeline.appendEvents([{ seq: 31, ts: "2026-12-22T13:08:22.000Z", type: "user_message", data: { text: "应该在最前" } }])
  const after = timelineRows()
  assert.equal(after[0]?.dataset.seq, "31")
  assert.equal(after[0]?.dataset.type, "user_message")
  assert.ok(after[1]?.className.includes("row-thinking"))
  assert.ok(after[2]?.className.includes("row-partial"))
  assert.ok(after[3]?.className.includes("row-tool-stream"))
  state.thinkingEl = null
})

test("a persisted thinking answer replaces its live block with one combined row below a late user message", () => {
  reset()
  thinking.wireThinking({ invalidatePillAnchor: () => {}, scheduleStickToBottom: () => {}, onRowToggle: () => {} })
  state.turn = { running: true, startedAt: "2026-12-22T13:08:20.000Z", thinking: "先想想" }
  thinking.syncThinking()
  const thoughtRow = rowNodes("row-thinking")[0] as FakeElement
  assert.ok(thoughtRow)
  timeline.appendEvents([
    { seq: 41, ts: "2026-12-22T13:08:22.000Z", type: "user_message", data: { text: "用户消息" } },
    { seq: 42, ts: "2026-12-22T13:08:23.000Z", type: "assistant_message", data: { text: "答案", thinking: "先想想" } },
  ])
  const rows = timelineRows()
  assert.equal(rows.length, 2)
  assert.equal(rows[0]?.dataset.seq, "41")
  assert.equal(rows[0]?.dataset.type, "user_message")
  assert.equal(rows[1]?.dataset.seq, "42")
  assert.equal(rows[1]?.dataset.type, "assistant_message")
  assert.equal(rows[1]?.querySelectorAll(".thinking-text")[0]?.textContent, "先想想")
  assert.ok(rows[1]?.querySelector(".row-body"))
  assert.equal(children().includes(thoughtRow), false)
  state.thinkingEl = null
})

test("identical timestamps still order by seq when events arrive out of order", () => {
  reset()
  const ts = "2026-12-22T13:08:22.000Z"
  timeline.appendEvents([{ seq: 62, ts, type: "assistant_message", data: { text: "后" } }])
  timeline.appendEvents([{ seq: 60, ts, type: "user_message", data: { text: "先" } }])
  timeline.appendEvents([{ seq: 61, ts, type: "assistant_message", data: { text: "中" } }])
  assert.deepEqual(
    timelineRows().map((node) => `${node.dataset.type}:${node.dataset.seq ?? ""}`),
    ["user_message:60", "assistant_message:61", "assistant_message:62"],
  )
  assert.deepEqual(state.rows.map((record: any) => record.seq), [60, 61, 62])
})

test("a stale running snapshot cannot resurrect a committed thinking block", () => {
  reset()
  thinking.wireThinking({ invalidatePillAnchor: () => {}, scheduleStickToBottom: () => {}, onRowToggle: () => {} })
  const startedAt = "2026-12-22T13:08:20.000Z"
  const requestStartedAt = "2026-12-22T13:08:20.100Z"
  state.turn = { running: true, startedAt, requestStartedAt, step: 1, phase: "thinking", thinking: "先想一步" }
  thinking.syncThinking()
  assert.equal(rowsNode().querySelectorAll(".thinking").length, 1)
  timeline.appendEvents([
    { seq: 1, ts: "2026-12-22T13:08:22.000Z", type: "assistant_message", data: { text: "答案", thinking: "先想一步" } },
  ])
  state.turn = { running: false, phase: "done" }
  thinking.syncThinking()
  assert.equal(state.thinkingEl, null)
  assert.equal(rowsNode().querySelectorAll(".thinking").length, 1)
  state.turn = { running: true, startedAt, requestStartedAt, step: 1, phase: "thinking", thinking: "先想一步" }
  thinking.syncThinking()
  assert.equal(state.thinkingEl, null, "a finished step is not reopened as a live block")
  assert.equal(rowsNode().querySelectorAll(".thinking").length, 1)
})

test("a persisted reasoning event loaded before live sync owns the block on boot", () => {
  reset()
  thinking.wireThinking({ invalidatePillAnchor: () => {}, scheduleStickToBottom: () => {}, onRowToggle: () => {} })
  const startedAt = "2026-12-22T13:08:20.000Z"
  const requestStartedAt = "2026-12-22T13:08:20.100Z"
  state.turn = { running: true, startedAt, requestStartedAt, step: 1, phase: "writing", thinking: "引导思考" }
  timeline.appendEvents([
    { seq: 1, ts: "2026-12-22T13:08:22.000Z", type: "assistant_message", data: { text: "答案", thinking: "引导思考" } },
  ])
  thinking.syncThinking()
  assert.equal(rowNodes("row-thinking").length, 0, "boot sync does not add a live block above the persisted one")
  assert.equal(rowsNode().querySelectorAll(".thinking").length, 1)
})

test("identical reasoning in a later step keeps its own block", () => {
  reset()
  thinking.wireThinking({ invalidatePillAnchor: () => {}, scheduleStickToBottom: () => {}, onRowToggle: () => {} })
  const startedAt = "2026-12-22T13:08:20.000Z"
  const text = "同一段思考"
  state.turn = { running: true, startedAt, requestStartedAt: "2026-12-22T13:08:20.100Z", step: 1, phase: "thinking", thinking: text }
  thinking.syncThinking()
  timeline.appendEvents([
    { seq: 1, ts: "2026-12-22T13:08:21.000Z", type: "assistant_message", data: { text: "", thinking: text } },
    { seq: 2, ts: "2026-12-22T13:08:21.100Z", type: "tool_call", data: { callId: "c1", name: "read", args: { path: "/tmp/a" } } },
  ])
  state.turn = { running: true, startedAt, requestStartedAt: "2026-12-22T13:08:21.200Z", step: 2, phase: "thinking", thinking: text }
  thinking.syncThinking()
  assert.equal(rowsNode().querySelectorAll(".thinking").length, 2, "the next step opens a second block even for the same text")
  timeline.appendEvents([
    { seq: 3, ts: "2026-12-22T13:08:22.000Z", type: "assistant_message", data: { text: "答案", thinking: text } },
  ])
  assert.equal(rowsNode().querySelectorAll(".thinking").length, 2)
  assert.deepEqual(
    rowsNode().querySelectorAll(".thinking-text").map((node) => node.textContent),
    [text, text],
  )
})

test("a sealed placeholder survives assistant settlement and upgrades the same card through result and error", () => {
  reset()
  toolStream.applyToolStreamFrame(toolFrame({ index: 0, callId: "c1", name: "search_context", args: '{"query":', chars: 9 }))
  const row = rowNodes("row-tool-stream")[0] as FakeElement
  const card = row.querySelector(".tool") as FakeElement
  toolStream.sealToolStreamStep()
  timeline.appendEvents([{ seq: 10, ts: "2026-12-22T13:08:22.000Z", type: "assistant_message", data: { text: "先查一下。" } }])
  assert.equal(rowNodes("row-tool-stream").length, 1, "assistant settlement keeps the placeholder")
  assert.equal(row.parentElement, rowsNode())
  assert.equal(row.querySelector(".tool"), card, "assistant settlement keeps the card node")
  assert.equal(timelineRows().length, 2, "assistant row sits above the placeholder")
  assert.equal(timelineRows()[1], row)
  timeline.appendEvents([{ seq: 11, ts: "2026-12-22T13:08:22.000Z", type: "tool_call", data: { callId: "c1", name: "search_context", args: { query: "x" } } }])
  assert.equal(rowNodes("row-tool-stream").length, 0)
  assert.equal(row.querySelector(".tool"), card, "official tool call upgrades the same card")
  assert.equal(row.dataset.seq, "11")
  timeline.appendEvents([{ seq: 12, ts: "2026-12-22T13:08:23.000Z", type: "tool_result", data: { callId: "c1", name: "search_context", ok: true, output: "ok" } }])
  assert.equal(row.querySelector(".tool"), card, "tool result finishes the same card")
  assert.equal(card.dataset.state, "ok")
  assert.equal((card.querySelector(".tool-state") as FakeElement).textContent, "已完成")
  assert.equal((card.querySelector(".tool-out-text") as FakeElement).textContent, "ok")
  assert.equal((card.querySelector(".tool-dur") as FakeElement).getAttribute("data-text"), "1.0s")
  assert.equal(card.children.length, 3)
  assert.equal(rowsNode().querySelectorAll(".tool").length, 1)
  assert.equal(state.rows.length, 2)
})

test("a sealed step freezes the old partial above the card and puts the next reply below it", () => {
  reset()
  state.turn = { running: true, partial: "先查一下。" }
  queue.syncPartial()
  const oldPartial = rowNodes("row-partial")[0] as FakeElement
  toolStream.applyToolStreamFrame(toolFrame({ index: 0, callId: "c1", name: "search_context", args: "{}", chars: 2 }))
  const toolRow = rowNodes("row-tool-stream")[0] as FakeElement
  const card = toolRow.querySelector(".tool") as FakeElement
  queue.freezePartialRow()
  toolStream.sealToolStreamStep()
  assert.equal(oldPartial.classList.contains("row-partial-frozen"), true)
  assert.equal(state.partialEl, null)
  state.turn = { running: true, partial: "下一步" }
  queue.syncPartial()
  const live = rowNodes("row-partial").find((node) => !hasClass(node, "row-partial-frozen")) as FakeElement
  const order = children()
  assert.ok(order.indexOf(oldPartial) >= 0 && order.indexOf(oldPartial) < order.indexOf(toolRow))
  assert.ok(order.indexOf(toolRow) < order.indexOf(live), "the next step bubble lands below the sealed card")
  timeline.appendEvents([
    { seq: 10, ts: "2026-12-22T13:08:22.000Z", type: "assistant_message", data: { text: "先查一下。" } },
    { seq: 11, ts: "2026-12-22T13:08:22.000Z", type: "tool_call", data: { callId: "c1", name: "search_context", args: {} } },
    { seq: 12, ts: "2026-12-22T13:08:23.000Z", type: "tool_result", data: { callId: "c1", name: "search_context", ok: false, output: "boom" } },
  ])
  assert.equal(children().includes(oldPartial), false, "the frozen partial hands off to the committed assistant row")
  assert.equal(toolRow.querySelector(".tool"), card, "the tool node stays the same across the handoff")
  assert.equal(card.dataset.state, "fail")
  assert.deepEqual(state.rows.map((record: any) => record.seq), [10, 11])
})

test("late streaming frames cannot mount a second placeholder after the official card exists", () => {
  reset()
  timeline.appendEvents([{ seq: 7, ts: "2026-12-22T13:08:22.000Z", type: "tool_call", data: { callId: "c1", name: "search_context", args: { query: "x" } } }])
  const row = rowNodes("row-tool")[0] as FakeElement
  const card = row.querySelector(".tool") as FakeElement
  toolStream.applyToolStreamFrame(toolFrame({ index: 0, callId: "c1", name: "search_context", args: '{"query":"x"}', chars: 13, done: true }))
  assert.equal(rowNodes("row-tool-stream").length, 0)
  assert.equal(state.toolStreamEntries.length, 0)
  assert.equal(rowsNode().querySelectorAll(".tool").length, 1)
  assert.equal(row.querySelector(".tool"), card)
})

test("a new call reusing an index leaves the previous pending placeholder in place", () => {
  reset()
  toolStream.applyToolStreamFrame(toolFrame({ index: 0, callId: "c1", name: "search_context", args: "{}", chars: 2 }))
  const firstRow = rowNodes("row-tool-stream")[0] as FakeElement
  toolStream.applyToolStreamFrame(toolFrame({ index: 0, callId: "c2", name: "recall", args: "{}", chars: 2 }))
  const rows = rowNodes("row-tool-stream")
  assert.equal(rows.length, 2, "the old pending row is not removed")
  assert.equal(rows[0], firstRow)
  assert.equal(state.toolStreamEntries[0].callId, "c1")
  assert.equal(state.toolStreamEntries[1].callId, "c2")
  timeline.appendEvents([
    { seq: 1, ts: "2026-12-22T13:08:22.000Z", type: "tool_call", data: { callId: "c1", name: "search_context", args: {} } },
    { seq: 2, ts: "2026-12-22T13:08:23.000Z", type: "tool_call", data: { callId: "c2", name: "recall", args: {} } },
  ])
  assert.equal(firstRow.dataset.seq, "1")
  assert.equal(rows[1].dataset.seq, "2")
  assert.equal(rowNodes("row-tool-stream").length, 0)
})



test("streaming arguments reuse the thinking fade track and blur older characters", () => {
  reset()
  const argsText = `{"query":"${"x".repeat(120)}"}`
  toolStream.applyToolStreamFrame(toolFrame({ index: 0, callId: "c-fade", name: "search_context", args: argsText, chars: argsText.length }))
  const row = rowNodes("row-tool-stream")[0] as FakeElement
  const args = row.querySelector(".tool-stream-args") as FakeElement
  assert.equal(hasClass(args, "thinking-viewport"), true)
  const track = args.querySelector(".thinking-track") as FakeElement
  assert.ok(track)
  assert.equal(hasClass(track, "tool-stream-track"), true)
  const chars = track.querySelectorAll(".tchar")
  assert.equal(chars.length, argsText.length)
  assert.equal(fadeText(args), argsText)
  const first = chars[0] as FakeElement
  const last = chars[chars.length - 1] as FakeElement
  assert.match(String(first.style.filter), /^blur\(/)
  assert.ok(Number.parseFloat(String(first.style.opacity)) < 1)
  assert.equal(last.style.filter, "none")
  assert.equal(Number.parseFloat(String(last.style.opacity)), 1)
  assert.equal(typeof thinking.streamFadeGradient, "function")
  assert.equal(typeof thinking.createStreamFade, "function")
  const fade = state.toolStreamEntries[0].fade
  const item = fade.node.chars[0]
  const expected = thinking.streamFadeGradient(fade.node.textWidth - item.right, 320, 0)
  assert.equal(Number.parseFloat(String(first.style.opacity)), Number(expected.opacity.toFixed(3)))
})

test("reduced motion renders static argument text without blur or char track", () => {
  reset()
  const reduced = mediaQuery("(prefers-reduced-motion: reduce)") ?? (globalThis as any).window.matchMedia("(prefers-reduced-motion: reduce)")
  reduced.matches = true
  try {
    const argsText = '{"query":"reduced motion stays sharp"}'
    toolStream.applyToolStreamFrame(toolFrame({ index: 0, callId: "c-reduced", name: "search_context", args: argsText, chars: argsText.length }))
    const row = rowNodes("row-tool-stream")[0] as FakeElement
    const args = row.querySelector(".tool-stream-args") as FakeElement
    const track = args.querySelector(".thinking-track") as FakeElement
    assert.ok(track)
    assert.equal(track.querySelectorAll(".tchar").length, 0)
    assert.equal(track.textContent, argsText)
    assert.equal(fadeText(args), argsText)
  } finally {
    reduced.matches = false
  }
})


test("streaming placeholders mount, upgrade, cancel and clear without console errors", () => {
  reset()
  const errors: unknown[][] = []
  const original = console.error
  console.error = (...args: unknown[]) => { errors.push(args) }
  try {
    toolStream.applyToolStreamFrame(toolFrame({ index: 0, callId: "c1", name: "bash", args: '{"cmd":', chars: 7 }))
    const card = state.tools.get("c1")
    assert.ok(card)
    assert.equal(card.root.classList.contains("is-streaming"), true)
    assert.ok(card.outRowEl)
    assert.ok(card.argsStreamEl)
    assert.equal(card.durEl.getAttribute("data-text"), "0ms")
    toolStream.applyToolStreamFrame(toolFrame({ index: 0, callId: "c1", name: "bash", args: '{"cmd":"ls"}', chars: 12, done: true }))
    assert.equal((card.outStreamingEl as FakeElement).textContent, "参数已生成，等待执行…")
    timeline.appendEvents([{ seq: 50, ts: "2026-11-21T12:00:00.000Z", type: "tool_call", data: { callId: "c1", name: "bash", args: { cmd: "ls" } } }])
    assert.equal(card.root.classList.contains("is-streaming"), false)
    timeline.appendEvents([{ seq: 51, ts: "2026-11-21T12:00:01.000Z", type: "tool_result", data: { callId: "c1", name: "bash", ok: true, output: "ok" } }])
    assert.equal(card.root.dataset.state, "ok")
    toolStream.applyToolStreamFrame(toolFrame({ index: 1, callId: "c2", name: "read", args: "", chars: 0 }))
    toolStream.applyToolStreamFrame(toolFrame({ index: 1, callId: "c2", name: "read", args: "", chars: 0, cancelled: true }))
    toolStream.applyToolStreamFrame(toolFrame({ index: 2, callId: "c3", name: "read", args: "", chars: 0 }))
    toolStream.clearToolStreams()
  } finally {
    console.error = original
  }
  assert.deepEqual(errors, [])
})

test("thinking block and streaming arguments produce identical blur and opacity for the same text", () => {
  reset()
  const sample = "same fade gradient for thinking and tool args 0123456789"
  try {
    state.turn = { running: true, thinking: sample, partial: "", phase: "text" }
    thinking.syncThinking()
    const thinkingRow = rowNodes("row-thinking")[0] as FakeElement
    assert.ok(thinkingRow)
    const thinkingTrack = thinkingRow.querySelector(".thinking-track") as FakeElement
    assert.ok(thinkingTrack)
    const thinkingChars = thinkingTrack.querySelectorAll(".tchar")
    assert.ok(thinkingChars.length > 20)
    reset()
    toolStream.applyToolStreamFrame(toolFrame({ index: 0, callId: "c-compare", name: "search_context", args: sample, chars: sample.length }))
    const toolRow = rowNodes("row-tool-stream")[0] as FakeElement
    const toolTrack = (toolRow.querySelector(".tool-stream-args") as FakeElement).querySelector(".thinking-track") as FakeElement
    const toolChars = toolTrack.querySelectorAll(".tchar")
    assert.equal(toolChars.length, thinkingChars.length)
    for (const index of [0, 5, 17, thinkingChars.length - 1]) {
      const left = thinkingChars[index] as FakeElement
      const right = toolChars[index] as FakeElement
      assert.equal(right.style.filter, left.style.filter)
      assert.equal(right.style.opacity, left.style.opacity)
    }
  } finally {
    thinking.discardThinking()
    reset()
  }
})
