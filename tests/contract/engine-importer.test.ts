import assert from "node:assert/strict"
import { test } from "node:test"
import { importEvents } from "../../src/engine/durable/import.ts"
import { enginePaths } from "../../src/engine/durable/paths.ts"
import { createSdkEngine } from "../../src/engine/engine-sdk.ts"
import type { EngineDelta, EngineSink, EngineTurnRequest } from "../../src/engine/port.ts"
import type { AgentRunResult, DurableAgentRunOptions } from "../../src/engine/sdk-agent.ts"
import type { LlmClient, SessionEvent, ToolCall } from "../../src/engine/types.ts"

function stamp(seq: number): string {
  return `2026-12-01T00:00:${String(seq).padStart(2, "0")}.000Z`
}

function user(seq: number, text: string): SessionEvent {
  return { id: `evt-${seq}`, seq, ts: stamp(seq), v: 1, type: "user_message", data: { text } }
}

function assistant(seq: number, text: string, toolCalls?: ToolCall[], thinking?: string): SessionEvent {
  return {
    id: `evt-${seq}`,
    seq,
    ts: stamp(seq),
    v: 1,
    type: "assistant_message",
    data: { text, ...(toolCalls === undefined ? {} : { toolCalls }), ...(thinking === undefined ? {} : { thinking }) },
  }
}

function toolCall(seq: number, callId: string, name: string, args: unknown): SessionEvent {
  return { id: `evt-${seq}`, seq, ts: stamp(seq), v: 1, type: "tool_call", data: { callId, name, args } }
}

function toolResult(seq: number, callId: string, name: string, ok: boolean, output: string): SessionEvent {
  return { id: `evt-${seq}`, seq, ts: stamp(seq), v: 1, type: "tool_result", data: { callId, name, ok, output } }
}

function pending(seq: number): SessionEvent {
  return { id: `evt-${seq}`, seq, ts: stamp(seq), v: 1, type: "assistant_pending", data: { model: "fake-model", step: 0 } }
}

function memoryWrite(seq: number): SessionEvent {
  return { id: `evt-${seq}`, seq, ts: stamp(seq), v: 1, type: "memory_write", data: { memoryId: "m1", kind: "fact", text: "remembered" } }
}

function memoryRecall(seq: number): SessionEvent {
  return { id: `evt-${seq}`, seq, ts: stamp(seq), v: 1, type: "memory_recall", data: { memoryIds: ["m1"], query: "q", text: "recalled" } }
}

function compaction(seq: number, summary: string, firstKeptSeq: number): SessionEvent {
  return { id: `evt-${seq}`, seq, ts: stamp(seq), v: 1, type: "compaction", data: { summary, firstKeptSeq } }
}

function failure(seq: number, message: string, fatal: boolean): SessionEvent {
  return { id: `evt-${seq}`, seq, ts: stamp(seq), v: 1, type: "error", data: { message, fatal } }
}

function call(callId: string, name: string, args: Record<string, unknown>): ToolCall {
  return { callId, name, args }
}

test("a whole turn imports as user, assistant and one merged tool result", () => {
  const { entries, stats } = importEvents([
    user(0, "查一下"),
    assistant(1, "", [call("c1", "search_context", { text: "hello" })]),
    toolCall(2, "c1", "search_context", { text: "hello" }),
    toolResult(3, "c1", "search_context", true, "hit hello"),
    assistant(4, "the answer", [], "thinking about it"),
  ])

  assert.deepEqual(
    entries.map((entry) => entry.type),
    ["user", "assistant", "toolResult", "assistant"],
  )
  assert.deepEqual(
    entries.map((entry) => entry.id),
    ["user-0", "assistant-1", "toolResult-2-c1", "assistant-4"],
  )
  const first = entries[1]
  assert.equal(first?.type, "assistant")
  assert.deepEqual(first?.type === "assistant" ? first.toolCalls : [], [call("c1", "search_context", { text: "hello" })])
  const merged = entries[2]
  assert.equal(merged?.type, "toolResult")
  assert.deepEqual(merged?.type === "toolResult" ? [merged.callId, merged.name, merged.isError, merged.output] : [], [
    "c1",
    "search_context",
    false,
    "hit hello",
  ])
  const thought = entries[3]
  assert.equal(thought?.type === "assistant" ? thought.thinking : undefined, "thinking about it")
  assert.equal(stats.entries, 4)
  assert.equal(stats.orphanToolResults, 0)
  assert.equal(stats.duplicateCalls, 0)
  assert.equal(stats.duplicateToolResults, 0)
  assert.equal(stats.danglingToolCalls, 0)
})

test("a tool result with no call behind it is dropped and counted", () => {
  const { entries, stats } = importEvents([user(0, "hi"), toolResult(1, "ghost", "bash", true, "output")])
  assert.deepEqual(
    entries.map((entry) => entry.id),
    ["user-0"],
  )
  assert.equal(stats.orphanToolResults, 1)
  assert.equal(stats.toolResult, 0)
})

test("a repeated callId and a repeated result each import once", () => {
  const { entries, stats } = importEvents([
    user(0, "hi"),
    toolCall(1, "c1", "bash", { command: "ls" }),
    toolCall(2, "c1", "bash", { command: "ls" }),
    toolResult(3, "c1", "bash", true, "a.txt"),
    toolResult(4, "c1", "bash", false, "second answer"),
  ])
  const results = entries.filter((entry) => entry.type === "toolResult")
  assert.equal(results.length, 1)
  assert.equal(results[0]?.type === "toolResult" ? results[0].output : "", "a.txt")
  assert.equal(stats.duplicateCalls, 1)
  assert.equal(stats.duplicateToolResults, 1)
  assert.equal(stats.orphanToolResults, 0)
})

test("a call with no result imports as an error result", () => {
  const { entries, stats } = importEvents([user(0, "hi"), toolCall(1, "c1", "bash", { command: "sleep" })])
  const only = entries[1]
  assert.equal(only?.type, "toolResult")
  assert.equal(only?.type === "toolResult" ? only.isError : false, true)
  assert.match(only?.type === "toolResult" ? only.output : "", /Interrupted before tool completion/u)
  assert.equal(stats.danglingToolCalls, 1)
  assert.equal(stats.duplicateCalls, 0)
})

test("tool calls carried by an assistant message import as one result each", () => {
  const { entries, stats } = importEvents([
    assistant(0, "", [call("c1", "bash", {}), call("c2", "bash", {})]),
    toolResult(1, "c2", "bash", true, "done"),
  ])
  assert.deepEqual(
    entries.map((entry) => entry.id),
    ["assistant-0", "toolResult-0-c1", "toolResult-0-c2"],
  )
  assert.equal(stats.danglingToolCalls, 1)
  assert.equal(stats.duplicateCalls, 0)
})

test("a compaction entry points its head at the entry it kept", () => {
  const { entries, stats } = importEvents([
    user(0, "old"),
    assistant(1, "old answer"),
    user(2, "kept"),
    compaction(3, "summary of the first two", 2),
  ])
  const entry = entries[3]
  assert.equal(entry?.type, "compaction")
  assert.equal(entry?.type === "compaction" ? entry.head : "", "user-2")
  assert.equal(entry?.type === "compaction" ? entry.firstKeptSeq : -1, 2)
  assert.equal(stats.compaction, 1)
})

test("a compaction head may point at a tool result event", () => {
  const { entries } = importEvents([
    user(0, "go"),
    assistant(1, "", [call("c1", "read", { path: "a" })]),
    toolCall(2, "c1", "read", { path: "a" }),
    toolResult(3, "c1", "read", true, "body"),
    compaction(4, "kept from the tool result", 3),
  ])
  const entry = entries.find((item) => item.type === "compaction")
  assert.equal(entry?.type === "compaction" ? entry.head : "missing", "toolResult-2-c1")
})

test("a compaction whose head was never turned into an entry keeps head undefined", () => {
  const { entries } = importEvents([user(0, "hi"), compaction(1, "summary", 7)])
  const entry = entries[1]
  assert.equal(entry?.type, "compaction")
  assert.equal(entry?.type === "compaction" ? entry.head : "missing", undefined)
})

test("an error event imports as a ctrl.error entry", () => {
  const { entries, stats } = importEvents([user(0, "hi"), failure(1, "LLM request failed: boom", true)])
  const entry = entries[1]
  assert.equal(entry?.type, "ctrl.error")
  assert.equal(entry?.type === "ctrl.error" ? entry.message : "", "LLM request failed: boom")
  assert.equal(entry?.type === "ctrl.error" ? entry.fatal : false, true)
  assert.equal(stats.error, 1)
})

test("pending markers, memory writes and memory recalls stay out of the entries", () => {
  const { entries, stats } = importEvents([pending(0), memoryWrite(1), memoryRecall(2), user(3, "hi")])
  assert.deepEqual(
    entries.map((entry) => entry.type),
    ["user"],
  )
  assert.equal(stats.skippedPending, 1)
  assert.equal(stats.skippedMemoryWrites, 1)
  assert.equal(stats.skippedMemoryRecalls, 1)
  assert.equal(stats.events, 4)
})

test("importing the same log twice, in any order, gives the same entries", () => {
  const log = [
    user(0, "查一下"),
    assistant(1, "", [call("c1", "search_context", { text: "hello" })]),
    toolCall(2, "c1", "search_context", { text: "hello" }),
    toolResult(3, "c1", "search_context", true, "hit hello"),
    pending(4),
    memoryRecall(5),
    compaction(6, "summary", 2),
    failure(7, "LLM request failed: boom", false),
  ]
  const first = importEvents(log)
  const second = importEvents(log)
  const reversed = importEvents([...log].reverse())
  assert.deepEqual(first, second)
  assert.deepEqual(first, reversed)
})

test("the durable paths live under the agent home", () => {
  const paths = enginePaths("/home/agent")
  assert.equal(paths.home, "/home/agent")
  assert.equal(paths.dir, "/home/agent/durable")
  assert.equal(paths.database, "/home/agent/durable/engine.sqlite")
  assert.equal(paths.engineFile, "/home/agent/durable/engine.json")
  assert.equal(paths.projectionFile, "/home/agent/durable/projection.json")
})

function fakeSink(events: SessionEvent[]): EngineSink {
  const append = (): SessionEvent => {
    throw new Error("the fake runAgent reads the sink, it never appends to it")
  }
  return {
    sessionId: "main",
    events: () => events,
    appendUserMessage: append,
    appendAssistantMessage: append,
    appendAssistantPending: append,
    appendToolCall: append,
    appendToolResult: append,
    appendMemoryWrite: append,
    appendCompaction: append,
    appendError: append,
  }
}

function fakeLlm(): LlmClient {
  return {
    model: "fake-model",
    complete: async () => ({ text: "unused", toolCalls: [], usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 }, finishReason: "stop" }),
  }
}

function runResult(sessionId: string): AgentRunResult {
  return {
    sessionId,
    reply: "hello",
    steps: 1,
    toolCalls: 0,
    memoriesWritten: [],
    memoriesRecalled: [],
    compacted: true,
    usage: { promptTokens: 3, completionTokens: 4, totalTokens: 7, cacheReadTokens: 2 },
  }
}

async function collect(stream: AsyncIterable<EngineDelta>): Promise<EngineDelta[]> {
  const deltas: EngineDelta[] = []
  for await (const delta of stream) deltas.push(delta)
  return deltas
}

function request(sink: EngineSink, extra: Partial<EngineTurnRequest> = {}): EngineTurnRequest {
  return { sink, input: "问一句", llm: fakeLlm(), tools: [], ...extra }
}

test("the sdk port hands the turn to runAgent and streams the deltas it reports", async () => {
  const seen: DurableAgentRunOptions[] = []
  const passthrough: string[] = []
  const port = createSdkEngine({
    runAgent: async (options) => {
      seen.push(options)
      options.onDelta?.("hel")
      options.onDelta?.("lo", { kind: "thinking" })
      options.onDelta?.("", { reset: true })
      return runResult(options.sessionId)
    },
  })
  const sink = fakeSink([user(0, "问一句")])
  const handle = port.open(request(sink, { onDelta: (text) => passthrough.push(text) }))
  const draining = collect(port.stream(handle))
  const result = await port.submit(handle)
  const deltas = await draining

  assert.equal(result.reply, "hello")
  assert.equal(seen.length, 1)
  assert.equal(seen[0]?.sessionId, "main")
  assert.equal(seen[0]?.input, "问一句")
  assert.equal(seen[0]?.session, sink)
  assert.deepEqual(passthrough, ["hel", "lo", ""])
  assert.deepEqual(deltas, [
    { text: "hel", kind: "text", reset: false },
    { text: "lo", kind: "thinking", reset: false },
    { text: "", kind: "text", reset: true },
  ])
  assert.deepEqual(port.usage(handle), { promptTokens: 3, completionTokens: 4, totalTokens: 7, cacheReadTokens: 2 })
  assert.deepEqual(port.context(handle), { sessionId: "main", eventCount: 1, lastSeq: 0, compacted: true })
})

test("usage and context start empty and the turn reads the sink's own session id", () => {
  const port = createSdkEngine({ runAgent: async (options) => runResult(options.sessionId) })
  const sink = { ...fakeSink([user(0, "hi"), user(1, "again")]), sessionId: "session-7" }
  const handle = port.open(request(sink))
  assert.equal(handle.sessionId, "session-7")
  assert.deepEqual(port.usage(handle), { promptTokens: 0, completionTokens: 0, totalTokens: 0, cacheReadTokens: 0 })
  assert.deepEqual(port.context(handle), { sessionId: "session-7", eventCount: 2, lastSeq: 1, compacted: false })
})

test("aborting a handle aborts the signal runAgent was given", async () => {
  let aborted = false
  const port = createSdkEngine({
    runAgent: async (options) => {
      aborted = options.signal?.aborted === true
      return runResult(options.sessionId)
    },
  })
  const handle = port.open(request(fakeSink([])))
  port.abort(handle, "user pressed stop")
  await port.submit(handle)
  assert.equal(aborted, true)
})

test("a signal the caller already aborted reaches runAgent aborted", async () => {
  let aborted = false
  const port = createSdkEngine({
    runAgent: async (options) => {
      aborted = options.signal?.aborted === true
      return runResult(options.sessionId)
    },
  })
  const controller = new AbortController()
  controller.abort()
  const handle = port.open(request(fakeSink([]), { signal: controller.signal }))
  await port.submit(handle)
  assert.equal(aborted, true)
})

test("a failing runAgent fails the stream and the submit", async () => {
  const port = createSdkEngine({
    runAgent: async () => {
      throw new Error("LLM request failed: boom")
    },
  })
  const handle = port.open(request(fakeSink([])))
  const draining = collect(port.stream(handle))
  await assert.rejects(port.submit(handle), /LLM request failed: boom/u)
  await assert.rejects(draining, /LLM request failed: boom/u)
})
