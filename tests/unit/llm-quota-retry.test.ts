import assert from "node:assert/strict"
import { test } from "node:test"
import type { LlmClient, LlmDelta } from "../../src/engine/durable.ts"
import {
  LlmHttpError,
  MAX_RETRY_AFTER_MS,
  TURN_RETRY_POLICY,
  createChatCompletionsClient,
  failureKind,
  isQuotaBody,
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

test("a spent quota is named from its structured fields alone", () => {
  assert.equal(isQuotaBody(QUOTA_BODY), true)
  assert.equal(failureKind(429, QUOTA_BODY), "quota")
  const coded = JSON.stringify({ error: { code: 14018, message: "daily quota exhausted" } })
  assert.equal(isQuotaBody(coded), true)
  assert.equal(failureKind(429, coded), "quota")
  const chinese = "额度已用尽，请在控制台续费"
  assert.equal(isQuotaBody(chinese), true)
  assert.equal(failureKind(429, chinese), "quota")
})

test("a real throttle that merely talks about quotas stays retryable", () => {
  const bodies = [
    JSON.stringify({ error: { message: "rate limit exceeded for quota group", type: "rate_limit_error" } }),
    "rate limit exceeded for quota group, retry later",
    JSON.stringify({
      error: { message: "slow down, this is not an insufficient_quota failure", type: "rate_limit_error" },
    }),
    JSON.stringify({ error: { message: "请求过于频繁，请稍后重试；额度本身没有问题", type: "rate_limit" } }),
  ]
  for (const body of bodies) {
    assert.equal(isQuotaBody(body), false, `a throttle was misread as a spent quota: ${body}`)
    assert.equal(failureKind(429, body), "rate-limit", `a throttle was misread as a spent quota: ${body}`)
  }
})

test("a plain-text throttle that only mentions the daily quota stays retryable", async () => {
  const body = "请求过于频繁，请稍后重试；今日额度刷新后即可继续"
  assert.equal(isQuotaBody(body), false, `a throttle was misread as a spent quota: ${body}`)
  assert.equal(failureKind(429, body), "rate-limit")
  const fake = fakeClient(() => new Response(body, { status: 429 }))
  await assert.rejects(
    () => fake.client.complete(REQUEST),
    (error: unknown) => {
      const cause = (error as Error & { cause?: unknown }).cause
      assert.ok(cause instanceof LlmHttpError)
      assert.equal(cause.kind, "rate-limit")
      assert.equal(cause.retryable, true)
      return true
    },
  )
  assert.equal(fake.calls(), 5, "a plain-text throttle keeps its five tries")
})

test("a plain-text throttle that names the quota group stays retryable", async () => {
  const body = "配额组限流，请稍后重试"
  assert.equal(isQuotaBody(body), false, `a throttle was misread as a spent quota: ${body}`)
  assert.equal(failureKind(429, body), "rate-limit")
  const fake = fakeClient(() => new Response(body, { status: 429 }))
  await assert.rejects(
    () => fake.client.complete(REQUEST),
    (error: unknown) => {
      const cause = (error as Error & { cause?: unknown }).cause
      assert.ok(cause instanceof LlmHttpError)
      assert.equal(cause.kind, "rate-limit")
      assert.equal(cause.retryable, true)
      return true
    },
  )
  assert.equal(fake.calls(), 5, "a plain-text throttle keeps its five tries")
})

test("a plain-text body that states the quota is gone is still a spent quota", () => {
  const bodies = ["额度已用尽，请明天再试", "配额已用尽", "额度已耗尽", "配额已耗尽"]
  for (const body of bodies) {
    assert.equal(isQuotaBody(body), true, `a spent quota was missed: ${body}`)
    assert.equal(failureKind(429, body), "quota", `a spent quota was missed: ${body}`)
    assert.equal(isRetryableStatus(429, failureKind(429, body)), false)
  }
})

test("the structured fields alone still decide a spent quota", () => {
  const byType = JSON.stringify({ error: { type: "insufficient_quota" } })
  assert.equal(isQuotaBody(byType), true)
  assert.equal(failureKind(429, byType), "quota")
  const byCode = JSON.stringify({ error: { code: 14018 } })
  assert.equal(isQuotaBody(byCode), true)
  assert.equal(failureKind(429, byCode), "quota")
  const byTopLevelCode = JSON.stringify({ code: "14018", message: "daily quota exhausted" })
  assert.equal(isQuotaBody(byTopLevelCode), true)
  assert.equal(failureKind(429, byTopLevelCode), "quota")
  const chineseJson = JSON.stringify({
    error: { message: "今日额度已用尽", type: "insufficient_quota" },
  })
  assert.equal(isQuotaBody(chineseJson), true)
  assert.equal(failureKind(429, chineseJson), "quota")
  const chineseJsonWithoutStructuredField = JSON.stringify({
    error: { message: "今日额度已用尽", type: "quota_exceeded" },
  })
  assert.equal(isQuotaBody(chineseJsonWithoutStructuredField), false)
  assert.equal(failureKind(429, chineseJsonWithoutStructuredField), "rate-limit")
})

test("an empty, null or unparsable body is never a spent quota", () => {
  const bodies = ["", "null", "gateway timeout", "<html>502 Bad Gateway</html>", "{}", "[]"]
  for (const body of bodies) {
    assert.equal(isQuotaBody(body), false, `misread as a spent quota: ${JSON.stringify(body)}`)
    assert.equal(failureKind(429, body), "rate-limit", `misread as a spent quota: ${JSON.stringify(body)}`)
  }
})

test("a throttle that mentions the quota marker still burns its whole retry budget", async () => {
  const body = JSON.stringify({
    error: { message: "slow down, this is not an insufficient_quota failure", type: "rate_limit_error" },
  })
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
  assert.equal(fake.calls(), 5, "a throttle that talks about quota must not be written off")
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
