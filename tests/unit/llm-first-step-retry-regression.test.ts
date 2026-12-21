import assert from "node:assert/strict"
import { test } from "node:test"
import { createChatCompletionsClient } from "../../src/engine/llm.ts"

const REQUEST = { messages: [{ role: "user" as const, content: "hi" }] }

function sseAnswer(text: string): Response {
  const encoder = new TextEncoder()
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(
        encoder.encode(
          `data: ${JSON.stringify({
            choices: [{ index: 0, delta: { content: text }, finish_reason: "stop" }],
          })}\n\n`,
        ),
      )
      controller.enqueue(encoder.encode("data: [DONE]\n\n"))
      controller.close()
    },
  })
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } })
}

interface Harness {
  calls: () => number
  sleeps: () => number[]
  resets: () => number
  run: () => Promise<string>
}

function harness(respond: (call: number) => Response | Promise<Response>, attempts = 3): Harness {
  const state = { calls: 0 }
  const waits: number[] = []
  let resets = 0
  const client = createChatCompletionsClient({
    baseUrl: "http://fake.local/v1",
    model: "fake-model",
    apiKey: "test-key",
    fetch: async () => {
      state.calls += 1
      return await respond(state.calls)
    },
    sleep: async (milliseconds) => {
      waits.push(milliseconds)
    },
    random: () => 0.5,
    attempts,
    baseDelayMs: 100,
  })
  return {
    calls: () => state.calls,
    sleeps: () => waits,
    resets: () => resets,
    async run() {
      const response = await client.completeStream!(REQUEST, (_text, info) => {
        if (info?.reset === true) resets += 1
      })
      return response.text
    },
  }
}

test("a normal first-step request succeeds without retry or reset", async () => {
  const fake = harness(() => sseAnswer("ok"))
  assert.equal(await fake.run(), "ok")
  assert.equal(fake.calls(), 1)
  assert.equal(fake.resets(), 0)
  assert.deepEqual(fake.sleeps(), [])
})

test("a non-retryable HTTP error is not retried", async () => {
  const fake = harness(() => new Response("bad request", { status: 400 }))
  await assert.rejects(fake.run, /HTTP 400/)
  assert.equal(fake.calls(), 1)
  assert.equal(fake.resets(), 0)
  assert.deepEqual(fake.sleeps(), [])
})

test("a transient network failure is retried and recovers with a reset", async () => {
  const fake = harness((call) => {
    if (call === 1) {
      const cause = Object.assign(new Error(""), { code: "ETIMEDOUT" })
      throw new TypeError("fetch failed", { cause })
    }
    return sseAnswer("recovered")
  })
  assert.equal(await fake.run(), "recovered")
  assert.equal(fake.calls(), 2)
  assert.equal(fake.resets(), 1)
  assert.deepEqual(fake.sleeps(), [100])
})

test("retries stop at the configured attempt limit", async () => {
  const fake = harness(() => {
    const cause = Object.assign(new Error(""), { code: "ECONNRESET" })
    throw new TypeError("fetch failed", { cause })
  }, 2)
  await assert.rejects(fake.run, /failed after 2 attempts/)
  assert.equal(fake.calls(), 2)
  assert.equal(fake.resets(), 1)
  assert.equal(fake.sleeps().length, 1)
})
