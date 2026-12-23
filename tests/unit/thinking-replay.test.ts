import assert from "node:assert/strict"
import { mkdtempSync, writeFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import type { ExtensionAPI, ProviderConfig } from "@earendil-works/pi-coding-agent"
import type { Message } from "@earendil-works/pi-ai"
import { toWire } from "../../src/engine/agent-types.ts"
import { runDurableAgent } from "../../src/engine/durable/engine.ts"
import { createChatCompletionsClient } from "../../src/engine/llm.ts"
import { createSession } from "../../src/engine/durable.ts"
import { runMinimalAgent } from "../../src/engine/minimal.ts"
import type { LlmClient, LlmCompleteRequest, LlmMessage, LlmResponse, ToolSpec } from "../../src/engine/types.ts"
import { createCtrlProviderExtension } from "../../src/runtime/pi-provider-extension.ts"
import {
  stripThinkingBlocks,
  thinkingReplayEnabled,
} from "../../src/shared/thinking-replay.ts"
import { rmTreeSync } from "../support/scratch.ts"

const USAGE = { promptTokens: 10, completionTokens: 2, totalTokens: 12, cacheReadTokens: 0 }

function assistantIntent(thinking: string, text: string, calls: LlmResponse["toolCalls"] = []): LlmResponse {
  return {
    text,
    thinking,
    toolCalls: calls,
    usage: USAGE,
    finishReason: calls.length === 0 ? "stop" : "toolUse",
  }
}

function scriptedLlm(script: LlmResponse[]): { llm: LlmClient; requests: LlmCompleteRequest[] } {
  const requests: LlmCompleteRequest[] = []
  return {
    requests,
    llm: {
      model: "fake-model",
      async complete(request) {
        requests.push(request)
        return script[requests.length - 1] ?? assistantIntent("", "")
      },
    },
  }
}

function echoTool(): ToolSpec {
  return {
    name: "echo",
    description: "echo",
    parameters: {
      type: "object",
      properties: { text: { type: "string" } },
      required: ["text"],
      additionalProperties: false,
    },
    async execute() {
      return { ok: true, output: "echoed" }
    },
  }
}

test("thinking replay is on by default and can be closed by environment or setting", () => {
  assert.equal(thinkingReplayEnabled(undefined, {}), true)
  assert.equal(thinkingReplayEnabled("on", {}), true)
  assert.equal(thinkingReplayEnabled("off", {}), false)
  assert.equal(thinkingReplayEnabled(false, {}), false)
  assert.equal(thinkingReplayEnabled(undefined, { CTRL_REPLAY_THINKING: "off" }), false)
  assert.equal(thinkingReplayEnabled("on", { CTRL_REPLAY_THINKING: "0" }), false)
  assert.equal(thinkingReplayEnabled("off", { CTRL_REPLAY_THINKING: "1" }), true)
})

test("stripThinkingBlocks removes only assistant thinking blocks", () => {
  const messages = [
    { role: "user", content: "question" },
    {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "secret" },
        { type: "text", text: "answer" },
        { type: "toolCall", id: "call-1", name: "echo", arguments: { text: "x" } },
      ],
    },
    { role: "toolResult", content: [{ type: "thinking", thinking: "not-assistant" }] },
  ]
  const stripped = stripThinkingBlocks(messages)
  assert.deepEqual(stripped[1]?.content, [
    { type: "text", text: "answer" },
    { type: "toolCall", id: "call-1", name: "echo", arguments: { text: "x" } },
  ])
  assert.deepEqual(stripped[2], messages[2])
  assert.deepEqual(messages[1]?.content && (messages[1].content as unknown[]).length, 3)
})

test("toWire carries non-empty thinking blocks and can omit them", () => {
  const message = {
    role: "assistant",
    content: [
      { type: "thinking", thinking: "first" },
      { type: "thinking", thinking: "   " },
      { type: "thinking", thinking: "second" },
      { type: "text", text: "answer" },
      { type: "toolCall", id: "call-1", name: "echo", arguments: { text: "x" } },
    ],
    api: "ctrl",
    provider: "ctrl",
    model: "ctrl",
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: {} },
    stopReason: "toolUse",
    timestamp: 1,
  } as unknown as Message
  const kept = toWire([message])
  assert.deepEqual(kept, [
    {
      role: "assistant",
      content: "answer",
      toolCalls: [{ callId: "call-1", name: "echo", args: { text: "x" } }],
      thinking: "first\nsecond",
    },
  ])
  assert.deepEqual(toWire([message], { replayThinking: false }), [
    {
      role: "assistant",
      content: "answer",
      toolCalls: [{ callId: "call-1", name: "echo", args: { text: "x" } }],
    },
  ])
})

test("durable main replays thinking inside a tool loop and across user turns", async () => {
  const home = mkdtempSync(path.join(tmpdir(), "ctrl-think-durable-"))
  try {
    const session = createSession({ sessionId: "main", home, cwd: home, model: "fake-model" })
    const first = scriptedLlm([
      assistantIntent("loop thought", "", [{ callId: "c1", name: "echo", args: { text: "hi" } }]),
      assistantIntent("final thought", "done"),
    ])
    await runDurableAgent({
      sessionId: "main",
      input: "first question",
      session,
      llm: first.llm,
      tools: [echoTool()],
      cwd: home,
      agentDir: home,
      allowBash: false,
    })
    assert.equal(first.requests.length, 2)
    const loopAssistant = first.requests[1]?.messages.find((message) => message.role === "assistant")
    assert.equal(loopAssistant?.thinking, "loop thought")
    assert.deepEqual(loopAssistant?.toolCalls, [{ callId: "c1", name: "echo", args: { text: "hi" } }])

    const second = scriptedLlm([assistantIntent("next thought", "next answer")])
    await runDurableAgent({
      sessionId: "main",
      input: "second question",
      session,
      llm: second.llm,
      tools: [echoTool()],
      cwd: home,
      agentDir: home,
      allowBash: false,
    })
    const historical = second.requests[0]?.messages.filter((message) => message.role === "assistant") ?? []
    assert.deepEqual(historical.map((message) => message.thinking), ["loop thought", "final thought"])
  } finally {
    rmTreeSync(home)
  }
})

test("minimal engine replays thinking in its tool loop", async () => {
  const home = mkdtempSync(path.join(tmpdir(), "ctrl-think-minimal-"))
  try {
    const session = createSession({ sessionId: "main", home, cwd: home, model: "fake-model" })
    const scripted = scriptedLlm([
      assistantIntent("minimal thought", "", [{ callId: "c1", name: "echo", args: { text: "hi" } }]),
      assistantIntent("", "done"),
    ])
    await runMinimalAgent({
      sessionId: "main",
      input: "go",
      session,
      llm: scripted.llm,
      tools: [echoTool()],
      cwd: home,
    })
    assert.equal(scripted.requests.length, 2)
    const loopAssistant = scripted.requests[1]?.messages.find((message) => message.role === "assistant")
    assert.equal(loopAssistant?.thinking, "minimal thought")
  } finally {
    rmTreeSync(home)
  }
})

function jsonAnswer(content = "ok"): Response {
  return new Response(
    JSON.stringify({
      choices: [{ message: { role: "assistant", content, reasoning_content: "fresh thought" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  )
}

function sseAnswer(): Response {
  const encoder = new TextEncoder()
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(
        encoder.encode(
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] })}\n\n`,
        ),
      )
      controller.enqueue(encoder.encode("data: [DONE]\n\n"))
      controller.close()
    },
  })
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } })
}

function chatRequest(messages: LlmMessage[]): LlmCompleteRequest {
  return { messages }
}

test("chat completions writes reasoning_content for assistant thinking and omits it when off", async () => {
  const bodies: Record<string, unknown>[] = []
  const client = createChatCompletionsClient({
    baseUrl: "http://fake.local/v1",
    model: "deepseek",
    apiKey: "test-key",
    attempts: 1,
    fetch: async (_input, init) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
      return jsonAnswer()
    },
  })
  const messages: LlmMessage[] = [
    { role: "user", content: "question" },
    {
      role: "assistant",
      content: "answer",
      thinking: "remembered thought",
      toolCalls: [{ callId: "c1", name: "echo", args: { text: "x" } }],
    },
    { role: "tool", content: "echoed", toolCallId: "c1" },
    { role: "user", content: "next" },
  ]
  await client.complete(chatRequest(messages))
  const sent = bodies[0]?.messages as Array<Record<string, unknown>>
  assert.equal(sent[1]?.role, "assistant")
  assert.equal(sent[1]?.reasoning_content, "remembered thought")
  assert.equal(sent[1]?.content, "answer")
  assert.ok(Array.isArray(sent[1]?.tool_calls))
  assert.equal("reasoning_content" in (sent[0] ?? {}), false)

  const offBodies: Record<string, unknown>[] = []
  const offClient = createChatCompletionsClient({
    baseUrl: "http://fake.local/v1",
    model: "deepseek",
    apiKey: "test-key",
    attempts: 1,
    replayThinking: false,
    fetch: async (_input, init) => {
      offBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
      return jsonAnswer()
    },
  })
  await offClient.complete(chatRequest(messages))
  const offSent = offBodies[0]?.messages as Array<Record<string, unknown>>
  assert.equal("reasoning_content" in (offSent[1] ?? {}), false)

  const envBodies: Record<string, unknown>[] = []
  const envClient = createChatCompletionsClient({
    baseUrl: "http://fake.local/v1",
    model: "deepseek",
    apiKey: "test-key",
    attempts: 1,
    env: { CTRL_REPLAY_THINKING: "off" },
    fetch: async (_input, init) => {
      envBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
      return jsonAnswer()
    },
  })
  await envClient.complete(chatRequest(messages))
  const envSent = envBodies[0]?.messages as Array<Record<string, unknown>>
  assert.equal("reasoning_content" in (envSent[1] ?? {}), false)
})

test("chat completions falls back to text and tool calls when a gateway refuses reasoning_content", async () => {
  const bodies: Record<string, unknown>[] = []
  let calls = 0
  const client = createChatCompletionsClient({
    baseUrl: "http://fake.local/v1",
    model: "strict-gateway",
    apiKey: "test-key",
    attempts: 1,
    fetch: async (_input, init) => {
      calls += 1
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
      if (calls === 1) {
        return new Response(
          JSON.stringify({ error: { message: "Unrecognized request argument supplied: reasoning_content" } }),
          { status: 400, headers: { "content-type": "application/json" } },
        )
      }
      return jsonAnswer()
    },
  })
  const messages: LlmMessage[] = [
    { role: "user", content: "question" },
    { role: "assistant", content: "answer", thinking: "remembered thought" },
    { role: "user", content: "next" },
  ]
  const first = await client.complete(chatRequest(messages))
  assert.equal(first.text, "ok")
  assert.equal(calls, 2)
  const rejected = bodies[0]?.messages as Array<Record<string, unknown>>
  const retried = bodies[1]?.messages as Array<Record<string, unknown>>
  assert.equal(rejected[1]?.reasoning_content, "remembered thought")
  assert.equal("reasoning_content" in (retried[1] ?? {}), false)
  assert.equal(retried[1]?.content, "answer")

  await client.complete(chatRequest(messages))
  assert.equal(calls, 3)
  const remembered = bodies[2]?.messages as Array<Record<string, unknown>>
  assert.equal("reasoning_content" in (remembered[1] ?? {}), false)
})

test("streaming chat completions also falls back when reasoning_content is refused", async () => {
  const bodies: Record<string, unknown>[] = []
  let calls = 0
  const client = createChatCompletionsClient({
    baseUrl: "http://fake.local/v1",
    model: "strict-gateway",
    apiKey: "test-key",
    attempts: 1,
    fetch: async (_input, init) => {
      calls += 1
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
      if (calls === 1) {
        return new Response(JSON.stringify({ error: { message: "Unknown field reasoning_content" } }), {
          status: 400,
          headers: { "content-type": "application/json" },
        })
      }
      return sseAnswer()
    },
  })
  const messages: LlmMessage[] = [
    { role: "user", content: "question" },
    { role: "assistant", content: "answer", thinking: "remembered thought" },
    { role: "user", content: "next" },
  ]
  const result = await client.completeStream!(chatRequest(messages), () => {})
  assert.equal(result.text, "ok")
  assert.equal(calls, 2)
  const retried = bodies[1]?.messages as Array<Record<string, unknown>>
  assert.equal("reasoning_content" in (retried[1] ?? {}), false)
  assert.equal(retried[1]?.content, "answer")
})

function captureExtension(agentDir: string): Map<string, Array<(event: unknown) => unknown>> {
  const handlers = new Map<string, Array<(event: unknown) => unknown>>()
  const piApi = {
    on(event: string, handler: (event: unknown) => unknown) {
      const list = handlers.get(event) ?? []
      list.push(handler)
      handlers.set(event, list)
      return () => undefined
    },
    registerProvider(_id: string, _config: ProviderConfig) {},
  } as unknown as ExtensionAPI
  createCtrlProviderExtension(agentDir)(piApi)
  return handlers
}

function contextMessages(handlers: Map<string, Array<(event: unknown) => unknown>>, messages: unknown[]): unknown[] {
  const list = handlers.get("context") ?? []
  assert.equal(list.length, 1)
  const event = { type: "context", messages }
  const result = list[0]?.(event) as { messages?: unknown[] } | undefined
  return result?.messages ?? messages
}

test("Focus and Worker context keeps thinking by default and strips it when disabled", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "ctrl-think-pi-"))
  const saved = process.env.CTRL_REPLAY_THINKING
  try {
    const handlers = captureExtension(dir)
    const messages = [
      { role: "user", content: "question" },
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "hidden", thinkingSignature: "reasoning_content" },
          { type: "text", text: "answer" },
        ],
      },
    ]
    const kept = contextMessages(handlers, messages) as Array<{ content?: unknown }>
    assert.deepEqual(kept[1]?.content, messages[1]?.content)

    process.env.CTRL_REPLAY_THINKING = "off"
    const stripped = contextMessages(handlers, messages) as Array<{ content?: unknown }>
    assert.deepEqual(stripped[1]?.content, [{ type: "text", text: "answer" }])

    delete process.env.CTRL_REPLAY_THINKING
    writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ thinkingReplay: "off" }))
    const settingsStripped = contextMessages(handlers, messages) as Array<{ content?: unknown }>
    assert.deepEqual(settingsStripped[1]?.content, [{ type: "text", text: "answer" }])
  } finally {
    if (saved === undefined) delete process.env.CTRL_REPLAY_THINKING
    else process.env.CTRL_REPLAY_THINKING = saved
    rmSync(dir, { recursive: true, force: true })
  }
})

test("minimal engine omits thinking when replay is disabled", async () => {
  const home = mkdtempSync(path.join(tmpdir(), "ctrl-think-minimal-off-"))
  try {
    const session = createSession({ sessionId: "main", home, cwd: home, model: "fake-model" })
    const scripted = scriptedLlm([
      assistantIntent("compaction thought", "", [{ callId: "c1", name: "echo", args: { text: "hi" } }]),
      assistantIntent("", "done"),
    ])
    await runMinimalAgent({
      sessionId: "main",
      input: "go",
      session,
      llm: scripted.llm,
      tools: [echoTool()],
      cwd: home,
      replayThinking: false,
    })
    const loopAssistant = scripted.requests[1]?.messages.find((message) => message.role === "assistant")
    assert.equal(loopAssistant?.thinking, undefined)
  } finally {
    rmTreeSync(home)
  }
})
