import assert from "node:assert/strict"
import { test } from "node:test"
import { LlmHttpError, createChatCompletionsClient, waitBeforeRetry } from "../../src/engine/llm.ts"

const REQUEST = { messages: [{ role: "user" as const, content: "hi" }] }

function busy(): Response {
  return new Response("slow down", { status: 429, headers: { "retry-after": "300" } })
}

test("an aborted turn leaves the retry ladder at once instead of sleeping the backoff", { timeout: 5_000 }, async () => {
  let calls = 0
  const client = createChatCompletionsClient({
    baseUrl: "http://fake.local/v1",
    model: "fake-model",
    apiKey: "test-key",
    fetch: async () => {
      calls += 1
      return busy()
    },
    attempts: 3,
    baseDelayMs: 5_000,
    maxDelayMs: 5_000,
    random: () => 0.5,
  })

  const controller = new AbortController()
  let abortedAt = 0
  const abort = setTimeout(() => {
    abortedAt = Date.now()
    controller.abort()
  }, 25)
  try {
    await assert.rejects(client.complete({ ...REQUEST, signal: controller.signal }), /LLM request aborted/)
  } finally {
    clearTimeout(abort)
  }

  assert.equal(calls, 1, "the retry after the abort must never reach the wire")
  assert.ok(
    Date.now() - abortedAt < 50,
    `the abort must cut the 300s retry-after wait short, took ${Date.now() - abortedAt}ms`,
  )
})

test("waitBeforeRetry itself refuses to sleep once the signal is already aborted", async () => {
  const controller = new AbortController()
  controller.abort()
  let slept = false
  await assert.rejects(
    waitBeforeRetry(1, 1_000, 5_000, () => 0.5, async () => {
      slept = true
    }, undefined, controller.signal),
    /LLM request aborted/,
  )
  assert.equal(slept, false, "an already-aborted request never starts a timer")
})

test("a live retry still waits the retry-after when nobody aborts", async () => {
  const waits: number[] = []
  await waitBeforeRetry(
    1,
    500,
    20_000,
    () => 0.5,
    async (milliseconds) => {
      waits.push(milliseconds)
    },
    new LlmHttpError(429, "http://fake.local/v1/chat/completions", "busy", 60_000),
    new AbortController().signal,
  )
  assert.deepEqual(waits, [60_000], "the backoff is still honoured without an abort")
})
