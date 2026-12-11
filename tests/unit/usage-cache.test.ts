import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import { createSession } from "../../src/engine/durable.ts"
import { runDurableAgent } from "../../src/engine/durable/engine.ts"
import type { LlmResponse } from "../../src/engine/durable.ts"
import { addUsage } from "../../src/engine/sdk-agent.ts"
import { sdkUsage } from "../../src/engine/stream-usage.ts"

const dirs: string[] = []

after(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true })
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

test("the running total of a two-step turn keeps the cache reads", () => {
  const total = addUsage(
    { promptTokens: 100, completionTokens: 5, totalTokens: 105, cacheReadTokens: 80 },
    { promptTokens: 100, completionTokens: 5, totalTokens: 105, cacheReadTokens: 90 },
  )
  assert.equal(total.cacheReadTokens, 170)
  assert.equal(total.promptTokens, 200)
  assert.equal(total.completionTokens, 10)
  assert.equal(total.totalTokens, 210)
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
  const total = addUsage(
    { promptTokens: 40, completionTokens: 3, totalTokens: 43 },
    { promptTokens: 10, completionTokens: 1, totalTokens: 11, cacheReadTokens: 7 },
  )
  assert.equal(total.cacheReadTokens, 7)
  const both = addUsage(
    { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
    { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
  )
  assert.equal(both.cacheReadTokens, 0)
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
