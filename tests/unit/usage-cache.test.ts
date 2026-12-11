import assert from "node:assert/strict"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import { createSession } from "../../src/engine/durable.ts"
import { runDurableAgent } from "../../src/engine/durable/engine.ts"
import type { LlmCompleteRequest, LlmResponse, ToolSpec } from "../../src/engine/durable.ts"
import { sdkUsage } from "../../src/engine/stream-usage.ts"
import { rmTree } from "../support/scratch.ts"

const dirs: string[] = []

after(async () => {
  for (const dir of dirs) await rmTree(dir)
})

async function newHome(): Promise<string> {
  const home = await mkdtemp(path.join(tmpdir(), "ctrl-usage-cache-"))
  dirs.push(home)
  return home
}

function answer(text: string, cacheReadTokens?: number): LlmResponse {
  return {
    text,
    toolCalls: [],
    usage: {
      promptTokens: 100,
      completionTokens: 20,
      totalTokens: 120,
      ...(cacheReadTokens === undefined ? {} : { cacheReadTokens }),
    },
    finishReason: "stop",
  }
}

function calling(cacheReadTokens: number): LlmResponse {
  return {
    text: "",
    toolCalls: [{ callId: "call-1", name: "lookup", args: { what: "the port" } }],
    usage: { promptTokens: 100, completionTokens: 5, totalTokens: 105, cacheReadTokens },
    finishReason: "toolUse",
  }
}

function lookupTool(): ToolSpec {
  return {
    name: "lookup",
    description: "look something up",
    parameters: { type: "object", properties: { what: { type: "string" } } },
    async execute() {
      return { ok: true, output: "the port is 7333" }
    },
  }
}

function scriptedLlm(script: LlmResponse[]): { llm: { model: string; complete: (req: LlmCompleteRequest) => Promise<LlmResponse> }; requests: LlmCompleteRequest[] } {
  const requests: LlmCompleteRequest[] = []
  return {
    requests,
    llm: {
      model: "fake-model",
      async complete(req: LlmCompleteRequest): Promise<LlmResponse> {
        requests.push(req)
        return script[requests.length - 1] ?? answer("(no script)")
      },
    },
  }
}

test("the running total of a two-step turn keeps the cache reads", async () => {
  const home = await newHome()
  const session = createSession({ sessionId: "main", home, cwd: "/w", model: "fake-model" })
  const { llm, requests } = scriptedLlm([calling(80), answer("the port is 7333", 90)])
  const result = await runDurableAgent({
    sessionId: "main",
    input: "what is the port?",
    session,
    llm,
    tools: [lookupTool()],
    cwd: "/w",
    agentDir: home,
  })
  assert.equal(requests.length, 2, "the tool call must cost a second request")
  assert.equal(result.steps, 2)
  assert.equal(result.usage.cacheReadTokens, 170, "both steps add their cache reads")
  assert.equal(result.usage.promptTokens, 200)
  assert.equal(result.usage.completionTokens, 25)
  assert.equal(result.usage.totalTokens, 225)
})

test("the assistant message carries the cache reads the provider reported", () => {
  const converted = sdkUsage({ promptTokens: 100, completionTokens: 20, totalTokens: 120, cacheReadTokens: 80 })
  assert.equal(converted.cacheRead, 80)
  assert.equal(converted.cacheWrite, 0)
  assert.equal(converted.input, 100)
  assert.equal(converted.output, 20)
  assert.equal(converted.totalTokens, 120)
})

test("a provider that reports no cache read falls back to zero instead of blowing up", () => {
  const converted = sdkUsage({ promptTokens: 40, completionTokens: 3, totalTokens: 43 })
  assert.equal(converted.cacheRead, 0)
  const mixed = sdkUsage({ promptTokens: 10, completionTokens: 1, totalTokens: 11, cacheReadTokens: 7 })
  assert.equal(mixed.cacheRead, 7)
})

test("a single-step turn still reports its cache reads", async () => {
  const home = await newHome()
  const session = createSession({ sessionId: "main", home, cwd: "/w", model: "fake-model" })
  const result = await runDurableAgent({
    sessionId: "main",
    input: "question",
    session,
    llm: {
      model: "fake-model",
      complete: async () => answer("the answer", 80),
    },
    tools: [],
    cwd: "/w",
    agentDir: home,
    systemPrompt: "You are a tester.",
  })
  assert.equal(result.steps, 1)
  assert.equal(result.usage.cacheReadTokens, 80)
  assert.equal(result.usage.promptTokens, 100)
  assert.equal(result.usage.completionTokens, 20)
})
