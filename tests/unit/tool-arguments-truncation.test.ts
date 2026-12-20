import assert from "node:assert/strict"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import { validateToolArguments } from "@earendil-works/pi-ai/utils/validation"
import type { LlmResponse, ToolSpec } from "../../src/engine/durable.ts"
import { createSession } from "../../src/engine/durable.ts"
import { runDurableAgent } from "../../src/engine/durable/engine.ts"
import { createChatCompletionsClient, parseToolArguments } from "../../src/engine/llm.ts"
import { toAssistantMessage } from "../../src/engine/stream-usage.ts"
import { rmTree } from "../support/scratch.ts"

const USAGE = { promptTokens: 5, completionTokens: 9, totalTokens: 14 }

const dirs: string[] = []

after(async () => {
  for (const dir of dirs) await rmTree(dir)
})

function dataLine(payload: unknown): string {
  return `data: ${JSON.stringify(payload)}\n\n`
}

function sseResponse(chunks: string[]): Response {
  const encoder = new TextEncoder()
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk))
      controller.close()
    },
  })
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } })
}

function jsonResponse(payload: unknown): Response {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { "content-type": "application/json" },
  })
}

function clientFor(responses: Response[]): ReturnType<typeof createChatCompletionsClient> {
  const queue = [...responses]
  return createChatCompletionsClient({
    baseUrl: "http://fake.local/v1",
    model: "fake-model",
    apiKey: "test-key",
    fetch: async () => {
      const next = queue.shift()
      if (next === undefined) throw new Error("fake fetch ran out of responses")
      return next
    },
    sleep: async () => {},
    random: () => 0.5,
    attempts: 1,
    baseDelayMs: 1,
  })
}

test("parseToolArguments reports truncated, invalid, non-object and empty arguments", () => {
  const valid = parseToolArguments('{"title":"t"}', "stop")
  assert.equal(valid.ok, true)
  assert.deepEqual(valid.args, { title: "t" })
  assert.equal(valid.error, undefined)

  const raw = '{"title":"build","goal":"do it","stages":["调研","实现"'
  const truncated = parseToolArguments(raw, "length")
  assert.equal(truncated.ok, false)
  assert.deepEqual(truncated.args, {})
  assert.ok(truncated.error !== undefined)
  assert.equal(truncated.error?.kind, "truncated")
  assert.equal(truncated.error?.finishReason, "length")
  assert.equal(truncated.error?.rawLength, raw.length)
  assert.equal(truncated.error?.rawPreview, raw.slice(-raw.length))
  assert.match(truncated.error?.message ?? "", /被输出长度截断/u)
  assert.match(truncated.error?.message ?? "", /finish_reason=length/u)
  assert.match(truncated.error?.message ?? "", new RegExp(`${raw.length} 字符`, "u"))
  assert.ok(truncated.error?.message.includes(raw.slice(-12)) ?? false)
  assert.match(truncated.error?.message ?? "", /拆分 items/u)

  const invalid = parseToolArguments('{"title":', "stop")
  assert.equal(invalid.ok, false)
  assert.deepEqual(invalid.args, {})
  assert.equal(invalid.error?.kind, "invalid_json")
  assert.match(invalid.error?.message ?? "", /finish_reason=stop/u)

  const arrayValue = parseToolArguments("[1,2]", "stop")
  assert.equal(arrayValue.ok, false)
  assert.deepEqual(arrayValue.args, {})
  assert.equal(arrayValue.error?.kind, "non_object")

  const scalarValue = parseToolArguments("42", "stop")
  assert.equal(scalarValue.ok, false)
  assert.equal(scalarValue.error?.kind, "non_object")

  for (const value of ["", "   ", undefined, null, 42, true, { title: "t" }]) {
    const empty = parseToolArguments(value, "stop")
    assert.equal(empty.ok, false)
    assert.deepEqual(empty.args, {})
    assert.equal(empty.error?.kind, "empty")
    assert.ok(empty.error !== undefined && empty.error.message.length > 0)
  }
})

test("non-streaming responses keep finishReason and argError for length-truncated tool calls", async () => {
  const raw = '{"title":"build","goal":"do it"'
  const client = clientFor([
    jsonResponse({
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            content: "",
            tool_calls: [
              { id: "call_1", type: "function", function: { name: "focus_open", arguments: raw } },
            ],
          },
          finish_reason: "length",
        },
      ],
      usage: { prompt_tokens: 5, completion_tokens: 9, total_tokens: 14 },
    }),
  ])
  const response = await client.complete({ messages: [{ role: "user", content: "hi" }] })
  assert.equal(response.finishReason, "length")
  assert.equal(response.toolCalls.length, 1)
  assert.deepEqual(response.toolCalls[0]?.args, {})
  assert.equal(response.toolCalls[0]?.argError?.kind, "truncated")
  assert.equal(response.toolCalls[0]?.argError?.finishReason, "length")
  assert.equal(response.toolCalls[0]?.argError?.rawLength, raw.length)
  assert.match(response.toolCalls[0]?.argError?.message ?? "", /finish_reason=length/u)
})

test("streaming responses parse tool arguments after finishReason is known", async () => {
  const raw = '{"title":"build","goal":"do it"'
  const first = '{"title":"build",'
  const rest = raw.slice(first.length)
  assert.equal(first + rest, raw)
  const client = clientFor([
    sseResponse([
      dataLine({
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                { index: 0, id: "call_s", type: "function", function: { name: "focus_open", arguments: first } },
              ],
            },
          },
        ],
      }),
      dataLine({
        choices: [
          {
            index: 0,
            delta: { tool_calls: [{ index: 0, function: { arguments: rest } }] },
            finish_reason: "length",
          },
        ],
      }),
      "data: [DONE]\n\n",
    ]),
  ])
  const response = await client.completeStream!({ messages: [{ role: "user", content: "hi" }] }, () => {})
  assert.equal(response.finishReason, "length")
  assert.equal(response.toolCalls.length, 1)
  assert.deepEqual(response.toolCalls[0]?.args, {})
  assert.equal(response.toolCalls[0]?.argError?.kind, "truncated")
  assert.equal(response.toolCalls[0]?.argError?.rawLength, raw.length)
  assert.match(response.toolCalls[0]?.argError?.message ?? "", /finish_reason=length/u)
})

test("toAssistantMessage keeps rawStopReason and marks truncated tool calls with actionable argumentsError", () => {
  const raw = '{"title":"build","goal":"do it"'
  const parsed = parseToolArguments(raw, "length")
  assert.ok(parsed.error !== undefined)
  const response: LlmResponse = {
    text: "",
    toolCalls: [{ callId: "call_1", name: "focus_open", args: {}, argError: parsed.error }],
    usage: USAGE,
    finishReason: "length",
  }
  const built = toAssistantMessage(response)
  assert.equal(built.message.stopReason, "toolUse")
  assert.equal(built.message.rawStopReason, "length")
  const block = built.message.content.find((item) => item.type === "toolCall")
  assert.ok(block !== undefined && block.type === "toolCall")
  const error = block.argumentsError ?? ""
  assert.match(error, /finish_reason=length/u)
  assert.match(error, /max_tokens/u)
  assert.match(error, new RegExp(`${raw.length} 字符`, "u"))
  assert.ok(error.includes(raw.slice(-12)))
  assert.match(error, /工具未执行/u)
  assert.match(error, /不要执行空参/u)
  assert.match(error, /拆分 items/u)
  assert.match(error, /增大 max_tokens/u)
  const tool = {
    name: "focus_open",
    description: "open a focus",
    parameters: {
      type: "object",
      properties: { title: { type: "string" }, goal: { type: "string" }, stages: { type: "array" } },
      required: ["title", "goal", "stages"],
    },
  }
  assert.throws(() => validateToolArguments(tool, block), /finish_reason=length/u)
})

test("toAssistantMessage keeps length without calls and marks non-length parse errors", () => {
  const noCalls = toAssistantMessage({ text: "cut", toolCalls: [], usage: USAGE, finishReason: "length" })
  assert.equal(noCalls.message.stopReason, "length")
  assert.equal(noCalls.message.rawStopReason, "length")

  const invalid = parseToolArguments('{"title":', "stop")
  assert.ok(invalid.error !== undefined)
  const withCall = toAssistantMessage({
    text: "",
    toolCalls: [{ callId: "call_2", name: "focus_open", args: {}, argError: invalid.error }],
    usage: USAGE,
    finishReason: "tool_calls",
  })
  assert.equal(withCall.message.stopReason, "toolUse")
  assert.equal(withCall.message.rawStopReason, "tool_calls")
  const block = withCall.message.content.find((item) => item.type === "toolCall")
  assert.ok(block !== undefined && block.type === "toolCall")
  assert.match(block.argumentsError ?? "", /invalid_json/u)
  assert.match(block.argumentsError ?? "", /was not executed/u)

  const validButCut = toAssistantMessage({
    text: "",
    toolCalls: [{ callId: "call_3", name: "focus_open", args: { title: "t" } }],
    usage: USAGE,
    finishReason: "length",
  })
  assert.equal(validButCut.message.stopReason, "toolUse")
  assert.equal(validButCut.message.rawStopReason, "length")
  const cutBlock = validButCut.message.content.find((item) => item.type === "toolCall")
  assert.ok(cutBlock !== undefined && cutBlock.type === "toolCall")
  assert.match(cutBlock.argumentsError ?? "", /finish_reason=length/u)
})

test("durable tool path does not execute truncated arguments and reports the error", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "ctrl-truncated-tool-"))
  dirs.push(home)
  const raw = '{"title":"build feature","goal":"make it work","stages":["计划","实现"'
  const llm = clientFor([
    sseResponse([
      dataLine({
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                { index: 0, id: "call_trunc", type: "function", function: { name: "focus_open", arguments: raw } },
              ],
            },
            finish_reason: "length",
          },
        ],
      }),
      "data: [DONE]\n\n",
    ]),
    sseResponse([
      dataLine({
        choices: [{ index: 0, delta: { content: "recovered after truncated tool call" }, finish_reason: "stop" }],
      }),
      "data: [DONE]\n\n",
    ]),
  ])
  let executed = 0
  const tools: ToolSpec[] = [
    {
      name: "focus_open",
      description: "open a focus",
      parameters: {
        type: "object",
        properties: {
          title: { type: "string" },
          goal: { type: "string" },
          stages: { type: "array", items: { type: "string" } },
        },
        required: ["title", "goal", "stages"],
      },
      async execute() {
        executed += 1
        return { ok: true, output: "opened" }
      },
    },
  ]
  const session = createSession({ sessionId: "main", home, cwd: "/w", model: "fake-model" })
  const result = await runDurableAgent({
    sessionId: "main",
    input: "open a focus",
    session,
    llm,
    tools,
    cwd: "/w",
    agentDir: home,
  })
  assert.equal(executed, 0)
  assert.equal(result.reply, "recovered after truncated tool call")
  const results = session.events().filter((event) => event.type === "tool_result")
  assert.equal(results.length, 1)
  assert.equal(results[0]?.data.ok, false)
  const output = String(results[0]?.data.output ?? "")
  assert.match(output, /finish_reason=length/u)
  assert.match(output, /工具未执行|not executed/u)
  assert.match(output, /max_tokens/u)
})
