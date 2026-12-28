import assert from "node:assert/strict"
import { test } from "node:test"
import { loadApp } from "./app-module.ts"

await loadApp()

const rowQuote = (await import(new URL("../../src/web/public/row-quote.js", import.meta.url).href)) as Record<string, any>
const quoteModel = (await import(new URL("../../src/web/public/quote-model.js", import.meta.url).href)) as Record<string, any>
const toolStream = (await import(new URL("../../src/web/public/tool-stream.js", import.meta.url).href)) as Record<string, any>
const queue = (await import(new URL("../../src/web/public/composer-queue.js", import.meta.url).href)) as Record<string, any>
const store = (await import(new URL("../../src/web/public/store.js", import.meta.url).href)) as Record<string, any>
const state = store.state as Record<string, any>
const els = store.els as Record<string, any>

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
  const rows = els.rows as { children: unknown[] }
  rows.children.length = 0
}

test("block events map to readable message quote refs with their own role", async () => {
  const app = await loadApp()
  const call = app.buildRow({ seq: 10, ts: "2026-01-02T03:04:00.000Z", type: "tool_call", data: { callId: "c1", name: "bash", args: { cmd: "echo hi" } } })
  assert.ok(call)
  const callRef = rowQuote.quoteRefOfRow(call.el)
  assert.equal(callRef.kind, "message")
  assert.equal(callRef.seq, 10)
  assert.equal(callRef.role, "tool")
  assert.match(callRef.text, /^tool bash /u)
  assert.match(callRef.text, /echo hi/u)
  const result = app.buildRow({ seq: 11, ts: "2026-01-02T03:04:01.000Z", type: "tool_result", data: { callId: "c1", name: "bash", ok: true, output: "hi" } })
  assert.equal(result, null, "a result reuses the call row")
  const merged = rowQuote.quoteRefOfRow(call.el)
  assert.equal(merged.seq, 10, "a merged tool row keeps the call seq the timeline already indexes")
  assert.match(merged.text, /echo hi/u)
  assert.match(merged.text, /→ hi$/u)
  const standalone = app.buildRow({ seq: 12, ts: "2026-01-02T03:04:02.000Z", type: "tool_result", data: { callId: "c2", name: "read", ok: false, output: "boom" } })
  assert.ok(standalone)
  assert.equal(rowQuote.quoteRefOfRow(standalone.el).text, "tool read → boom")
  const error = app.buildRow({ seq: 13, ts: "2026-01-02T03:04:03.000Z", type: "error", data: { message: "炸了" } })
  assert.equal(rowQuote.quoteRefOfRow(error!.el).role, "system")
  assert.equal(rowQuote.quoteRefOfRow(error!.el).text, "炸了")
  const compaction = app.buildRow({ seq: 14, ts: "2026-01-02T03:04:04.000Z", type: "compaction", data: { firstKeptSeq: 9 } })
  assert.equal(rowQuote.quoteRefOfRow(compaction!.el).text, "上下文已压缩 · 保留自 seq 9")
  const thoughtOnly = app.buildRow({ seq: 15, ts: "2026-01-02T03:04:05.000Z", type: "assistant_message", data: { text: "", thinking: "先检查亮暗主题再决定" } })
  assert.ok(thoughtOnly, "a thinking-only assistant row stays rendered")
  assert.equal(rowQuote.quoteRefOfRow(thoughtOnly.el).text, "先检查亮暗主题再决定", "a thinking-only row quotes its folded thinking text")
})

test("focus notices keep the focus quote while thinking rows quote their live text", async () => {
  const app = await loadApp()
  const notice = app.recordOf({ seq: 20, ts: "2026-01-02T03:04:05.000Z", type: "focus_notice", data: { focusId: "foc-1", kind: "done", title: "交付标题", summary: "摘要" } })
  assert.ok(notice)
  const focusRef = rowQuote.quoteRefOfRow(notice.el)
  assert.equal(focusRef.kind, "focus")
  assert.equal(focusRef.id, "foc-1")
  assert.equal(focusRef.title, "交付标题")
  const plain = app.recordOf({ seq: 21, ts: "2026-01-02T03:04:06.000Z", type: "focus_notice", data: { focusId: "", kind: "done", title: "无 focus", summary: "摘要" } })
  const plainRef = rowQuote.quoteRefOfRow(plain.el)
  assert.equal(plainRef.kind, "message")
  assert.equal(plainRef.role, "notice")
  assert.match(plainRef.text, /无 focus/u)
  const thinking = app.buildThinking()
  thinking.text.textContent = "先查登录页样式"
  const thinkingRef = rowQuote.quoteRefOfRow(thinking.row)
  assert.equal(thinkingRef.role, "thinking")
  assert.equal(thinkingRef.text, "先查登录页样式")
  assert.equal(thinkingRef.seq, null)
  thinking.row.__timelineSeq = 22
  assert.equal(rowQuote.quoteRefOfRow(thinking.row).seq, 22)
})

test("a streaming tool row has a quote control that follows its args and keeps one meta after upgrade", async () => {
  reset()
  const app = await loadApp()
  toolStream.applyToolStreamFrame({ sessionId: "s1", text: "", kind: "tool", reset: false, tool: { index: 0, callId: "stream-1", name: "bash", args: '{"cmd":"ec', chars: 11 } })
  const rows = els.rows.children as any[]
  const row = rows.find((child) => String(child.className).includes("row-tool-stream"))
  assert.ok(row)
  assert.equal(row.children.length, 2, "body and meta")
  const meta = row.querySelector(".row-meta")
  assert.equal(meta.children[0].className, "row-time row-time-reserve")
  assert.equal(meta.children[1].className, "row-quote-btn")
  assert.equal(meta.getAttribute("data-time-pending"), "true", "the streaming meta stays pending while its clock is reserved")
  assert.equal(meta.children[0].getAttribute("aria-hidden"), "true")
  assert.equal(meta.children[1].getAttribute("aria-hidden"), "true", "the quote control stays hidden with the pending clock")
  assert.equal(meta.children[1].getAttribute("tabindex"), "-1")
  assert.match(rowQuote.quoteRefOfRow(row).text, /tool bash/u)
  assert.match(rowQuote.quoteRefOfRow(row).text, /ec/u)
  toolStream.applyToolStreamFrame({ sessionId: "s1", text: "", kind: "tool", reset: false, tool: { index: 0, callId: "stream-1", name: "bash", args: '{"cmd":"echo"}', chars: 14 } })
  assert.match(rowQuote.quoteRefOfRow(row).text, /echo/u)
  app.appendEvents([{ seq: 30, ts: "2026-01-02T03:04:07.000Z", type: "tool_call", data: { callId: "stream-1", name: "bash", args: { cmd: "echo" } } }])
  assert.equal(row.querySelector(".row-time-reserve"), null)
  assert.equal(row.querySelectorAll(".row-time").length, 1)
  assert.equal(row.querySelectorAll(".row-meta").length, 1)
  assert.equal(row.children.length, 2)
  assert.equal(meta.getAttribute("data-time-pending"), "false", "the settled meta reveals clock and quote together")
  assert.notEqual(meta.children[0].textContent.trim(), "", "the settled clock is filled")
  assert.equal(meta.children[0].getAttribute("aria-hidden"), null)
  assert.equal(meta.children[1].getAttribute("aria-hidden"), null)
  assert.equal(meta.children[1].getAttribute("tabindex"), null)
  const upgraded = rowQuote.quoteRefOfRow(row)
  assert.equal(upgraded.seq, 30)
  assert.equal(upgraded.role, "tool")
  assert.match(upgraded.text, /tool bash/u)
  app.appendEvents([{ seq: 31, ts: "2026-01-02T03:04:08.000Z", type: "tool_result", data: { callId: "stream-1", name: "bash", ok: true, output: "done" } }])
  assert.match(rowQuote.quoteRefOfRow(row).text, /→ done$/u)
})

test("an empty clock keeps the quote control hidden until a real time replaces it", () => {
  reset()
  const doc = (globalThis as unknown as { document: { createElement: (tag: string) => any } }).document
  const row = doc.createElement("div")
  const empty = doc.createElement("time")
  empty.className = "row-time"
  const meta = rowQuote.placeQuoteClock(row, empty, { role: "assistant", text: "草稿" })
  const button = row.querySelector(".row-quote-btn")
  assert.equal(meta.getAttribute("data-time-pending"), "true")
  assert.equal(button.getAttribute("aria-hidden"), "true")
  assert.equal(button.getAttribute("tabindex"), "-1")
  const time = doc.createElement("time")
  time.className = "row-time"
  time.textContent = "12:34"
  const again = rowQuote.placeQuoteClock(row, time, { role: "assistant", text: "完成" })
  assert.equal(again, meta, "the pending meta node is reused")
  assert.equal(meta.getAttribute("data-time-pending"), "false")
  assert.equal(meta.children[0].textContent, "12:34")
  assert.equal(meta.children[0].className, "row-time")
  assert.equal(button.getAttribute("aria-hidden"), null)
  assert.equal(button.getAttribute("tabindex"), null)
  const hiddenRow = doc.createElement("div")
  const hiddenTime = doc.createElement("time")
  hiddenTime.className = "row-time"
  hiddenTime.textContent = "12:34"
  hiddenTime.hidden = true
  const hiddenMeta = rowQuote.placeQuoteClock(hiddenRow, hiddenTime, { role: "assistant", text: "隐藏" })
  assert.equal(hiddenMeta.getAttribute("data-time-pending"), "true")
  assert.equal(hiddenRow.querySelector(".row-quote-btn").getAttribute("aria-hidden"), "true")
})

test("quote blocks preserve non-message roles through send and parse", () => {
  const ref = quoteModel.makeMessageQuoteRef(44, "tool", "tool bash echo hi")
  const block = quoteModel.appendQuoteContext("看这个工具", [{ ...ref, detail: true }])
  assert.match(block, /seq:44 · role:tool/u)
  const parsed = quoteModel.parseQuoteContext(block.split("[引用]\n")[1])
  assert.equal(parsed[0].role, "tool")
  assert.equal(quoteModel.makeMessageQuoteRef(45, "bad role!", "x").role, "user")
})
