import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, beforeEach, test } from "node:test"
import type { ToolSpec } from "../../src/engine/durable.ts"
import { createSession } from "../../src/engine/durable.ts"
import { createChatCompletionsClient } from "../../src/engine/llm.ts"
import { ImageAttachments } from "../../src/media/attachments.ts"
import type { AppContext } from "../../src/server/routes.ts"
import { runTurn } from "../../src/server/agent-routes.ts"
import { LOG_ID } from "../../src/server/agents.ts"
import { MAX_PENDING_TURNS, enqueuePendingTurn, listPendingTurns } from "../../src/server/pending-turns.ts"
import { TurnRegistry } from "../../src/server/turns.ts"
import {
  __resetSlowOpForTests,
  __setSlowThresholdForTests,
  flushSlowOps,
  setSlowOpEnabled,
  setSlowOpSink,
} from "../../src/server/slow-op.ts"

const dirs: string[] = []

let lines: string[] = []

beforeEach(() => {
  lines = []
  __resetSlowOpForTests()
  __setSlowThresholdForTests(0)
  setSlowOpSink((line) => {
    lines.push(line)
  })
  setSlowOpEnabled(true)
})

after(async () => {
  __resetSlowOpForTests()
  for (const dir of dirs) await rm(dir, { recursive: true, force: true })
})

function dataLine(payload: unknown): string {
  return `data: ${JSON.stringify(payload)}\n\n`
}

function textChunk(content: string, finishReason?: string): string {
  return dataLine({
    choices: [
      { index: 0, delta: { content }, ...(finishReason === undefined ? {} : { finish_reason: finishReason }) },
    ],
  })
}

function toolChunk(call: { callId: string; name: string; args: Record<string, unknown> }): string {
  return dataLine({
    choices: [
      {
        index: 0,
        delta: {
          tool_calls: [
            { index: 0, id: call.callId, type: "function", function: { name: call.name, arguments: JSON.stringify(call.args) } },
          ],
        },
      },
    ],
  })
}

const DONE = "data: [DONE]\n\n"

interface Staged {
  delayMs?: number
  text: string
}

function streamOf(parts: Staged[]): Response {
  const encoder = new TextEncoder()
  let index = 0
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const next = parts[index]
      index += 1
      if (next === undefined) {
        controller.close()
        return
      }
      if (next.delayMs !== undefined) await new Promise((resolve) => setTimeout(resolve, next.delayMs))
      controller.enqueue(encoder.encode(next.text))
    },
  })
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } })
}

function fetchQueue(responses: Response[]): { fetch: typeof fetch; bodies: Record<string, unknown>[] } {
  const queue = [...responses]
  const bodies: Record<string, unknown>[] = []
  const fetchImpl = async (_input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> => {
    if (init?.body !== undefined) bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>)
    const next = queue.shift()
    if (next === undefined) throw new Error("fake fetch ran out of responses")
    return next
  }
  return { fetch: fetchImpl as typeof fetch, bodies }
}

function ops(): string[] {
  return lines.map((line) => /^slow: (\S+) /.exec(line)?.[1] ?? "")
}

function lineFor(op: string): string {
  return lines.find((line) => line.startsWith(`slow: ${op} `)) ?? ""
}

async function newSession(): Promise<ReturnType<typeof createSession>> {
  const home = await mkdtemp(path.join(tmpdir(), "ctrl-stages-"))
  dirs.push(home)
  return createSession({ sessionId: "main", home, cwd: "/w", model: "fake-model" })
}

function fakeContext(
  home: string,
  client: ReturnType<typeof createChatCompletionsClient>,
  tools: ToolSpec[],
  turns = new TurnRegistry(),
): AppContext {
  return {
    root: home,
    agent: "scout",
    agentHome: home,
    workspace: "/w",
    maxSteps: 4,
    defaultModel: "fake-model",
    tools,
    turns,
    agentMemory: {
      remember: (input: { kind: string; text: string }) => ({ id: "m1", seq: 0, ts: "", ...input, tags: [], salience: 1 }),
      recall: () => [],
    },
    attachments: new ImageAttachments(),
    memory: { handle: () => undefined, importEvents: () => undefined },
    createLlm: () => client,
  } as unknown as AppContext
}

function recallTool(seen: string[]): ToolSpec {
  return {
    name: "recall",
    description: "search memory",
    parameters: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
    async execute(args) {
      seen.push(String(args.text))
      return { ok: true, output: `hit ${String(args.text)}` }
    },
  }
}

test("a real turn lights up every stage of the turn path", async () => {
  const session = await newSession()
  const seen: string[] = []
  const fake = fetchQueue([
    streamOf([
      { text: textChunk("looking") },
      { text: toolChunk({ callId: "c1", name: "recall", args: { text: "hello" } }) },
      { text: textChunk("", "tool_calls") },
      { text: DONE },
    ]),
    streamOf([{ text: textChunk("the answer", "stop") }, { text: DONE }]),
  ])
  const client = createChatCompletionsClient({
    baseUrl: "http://fake.local/v1",
    model: "fake-model",
    apiKey: "test-key",
    fetch: fake.fetch,
    sleep: async () => {},
    attempts: 1,
  })
  const ctx = fakeContext(session.dir.split("/sessions/")[0] ?? session.dir, client, [recallTool(seen)])

  await runTurn(ctx, session, "hello", new AbortController().signal, "turn")
  flushSlowOps()

  assert.deepEqual(seen, ["hello"], "the fake tool really ran")
  const recorded = new Set(ops())
  for (const op of ["turn.context", "turn.request", "turn.ttfb", "turn.sse", "turn.tool", "turn.append", "turn.total"]) {
    assert.ok(recorded.has(op), `missing ${op} in ${[...recorded].join(",")}`)
  }
  assert.ok(recorded.size >= 5)
  assert.equal(fake.bodies.length, 2, "two model steps ran")
})

test("the tool stage names the tool that really ran", async () => {
  const session = await newSession()
  const seen: string[] = []
  const fake = fetchQueue([
    streamOf([
      { text: toolChunk({ callId: "c9", name: "recall", args: { text: "berlin" } }) },
      { text: textChunk("", "tool_calls") },
      { text: DONE },
    ]),
    streamOf([{ text: textChunk("done", "stop") }, { text: DONE }]),
  ])
  const client = createChatCompletionsClient({
    baseUrl: "http://fake.local/v1",
    model: "fake-model",
    apiKey: "test-key",
    fetch: fake.fetch,
    sleep: async () => {},
    attempts: 1,
  })
  const ctx = fakeContext(session.dir.split("/sessions/")[0] ?? session.dir, client, [recallTool(seen)])

  await runTurn(ctx, session, "go", new AbortController().signal, "turn")
  flushSlowOps()

  assert.deepEqual(seen, ["berlin"])
  assert.match(lineFor("turn.tool"), /^slow: turn\.tool [\d.]+ms tool=recall$/)
  assert.match(lineFor("turn.append"), /^slow: turn\.append [\d.]+ms type=\S+$/)
  assert.match(lineFor("turn.context"), /^slow: turn\.context [\d.]+ms events=\d+ chars=\d+$/)
  assert.match(lineFor("turn.request"), /^slow: turn\.request [\d.]+ms bytes=\d+$/)
  assert.match(lineFor("turn.total"), /^slow: turn\.total [\d.]+ms events=\d+$/)
})

test("turn.sse counts chunks and the largest gap between them", async () => {
  const fake = fetchQueue([
    streamOf([
      { text: textChunk("first") },
      { text: textChunk("second"), delayMs: 140 },
      { text: textChunk("", "stop") },
      { text: DONE },
    ]),
  ])
  const client = createChatCompletionsClient({
    baseUrl: "http://fake.local/v1",
    model: "fake-model",
    apiKey: "test-key",
    fetch: fake.fetch,
    sleep: async () => {},
    attempts: 1,
  })

  const response = await client.completeStream!({ messages: [{ role: "user", content: "hi" }] }, () => undefined)
  flushSlowOps()

  assert.equal(response.text, "firstsecond")
  const line = lineFor("turn.sse")
  assert.match(line, /^slow: turn\.sse [\d.]+ms chunks=\d+ sumMs=[\d.]+ maxMs=[\d.]+ maxGapMs=\d+(\.\d+)?$/)
  const gap = Number(/maxGapMs=([\d.]+)/.exec(line)?.[1])
  assert.ok(gap >= 100, `maxGapMs=${gap} must expose the 140ms server wait: ${line}`)
  const chunks = Number(/chunks=(\d+)/.exec(line)?.[1])
  assert.equal(chunks, 4, "every sse chunk is counted once")
  assert.match(lineFor("turn.ttfb"), /^slow: turn\.ttfb [\d.]+ms$/)
})

test("an aborted turn counts as an attempt so the retry loop cannot spin forever", async () => {
  const session = await newSession()
  const home = session.dir.split("/sessions/")[0] ?? session.dir
  enqueuePendingTurn(home, { text: "被中断的一轮", origin: "heartbeat", error: "HTTP 429" })
  const controller = new AbortController()
  controller.abort()
  const fake = fetchQueue([streamOf([{ text: textChunk("never", "stop") }, { text: DONE }])])
  const client = createChatCompletionsClient({
    baseUrl: "http://fake.local/v1",
    model: "fake-model",
    apiKey: "test-key",
    fetch: fake.fetch,
    sleep: async () => {},
    attempts: 1,
  })
  const ctx = fakeContext(home, client, [])

  await runTurn(ctx, session, "被中断的一轮", controller.signal, "heartbeat")
  const turns = listPendingTurns(home)
  assert.equal(turns.length, 1, "an aborted retry must not silently vanish")
  assert.equal(turns[0]?.attempts, 2, "an abort has to count as one more attempt")
})

test("a successful turn clears its pending entry without anyone calling dropPendingTurn", async () => {
  const session = await newSession()
  const home = session.dir.split("/sessions/")[0] ?? session.dir
  enqueuePendingTurn(home, { text: "会成功", origin: "turn", error: "HTTP 429" })
  assert.equal(listPendingTurns(home).length, 1)
  const fake = fetchQueue([streamOf([{ text: textChunk("ok", "stop") }, { text: DONE }])])
  const client = createChatCompletionsClient({
    baseUrl: "http://fake.local/v1",
    model: "fake-model",
    apiKey: "test-key",
    fetch: fake.fetch,
    sleep: async () => {},
    attempts: 1,
  })
  const ctx = fakeContext(home, client, [])

  await runTurn(ctx, session, "会成功", new AbortController().signal, "turn")
  assert.deepEqual(listPendingTurns(home), [], "a finished turn is cleared by the turn path itself")
})

test("no stage is recorded when the switch is off", async () => {
  setSlowOpEnabled(false)
  const session = await newSession()
  const fake = fetchQueue([streamOf([{ text: textChunk("plain", "stop") }, { text: DONE }])])
  const client = createChatCompletionsClient({
    baseUrl: "http://fake.local/v1",
    model: "fake-model",
    apiKey: "test-key",
    fetch: fake.fetch,
    sleep: async () => {},
    attempts: 1,
  })
  const ctx = fakeContext(session.dir.split("/sessions/")[0] ?? session.dir, client, [])

  await runTurn(ctx, session, "hi", new AbortController().signal, "turn")
  flushSlowOps()
  assert.deepEqual(lines, [])
})

function homeOf(session: ReturnType<typeof createSession>): string {
  return session.dir.split("/sessions/")[0] ?? session.dir
}

function neverAnsweringFetch(): typeof fetch {
  return ((_input: Parameters<typeof fetch>[0], init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal
      if (signal?.aborted === true) {
        reject(new Error("the request was aborted"))
        return
      }
      signal?.addEventListener("abort", () => reject(new Error("the request was aborted")))
    })) as unknown as typeof fetch
}

function hangingClient(): ReturnType<typeof createChatCompletionsClient> {
  return createChatCompletionsClient({
    baseUrl: "http://fake.local/v1",
    model: "fake-model",
    apiKey: "test-key",
    fetch: neverAnsweringFetch(),
    sleep: async () => {},
    attempts: 1,
  })
}

function errorNotes(session: ReturnType<typeof createSession>): string[] {
  return session
    .events()
    .filter((event) => event.type === "error")
    .map((event) => (event.type === "error" ? event.data.message : ""))
}

async function captureStderr(run: () => Promise<void>): Promise<string> {
  const chunks: string[] = []
  const original = process.stderr.write
  process.stderr.write = ((chunk: unknown) => {
    chunks.push(String(chunk))
    return true
  }) as typeof process.stderr.write
  try {
    await run()
  } finally {
    process.stderr.write = original
  }
  return chunks.join("")
}

test("a turn cut short by shutdown is noted as interrupted by shutdown and never as a user abort", async () => {
  const session = await newSession()
  const turns = new TurnRegistry()
  const ctx = fakeContext(homeOf(session), hangingClient(), [], turns)

  assert.equal(
    turns.start(LOG_ID, (signal) => runTurn(ctx, session, "重启时正在跑的一轮", signal, "turn")),
    true,
  )
  await turns.shutdown()

  const notes = errorNotes(session)
  assert.ok(notes.includes("turn interrupted by shutdown"), `expected a shutdown note, got ${JSON.stringify(notes)}`)
  assert.equal(notes.includes("turn aborted by the user"), false, "a restart is not the user pressing stop")
})

test("a turn cut short by shutdown is queued for retry under the text it was carrying", async () => {
  const session = await newSession()
  const home = homeOf(session)
  const turns = new TurnRegistry()
  const ctx = fakeContext(home, hangingClient(), [], turns)

  turns.start(LOG_ID, (signal) => runTurn(ctx, session, "重启时正在跑的一轮", signal, "turn"))
  await turns.shutdown()

  const queued = listPendingTurns(home)
  assert.equal(queued.length, 1, "the message a restart cut short must not vanish")
  assert.equal(queued[0]?.text, "重启时正在跑的一轮")
})

test("a user abort is not a reason to run the turn again", async () => {
  const session = await newSession()
  const home = homeOf(session)
  const turns = new TurnRegistry()
  const ctx = fakeContext(home, hangingClient(), [], turns)

  turns.start(LOG_ID, (signal) => runTurn(ctx, session, "用户自己停掉的一轮", signal, "turn"))
  assert.equal(turns.abort(LOG_ID), true)
  await turns.settled(LOG_ID)

  assert.deepEqual(listPendingTurns(home), [], "the user meant it: there is nothing to retry")
  const notes = errorNotes(session)
  assert.ok(notes.includes("turn aborted by the user"), `the user abort keeps its own wording, got ${JSON.stringify(notes)}`)
  assert.equal(notes.includes("turn interrupted by shutdown"), false)
})

test("a full queue is not a reason to drop an older retry", async () => {
  const session = await newSession()
  const home = homeOf(session)
  for (const text of ["旧的一", "旧的二", "旧的三", "旧的四", "旧的五"]) {
    enqueuePendingTurn(home, { text, origin: "turn", error: "HTTP 429" })
  }
  const before = listPendingTurns(home)
  assert.equal(before.length, MAX_PENDING_TURNS)

  const stderr = await captureStderr(async () => {
    const turns = new TurnRegistry()
    const ctx = fakeContext(home, hangingClient(), [], turns)
    turns.start(LOG_ID, (signal) => runTurn(ctx, session, "重启时被切断的新消息", signal, "turn"))
    await turns.shutdown()
  })

  assert.deepEqual(listPendingTurns(home), before, "the five retries that were already waiting stay exactly as they were")
  assert.match(stderr, /not queued for retry: 重启时被切断的新消息/, "a turn this path could not save must be said out loud")
})

test("a message cut short by two restarts is queued once and keeps its attempt count", async () => {
  const session = await newSession()
  const home = homeOf(session)

  for (const restart of [1, 2]) {
    const turns = new TurnRegistry()
    const ctx = fakeContext(home, hangingClient(), [], turns)
    const started = turns.start(LOG_ID, (signal) => runTurn(ctx, session, "连续两次重启的一轮", signal, "turn"))
    assert.equal(started, true, `restart ${restart} never got the turn started`)
    await turns.shutdown()
  }

  const queued = listPendingTurns(home)
  assert.equal(queued.length, 1, "one message is one entry however many restarts cut it short")
  assert.equal(queued[0]?.text, "连续两次重启的一轮")
  assert.equal(queued[0]?.attempts, 2, "the second restart counts an attempt instead of resetting the count")
})

test("a turn that timed out is not queued for retry", async () => {
  const session = await newSession()
  const home = homeOf(session)
  const turns = new TurnRegistry()
  const ctx = fakeContext(home, hangingClient(), [], turns)

  turns.start(LOG_ID, (signal) => runTurn(ctx, session, "超时的一轮", signal, "turn"))
  assert.equal(turns.abort(LOG_ID, "timeout"), true)
  await turns.settled(LOG_ID)

  assert.deepEqual(listPendingTurns(home), [], "a timeout is not the shutdown that lost a message on disk")
  const notes = errorNotes(session)
  assert.ok(notes.includes("turn timed out"), `expected a timeout note, got ${JSON.stringify(notes)}`)
})
