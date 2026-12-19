import assert from "node:assert/strict"
import { test } from "node:test"
import { DURABLE_COMPACTION_THRESHOLD_RATIO, compactionPolicyFor } from "../../src/engine/durable/engine.ts"
import { contextWindowForModel } from "../../src/settings/models.ts"
import { createCtrlModels } from "../../src/engine/durable/model.ts"
import type { LlmClient, LlmCompleteRequest } from "../../src/engine/types.ts"

test("the durable compaction policy compacts a 1M window blocking at 35 percent", () => {
  assert.equal(DURABLE_COMPACTION_THRESHOLD_RATIO, 0.35)
  const policy = compactionPolicyFor(1_000_000)
  assert.deepEqual(policy, {
    enabled: true,
    reserveTokens: 650_000,
    keepRecentTokens: 40_000,
    backgroundTokens: 0,
  })
  const blocking = 1_000_000 - (policy.reserveTokens ?? 0)
  const background = blocking - (policy.backgroundTokens ?? 0)
  assert.equal(blocking, 350_000)
  assert.equal(background, 350_000)
  assert.equal(blocking / 1_000_000, DURABLE_COMPACTION_THRESHOLD_RATIO)
  assert.ok(policy.keepRecentTokens * 4 < blocking)
})

test("the main model resolves a 1M window and compacts blocking at 350k with no background task", () => {
  const window = contextWindowForModel("workbuddy/deepseek-v4.1-flash")
  assert.equal(window, 1_000_000)
  const policy = compactionPolicyFor(window)
  const blocking = window - (policy.reserveTokens ?? 0)
  const background = blocking - (policy.backgroundTokens ?? 0)
  assert.equal(blocking, 350_000)
  assert.equal(background, 350_000)
  assert.equal(policy.backgroundTokens, 0)
  assert.equal(policy.keepRecentTokens, 40_000)
  assert.equal(policy.enabled, true)
})

test("the compaction policy scales down a 128k window to 35 percent blocking", () => {
  const policy = compactionPolicyFor(128_000)
  assert.deepEqual(policy, {
    enabled: true,
    reserveTokens: 83_200,
    keepRecentTokens: 5_600,
    backgroundTokens: 0,
  })
  const blocking = 128_000 - (policy.reserveTokens ?? 0)
  const background = blocking - (policy.backgroundTokens ?? 0)
  assert.equal(blocking, 44_800)
  assert.equal(background, 44_800)
})

test("the compaction policy keeps a 24k threshold floor for a 32k window", () => {
  const policy = compactionPolicyFor(32_000)
  assert.deepEqual(policy, {
    enabled: true,
    reserveTokens: 8_000,
    keepRecentTokens: 4_000,
    backgroundTokens: 0,
  })
  const blocking = 32_000 - (policy.reserveTokens ?? 0)
  const background = blocking - (policy.backgroundTokens ?? 0)
  assert.equal(blocking, 24_000)
  assert.equal(background, 24_000)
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
