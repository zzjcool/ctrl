import assert from "node:assert/strict"
import { createServer } from "node:http"
import type { IncomingMessage, ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { test } from "node:test"
import { normalizeContext, type AssistantMessage, type Model, type TranscriptContext } from "@earendil-works/pi-ai"
import { createResponsesStreamSimple } from "../../src/runtime/responses-chain.ts"

function writeSse(response: ServerResponse, events: unknown[]): void {
  response.writeHead(200, { "content-type": "text/event-stream" })
  for (const event of events) response.write(`data: ${JSON.stringify(event)}\n\n`)
  response.write("data: [DONE]\n\n")
  response.end()
}

function textEvents(id: string, text: string, respId: string) {
  const item = {
    id,
    type: "message",
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text, annotations: [] }],
  }
  return [
    { type: "response.created", response: { id: respId, status: "in_progress" } },
    { type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } },
    {
      type: "response.content_part.added",
      item_id: id,
      output_index: 0,
      content_index: 0,
      part: { type: "output_text", text: "", annotations: [] },
    },
    { type: "response.output_text.delta", item_id: id, output_index: 0, content_index: 0, delta: text },
    {
      type: "response.content_part.done",
      item_id: id,
      output_index: 0,
      content_index: 0,
      part: { type: "output_text", text, annotations: [] },
    },
    { type: "response.output_item.done", output_index: 0, item },
    {
      type: "response.completed",
      response: {
        id: respId,
        status: "completed",
        output: [item],
        usage: {
          input_tokens: 10,
          input_tokens_details: { cached_tokens: 0 },
          output_tokens: 1,
          output_tokens_details: { reasoning_tokens: 0 },
          total_tokens: 11,
        },
      },
    },
  ]
}

async function withMock(
  handler: (index: number, body: Record<string, unknown>, response: ServerResponse) => void,
  run: (baseUrl: string, requests: Record<string, unknown>[]) => Promise<void>,
): Promise<void> {
  const requests: Record<string, unknown>[] = []
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const chunks: Buffer[] = []
    request.on("data", (chunk: Buffer) => chunks.push(chunk))
    request.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>
      requests.push(body)
      handler(requests.length - 1, body, response)
    })
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const port = (server.address() as AddressInfo).port
  try {
    await run(`http://127.0.0.1:${port}/v1`, requests)
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
}

function modelFor(baseUrl: string): Model<"openai-responses"> {
  return {
    id: "thinking-model",
    name: "thinking",
    api: "openai-responses",
    provider: "any-endpoint",
    baseUrl,
    reasoning: true,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128000,
    maxTokens: 4096,
  }
}

const REASONING_ITEM = {
  type: "reasoning",
  id: "rs_1",
  status: "completed",
  summary: [{ type: "summary_text", text: "previous thought" }],
}

function thinkingAssistant(timestamp: number): Record<string, unknown> {
  return {
    role: "assistant",
    content: [
      { type: "thinking", thinking: "previous thought", thinkingSignature: JSON.stringify(REASONING_ITEM) },
      { type: "text", text: "previous answer" },
    ],
    api: "openai-responses",
    provider: "any-endpoint",
    model: "thinking-model",
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: {} },
    stopReason: "stop",
    timestamp,
  }
}

function contextWith(messages: Array<Record<string, unknown>>): TranscriptContext {
  return normalizeContext({ systemPrompt: "You are a test.", tools: [], messages: messages as never })
}

function assistantMessageOf(result: AssistantMessage): Record<string, unknown> {
  return {
    role: "assistant",
    content: result.content,
    api: result.api,
    provider: result.provider,
    model: result.model,
    usage: result.usage,
    stopReason: result.stopReason,
    timestamp: result.timestamp,
    responseId: result.responseId,
  }
}

function options(sessionId: string) {
  return { apiKey: "test-key", sessionId, maxTokens: 64, headers: {} }
}

test("same-model reasoning items replay in full input and survive a chain restart", async () => {
  await withMock(
    (index, _body, response) => {
      writeSse(response, textEvents(`msg_${index}`, "ok", `resp_${index + 1}`))
    },
    async (baseUrl, requests) => {
      const model = modelFor(baseUrl)
      const history = [
        { role: "user", content: "first", timestamp: 1 },
        thinkingAssistant(2),
        { role: "user", content: "second", timestamp: 3 },
      ]
      const firstStream = createResponsesStreamSimple({ chainEnabled: () => true, env: {} })
      const first = await firstStream(model, contextWith(history), options("session-think")).result()
      assert.equal(first.stopReason, "stop")
      const fullInput = requests[0]?.input as Array<Record<string, unknown>>
      assert.equal(fullInput.some((item) => item.type === "reasoning" && item.id === "rs_1"), true)

      const next = await firstStream(
        model,
        contextWith([...history, assistantMessageOf(first), { role: "user", content: "third", timestamp: 4 }]),
        options("session-think"),
      ).result()
      assert.equal(next.stopReason, "stop")
      assert.equal(requests[1]?.previous_response_id, "resp_1")
      assert.deepEqual(requests[1]?.input, [{ role: "user", content: [{ type: "input_text", text: "third" }] }])

      const restarted = createResponsesStreamSimple({ chainEnabled: () => true, env: {} })
      const afterRestart = await restarted(
        model,
        contextWith([
          ...history,
          assistantMessageOf(first),
          { role: "user", content: "third", timestamp: 4 },
          assistantMessageOf(next),
          { role: "user", content: "fourth", timestamp: 5 },
        ]),
        options("session-think"),
      ).result()
      assert.equal(afterRestart.stopReason, "stop")
      assert.equal(requests[2]?.previous_response_id, undefined)
      const restartInput = requests[2]?.input as Array<Record<string, unknown>>
      assert.equal(restartInput.some((item) => item.type === "reasoning" && item.id === "rs_1"), true)
    },
  )
})

test("turning thinking replay off also stops response chain continuation", async () => {
  await withMock(
    (index, _body, response) => {
      writeSse(response, textEvents(`msg_${index}`, "ok", `resp_${index + 1}`))
    },
    async (baseUrl, requests) => {
      const model = modelFor(baseUrl)
      const history = [
        { role: "user", content: "first", timestamp: 1 },
        thinkingAssistant(2),
        { role: "user", content: "second", timestamp: 3 },
      ]
      const stream = createResponsesStreamSimple({ chainEnabled: () => true, env: { CTRL_REPLAY_THINKING: "off" } })
      const first = await stream(model, contextWith(history), options("session-off-chain")).result()
      assert.equal(first.stopReason, "stop")
      const second = await stream(
        model,
        contextWith([...history, assistantMessageOf(first), { role: "user", content: "third", timestamp: 4 }]),
        options("session-off-chain"),
      ).result()
      assert.equal(second.stopReason, "stop")
      assert.equal(requests[0]?.store, false)
      assert.equal(requests[1]?.store, false)
      assert.equal(requests[1]?.previous_response_id, undefined)
      assert.equal((requests[1]?.input as unknown[]).length > 2, true)
    },
  )
})
