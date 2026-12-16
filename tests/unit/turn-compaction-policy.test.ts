import assert from "node:assert/strict"
import { test } from "node:test"
import { compactionPolicyFor } from "../../src/engine/durable/engine.ts"
import { contextWindowForModel } from "../../src/settings/models.ts"
import { createCtrlModels } from "../../src/engine/durable/model.ts"
import type { LlmClient, LlmCompleteRequest } from "../../src/engine/types.ts"

test("the compaction policy caps a 1M context at a quarter of the window", () => {
  const policy = compactionPolicyFor(1_000_000)
  assert.deepEqual(policy, {
    enabled: true,
    reserveTokens: 750_000,
    keepRecentTokens: 20_000,
    backgroundTokens: 50_000,
  })
  const threshold = 1_000_000 - (policy.reserveTokens ?? 0)
  assert.equal(threshold, 250_000, "threshold = contextWindow - reserveTokens")
  const oldThreshold = 1_000_000 - 16_384
  assert.ok(threshold < oldThreshold / 2, `${threshold} must be far below the old ${oldThreshold}`)
})

test("the main model resolves a 1M window and triggers background at 200k and blocking at 250k", () => {
  const window = contextWindowForModel("workbuddy/deepseek-v4.1-flash")
  assert.equal(window, 1_000_000)
  const policy = compactionPolicyFor(window)
  const blocking = window - (policy.reserveTokens ?? 0)
  const background = blocking - (policy.backgroundTokens ?? 0)
  assert.equal(blocking, 250_000)
  assert.equal(background, 200_000)
  assert.equal(policy.keepRecentTokens, 20_000)
  assert.equal(policy.enabled, true)
})

test("the compaction policy scales down a 128k window", () => {
  const policy = compactionPolicyFor(128_000)
  assert.deepEqual(policy, {
    enabled: true,
    reserveTokens: 96_000,
    keepRecentTokens: 10_666,
    backgroundTokens: 6_400,
  })
  const threshold = 128_000 - (policy.reserveTokens ?? 0)
  assert.equal(threshold, 32_000, "threshold = contextWindow - reserveTokens")
  assert.ok(threshold < 128_000 - 16_384, "the threshold is tighter than the old default")
})

test("the compaction policy keeps a 24k threshold floor for a 32k window", () => {
  const policy = compactionPolicyFor(32_000)
  assert.deepEqual(policy, {
    enabled: true,
    reserveTokens: 8_000,
    keepRecentTokens: 8_000,
    backgroundTokens: 4_800,
  })
  const threshold = 32_000 - (policy.reserveTokens ?? 0)
  assert.equal(threshold, 24_000, "threshold = contextWindow - reserveTokens")
})

test("a summarization request forwards its own token limit while a turn keeps the client default", async () => {
  const seen: LlmCompleteRequest[] = []
  const llm: LlmClient = {
    model: "ctrl/ctrl",
    async complete(request) {
      seen.push(request)
      return { text: "ok", thinking: "", toolCalls: [], finishReason: "stop", usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } }
    },
  }
  const models = createCtrlModels(llm, { model: "ctrl/ctrl", contextWindow: 1_000_000, maxTokens: 32_768 })
  const model = models.getModel("ctrl", "ctrl")
  assert.ok(model)
  const context = { messages: [{ role: "user" as const, content: [{ type: "text" as const, text: "hi" }], timestamp: 1 }] }
  await models.completeSimple(model, context, { maxTokens: 30_000 })
  await models.completeSimple(model, context, {})
  assert.deepEqual(seen.map((request) => request.maxTokens), [30_000, undefined])
})
