import assert from "node:assert/strict"
import { test } from "node:test"
import { loadApp, type FakeElement } from "./app-module.ts"
import { makeToolResult } from "../../src/engine/log.ts"
import { EVENT_VERSION } from "../../src/engine/event-version.ts"
import { isSessionEventShape } from "../../src/kernel/events/schema.ts"
import { projectCards } from "../../src/server/cards.ts"
import { clearToolStreams, noteToolExecution, noteToolStream, toolTimingSnapshot } from "../../src/server/tool-timing.ts"

await loadApp()
const cards = (await import(new URL("../../src/web/public/cards.js", import.meta.url).href)) as Record<string, any>
const { state } = (await import(new URL("../../src/web/public/store.js", import.meta.url).href)) as Record<string, any>

function durationText(card: Record<string, any>): string {
  const el = card.durEl as FakeElement
  return String(el.getAttribute("data-text") ?? "")
}

test("two phase timer counts preparation, resets to zero on execution start and freezes server duration", () => {
  state.tools.clear()
  state.toolExecutions = new Map()
  const card = cards.createCard("test_tool") as Record<string, any>
  state.tools.set("call-two-phase", card)
  cards.setCardStreaming(card, true, { startedAt: "2026-01-01T00:00:00.000Z", serverNow: "2026-01-01T00:00:02.400Z" })
  assert.equal(card.root.dataset.state, "streaming")
  assert.equal(card.stateEl.textContent, "生成中")
  assert.equal(card.phase, "streaming")
  assert.equal(durationText(card), "2.4s")
  assert.equal(card.duration.running, true)

  cards.fillCall(card, { callId: "call-two-phase", name: "test_tool", args: { ms: 500 } }, "2026-01-01T00:00:02.500Z")
  assert.equal(card.phase, "prepare")
  assert.equal(card.root.dataset.state, "streaming")
  assert.equal(card.stateEl.textContent, "准备中")
  assert.equal(card.outStreamingEl.textContent, "等待执行…")
  assert.equal(durationText(card), "2.4s")
  assert.equal(card.timerStarted, true)

  cards.applyToolExecutionFrame({
    phase: "start",
    callId: "call-two-phase",
    name: "test_tool",
    startedAt: "2026-01-01T00:00:02.500Z",
    serverNow: "2026-01-01T00:00:02.500Z",
  })
  assert.equal(card.phase, "execute")
  assert.equal(card.root.dataset.state, "running")
  assert.equal(card.stateEl.textContent, "运行中")
  assert.equal(card.outStreamingEl.textContent, "正在执行…")
  assert.equal(durationText(card), "0ms")
  assert.equal(card.duration.running, true)
  assert.ok(card.prepMs >= 2300, `preparation time kept ${card.prepMs}`)

  cards.finishCard(card, { callId: "call-two-phase", name: "test_tool", ok: true, output: "done", durationMs: 500 }, "2026-01-01T00:00:03.100Z")
  assert.equal(card.phase, "done")
  assert.equal(card.root.dataset.state, "ok")
  assert.equal(card.stateEl.textContent, "已完成")
  assert.equal(durationText(card), "500ms")
  assert.equal(card.durEl.textContent, "500ms")
  assert.equal(card.duration.running, false)
  assert.ok(card.prepMs >= 2300, `preparation time survives finish ${card.prepMs}`)
})

test("historical cards freeze execution duration inside the card frame without running timers", () => {
  const card = cards.createCard("read_file") as Record<string, any>
  cards.callInto(card, { callId: "call-history", name: "read_file", args: { path: "a" } }, "2026-01-01T00:00:00.000Z", { historical: true })
  cards.resultInto(card, {
    callId: "call-history",
    name: "read_file",
    ok: true,
    output: "ok",
    durationMs: 640,
    startedAt: "2026-01-01T00:00:04.360Z",
    endedAt: "2026-01-01T00:00:05.000Z",
  }, "2026-01-01T00:00:05.000Z", { historical: true })
  assert.equal(card.root.dataset.state, "ok")
  assert.equal(card.stateEl.textContent, "已完成")
  assert.equal(durationText(card), "640ms")
  assert.equal(card.durEl.textContent, "640ms")
  assert.equal(card.duration.running, false)
  assert.equal(card.timerStarted, false)
})

test("execution start received before the official card resumes from the server elapsed offset", () => {
  state.tools.clear()
  state.toolExecutions = new Map()
  cards.applyToolExecutionFrame({
    phase: "start",
    callId: "call-resume",
    name: "bash",
    startedAt: "2026-01-01T00:00:00.000Z",
    serverNow: "2026-01-01T00:00:01.500Z",
  })
  const card = cards.createCard("bash") as Record<string, any>
  state.tools.set("call-resume", card)
  cards.fillCall(card, { callId: "call-resume", name: "bash", args: { cmd: "sleep" } }, "2026-01-01T00:00:01.500Z")
  assert.equal(card.phase, "execute")
  assert.equal(card.root.dataset.state, "running")
  assert.equal(card.stateEl.textContent, "运行中")
  assert.equal(durationText(card), "1.5s")
  assert.equal(card.timerStarted, true)
  cards.finishCard(card, { callId: "call-resume", name: "bash", ok: true, output: "ok", durationMs: 500 }, "2026-01-01T00:00:02.000Z")
  assert.equal(durationText(card), "500ms")
})

test("server projection and event schema preserve authoritative tool execution duration", () => {
  const draft = makeToolResult({
    callId: "call-dur",
    name: "search_context",
    ok: true,
    output: "hi",
    durationMs: 499.6,
    startedAt: "2026-01-01T00:00:04.500Z",
    endedAt: "2026-01-01T00:00:05.000Z",
  })
  assert.equal(draft.data.durationMs, 500)
  assert.equal(draft.data.startedAt, "2026-01-01T00:00:04.500Z")
  assert.equal(draft.data.endedAt, "2026-01-01T00:00:05.000Z")
  const event = { ...draft, id: "evt-dur", seq: 2, ts: "2026-01-01T00:00:05.000Z", v: EVENT_VERSION }
  assert.equal(isSessionEventShape(event), true)
  const call = {
    id: "evt-call",
    seq: 1,
    ts: "2026-01-01T00:00:00.000Z",
    v: EVENT_VERSION,
    type: "tool_call",
    data: { callId: "call-dur", name: "search_context", args: { query: "x" } },
  }
  const projected = projectCards([call, event] as any)
  assert.equal(projected.length, 1)
  assert.equal(projected[0]?.kind, "tool")
  assert.equal(projected[0]?.durationMs, 500)
})

test("server timing snapshot tracks active tool streams and executions across reconnects", () => {
  const ctx = {}
  noteToolStream(ctx, {
    index: 0,
    callId: "stream-1",
    name: "preview",
    args: '{"file":',
    chars: 9,
    startedAt: "2026-01-01T00:00:00.000Z",
  })
  let snapshot = toolTimingSnapshot(ctx)
  assert.equal(snapshot.toolStreams.length, 1)
  assert.equal(snapshot.toolStreams[0]?.startedAt, "2026-01-01T00:00:00.000Z")
  noteToolExecution(ctx, {
    phase: "start",
    callId: "stream-1",
    name: "preview",
    startedAt: "2026-01-01T00:00:03.000Z",
    serverNow: "2026-01-01T00:00:03.000Z",
  })
  snapshot = toolTimingSnapshot(ctx)
  assert.equal(snapshot.toolStreams.length, 0)
  assert.equal(snapshot.toolExecutions.length, 1)
  assert.equal(snapshot.toolExecutions[0]?.callId, "stream-1")
  assert.equal(snapshot.toolExecutions[0]?.serverNow, snapshot.now)
  noteToolExecution(ctx, { phase: "end", callId: "stream-1", name: "preview", startedAt: "2026-01-01T00:00:03.000Z" })
  assert.equal(toolTimingSnapshot(ctx).toolExecutions.length, 0)
  noteToolStream(ctx, { index: 1, callId: "stream-2", name: "preview", args: "", chars: 0 })
  clearToolStreams(ctx)
  assert.equal(toolTimingSnapshot(ctx).toolStreams.length, 0)
})
