import assert from "node:assert/strict"
import { createServer } from "node:http"
import type { IncomingMessage, ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import {
  normalizeContext,
  type AssistantMessage,
  type Model,
  type Tool,
  type TranscriptContext,
} from "@earendil-works/pi-ai"
import { memoryDbPath, openMemoryDb } from "../../src/memory/db.ts"
import { closeLlmHttpLogCache, readLlmHttpErrorAggregates } from "../../src/memory/llm-http.ts"
import { createResponsesStreamSimple, responsesChainEnabled } from "../../src/runtime/responses-chain.ts"
import { rmTreeSync } from "../support/scratch.ts"

const PING_TOOL: Tool = {
  name: "ping",
  description: "Ping the server and return pong",
  parameters: {
    type: "object",
    properties: { word: { type: "string" } },
    required: ["word"],
    additionalProperties: false,
  },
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

function toolEvents(callId: string, itemId: string, respId: string) {
  const args = '{"word":"hello"}'
  const item = {
    type: "function_call",
    id: itemId,
    call_id: callId,
    name: "ping",
    arguments: args,
    status: "completed",
  }
  return [
    { type: "response.created", response: { id: respId, status: "in_progress" } },
    {
      type: "response.output_item.added",
      output_index: 0,
      item: { ...item, arguments: "", status: "in_progress" },
    },
    { type: "response.function_call_arguments.delta", item_id: itemId, output_index: 0, delta: args },
    { type: "response.function_call_arguments.done", item_id: itemId, output_index: 0, arguments: args },
    { type: "response.output_item.done", output_index: 0, item },
    {
      type: "response.completed",
      response: {
        id: respId,
        status: "completed",
        output: [item],
        usage: {
          input_tokens: 12,
          input_tokens_details: { cached_tokens: 0 },
          output_tokens: 3,
          output_tokens_details: { reasoning_tokens: 0 },
          total_tokens: 15,
        },
      },
    },
  ]
}

function writeSse(response: ServerResponse, events: unknown[]): void {
  response.writeHead(200, { "content-type": "text/event-stream" })
  for (const event of events) response.write(`data: ${JSON.stringify(event)}\n\n`)
  response.write("data: [DONE]\n\n")
  response.end()
}

function writeError(response: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  response.writeHead(status, { "content-type": "application/json", ...headers })
  response.end(JSON.stringify(body))
}

interface MockRequest {
  body: Record<string, unknown>
}

async function withMock(
  handler: (index: number, request: Record<string, unknown>, response: ServerResponse) => void,
  run: (baseUrl: string, requests: MockRequest[]) => Promise<void>,
): Promise<void> {
  const requests: MockRequest[] = []
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const chunks: Buffer[] = []
    request.on("data", (chunk: Buffer) => chunks.push(chunk))
    request.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>
      requests.push({ body })
      try {
        handler(requests.length - 1, body, response)
      } catch (error) {
        response.writeHead(500, { "content-type": "text/plain" })
        response.end(String(error))
      }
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
    id: "test-responses-model",
    name: "test",
    api: "openai-responses",
    provider: "any-endpoint",
    baseUrl,
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128000,
    maxTokens: 4096,
  }
}

function contextWith(
  messages: Array<Record<string, unknown>>,
  systemPrompt = "You are a test.",
  tools: Tool[] = [PING_TOOL],
): TranscriptContext {
  return normalizeContext({
    systemPrompt,
    tools,
    messages: messages as never,
  })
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

function requestOptions(sessionId: string, extra: Record<string, unknown> = {}) {
  return {
    apiKey: "test-key",
    sessionId,
    maxTokens: 64,
    headers: {},
    ...extra,
  }
}

test("previous_response_id continues the same session with only new input items", async () => {
  await withMock(
    (index, _body, response) => {
      writeSse(response, textEvents(index === 0 ? "msg_1" : "msg_2", "ok", `resp_${index + 1}`))
    },
    async (baseUrl, requests) => {
      const stream = createResponsesStreamSimple({ chainEnabled: () => true, env: {} })
      const model = modelFor(baseUrl)
      const ctx1 = contextWith([{ role: "user", content: "first", timestamp: 1 }])
      const first = await stream(model, ctx1, requestOptions("session-a")).result()
      assert.equal(first.stopReason, "stop")
      assert.equal(first.responseId, "resp_1")

      const ctx2 = contextWith([
        { role: "user", content: "first", timestamp: 1 },
        assistantMessageOf(first),
        { role: "user", content: "second", timestamp: 2 },
      ])
      const second = await stream(model, ctx2, requestOptions("session-a")).result()
      assert.equal(second.stopReason, "stop")

      assert.equal(requests.length, 2)
      assert.equal(requests[0]?.body.store, true)
      assert.equal(requests[0]?.body.previous_response_id, undefined)
      assert.equal(requests[1]?.body.store, true)
      assert.equal(requests[1]?.body.previous_response_id, "resp_1")
      assert.deepEqual(requests[1]?.body.input, [
        { role: "user", content: [{ type: "input_text", text: "second" }] },
      ])
    },
  )
})

test("tool call output is stripped and only the tool result is appended", async () => {
  await withMock(
    (index, _body, response) => {
      if (index === 0) writeSse(response, toolEvents("call_1", "fc_1", "resp_tool_1"))
      else writeSse(response, textEvents("msg_2", "done", "resp_tool_2"))
    },
    async (baseUrl, requests) => {
      const stream = createResponsesStreamSimple({ chainEnabled: () => true, env: {} })
      const model = modelFor(baseUrl)
      const ctx1 = contextWith([{ role: "user", content: "call ping", timestamp: 1 }])
      const first = await stream(model, ctx1, requestOptions("session-tool")).result()
      assert.equal(first.stopReason, "toolUse")
      const toolCall = first.content.find((block) => block.type === "toolCall")
      assert.ok(toolCall !== undefined)
      assert.equal(toolCall.id, "call_1|fc_1")

      const ctx2 = contextWith([
        { role: "user", content: "call ping", timestamp: 1 },
        assistantMessageOf(first),
        {
          role: "toolResult",
          toolCallId: toolCall.id,
          toolName: "ping",
          content: [{ type: "text", text: "pong" }],
          isError: false,
          timestamp: 2,
        },
      ])
      const second = await stream(model, ctx2, requestOptions("session-tool")).result()
      assert.equal(second.stopReason, "stop")
      assert.equal(requests.length, 2)
      assert.equal(requests[1]?.body.previous_response_id, "resp_tool_1")
      assert.deepEqual(requests[1]?.body.input, [
        { type: "function_call_output", call_id: "call_1", output: "pong" },
      ])
    },
  )
})

test("compaction or system prompt change resets the chain to a full request", async () => {
  await withMock(
    (index, _body, response) => {
      writeSse(response, textEvents(`msg_${index + 1}`, "ok", `resp_c_${index + 1}`))
    },
    async (baseUrl, requests) => {
      const stream = createResponsesStreamSimple({ chainEnabled: () => true, env: {} })
      const model = modelFor(baseUrl)
      const first = await stream(
        model,
        contextWith([{ role: "user", content: "old one", timestamp: 1 }]),
        requestOptions("session-compact"),
      ).result()
      const secondContext = contextWith([
        { role: "user", content: "compacted summary", timestamp: 2 },
      ])
      const second = await stream(model, secondContext, requestOptions("session-compact")).result()
      assert.equal(second.stopReason, "stop")
      assert.equal(requests.length, 2)
      assert.equal(requests[1]?.body.previous_response_id, undefined)
      assert.equal(requests[1]?.body.store, true)
      const input = requests[1]?.body.input as Array<Record<string, unknown>>
      assert.equal(input.length, 2, "full developer + user input is resent")
      assert.equal(input.some((item) => String(JSON.stringify(item)).includes("compacted summary")), true)

      const third = await stream(
        model,
        contextWith([
          { role: "user", content: "compacted summary", timestamp: 2 },
          assistantMessageOf(second),
          { role: "user", content: "after compaction", timestamp: 3 },
        ]),
        requestOptions("session-compact"),
      ).result()
      assert.equal(third.stopReason, "stop")
      assert.equal(requests[2]?.body.previous_response_id, "resp_c_2")
      assert.deepEqual(requests[2]?.body.input, [
        { role: "user", content: [{ type: "input_text", text: "after compaction" }] },
      ])
    },
  )
})

test("a 429 retry discards the chain and resends the full input", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ctrl-responses-chain-db-"))
  const dbPath = memoryDbPath(dir)
  const seeded = openMemoryDb(dbPath)
  seeded.close()
  closeLlmHttpLogCache()
  try {
    await withMock(
      (index, _body, response) => {
        if (index === 0) writeSse(response, textEvents("msg_1", "first", "resp_retry_1"))
        else if (index === 1) writeError(response, 429, { error: { code: 14003, message: "rate limited" } })
        else writeSse(response, textEvents("msg_2", "recovered", "resp_retry_3"))
      },
      async (baseUrl, requests) => {
        const stream = createResponsesStreamSimple({ chainEnabled: () => true, env: {}, memoryDbPath: dbPath })
        const model = modelFor(baseUrl)
        const first = await stream(
          model,
          contextWith([{ role: "user", content: "first", timestamp: 1 }]),
          requestOptions("session-retry"),
        ).result()
        assert.equal(first.stopReason, "stop")

        const ctx2 = contextWith([
          { role: "user", content: "first", timestamp: 1 },
          assistantMessageOf(first),
          { role: "user", content: "retry me", timestamp: 2 },
        ])
        const second = await stream(
          model,
          ctx2,
          requestOptions("session-retry", { maxRetries: 1 }),
        ).result()
        assert.equal(second.stopReason, "stop")
        assert.equal(requests.length, 3)
        assert.equal(requests[1]?.body.previous_response_id, "resp_retry_1")
        assert.deepEqual(requests[1]?.body.input, [
          { role: "user", content: [{ type: "input_text", text: "retry me" }] },
        ])
        assert.equal(requests[2]?.body.previous_response_id, undefined)
        assert.equal(requests[2]?.body.store, true)
        assert.equal((requests[2]?.body.input as unknown[]).length, 4)
      },
    )
    const db = openMemoryDb(dbPath)
    try {
      const events = db
        .prepare("SELECT status, is_429, attempt, retries, error_code FROM llm_http_events ORDER BY rowid ASC")
        .all() as Array<Record<string, unknown>>
      assert.deepEqual(
        events.map((row) => ({ ...row })),
        [
          { status: 200, is_429: 0, attempt: 1, retries: 0, error_code: null },
          { status: 429, is_429: 1, attempt: 1, retries: 0, error_code: "14003" },
          { status: 200, is_429: 0, attempt: 2, retries: 1, error_code: null },
        ],
      )
      const aggregates = readLlmHttpErrorAggregates(db)
      const rateLimited = aggregates.find((row) => row.is429 === 1)
      assert.equal(rateLimited?.status, 429)
      assert.equal(rateLimited?.calls, 1)
      assert.equal(rateLimited?.retries, 0)
    } finally {
      db.close()
    }
  } finally {
    closeLlmHttpLogCache()
    rmTreeSync(dir)
  }
})

test("sessions keep independent chains", async () => {
  await withMock(
    (index, body, response) => {
      const tag = typeof body.previous_response_id === "string" ? "cont" : "full"
      writeSse(response, textEvents(`msg_${index}`, tag, `resp_${index}`))
    },
    async (baseUrl, requests) => {
      const stream = createResponsesStreamSimple({ chainEnabled: () => true, env: {} })
      const model = modelFor(baseUrl)
      const a1 = await stream(
        model,
        contextWith([{ role: "user", content: "a1", timestamp: 1 }]),
        requestOptions("session-1"),
      ).result()
      const b1 = await stream(
        model,
        contextWith([{ role: "user", content: "b1", timestamp: 1 }]),
        requestOptions("session-2"),
      ).result()
      await stream(
        model,
        contextWith([
          { role: "user", content: "a1", timestamp: 1 },
          assistantMessageOf(a1),
          { role: "user", content: "a2", timestamp: 2 },
        ]),
        requestOptions("session-1"),
      ).result()
      await stream(
        model,
        contextWith([
          { role: "user", content: "b1", timestamp: 1 },
          assistantMessageOf(b1),
          { role: "user", content: "b2", timestamp: 2 },
        ]),
        requestOptions("session-2"),
      ).result()
      assert.equal(requests.length, 4)
      assert.equal(requests[0]?.body.previous_response_id, undefined)
      assert.equal(requests[1]?.body.previous_response_id, undefined)
      assert.equal(requests[2]?.body.previous_response_id, "resp_0")
      assert.equal(requests[3]?.body.previous_response_id, "resp_1")
    },
  )
})

test("CTRL_RESPONSES_CHAIN=off and settings fallback send full store:false requests", async () => {
  await withMock(
    (index, _body, response) => {
      writeSse(response, textEvents(`msg_${index}`, "ok", `resp_off_${index}`))
    },
    async (baseUrl, requests) => {
      const env: NodeJS.ProcessEnv = { CTRL_RESPONSES_CHAIN: "off" }
      const stream = createResponsesStreamSimple({ chainEnabled: () => responsesChainEnabled(undefined, env), env: {} })
      const model = modelFor(baseUrl)
      const first = await stream(
        model,
        contextWith([{ role: "user", content: "one", timestamp: 1 }]),
        requestOptions("session-off"),
      ).result()
      await stream(
        model,
        contextWith([
          { role: "user", content: "one", timestamp: 1 },
          assistantMessageOf(first),
          { role: "user", content: "two", timestamp: 2 },
        ]),
        requestOptions("session-off"),
      ).result()
      assert.equal(requests.length, 2)
      assert.equal(requests[0]?.body.store, false)
      assert.equal(requests[0]?.body.previous_response_id, undefined)
      assert.equal(requests[1]?.body.store, false)
      assert.equal(requests[1]?.body.previous_response_id, undefined)
      assert.equal((requests[1]?.body.input as unknown[]).length, 4)

      const dir = mkdtempSync(join(tmpdir(), "ctrl-responses-settings-"))
      try {
        writeFileSync(join(dir, "settings.json"), JSON.stringify({ responsesChain: false }))
        assert.equal(responsesChainEnabled(dir, {}), false)
      } finally {
        rmTreeSync(dir)
      }
    },
  )
})

test("parallel calls in one session do not share the active chain", async () => {
  let release: (() => void) | undefined
  const hold = new Promise<void>((resolve) => {
    release = resolve
  })
  await withMock(
    (index, body, response) => {
      if (index === 1) {
        void hold.then(() => writeSse(response, textEvents("msg_b", "b", "resp_par_2")))
        return
      }
      writeSse(response, textEvents(`msg_${index}`, "a", `resp_par_${index + 1}`))
      release?.()
    },
    async (baseUrl, requests) => {
      const stream = createResponsesStreamSimple({ chainEnabled: () => true, env: {} })
      const model = modelFor(baseUrl)
      const ctx = contextWith([{ role: "user", content: "parallel", timestamp: 1 }])
      const first = await stream(model, ctx, requestOptions("session-par")).result()
      assert.equal(first.stopReason, "stop")
      const ctx2 = contextWith([
        { role: "user", content: "parallel", timestamp: 1 },
        assistantMessageOf(first),
        { role: "user", content: "next", timestamp: 2 },
      ])
      const [one, two] = await Promise.all([
        stream(model, ctx2, requestOptions("session-par")).result(),
        stream(model, ctx2, requestOptions("session-par")).result(),
      ])
      assert.equal(one.stopReason, "stop")
      assert.equal(two.stopReason, "stop")
      assert.equal(requests.length, 3)
      const continuations = requests.slice(1).filter((request) => request.body.previous_response_id === "resp_par_1")
      assert.equal(continuations.length, 1, "only one parallel call may continue the chain")
      const fulls = requests.slice(1).filter((request) => request.body.previous_response_id === undefined)
      assert.equal(fulls.length, 1)
    },
  )
})


test("cacheRetention none requests skip chaining and leave the session chain intact", async () => {
  await withMock(
    (index, _body, response) => {
      writeSse(response, textEvents(`msg_${index}`, "ok", `resp_none_${index}`))
    },
    async (baseUrl, requests) => {
      const stream = createResponsesStreamSimple({ chainEnabled: () => true, env: {} })
      const model = modelFor(baseUrl)
      const first = await stream(
        model,
        contextWith([{ role: "user", content: "first", timestamp: 1 }]),
        requestOptions("session-summary"),
      ).result()
      assert.equal(first.stopReason, "stop")
      const summary = await stream(
        model,
        contextWith([{ role: "user", content: "summarize this", timestamp: 2 }], "You summarize."),
        requestOptions("session-summary", { cacheRetention: "none" }),
      ).result()
      assert.equal(summary.stopReason, "stop")
      const third = await stream(
        model,
        contextWith([
          { role: "user", content: "first", timestamp: 1 },
          assistantMessageOf(first),
          { role: "user", content: "second", timestamp: 2 },
        ]),
        requestOptions("session-summary"),
      ).result()
      assert.equal(third.stopReason, "stop")
      assert.equal(requests.length, 3)
      assert.equal(requests[0]?.body.store, true)
      assert.equal(requests[1]?.body.store, false)
      assert.equal(requests[1]?.body.previous_response_id, undefined)
      assert.equal((requests[1]?.body.input as unknown[]).length, 2)
      assert.equal(requests[2]?.body.store, true)
      assert.equal(requests[2]?.body.previous_response_id, "resp_none_0")
      assert.deepEqual(requests[2]?.body.input, [
        { role: "user", content: [{ type: "input_text", text: "second" }] },
      ])
    },
  )
})

test("a busy parallel call that fails does not clear the session chain", async () => {
  let releaseFirst: (() => void) | undefined
  let firstArrived: (() => void) | undefined
  const arrived = new Promise<void>((resolve) => {
    firstArrived = resolve
  })
  const held = new Promise<void>((resolve) => {
    releaseFirst = resolve
  })
  await withMock(
    (index, _body, response) => {
      if (index === 0) {
        writeSse(response, textEvents("msg_0", "first", "resp_busy_0"))
        return
      }
      if (index === 1) {
        firstArrived?.()
        void held.then(() => writeSse(response, textEvents("msg_a", "a", "resp_busy_a")))
        return
      }
      if (index === 2) {
        writeError(response, 500, { error: { message: "boom" } })
        return
      }
      writeSse(response, textEvents("msg_c", "c", "resp_busy_c"))
    },
    async (baseUrl, requests) => {
      const stream = createResponsesStreamSimple({ chainEnabled: () => true, env: {} })
      const model = modelFor(baseUrl)
      const first = await stream(
        model,
        contextWith([{ role: "user", content: "first", timestamp: 1 }]),
        requestOptions("session-busy"),
      ).result()
      assert.equal(first.stopReason, "stop")
      const ctx2 = contextWith([
        { role: "user", content: "first", timestamp: 1 },
        assistantMessageOf(first),
        { role: "user", content: "next", timestamp: 2 },
      ])
      const primary = stream(model, ctx2, requestOptions("session-busy")).result()
      await arrived
      const busy = await stream(model, ctx2, requestOptions("session-busy")).result()
      assert.equal(busy.stopReason, "error")
      releaseFirst?.()
      const primaryResult = await primary
      assert.equal(primaryResult.stopReason, "stop")
      const ctx3 = contextWith([
        { role: "user", content: "first", timestamp: 1 },
        assistantMessageOf(first),
        { role: "user", content: "next", timestamp: 2 },
        assistantMessageOf(primaryResult),
        { role: "user", content: "after", timestamp: 3 },
      ])
      const after = await stream(model, ctx3, requestOptions("session-busy")).result()
      assert.equal(after.stopReason, "stop")
      assert.equal(requests.length, 4)
      assert.equal(requests[1]?.body.store, true)
      assert.equal(requests[1]?.body.previous_response_id, "resp_busy_0")
      assert.equal(requests[2]?.body.store, false)
      assert.equal(requests[2]?.body.previous_response_id, undefined)
      assert.equal((requests[2]?.body.input as unknown[]).length, 4)
      assert.equal(requests[3]?.body.previous_response_id, "resp_busy_a")
    },
  )
})
