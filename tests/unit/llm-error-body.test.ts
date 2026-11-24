import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import type { LlmClient, LlmDelta } from "../../src/engine/durable.ts"
import {
  LLM_ERROR_BODY_CHARS,
  LlmHttpError,
  MAX_RETRY_AFTER_MS,
  TURN_RETRY_POLICY,
  createChatCompletionsClient,
  isRetryableStatus,
  parseRetryAfterMs,
  waitBeforeRetry,
} from "../../src/engine/llm.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import { runDream, type DreamLlm, type DreamResult } from "../../src/memory/dream.ts"
import type { LogEvent } from "../../src/memory/events.ts"

const dirs: string[] = []

after(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true })
})

const REQUEST = { messages: [{ role: "user" as const, content: "hello" }] }

interface Fake {
  client: LlmClient
  readonly calls: number
  bodies: Record<string, unknown>[]
}

function clientFor(respond: () => Response | Promise<Response>, attempts = 1): Fake {
  const state = { calls: 0 }
  const bodies: Record<string, unknown>[] = []
  const fetchImpl = async (_input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> => {
    state.calls += 1
    if (init?.body !== undefined) bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>)
    return await respond()
  }
  const client = createChatCompletionsClient({
    baseUrl: "http://fake.local/v1",
    model: "fake-model",
    apiKey: "test-key",
    fetch: fetchImpl,
    sleep: async () => {},
    random: () => 0.5,
    attempts,
    baseDelayMs: 1,
  })
  return {
    client,
    bodies,
    get calls() {
      return state.calls
    },
  }
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } })
}

function brokenBody(status: number): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.error(new Error("socket hang up"))
    },
  })
  return new Response(stream, { status })
}

function errorOf(error: unknown): Error {
  assert.ok(error instanceof Error, "expected an Error instance")
  return error
}

test("a non-2xx response carries the upstream body in the error message", async () => {
  const fake = clientFor(() => new Response('{"error":"upstream timeout"}', { status: 502 }))
  await assert.rejects(
    () => fake.client.complete(REQUEST),
    (error: unknown) => {
      const message = errorOf(error).message
      assert.match(message, /HTTP 502/)
      assert.match(message, /upstream timeout/)
      assert.match(message, /http:\/\/fake\.local\/v1\/chat\/completions/)
      return true
    },
  )
  assert.equal(fake.calls, 1)
})

test("a permanent HTTP failure exposes status and body as fields", async () => {
  const fake = clientFor(() => new Response("model not found", { status: 400 }))
  await assert.rejects(
    () => fake.client.complete(REQUEST),
    (error: unknown) => {
      assert.ok(error instanceof LlmHttpError)
      assert.equal(error.status, 400)
      assert.equal(error.endpoint, "http://fake.local/v1/chat/completions")
      assert.equal(error.body, "model not found")
      return true
    },
  )
  assert.equal(fake.calls, 1)
})

test("a non-2xx response with an empty body does not crash the client", async () => {
  const fake = clientFor(() => new Response("", { status: 500 }), 2)
  await assert.rejects(
    () => fake.client.complete(REQUEST),
    (error: unknown) => {
      const message = errorOf(error).message
      assert.match(message, /HTTP 500/)
      assert.match(message, /<empty body>/)
      return true
    },
  )
  assert.equal(fake.calls, 2, "a 500 is retried and every attempt keeps its body slot")
})

test("a long body is clipped at the character limit", async () => {
  const keep = "k".repeat(LLM_ERROR_BODY_CHARS)
  const sentinel = "SENTINEL_AFTER_LIMIT"
  const fake = clientFor(() => new Response(`${keep}${sentinel}${"z".repeat(5000)}`, { status: 400 }))
  await assert.rejects(
    () => fake.client.complete(REQUEST),
    (error: unknown) => {
      assert.ok(error instanceof LlmHttpError)
      const bodyChars = Array.from(error.body)
      assert.ok(bodyChars.length >= LLM_ERROR_BODY_CHARS, "the first 300 characters survive")
      assert.ok(bodyChars.length < LLM_ERROR_BODY_CHARS + 60, "the tail is not echoed")
      assert.equal(error.body.includes(sentinel), false, "anything past the limit is dropped")
      assert.equal(error.message.includes(sentinel), false)
      assert.equal(error.message.includes(keep), true)
      return true
    },
  )
})

test("a body that cannot be read degrades instead of masking the status", async () => {
  const fake = clientFor(() => brokenBody(502), 1)
  await assert.rejects(
    () => fake.client.complete(REQUEST),
    (error: unknown) => {
      const message = errorOf(error).message
      assert.match(message, /HTTP 502/)
      assert.match(message, /<body unavailable: socket hang up>/)
      return true
    },
  )
})

test("a successful response is parsed and its body is read exactly once", async () => {
  const payload = {
    choices: [{ index: 0, message: { role: "assistant", content: "whole answer" }, finish_reason: "stop" }],
    usage: { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 },
  }
  const state = { text: 0, json: 0 }
  const response = {
    ok: true,
    status: 200,
    headers: new Headers({ "content-type": "application/json" }),
    async text(): Promise<string> {
      state.text += 1
      return JSON.stringify(payload)
    },
    async json(): Promise<unknown> {
      state.json += 1
      return payload
    },
  } as unknown as Response
  const fake = clientFor(() => response)

  const result = await fake.client.complete(REQUEST)
  assert.equal(result.text, "whole answer")
  assert.deepEqual(result.usage, { promptTokens: 3, completionTokens: 4, totalTokens: 7 })
  assert.equal(state.text, 1, "the body is consumed once")
  assert.equal(state.json, 0, "no second consumer on the success path")
})

test("a malformed JSON body reports the snippet instead of a bare message", async () => {
  const fake = clientFor(() => jsonResponse("not an object"))
  await assert.rejects(
    () => fake.client.complete(REQUEST),
    (error: unknown) => {
      const message = errorOf(error).message
      assert.match(message, /Invalid LLM response: expected an object/)
      assert.match(message, /not an object/)
      return true
    },
  )
})

test("a broken stream keeps the text it already delivered", async () => {
  const encoder = new TextEncoder()
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const first = { choices: [{ index: 0, delta: { content: "half an answer" } }] }
      controller.enqueue(encoder.encode(`data: ${JSON.stringify(first)}\n\n`))
      controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":}}\n\n'))
      controller.close()
    },
  })
  const response = new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } })
  const fake = clientFor(() => response)
  const deltas: string[] = []
  const onDelta: LlmDelta = (text) => deltas.push(text)

  await assert.rejects(
    () => fake.client.completeStream!(REQUEST, onDelta),
    (error: unknown) => {
      const message = errorOf(error).message
      assert.match(message, /malformed JSON in stream chunk/)
      assert.match(message, /partial stream: text=14 chars/)
      assert.match(message, /half an answer/)
      return true
    },
  )
  assert.deepEqual(deltas, ["half an answer"], "the consumer already saw the partial text")
})

test("parseRetryAfterMs reads delta-seconds, fractional seconds and http-dates", () => {
  assert.equal(parseRetryAfterMs("120"), 120_000)
  assert.equal(parseRetryAfterMs("1.5"), 1500)
  assert.equal(parseRetryAfterMs("-5"), undefined)
  assert.equal(parseRetryAfterMs(""), undefined)
  assert.equal(parseRetryAfterMs(null), undefined)
  assert.equal(parseRetryAfterMs(undefined), undefined)
  assert.equal(parseRetryAfterMs("abc"), undefined)
  const future = parseRetryAfterMs(new Date(Date.now() + 90_000).toUTCString())
  assert.ok(future !== undefined && future > 0, `expected a positive wait, got ${future}`)
  assert.equal(parseRetryAfterMs(new Date(Date.now() - 60_000).toUTCString()), undefined)
})

test("408 is retryable while 400 and 413 stay fatal", () => {
  assert.equal(isRetryableStatus(408), true)
  assert.equal(isRetryableStatus(429), true)
  assert.equal(isRetryableStatus(503), true)
  assert.equal(isRetryableStatus(400), false)
  assert.equal(isRetryableStatus(413), false)
})

test("waitBeforeRetry prefers retry-after over exponential backoff", async () => {
  const waits: number[] = []
  await waitBeforeRetry(1, 500, 60_000, () => 0.5, async (ms) => {
    waits.push(ms)
  }, new LlmHttpError(429, "http://fake.local/v1/chat/completions", "slow down", 30_000))
  assert.deepEqual(waits, [30_000])

  const backoff: number[] = []
  await waitBeforeRetry(2, 500, 20_000, () => 0.5, async (ms) => {
    backoff.push(ms)
  })
  assert.deepEqual(backoff, [1000], "without retry-after the jittered backoff still applies")
})

test("waitBeforeRetry stops a huge retry-after at the absolute ceiling", async () => {
  const waits: number[] = []
  await waitBeforeRetry(1, 500, 20_000, () => 0.5, async (ms) => {
    waits.push(ms)
  }, new LlmHttpError(503, "http://fake.local/v1/chat/completions", "busy", 999_999))
  assert.deepEqual(waits, [MAX_RETRY_AFTER_MS])
})

test("the turn retry policy allows five attempts with a twenty second ceiling", () => {
  assert.equal(TURN_RETRY_POLICY.attempts, 5)
  assert.equal(TURN_RETRY_POLICY.maxDelayMs, 20_000)
})

test("a retryable response hands its retry-after header to the failure", async () => {
  const fake = clientFor(() => new Response("slow down", { status: 429, headers: { "retry-after": "2" } }), 1)
  await assert.rejects(
    () => fake.client.complete(REQUEST),
    (error: unknown) => {
      const cause = (error as Error & { cause?: unknown }).cause
      assert.ok(cause instanceof LlmHttpError)
      assert.equal(cause.status, 429)
      assert.equal(cause.retryAfterMs, 2000)
      return true
    },
  )
})

function dreamLog(): LogEvent[] {
  return [
    { seq: 0, ts: "2026-11-20T07:50:00.000Z", type: "user_message", data: { text: "我们继续做记忆系统" } },
    { seq: 1, ts: "2026-11-20T07:51:00.000Z", type: "assistant_message", data: { text: "好，先做窗口压缩" } },
  ]
}

test("a dream model failure records the prompt size beside the upstream error", async () => {
  const agentHome = await mkdtemp(path.join(tmpdir(), "ctrl-llm-error-"))
  dirs.push(agentHome)
  const db = openMemoryDb(":memory:")
  const llm: DreamLlm = {
    async complete() {
      throw new Error('HTTP 502 from http://fake.local/v1/chat/completions: {"error":"upstream timeout"}')
    },
  }
  let result: DreamResult
  try {
    result = await runDream({ db, agentHome, events: dreamLog(), llm, force: true })
  } finally {
    db.close()
  }
  const message = String(result.error)
  assert.match(message, /dream model call failed: HTTP 502/)
  assert.match(message, /upstream timeout/)
  const scale = /\[system=(\d+) chars, user=(\d+) chars, events=(\d+), total=(\d+)\]/.exec(message)
  assert.ok(scale !== null, `missing prompt scale in: ${message}`)
  assert.equal(Number(scale[3]), 2, "the event count comes from the batch")
  assert.ok(Number(scale[1]) > 0, "the system prompt is counted")
  assert.ok(Number(scale[2]) > 0, "the user prompt is counted")
  assert.equal(Number(scale[1]) + Number(scale[2]), Number(scale[4]))
})
