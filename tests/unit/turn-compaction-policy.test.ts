import assert from "node:assert/strict"
import { test } from "node:test"
import { compactionPolicyFor } from "../../src/engine/durable/engine.ts"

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
