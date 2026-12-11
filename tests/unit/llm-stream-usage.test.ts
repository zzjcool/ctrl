import assert from "node:assert/strict"
import { test } from "node:test"
import { DEFAULT_MAX_TOKENS, createChatCompletionsClient } from "../../src/engine/llm.ts"
import { SDK_MAX_TOKENS } from "../../src/settings/defaults.ts"
import { DEFAULT_MAX_TOKENS as SERVER_MAX_TOKENS } from "../../src/server/server.ts"

const REQUEST = { messages: [{ role: "user" as const, content: "hi" }] }

function sse(chunks: string[]): Response {
  const encoder = new TextEncoder()
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk))
      controller.close()
    },
  })
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } })
}

function dataLine(payload: unknown): string {
  return `data: ${JSON.stringify(payload)}\n\n`
}

function textChunk(content: string, finishReason?: string): string {
  return dataLine({
    choices: [{ index: 0, delta: { content }, ...(finishReason === undefined ? {} : { finish_reason: finishReason }) }],
  })
}

function usageChunk(usage: Record<string, number>): string {
  return dataLine({ choices: [], usage })
}

function jsonAnswer(usage: Record<string, number>): Response {
  return new Response(
    JSON.stringify({
      choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
      usage,
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  )
}

interface Recorder {
  bodies: Record<string, unknown>[]
}

function recorderClient(respond: () => Response): { client: ReturnType<typeof createChatCompletionsClient>; bodies: Record<string, unknown>[] } {
  const bodies: Record<string, unknown>[] = []
  const client = createChatCompletionsClient({
    baseUrl: "http://fake.local/v1",
    model: "fake-model",
    apiKey: "test-key",
    fetch: async (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      if (init?.body !== undefined) bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>)
      return respond()
    },
    sleep: async () => {},
    random: () => 0.5,
    attempts: 3,
    baseDelayMs: 1,
  })
  return { client, bodies }
}

const DONE = "data: [DONE]\n\n"

test("a streamed call asks the gateway for usage and sends the 8192 budget the sdk is told", async () => {
  const fake = recorderClient(() =>
    sse([
      textChunk("hi", "stop"),
      usageChunk({ prompt_tokens: 9, completion_tokens: 4, total_tokens: 13 }),
      DONE,
    ]),
  )
  const response = await fake.client.completeStream!(REQUEST, () => {})

  assert.deepEqual(
    fake.bodies[0]?.stream_options,
    { include_usage: true },
    "without stream_options an OpenAI-compatible gateway reports no usage for a streamed turn",
  )
  assert.equal(fake.bodies[0]?.stream, true)
  assert.equal(fake.bodies[0]?.max_tokens, DEFAULT_MAX_TOKENS, "the streamed body carries the configured budget")
  assert.equal(DEFAULT_MAX_TOKENS, 8192, "the engine default is the 8192 it advertises to the sdk")
  assert.equal(SDK_MAX_TOKENS, DEFAULT_MAX_TOKENS, "the sdk budget and the wire budget are one number")
  assert.equal(SERVER_MAX_TOKENS, DEFAULT_MAX_TOKENS, "the server setting fallback and the wire budget are one number")
  assert.deepEqual(response.usage, { promptTokens: 9, completionTokens: 4, totalTokens: 13 })

  const whole = recorderClient(() => jsonAnswer({ prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 }))
  await whole.client.complete(REQUEST)
  assert.equal(
    "stream_options" in (whole.bodies[0] ?? {}),
    false,
    "a non-streamed call must not send a streaming-only option",
  )

  const capped = recorderClient(() => jsonAnswer({ prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }))
  await capped.client.complete({ ...REQUEST, maxTokens: 512 })
  assert.equal(capped.bodies[0]?.max_tokens, 512, "a per-request budget still wins over the default")
})

test("a streamed call drops stream_options once a gateway refuses it", async () => {
  const bodies: Record<string, unknown>[] = []
  let calls = 0
  const client = createChatCompletionsClient({
    baseUrl: "http://fake.local/v1",
    model: "fake-model",
    apiKey: "test-key",
    fetch: async (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      calls += 1
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
      if (calls === 1) {
        return new Response(JSON.stringify({ error: { message: "Unrecognized request argument: stream_options" } }), {
          status: 400,
          headers: { "content-type": "application/json" },
        })
      }
      return sse([textChunk("fallback", "stop"), DONE])
    },
    sleep: async () => {},
    random: () => 0.5,
    attempts: 3,
    baseDelayMs: 1,
  })

  const response = await client.completeStream!(REQUEST, () => {})
  assert.equal(response.text, "fallback")
  assert.deepEqual(bodies[0]?.stream_options, { include_usage: true })
  assert.equal("stream_options" in (bodies[1] ?? {}), false, "the compat retry leaves the unsupported field out")
})

test("two clients running at once keep their cache head and task label apart", async () => {
  const captured: string[] = []
  const originalWrite = process.stderr.write
  const originalLog = process.env.CTRL_CACHE_LOG
  process.stderr.write = ((chunk: unknown) => {
    captured.push(String(chunk))
    return true
  }) as typeof process.stderr.write
  process.env.CTRL_CACHE_LOG = "1"
  try {
    let releaseFirst: () => void = () => {}
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    const answer = () =>
      jsonAnswer({ prompt_tokens: 7, completion_tokens: 2, total_tokens: 9 })
    const first = createChatCompletionsClient({
      baseUrl: "http://fake.local/v1",
      model: "fake-model",
      apiKey: "test-key",
      identity: { task: "turn" },
      fetch: async () => {
        await firstGate
        return answer()
      },
    })
    const second = createChatCompletionsClient({
      baseUrl: "http://fake.local/v1",
      model: "fake-model",
      apiKey: "test-key",
      identity: { task: "dream" },
      fetch: async () => {
        releaseFirst()
        return answer()
      },
    })
    await Promise.all([first.complete(REQUEST), second.complete(REQUEST)])
  } finally {
    process.stderr.write = originalWrite
    if (originalLog === undefined) delete process.env.CTRL_CACHE_LOG
    else process.env.CTRL_CACHE_LOG = originalLog
  }

  const heads = captured.filter((line) => line.includes("ctrl: llm.head"))
  assert.equal(heads.length, 2, `both requests log one head, got ${JSON.stringify(captured)}`)
  for (const line of heads) {
    assert.match(line, /\(changed\)/, "each client compares against its own previous head")
  }

  const tasks = captured
    .filter((line) => line.includes("ctrl: llm.cache"))
    .map((line) => /task=(\S+)/.exec(line)?.[1])
  assert.deepEqual(tasks.sort(), ["dream", "turn"], "each usage line names the task of the client that sent it")
})
