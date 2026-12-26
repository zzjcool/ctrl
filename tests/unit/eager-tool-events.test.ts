import assert from "node:assert/strict"
import { test } from "node:test"
import type { LlmCompleteRequest, LlmDelta, LlmReadyToolCall, LlmToolCallStart } from "../../src/engine/types.ts"
import { createChatCompletionsClient } from "../../src/engine/llm.ts"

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

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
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

function gatedSse(prefix: string[], gate: Promise<void>, rest: string[]): Response {
  const encoder = new TextEncoder()
  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      for (const part of prefix) controller.enqueue(encoder.encode(part))
      await gate
      for (const part of rest) {
        await sleep(5)
        controller.enqueue(encoder.encode(part))
      }
      controller.close()
    },
  })
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } })
}

test("a tool call reports ready as soon as its streamed arguments finish, before later calls arrive", async () => {
  let release: () => void = () => undefined
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const started: LlmToolCallStart[] = []
  const ready: LlmReadyToolCall[] = []
  let finished = false
  let sawReady: () => void = () => undefined
  const readyA = new Promise<void>((resolve) => {
    sawReady = resolve
  })
  const client = createChatCompletionsClient({
    baseUrl: "http://fake.local/v1",
    model: "fake-model",
    apiKey: "test-key",
    attempts: 1,
    fetch: async () =>
      gatedSse(
        [
          toolChunk([{ index: 0, id: "call_a", type: "function", function: { name: "tool_a", arguments: '{"q":' } }]),
          toolChunk([{ index: 0, function: { arguments: '"a"}' } }]),
        ],
        gate,
        [
          toolChunk([{ index: 1, id: "call_b", type: "function", function: { name: "tool_b", arguments: '{"q":"b"}' } }], "tool_calls"),
          dataLine({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }),
          "data: [DONE]\n\n",
        ],
      ),
  })
  const request: LlmCompleteRequest = {
    ...REQUEST,
    onToolCallStart: (call) => started.push(call),
    onToolCallReady: (call) => {
      ready.push(call)
      if (call.callId === "call_a") sawReady()
    },
  }
  const onDelta: LlmDelta = () => {}
  const pending = client.completeStream!(request, onDelta)
  const early = await Promise.race([readyA.then(() => true), sleep(400).then(() => false)])
  const readyBeforeLaterCall = !finished && ready.length === 1 && ready[0]?.callId === "call_a"
  release()
  const response = await pending
  finished = true
  assert.equal(early, true, "call_a became ready while the stream was still open")
  assert.equal(readyBeforeLaterCall, true, "only call_a was ready before the later tool call arrived")
  assert.deepEqual(ready, [
    { index: 0, callId: "call_a", name: "tool_a", args: { q: "a" } },
    { index: 1, callId: "call_b", name: "tool_b", args: { q: "b" } },
  ])
  assert.equal(started.some((call) => call.callId === "call_a" && call.name === "tool_a"), true)
  assert.equal(response.toolCalls.length, 2)
  assert.deepEqual(response.toolCalls[0]?.args, { q: "a" })
  assert.deepEqual(response.toolCalls[1]?.args, { q: "b" })
})

test("a tool call with incomplete arguments never reports ready", async () => {
  const ready: LlmReadyToolCall[] = []
  const client = createChatCompletionsClient({
    baseUrl: "http://fake.local/v1",
    model: "fake-model",
    apiKey: "test-key",
    attempts: 1,
    fetch: async () =>
      sse([
        toolChunk([{ index: 0, id: "call_bad", type: "function", function: { name: "tool_a", arguments: '{"q":' } }], "tool_calls"),
        "data: [DONE]\n\n",
      ]),
  })
  const response = await client.completeStream!({ ...REQUEST, onToolCallReady: (call) => ready.push(call) }, () => {})
  assert.deepEqual(ready, [])
  assert.equal(response.toolCalls[0]?.argError?.kind, "invalid_json")
})

test("a failed stream discards eager tool calls before the client retries", async () => {
  let calls = 0
  const discarded: string[] = []
  const ready: LlmReadyToolCall[] = []
  const client = createChatCompletionsClient({
    baseUrl: "http://fake.local/v1",
    model: "fake-model",
    apiKey: "test-key",
    attempts: 2,
    baseDelayMs: 1,
    sleep: async () => {},
    fetch: async () => {
      calls += 1
      if (calls === 1) {
        const encoder = new TextEncoder()
        let sent = false
        const body = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (!sent) {
              sent = true
              controller.enqueue(
                encoder.encode(
                  toolChunk([{ index: 0, id: "call_lost", type: "function", function: { name: "tool_a", arguments: '{"q":"lost"}' } }]),
                ),
              )
              return
            }
            controller.error(new Error("connection reset"))
          },
        })
        return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } })
      }
      return sse([
        toolChunk([{ index: 0, id: "call_ok", type: "function", function: { name: "tool_a", arguments: '{"q":"ok"}' } }], "tool_calls"),
        "data: [DONE]\n\n",
      ])
    },
  })
  const response = await client.completeStream!(
    {
      ...REQUEST,
      onToolCallReady: (call) => ready.push(call),
      onToolCallsDiscard: (reason) => discarded.push(reason),
    },
    () => {},
  )
  assert.equal(calls, 2)
  assert.deepEqual(discarded, ["error"])
  assert.deepEqual(ready.map((call) => call.callId), ["call_lost", "call_ok"])
  assert.deepEqual(response.toolCalls.map((call) => [call.callId, call.args]), [["call_ok", { q: "ok" }]])
})
