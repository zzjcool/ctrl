import assert from "node:assert/strict"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import type { LlmClient } from "../../src/engine/durable.ts"
import { createChatCompletionsClient } from "../../src/engine/llm.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import {
  DEFAULT_DREAM_REASONING_EFFORT,
  DREAM_ATTEMPTS,
  DREAM_REASONING_EFFORT_KEY,
  dreamConfigPath,
  readDreamReasoningEffort,
  resolveDreamReasoningEffort,
  runDream,
  type DreamLlm,
} from "../../src/memory/dream.ts"
import type { LogEvent } from "../../src/memory/events.ts"

const dirs: string[] = []

after(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true })
})

async function agentHome(config?: unknown): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-dream-effort-"))
  dirs.push(root)
  const home = path.join(root, "agents", "scout")
  await mkdir(home, { recursive: true })
  if (config !== undefined) {
    await writeFile(path.join(root, "config.json"), `${JSON.stringify(config, null, 2)}\n`, "utf8")
  }
  return home
}

interface Recorder {
  fetch: typeof fetch
  readonly bodies: Record<string, unknown>[]
}

function recorder(respond: () => Response): Recorder {
  const bodies: Record<string, unknown>[] = []
  const fetchImpl: typeof fetch = async (_input, init) => {
    const body = typeof init?.body === "string" ? init.body : "{}"
    bodies.push(JSON.parse(body) as Record<string, unknown>)
    return respond()
  }
  return { fetch: fetchImpl, bodies }
}

function clientFor(opts: {
  fetch: typeof fetch
  attempts?: number
  reasoningEffort?: string
}): LlmClient {
  return createChatCompletionsClient({
    baseUrl: "http://fake.local/v1",
    model: "fake-model",
    apiKey: "test-key",
    fetch: opts.fetch,
    sleep: async () => undefined,
    random: () => 0.5,
    ...(opts.attempts !== undefined ? { attempts: opts.attempts } : {}),
    ...(opts.reasoningEffort !== undefined ? { reasoningEffort: opts.reasoningEffort } : {}),
  })
}

function answer(content: string): Response {
  return new Response(
    JSON.stringify({
      choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  )
}

function gatewayTimeout(): Response {
  return new Response("<html>cloudflare 502</html>", { status: 502 })
}

function dreamLlm(client: LlmClient): DreamLlm {
  return {
    complete: async (request) => await client.complete(request),
  }
}

const EVENTS: LogEvent[] = [
  { seq: 0, ts: "2026-11-22T15:00:00.000Z", type: "user_message", data: { text: "整理一下记忆系统" } },
  { seq: 1, ts: "2026-11-22T15:01:00.000Z", type: "assistant_message", data: { text: "先让 dream 用 off" } },
]

test("a dream asks for its own reasoning effort, not the turn's max", async () => {
  const home = await agentHome()
  const recorded = recorder(() => answer("{}"))
  const client = clientFor({ fetch: recorded.fetch, reasoningEffort: "max", attempts: 3 })
  const db = openMemoryDb(":memory:")
  try {
    const result = await runDream({ db, agentHome: home, events: EVENTS, llm: dreamLlm(client), force: true })
    assert.equal(result.error, undefined)
    assert.equal(DEFAULT_DREAM_REASONING_EFFORT, "off")
    assert.equal(recorded.bodies.length, 2, "one consolidation call plus one retro call")
    for (const body of recorded.bodies) assert.equal(body.reasoning_effort, "off")
  } finally {
    db.close()
  }
})

test("config.json can raise the dream effort without touching the client", async () => {
  const home = await agentHome({ [DREAM_REASONING_EFFORT_KEY]: "low" })
  const recorded = recorder(() => answer("{}"))
  const client = clientFor({ fetch: recorded.fetch, reasoningEffort: "max" })
  const db = openMemoryDb(":memory:")
  try {
    const result = await runDream({ db, agentHome: home, events: EVENTS, llm: dreamLlm(client), force: true })
    assert.equal(result.error, undefined)
    assert.equal(recorded.bodies.length, 2)
    for (const body of recorded.bodies) assert.equal(body.reasoning_effort, "low")
  } finally {
    db.close()
  }
})

test("an invalid dream effort falls back to the default and says so", async () => {
  const home = await agentHome({ [DREAM_REASONING_EFFORT_KEY]: "banana" })
  assert.equal(dreamConfigPath(home), path.join(path.dirname(path.dirname(home)), "config.json"))

  const notes: string[] = []
  assert.equal(readDreamReasoningEffort(home, (message) => notes.push(message)), "off")
  assert.equal(notes.length, 1)
  assert.match(notes[0] ?? "", /dreamReasoningEffort/)
  assert.match(notes[0] ?? "", /banana/)
  assert.equal(resolveDreamReasoningEffort("high", home, (message) => notes.push(message)), "high")
  assert.equal(resolveDreamReasoningEffort("xhigh", home, (message) => notes.push(message)), "off")

  const recorded = recorder(() => answer("{}"))
  const client = clientFor({ fetch: recorded.fetch, reasoningEffort: "max" })
  const db = openMemoryDb(":memory:")
  const warnings: string[] = []
  try {
    const result = await runDream({
      db,
      agentHome: home,
      events: EVENTS,
      llm: dreamLlm(client),
      force: true,
      warn: (message) => warnings.push(message),
    })
    assert.equal(result.error, undefined)
    assert.equal(recorded.bodies.length, 2)
    for (const body of recorded.bodies) assert.equal(body.reasoning_effort, "off")
    assert.equal(warnings.length, 1)
    assert.match(warnings[0] ?? "", /banana/)
  } finally {
    db.close()
  }
})

test("the turn path keeps the client's max effort and its own attempt count", async () => {
  const recorded = recorder(() => gatewayTimeout())
  const client = clientFor({ fetch: recorded.fetch, reasoningEffort: "max", attempts: 3 })
  await assert.rejects(
    () => client.complete({ messages: [{ role: "user", content: "hello" }] }),
    (error: unknown) => {
      assert.ok(error instanceof Error)
      assert.match(error.message, /after 3 attempts/)
      return true
    },
  )
  assert.equal(recorded.bodies.length, 3)
  for (const body of recorded.bodies) assert.equal(body.reasoning_effort, "max")
})

test("a dream gives up after two attempts instead of the client's three", async () => {
  const home = await agentHome()
  const recorded = recorder(() => gatewayTimeout())
  const client = clientFor({ fetch: recorded.fetch, reasoningEffort: "max", attempts: 3 })
  const db = openMemoryDb(":memory:")
  try {
    const result = await runDream({ db, agentHome: home, events: EVENTS, llm: dreamLlm(client), force: true })
    assert.equal(DREAM_ATTEMPTS, 2)
    assert.match(String(result.error), /dream model call failed/)
    assert.match(String(result.error), /after 2 attempts/)
    assert.equal(recorded.bodies.length, 2)
    for (const body of recorded.bodies) assert.equal(body.reasoning_effort, "off")
  } finally {
    db.close()
  }
})
