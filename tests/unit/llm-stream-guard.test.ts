import assert from "node:assert/strict"
import { test } from "node:test"
import type { LlmDelta } from "../../src/engine/durable.ts"
import { createChatCompletionsClient } from "../../src/engine/llm.ts"
import { DEFAULT_LLM_FIRST_TOKEN_TIMEOUT_MS, DEFAULT_LLM_STREAM_IDLE_TIMEOUT_MS } from "../../src/engine/llm-stream-guard.ts"

const REQUEST = { messages: [{ role: "user" as const, content: "hi" }] }

function frame(delta: Record<string, unknown>, finish: string | null = null): string {
  return `data: ${JSON.stringify({ choices: [{ index: 0, delta, ...(finish === null ? {} : { finish_reason: finish }) }] })}\n\n`
}

const DONE = "data: [DONE]\n\n"

function encoderChunk(text: string): Uint8Array {
  return new TextEncoder().encode(text)
}

function sse(texts: string[]): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const text of texts) controller.enqueue(encoderChunk(text))
      controller.close()
    },
  })
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } })
}

function stalledSse(first: string): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoderChunk(first))
    },
  })
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } })
}

function heartbeatOnly(first = ""): { response: Response; cancels: () => number } {
  const timers = new Set<ReturnType<typeof setInterval>>()
  let cancels = 0
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      if (first !== "") controller.enqueue(encoderChunk(first))
      const timer = setInterval(() => {
        try {
          controller.enqueue(encoderChunk(": keepalive\n\n"))
        } catch {
          clearInterval(timer)
          timers.delete(timer)
        }
      }, 4)
      timer.unref?.()
      timers.add(timer)
    },
    cancel() {
      cancels += 1
      for (const timer of timers) clearInterval(timer)
      timers.clear()
    },
  })
  return {
    response: new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } }),
    cancels: () => cancels,
  }
}

function pacedSse(count: number, gapMs: number): Response {
  let index = 0
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (index >= count) {
        controller.enqueue(encoderChunk(frame({ content: "" }, "stop")))
        controller.enqueue(encoderChunk(DONE))
        controller.close()
        return
      }
      if (index > 0) await new Promise((resolve) => setTimeout(resolve, gapMs))
      index += 1
      controller.enqueue(encoderChunk(frame({ content: `part-${index} ` })))
    },
  })
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } })
}

interface Harness {
  calls: () => number
  resets: () => number
  run: (signal?: AbortSignal) => Promise<string>
  elapsed: () => number
}

function harness(
  respond: (call: number, init?: RequestInit) => Response | Promise<Response>,
  options: { attempts?: number; firstTokenTimeoutMs?: number; streamIdleTimeoutMs?: number; env?: NodeJS.ProcessEnv } = {},
): Harness {
  let calls = 0
  let resets = 0
  const started = Date.now()
  const client = createChatCompletionsClient({
    baseUrl: "http://fake.local/v1",
    model: "fake-model",
    apiKey: "test-key",
    fetch: async (_input, init) => {
      calls += 1
      return await respond(calls, init)
    },
    sleep: async () => {},
    random: () => 0.5,
    attempts: options.attempts ?? 3,
    baseDelayMs: 1,
    ...(options.firstTokenTimeoutMs === undefined ? {} : { firstTokenTimeoutMs: options.firstTokenTimeoutMs }),
    ...(options.streamIdleTimeoutMs === undefined ? {} : { streamIdleTimeoutMs: options.streamIdleTimeoutMs }),
    ...(options.env === undefined ? {} : { env: options.env }),
  })
  return {
    calls: () => calls,
    resets: () => resets,
    elapsed: () => Date.now() - started,
    async run(signal?: AbortSignal) {
      const onDelta: LlmDelta = (_text, info) => {
        if (info?.reset === true) resets += 1
      }
      const response = await client.completeStream!({ ...REQUEST, ...(signal === undefined ? {} : { signal }) }, onDelta)
      return response.text
    },
  }
}

test("default stream guard thresholds are bounded", () => {
  assert.equal(DEFAULT_LLM_FIRST_TOKEN_TIMEOUT_MS, 120_000)
  assert.equal(DEFAULT_LLM_STREAM_IDLE_TIMEOUT_MS, 30_000)
})

test("a mid-stream stall aborts the request and recovers through the existing retry ladder", async () => {
  const fake = harness(
    (call) => {
      if (call === 1) return stalledSse(frame({ reasoning_content: "先想一下" }))
      return sse([frame({ content: "recovered" }, "stop"), DONE])
    },
    { attempts: 2, streamIdleTimeoutMs: 25 },
  )
  assert.equal(await fake.run(), "recovered")
  assert.equal(fake.calls(), 2)
  assert.equal(fake.resets(), 1)
  assert.ok(fake.elapsed() >= 20 && fake.elapsed() < 800, `bounded recover took ${fake.elapsed()}ms`)
})

test("a permanently stalled stream stops at the configured attempt limit with the stall cause", async () => {
  const fake = harness(() => stalledSse(frame({ reasoning_content: "只输出一句" })), {
    attempts: 3,
    streamIdleTimeoutMs: 20,
  })
  await assert.rejects(fake.run, (error: Error) => {
    assert.match(error.message, /failed after 3 attempts/)
    assert.match(error.message, /LLM stream stalled: no new output for 20ms/)
    return true
  })
  assert.equal(fake.calls(), 3)
  assert.equal(fake.resets(), 2)
  assert.ok(fake.elapsed() < 1_000, `bounded failure took ${fake.elapsed()}ms`)
})

test("SSE keepalive comments do not hide a stalled thinking stream", async () => {
  const heartbeats: Array<{ response: Response; cancels: () => number }> = []
  const fake = harness(
    (call) => {
      if (call === 1) {
        const beat = heartbeatOnly(frame({ reasoning_content: "开头有输出" }))
        heartbeats.push(beat)
        return beat.response
      }
      return sse([frame({ content: "after heartbeat" }, "stop"), DONE])
    },
    { attempts: 2, streamIdleTimeoutMs: 25 },
  )
  assert.equal(await fake.run(), "after heartbeat")
  assert.equal(fake.calls(), 2)
  assert.ok((heartbeats[0]?.cancels() ?? 0) >= 1, "the stalled body is cancelled")
  assert.ok(fake.elapsed() < 800, `heartbeat stall took ${fake.elapsed()}ms`)
})

test("a slow stream that keeps emitting deltas is not killed by the idle threshold", async () => {
  const fake = harness(() => pacedSse(5, 10), {
    attempts: 1,
    streamIdleTimeoutMs: 35,
    firstTokenTimeoutMs: 200,
  })
  const text = await fake.run()
  assert.equal(text, "part-1 part-2 part-3 part-4 part-5 ")
  assert.equal(fake.calls(), 1)
  assert.ok(fake.elapsed() >= 35, `the paced stream really spanned the idle threshold, took ${fake.elapsed()}ms`)
})

test("reasoning field counts as stream progress for the stall guard", async () => {
  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      controller.enqueue(encoderChunk(frame({ content: "start " })))
      await new Promise((resolve) => setTimeout(resolve, 25))
      controller.enqueue(encoderChunk(frame({ reasoning: "思考中" })))
      await new Promise((resolve) => setTimeout(resolve, 25))
      controller.enqueue(encoderChunk(frame({ content: "done" }, "stop")))
      controller.enqueue(encoderChunk(DONE))
      controller.close()
    },
  })
  const fake = harness(() => new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } }), {
    attempts: 1,
    streamIdleTimeoutMs: 35,
    firstTokenTimeoutMs: 500,
  })
  assert.equal(await fake.run(), "start done")
})

test("a fetch that never answers is bounded even when the transport ignores abort", async () => {
  const fake = harness(() => new Promise<Response>(() => {}), {
    attempts: 2,
    firstTokenTimeoutMs: 25,
  })
  await assert.rejects(fake.run, /failed after 2 attempts[\s\S]*no first output within 25ms/)
  assert.equal(fake.calls(), 2)
  assert.ok(fake.elapsed() < 800, `hanging fetch took ${fake.elapsed()}ms`)
})

test("a user stop aborts a stalled stream immediately without waiting for the idle timeout", async () => {
  const fake = harness(() => stalledSse(frame({ reasoning_content: "卡住" })), {
    attempts: 3,
    streamIdleTimeoutMs: 5_000,
    firstTokenTimeoutMs: 5_000,
  })
  const controller = new AbortController()
  const abortAt = setTimeout(() => controller.abort(), 15)
  try {
    await assert.rejects(fake.run(controller.signal), /LLM request aborted/)
  } finally {
    clearTimeout(abortAt)
  }
  assert.equal(fake.calls(), 1)
  assert.ok(fake.elapsed() < 400, `aborted stream took ${fake.elapsed()}ms`)
})

test("a user stop aborts a body that never emits its first token", async () => {
  const fake = harness(() => new Response(new ReadableStream<Uint8Array>({ start() {} }), {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  }), {
    attempts: 3,
    streamIdleTimeoutMs: 5_000,
    firstTokenTimeoutMs: 5_000,
  })
  const controller = new AbortController()
  const abortAt = setTimeout(() => controller.abort(), 15)
  try {
    await assert.rejects(fake.run(controller.signal), /LLM request aborted/)
  } finally {
    clearTimeout(abortAt)
  }
  assert.equal(fake.calls(), 1)
  assert.ok(fake.elapsed() < 400, `aborted first token took ${fake.elapsed()}ms`)
})

test("environment overrides configure the idle timeout for production processes", async () => {
  const fake = harness(() => stalledSse(frame({ reasoning_content: "卡住" })), {
    attempts: 1,
    env: { ...process.env, CTRL_LLM_STREAM_IDLE_TIMEOUT_MS: "20" },
  })
  await assert.rejects(fake.run, /no new output for 20ms/)
  assert.ok(fake.elapsed() < 600, `env timeout took ${fake.elapsed()}ms`)
})
