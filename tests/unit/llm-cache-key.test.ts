import assert from "node:assert/strict"
import type { DatabaseSync } from "node:sqlite"
import { after, test } from "node:test"
import type { LlmClient, LlmCompleteRequest, LlmResponse } from "../../src/engine/types.ts"
import { createChatCompletionsClient } from "../../src/engine/llm.ts"
import { clampPromptCacheKey, promptCacheKeyFor, resolvePromptCache } from "../../src/engine/llm-cache.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import { createSettingLlmFactory } from "../../src/server/llm-factory.ts"
import { clearSettingsCache, setSettings } from "../../src/settings/settings.ts"

const REQUEST: LlmCompleteRequest = { messages: [{ role: "user", content: "hi" }] }

const open: DatabaseSync[] = []

after(() => {
  for (const db of open) db.close()
  open.length = 0
  clearSettingsCache()
})

function jsonAnswer(): Response {
  return new Response(
    JSON.stringify({
      choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  )
}

function sseAnswer(): Response {
  const encoder = new TextEncoder()
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(
        encoder.encode(
          `data: ${JSON.stringify({
            choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }],
          })}\n\n`,
        ),
      )
      controller.enqueue(encoder.encode("data: [DONE]\n\n"))
      controller.close()
    },
  })
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } })
}

interface Recorded {
  body: Record<string, unknown>
  headers: Record<string, string>
}

function recordingClient(
  respond: (call: number) => Response,
  options: {
    sessionId?: string
    promptCacheKey?: string
    identity?: { agent?: string; task?: string }
  } = {},
): { client: ReturnType<typeof createChatCompletionsClient>; seen: Recorded[] } {
  const seen: Recorded[] = []
  const client = createChatCompletionsClient({
    baseUrl: "http://fake.local/v1",
    model: "fake-model",
    apiKey: "unit-test-key",
    ...options,
    fetch: async (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      seen.push({
        body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
        headers: { ...(init?.headers as Record<string, string>) },
      })
      return respond(seen.length)
    },
    sleep: async () => {},
    random: () => 0.5,
    attempts: 3,
    baseDelayMs: 1,
  })
  return { client, seen }
}

test("clampPromptCacheKey keeps keys within the provider limit", () => {
  assert.equal(clampPromptCacheKey(undefined), undefined)
  assert.equal(clampPromptCacheKey(""), undefined)
  assert.equal(clampPromptCacheKey("ctrl:main:turn"), "ctrl:main:turn")
  const long = "x".repeat(100)
  assert.equal(clampPromptCacheKey(long)?.length, 64)
  assert.equal(clampPromptCacheKey(long), "x".repeat(64))
})

test("resolvePromptCache prefers explicit request keys and otherwise derives identity", () => {
  const derived = resolvePromptCache(REQUEST, { identity: { agent: "scout", task: "dream" } })
  assert.deepEqual(derived, { sessionId: "ctrl:scout:dream", cacheKey: "ctrl:scout:dream" })
  const explicit = resolvePromptCache({ ...REQUEST, sessionId: "sess-1" }, { identity: { agent: "scout", task: "dream" } })
  assert.deepEqual(explicit, { sessionId: "sess-1", cacheKey: "sess-1" })
  const keyed = resolvePromptCache({ ...REQUEST, promptCacheKey: "key-1" }, { sessionId: "sess-1" })
  assert.deepEqual(keyed, { sessionId: "sess-1", cacheKey: "key-1" })
})

test("both request paths carry prompt_cache_key and session affinity headers", async () => {
  const whole = recordingClient(() => jsonAnswer(), { sessionId: "agent-session-1" })
  await whole.client.complete(REQUEST)
  const first = whole.seen[0]
  assert.equal(first?.body.prompt_cache_key, "agent-session-1")
  assert.equal(first?.headers["session-id"], "agent-session-1")
  assert.equal(first?.headers["x-client-request-id"], "agent-session-1")
  assert.equal(first?.headers["x-session-affinity"], "agent-session-1")

  const streamed = recordingClient(() => sseAnswer(), { identity: { agent: "scout", task: "turn" } })
  await streamed.client.completeStream!(REQUEST, () => {})
  const second = streamed.seen[0]
  assert.equal(second?.body.prompt_cache_key, "ctrl:scout:turn")
  assert.equal(second?.headers["session-id"], "ctrl:scout:turn")
  assert.equal(second?.headers["x-client-request-id"], "ctrl:scout:turn")

  const perRequest = recordingClient(() => jsonAnswer(), { sessionId: "client-session" })
  await perRequest.client.complete({ ...REQUEST, promptCacheKey: "request-key", sessionId: "request-session" })
  const third = perRequest.seen[0]
  assert.equal(third?.body.prompt_cache_key, "request-key")
  assert.equal(third?.headers["x-client-request-id"], "request-session")
})

test("a gateway refusing prompt_cache_key is retried without it", async () => {
  const whole = recordingClient((call) => {
    if (call === 1) {
      return new Response(JSON.stringify({ error: { message: "Unrecognized request argument: prompt_cache_key" } }), {
        status: 400,
        headers: { "content-type": "application/json" },
      })
    }
    return jsonAnswer()
  }, { sessionId: "refused-session" })
  const answer = await whole.client.complete(REQUEST)
  assert.equal(answer.text, "ok")
  assert.equal(whole.seen.length, 2)
  assert.equal(whole.seen[0]?.body.prompt_cache_key, "refused-session")
  assert.equal("prompt_cache_key" in (whole.seen[1]?.body ?? {}), false)
  assert.equal(whole.seen[1]?.headers["x-client-request-id"], "refused-session")

  const streamed = recordingClient((call) => {
    if (call === 1) {
      return new Response(JSON.stringify({ error: { message: "Unknown field prompt_cache_key" } }), {
        status: 400,
        headers: { "content-type": "application/json" },
      })
    }
    return sseAnswer()
  }, { sessionId: "refused-stream-session" })
  const streamedAnswer = await streamed.client.completeStream!(REQUEST, () => {})
  assert.equal(streamedAnswer.text, "ok")
  assert.equal(streamed.seen.length, 2)
  assert.equal(streamed.seen[0]?.body.prompt_cache_key, "refused-stream-session")
  assert.equal("prompt_cache_key" in (streamed.seen[1]?.body ?? {}), false)
})

test("the setting factory derives one stable cache key per agent and kind", async () => {
  clearSettingsCache()
  const db = openMemoryDb(":memory:")
  open.push(db)
  setSettings(db, { turnModel: "inherit", dreamModel: "inherit", schedulerModel: "inherit" })
  const seen: Recorded[] = []
  const factory = createSettingLlmFactory({
    baseModel: "base/model",
    env: {},
    maxTokens: 16,
    agent: "scout",
    clientOptions: {
      baseUrl: "http://fake.local/v1",
      apiKey: "unit-test-key",
      fetch: async (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        seen.push({
          body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
          headers: { ...(init?.headers as Record<string, string>) },
        })
        return jsonAnswer()
      },
    },
  })
  const turn = factory("base/model", "turn") as LlmClient
  const dream = factory("base/model", "dream") as LlmClient
  await turn.complete(REQUEST)
  await dream.complete(REQUEST)
  assert.equal(seen[0]?.body.prompt_cache_key, promptCacheKeyFor("scout", "turn"))
  assert.equal(seen[1]?.body.prompt_cache_key, promptCacheKeyFor("scout", "dream"))
  assert.equal(seen[0]?.headers["x-client-request-id"], "ctrl:scout:turn")
  assert.equal(seen[1]?.headers["x-client-request-id"], "ctrl:scout:dream")
  assert.notEqual(seen[0]?.body.prompt_cache_key, seen[1]?.body.prompt_cache_key)
})
