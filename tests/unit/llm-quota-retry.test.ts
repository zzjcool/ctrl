import assert from "node:assert/strict"
import { test } from "node:test"
import type { LlmClient, LlmDelta } from "../../src/engine/durable.ts"
import {
  LlmHttpError,
  MAX_RETRY_AFTER_MS,
  TURN_RETRY_POLICY,
  createChatCompletionsClient,
  isRetryableStatus,
  waitBeforeRetry,
} from "../../src/engine/llm.ts"

const REQUEST = { messages: [{ role: "user" as const, content: "hello" }] }
const ENDPOINT = "http://fake.local/v1/chat/completions"

interface Fake {
  client: LlmClient
  calls: () => number
  waits: () => number[]
}

function fakeClient(respond: () => Response, attempts: number = TURN_RETRY_POLICY.attempts): Fake {
  const state = { calls: 0 }
  const waits: number[] = []
  const client = createChatCompletionsClient({
    baseUrl: "http://fake.local/v1",
    model: "fake-model",
    apiKey: "test-key",
    fetch: async () => {
      state.calls += 1
      return respond()
    },
    sleep: async (milliseconds) => {
      waits.push(milliseconds)
    },
    random: () => 0.5,
    attempts,
    baseDelayMs: 1,
    maxDelayMs: TURN_RETRY_POLICY.maxDelayMs,
  })
  return {
    client,
    waits: () => waits,
    calls: () => state.calls,
  }
}

const QUOTA_BODY = JSON.stringify({
  error: {
    message: "You exceeded your current quota, please check your plan and billing details.",
    type: "insufficient_quota",
    code: "insufficient_quota",
  },
})

test("a 429 that reports a spent quota is sent exactly once", async () => {
  const fake = fakeClient(() => new Response(QUOTA_BODY, { status: 429, headers: { "retry-after": "60" } }))
  await assert.rejects(
    () => fake.client.complete(REQUEST),
    (error: unknown) => {
      assert.ok(error instanceof LlmHttpError)
      assert.equal(error.kind, "quota")
      assert.equal(error.retryable, false)
      assert.equal(error.retryAfterMs, 60_000)
      return true
    },
  )
  assert.equal(fake.calls(), 1, "a spent quota never succeeds on a second try")
  assert.deepEqual(fake.waits(), [], "nothing is waited out for a spent quota")
})

test("the same verdict holds when the body only carries code 14018", async () => {
  const body = JSON.stringify({ error: { code: 14018, message: "daily quota exhausted" } })
  const fake = fakeClient(() => new Response(body, { status: 429 }))
  await assert.rejects(
    () => fake.client.complete(REQUEST),
    (error: unknown) => {
      assert.ok(error instanceof LlmHttpError)
      assert.equal(error.kind, "quota")
      return true
    },
  )
  assert.equal(fake.calls(), 1)
})

test("a quota body written in chinese is recognised too", async () => {
  const fake = fakeClient(() => new Response("额度已用尽，请在控制台续费", { status: 429 }))
  await assert.rejects(
    () => fake.client.complete(REQUEST),
    (error: unknown) => {
      assert.ok(error instanceof LlmHttpError)
      assert.equal(error.kind, "quota")
      return true
    },
  )
  assert.equal(fake.calls(), 1)
})

test("the stream path treats a spent quota the same way", async () => {
  const fake = fakeClient(() => new Response(QUOTA_BODY, { status: 429 }))
  const deltas: string[] = []
  const onDelta: LlmDelta = (text) => deltas.push(text)
  await assert.rejects(() => fake.client.completeStream!(REQUEST, onDelta))
  assert.equal(fake.calls(), 1, "the streaming client does not burn five requests either")
  assert.deepEqual(deltas, [])
})

test("a plain rate-limit 429 keeps its whole retry budget", async () => {
  const body = JSON.stringify({ error: { message: "rate limit exceeded, slow down", type: "rate_limit" } })
  const fake = fakeClient(() => new Response(body, { status: 429 }))
  await assert.rejects(
    () => fake.client.complete(REQUEST),
    (error: unknown) => {
      assert.match((error as Error).message, /failed after 5 attempts/)
      const cause = (error as Error & { cause?: unknown }).cause
      assert.ok(cause instanceof LlmHttpError)
      assert.equal(cause.kind, "rate-limit")
      assert.equal(cause.retryable, true)
      return true
    },
  )
  assert.equal(fake.calls(), 5, "a real throttle still gets its five tries")
  assert.equal(fake.waits().length, 4)
})

test("isRetryableStatus refuses a quota failure and keeps a throttle", () => {
  assert.equal(isRetryableStatus(429), true)
  assert.equal(isRetryableStatus(429, "rate-limit"), true)
  assert.equal(isRetryableStatus(429, "quota"), false)
  assert.equal(isRetryableStatus(500, "quota"), false)
  assert.equal(isRetryableStatus(400, "rate-limit"), false)
})

test("a sixty second retry-after is waited out in full", async () => {
  const calls = fakeClient(
    () => new Response("slow down", { status: 429, headers: { "retry-after": "60" } }),
    2,
  )
  await assert.rejects(() => calls.client.complete(REQUEST))
  assert.equal(calls.calls(), 2)
  const first = calls.waits()[0]
  assert.ok(first !== undefined, "the client waited before the second attempt")
  assert.ok(first >= 60_000, `waited ${first}ms, less than the retry-after the server asked for`)
})

test("waitBeforeRetry obeys retry-after instead of clamping it to the backoff ceiling", async () => {
  const waits: number[] = []
  await waitBeforeRetry(
    1,
    TURN_RETRY_POLICY.baseDelayMs,
    TURN_RETRY_POLICY.maxDelayMs,
    () => 0.5,
    async (milliseconds) => {
      waits.push(milliseconds)
    },
    new LlmHttpError(429, ENDPOINT, "slow down", 60_000),
  )
  assert.deepEqual(waits, [60_000])
})

test("an absurd retry-after is still capped at five minutes", async () => {
  assert.equal(MAX_RETRY_AFTER_MS, 300_000)
  const waits: number[] = []
  await waitBeforeRetry(
    1,
    TURN_RETRY_POLICY.baseDelayMs,
    TURN_RETRY_POLICY.maxDelayMs,
    () => 0.5,
    async (milliseconds) => {
      waits.push(milliseconds)
    },
    new LlmHttpError(503, ENDPOINT, "busy", 600_000),
  )
  assert.deepEqual(waits, [MAX_RETRY_AFTER_MS])
})

test("without retry-after the jittered backoff still respects the ceiling", async () => {
  const waits: number[] = []
  await waitBeforeRetry(8, TURN_RETRY_POLICY.baseDelayMs, TURN_RETRY_POLICY.maxDelayMs, () => 0.5, async (ms) => {
    waits.push(ms)
  })
  assert.deepEqual(waits, [TURN_RETRY_POLICY.maxDelayMs])
})
