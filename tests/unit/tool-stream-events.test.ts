import assert from "node:assert/strict"
import { test } from "node:test"
import type { LlmDelta, LlmDeltaInfo } from "../../src/engine/durable.ts"
import { createChatCompletionsClient } from "../../src/engine/llm.ts"
import { phaseGateOf, turnHooks } from "../../src/engine/durable/phase.ts"
import { createTurnMeter } from "../../src/engine/turn-usage.ts"
import { toolStreamFragment } from "../../src/engine/tool-stream.ts"
import type { LlmToolStream } from "../../src/engine/types.ts"

const DONE = "data: [DONE]\n\n"
const REQUEST = { messages: [{ role: "user" as const, content: "hi" }] }

function dataLine(payload: unknown): string {
  return `data: ${JSON.stringify(payload)}\n\n`
}

function toolChunk(toolCalls: unknown[], finishReason?: string): string {
  return dataLine({
    choices: [
      {
        index: 0,
        delta: { tool_calls: toolCalls },
        ...(finishReason === undefined ? {} : { finish_reason: finishReason }),
      },
    ],
  })
}

function sse(parts: string[]): Response {
  const encoder = new TextEncoder()
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const part of parts) controller.enqueue(encoder.encode(part))
      controller.close()
    },
  })
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } })
}

function gatedSse(first: string, rest: string[], gapMs: number, gate: Promise<void>): Response {
  const encoder = new TextEncoder()
  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      controller.enqueue(encoder.encode(first))
      await gate
      for (const part of rest) {
        await new Promise((resolve) => setTimeout(resolve, gapMs))
        controller.enqueue(encoder.encode(part))
      }
      controller.close()
    },
  })
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } })
}

function erroringSse(first: string): Response {
  const encoder = new TextEncoder()
  let index = 0
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index === 0) {
        index = 1
        controller.enqueue(encoder.encode(first))
        return
      }
      controller.error(new Error("connection reset"))
    },
  })
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } })
}

function harness(
  responses: Array<Response | (() => Response)>,
  attempts = 2,
): { client: ReturnType<typeof createChatCompletionsClient>; calls: () => number } {
  const queue = [...responses]
  let calls = 0
  const client = createChatCompletionsClient({
    baseUrl: "http://fake.local/v1",
    model: "fake-model",
    apiKey: "test-key",
    fetch: async () => {
      calls += 1
      const next = queue.shift()
      if (next === undefined) throw new Error("fake fetch ran out of responses")
      return typeof next === "function" ? next() : next
    },
    sleep: async () => {},
    random: () => 0.5,
    attempts,
    baseDelayMs: 1,
  })
  return { client, calls: () => calls }
}

interface Sink {
  events: LlmToolStream[]
  calls: Array<{ text: string; info?: LlmDeltaInfo }>
  onDelta: LlmDelta
}

function collector(onTool?: (event: LlmToolStream) => void): Sink {
  const events: LlmToolStream[] = []
  const calls: Array<{ text: string; info?: LlmDeltaInfo }> = []
  const onDelta: LlmDelta = (text, info) => {
    calls.push({ text, ...(info === undefined ? {} : { info }) })
    if (info?.kind === "tool" && info.tool !== undefined) {
      events.push(info.tool)
      onTool?.(info.tool)
    }
  }
  return { events, calls, onDelta }
}

test("a slow fragmented tool call streams the first fragment immediately and ends with done", async () => {
  let release: () => void = () => undefined
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  let sawFirst: () => void = () => undefined
  const firstSeen = new Promise<void>((resolve) => {
    sawFirst = resolve
  })
  const argParts = ['{"text":', '"slow"', "}"]
  const fullArgs = argParts.join("")
  const firstChunk = toolChunk([
    { index: 0, id: "call_a", type: "function", function: { name: "recall", arguments: "" } },
  ])
  const rest = [
    ...argParts.map((part) => toolChunk([{ index: 0, function: { arguments: part } }])),
    toolChunk([], "tool_calls"),
    DONE,
  ]
  const fake = harness([gatedSse(firstChunk, rest, 130, gate)], 1)
  const sink = collector((event) => {
    if (event.index === 0 && event.name === "recall" && event.chars === 0) sawFirst()
  })
  const pending = fake.client.completeStream!(REQUEST, sink.onDelta)
  await firstSeen
  assert.equal(sink.events.length, 1, "the first fragment arrives before the arguments finish")
  const first = sink.events[0]!
  assert.equal(first.index, 0)
  assert.equal(first.callId, "call_a")
  assert.equal(first.name, "recall")
  assert.equal(first.args, "")
  assert.equal(first.chars, 0)
  assert.equal(first.done, undefined)
  release()
  const response = await pending
  const streaming = sink.events.filter((event) => !event.done && !event.cancelled)
  const pendingArgs = argParts.map((_, index) => argParts.slice(0, index + 1).join(""))
  assert.deepEqual(
    streaming.map((event) => [event.args, event.chars]),
    [["", 0], ...pendingArgs.map((args) => [args, args.length])],
    "intermediate tool deltas accumulate arguments and chars without losing earlier characters",
  )
  const done = sink.events.at(-1)!
  assert.equal(done.done, true)
  assert.equal(done.args, fullArgs)
  assert.equal(done.chars, fullArgs.length)
  assert.deepEqual(response.toolCalls, [{ callId: "call_a", name: "recall", args: { text: "slow" } }])
})

test("a tool call publishes an empty name first and republishes when the name arrives in pieces", async () => {
  const fullArgs = '{"q":1}'
  const fake = harness([
    sse([
      toolChunk([{ index: 0, id: "call_late", type: "function", function: { name: "", arguments: "" } }]),
      toolChunk([{ index: 0, function: { name: "rec" } }]),
      toolChunk([{ index: 0, function: { name: "all" } }]),
      toolChunk([{ index: 0, function: { arguments: fullArgs } }], "tool_calls"),
      DONE,
    ]),
  ], 1)
  const sink = collector()
  const response = await fake.client.completeStream!(REQUEST, sink.onDelta)
  const live = sink.events.filter((event) => !event.done && !event.cancelled)
  assert.equal(live[0]?.name, "", "the first fragment is published even with an empty name")
  assert.equal(live[0]?.callId, "call_late")
  assert.ok(live.some((event) => event.name === "rec"), "the partial name is published immediately")
  assert.ok(live.some((event) => event.name === "recall"), "the completed name is published immediately")
  const done = sink.events.at(-1)!
  assert.equal(done.done, true)
  assert.equal(done.name, "recall")
  assert.equal(done.args, fullArgs)
  assert.equal(done.chars, fullArgs.length)
  assert.deepEqual(response.toolCalls, [{ callId: "call_late", name: "recall", args: { q: 1 } }])
})

test("parallel tool calls keep independent index events", async () => {
  const longA = `{"text":"${"a".repeat(70)}"}`
  const longB = `{"text":"${"b".repeat(70)}"}`
  const fake = harness([
    sse([
      toolChunk([
        { index: 0, id: "call_a", type: "function", function: { name: "recall", arguments: "" } },
        { index: 1, id: "call_b", type: "function", function: { name: "focus_set", arguments: "" } },
      ]),
      toolChunk([{ index: 1, function: { arguments: longB } }]),
      toolChunk([{ index: 0, function: { arguments: longA } }]),
      toolChunk([], "tool_calls"),
      DONE,
    ]),
  ], 1)
  const sink = collector()
  const response = await fake.client.completeStream!(REQUEST, sink.onDelta)
  const live = sink.events.filter((event) => !event.done && !event.cancelled)
  assert.deepEqual(live.map((event) => event.index), [0, 1, 1, 0])
  assert.equal(live[0]?.name, "recall")
  assert.equal(live[1]?.name, "focus_set")
  assert.equal(live[2]?.args, longB)
  assert.equal(live[2]?.chars, longB.length)
  assert.equal(live[3]?.args, longA)
  assert.equal(live[3]?.chars, longA.length)
  assert.ok(sink.events.filter((event) => event.index === 0).every((event) => event.callId === "call_a" && event.name === "recall"))
  assert.ok(sink.events.filter((event) => event.index === 1).every((event) => event.callId === "call_b" && event.name === "focus_set"))
  const done = sink.events.filter((event) => event.done === true)
  assert.deepEqual(
    done.map((event) => [event.index, event.callId, event.args, event.chars]),
    [
      [0, "call_a", longA, longA.length],
      [1, "call_b", longB, longB.length],
    ],
  )
  assert.equal(response.toolCalls.length, 2)
  assert.equal(response.toolCalls[0]?.name, "recall")
  assert.equal(response.toolCalls[1]?.name, "focus_set")
  assert.equal(response.toolCalls[0]?.args.text, "a".repeat(70))
  assert.equal(response.toolCalls[1]?.args.text, "b".repeat(70))
})

test("an interrupted tool stream cancels emitted calls before retrying", async () => {
  const lostArgs = '{"text":"lost"'
  const okArgs = '{"text":"ok"}'
  const fake = harness([
    sse([
      toolChunk([{ index: 0, id: "call_lost", type: "function", function: { name: "recall", arguments: lostArgs } }]),
    ]),
    sse([
      toolChunk([
        { index: 0, id: "call_ok", type: "function", function: { name: "recall", arguments: okArgs } },
      ], "tool_calls"),
      DONE,
    ]),
  ], 2)
  const sink = collector()
  const response = await fake.client.completeStream!(REQUEST, sink.onDelta)
  assert.equal(fake.calls(), 2)
  const cancelled = sink.events.filter((event) => event.cancelled === true)
  assert.equal(cancelled.length, 1)
  const cancelledEvent = { ...cancelled[0] } as Record<string, unknown>
  assert.ok(Number.isFinite(Date.parse(String(cancelledEvent.startedAt))))
  delete cancelledEvent.startedAt
  assert.deepEqual(cancelledEvent, {
    index: 0,
    callId: "call_lost",
    name: "recall",
    args: lostArgs,
    chars: lostArgs.length,
    cancelled: true,
  })
  const done = sink.events.filter((event) => event.done === true)
  assert.equal(done.length, 1)
  assert.equal(done[0]?.callId, "call_ok")
  assert.equal(done[0]?.args, okArgs)
  assert.equal(done[0]?.chars, okArgs.length)
  assert.ok(sink.calls.some((entry) => entry.info?.reset === true && entry.info.resetReason === "retry"))
  assert.deepEqual(response.toolCalls, [{ callId: "call_ok", name: "recall", args: { text: "ok" } }])
})

test("a stream error after a tool fragment cancels the emitted call", async () => {
  const partialArgs = '{"text":"err"'
  const fake = harness([
    erroringSse(
      toolChunk([
        { index: 0, id: "call_err", type: "function", function: { name: "recall", arguments: partialArgs } },
      ]),
    ),
  ], 1)
  const sink = collector()
  await assert.rejects(() => fake.client.completeStream!(REQUEST, sink.onDelta), /connection reset/)
  assert.equal(sink.events.length, 2)
  assert.equal(sink.events[0]?.cancelled, undefined)
  const cancelledEvent = { ...sink.events[1] } as Record<string, unknown>
  assert.ok(Number.isFinite(Date.parse(String(cancelledEvent.startedAt))))
  delete cancelledEvent.startedAt
  assert.deepEqual(cancelledEvent, {
    index: 0,
    callId: "call_err",
    name: "recall",
    args: partialArgs,
    chars: partialArgs.length,
    cancelled: true,
  })
  assert.equal(sink.events.filter((event) => event.done === true).length, 0)
})

test("turn hooks forward tool deltas and the phase gate dedupes repeated phases", () => {
  const phases: Array<[string, string | undefined]> = []
  const deltas: Array<{ text: string; info?: LlmDeltaInfo }> = []
  const gate = phaseGateOf({ onPhase: (phase, tool) => phases.push([phase, tool]) })
  const counters = { steps: 0, emitted: false }
  const hooks = turnHooks(
    {
      onDelta: (text, info) => deltas.push({ text, ...(info === undefined ? {} : { info }) }),
      session: {} as never,
    },
    counters,
    gate,
    { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
    createTurnMeter(() => 0),
  )
  hooks.onRequestStart?.()
  const toolDelta = (name: string, args: string): LlmDeltaInfo => ({
    kind: "tool",
    tool: { index: 0, callId: "call_1", name, args, chars: args.length },
  })
  hooks.onDelta?.("", toolDelta("recall", ""))
  hooks.onDelta?.("", toolDelta("recall", '{"q":1}'))
  hooks.onDelta?.("", toolDelta("focus_set", ""))
  hooks.onDelta?.("", toolDelta("focus_set", "x"))
  assert.deepEqual(phases, [
    ["waiting", undefined],
    ["tool", "recall"],
    ["tool", "focus_set"],
  ])
  assert.equal(deltas.length, 4)
  assert.deepEqual(deltas.map((entry) => entry.info?.kind), ["tool", "tool", "tool", "tool"])
  assert.equal(deltas[1]?.info?.tool?.args, '{"q":1}')
  assert.equal(counters.emitted, false)
})

test("the phase gate normalizes tool names and restores the last phase after compacting", () => {
  const seen: Array<[string, string | undefined]> = []
  const gate = phaseGateOf({ onPhase: (phase, tool) => seen.push([phase, tool]) })
  gate.emit("writing", "recall")
  gate.emit("writing", undefined)
  gate.emit("tool", "")
  gate.emit("tool", undefined)
  gate.emit("tool", "recall")
  gate.emit("tool", "recall")
  gate.compacting(true)
  gate.compacting(false)
  assert.deepEqual(seen, [
    ["writing", undefined],
    ["tool", undefined],
    ["tool", "recall"],
    ["compacting", undefined],
    ["tool", "recall"],
  ])
})

test("tool stream fragments keep the last 480 characters and the full character count", () => {
  const events: LlmToolStream[] = []
  const onDelta: LlmDelta = (_text, info) => {
    if (info?.tool !== undefined) events.push(info.tool)
  }
  const long = `${"a".repeat(500)}${"b".repeat(200)}`
  const call = { id: "call_long", name: "write", arguments: long }
  toolStreamFragment(onDelta, 0, call, long, true)
  const event = events[0]!
  assert.equal(event.chars, long.length)
  assert.equal(event.args, `...${long.slice(-480)}`)
  assert.equal(event.args.startsWith("..."), true)
  assert.equal(event.args.slice(3), long.slice(-480))
})
