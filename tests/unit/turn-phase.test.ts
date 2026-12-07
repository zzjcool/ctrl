import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import type { IncomingMessage, ServerResponse } from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import type { LlmCompleteRequest, LlmResponse, ToolSpec } from "../../src/engine/durable.ts"
import { createSession, runAgent } from "../../src/engine/durable.ts"
import type { LlmClient } from "../../src/engine/durable.ts"
import { createChatCompletionsClient } from "../../src/engine/llm.ts"
import { ImageAttachments } from "../../src/media/attachments.ts"
import { runTurn } from "../../src/server/agent-routes.ts"
import { LOG_ID } from "../../src/server/agents.ts"
import { handleApiRequest } from "../../src/server/routes.ts"
import type { AppContext } from "../../src/server/routes.ts"
import type { TurnPhase, TurnState } from "../../src/server/turns.ts"
import { TURN_PHASES, TurnRegistry, isTurnPhase } from "../../src/server/turns.ts"

const dirs: string[] = []

after(async () => {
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

function thinkingChunk(content: string): string {
  return dataLine({ choices: [{ index: 0, delta: { reasoning_content: content } }] })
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

function streamOf(parts: string[]): Response {
  const encoder = new TextEncoder()
  let index = 0
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      const next = parts[index]
      index += 1
      if (next === undefined) {
        controller.close()
        return
      }
      controller.enqueue(encoder.encode(next))
    },
  })
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } })
}

function pacedStreamOf(parts: string[], gapMs: number): Response {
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
      if (index > 1) await new Promise((resolve) => setTimeout(resolve, gapMs))
      controller.enqueue(encoder.encode(next))
    },
  })
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } })
}

function fetchQueue(responses: Response[]): { fetch: typeof fetch; calls: number } {
  const queue = [...responses]
  const state = { calls: 0 }
  const fetchImpl = async (): Promise<Response> => {
    state.calls += 1
    const next = queue.shift()
    if (next === undefined) throw new Error("fake fetch ran out of responses")
    return next
  }
  return { fetch: fetchImpl as typeof fetch, get calls() { return state.calls } }
}

async function newSession(): Promise<ReturnType<typeof createSession>> {
  const home = await mkdtemp(path.join(tmpdir(), "ctrl-phase-"))
  dirs.push(home)
  return createSession({ sessionId: LOG_ID, home, cwd: "/w", model: "fake-model" })
}

interface BusTap {
  topics: string[]
  frames?: Array<{ topic: string; payload: unknown }>
}

function fakeContext(
  home: string,
  client: LlmClient,
  tools: ToolSpec[],
  turns: TurnRegistry,
  bus?: BusTap,
): AppContext {
  return {
    root: home,
    agent: "scout",
    agentHome: home,
    workspace: "/w",
    maxSteps: 6,
    defaultModel: "fake-model",
    tools,
    turns,
    agentMemory: {
      remember: (input: { kind: string; text: string }) => ({ id: "m1", seq: 0, ts: "", ...input, tags: [], salience: 1 }),
    },
    attachments: new ImageAttachments(),
    memory: { handle: () => undefined, importEvents: () => undefined },
    createLlm: () => client,
    jobs: { maxWorkers: 1, liveJobIds: () => [] },
    ...(bus === undefined
      ? {}
      : {
          eventBus: {
            publish: (topic: string, payload?: unknown) => {
              bus.topics.push(topic)
              ;(bus.frames ??= []).push({ topic, payload })
            },
          },
        }),
  } as unknown as AppContext
}

interface Reply {
  status: number
  json: Record<string, unknown>
}

async function callAgent(ctx: AppContext): Promise<Reply> {
  let status = 0
  let payload = ""
  const raw = {
    writableEnded: false,
    writeHead(code: number) {
      status = code
      return raw
    },
    end(chunk?: string) {
      payload = typeof chunk === "string" ? chunk : ""
      raw.writableEnded = true
      return raw
    },
  }
  const request = { method: "GET", url: "/api/agent", headers: {} } as unknown as IncomingMessage
  await handleApiRequest(request, raw as unknown as ServerResponse, ctx)
  assert.equal(status, 200, payload)
  return { status, json: JSON.parse(payload) as Record<string, unknown> }
}

function recordingTurns(): { turns: TurnRegistry; seen: Array<[TurnPhase, string]> } {
  const turns = new TurnRegistry()
  const seen: Array<[TurnPhase, string]> = []
  const setPhase = turns.setPhase.bind(turns)
  turns.setPhase = (sessionId: string, phase: TurnPhase, tool?: string): boolean => {
    seen.push([phase, tool ?? ""])
    return setPhase(sessionId, phase, tool)
  }
  return { turns, seen }
}

function phasesOf(seen: Array<[TurnPhase, string]>): TurnPhase[] {
  return seen.map(([phase]) => phase)
}

function searchTool(hits: string[], duringTool?: () => Promise<void>): ToolSpec {
  return {
    name: "search_context",
    description: "search memory",
    parameters: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
    async execute(args) {
      hits.push(String(args.text))
      if (duringTool !== undefined) await duringTool()
      return { ok: true, output: `hit ${String(args.text)}` }
    },
  }
}

test("a running turn walks waiting, retrying, thinking, writing, tool and back again", async () => {
  const session = await newSession()
  const hits: string[] = []
  const bus: BusTap = { topics: [] }
  const fake = fetchQueue([
    new Response("busy", { status: 503, headers: { "content-type": "text/plain" } }),
    streamOf([
      thinkingChunk("先想一想"),
      textChunk("look"),
      toolChunk({ callId: "c1", name: "search_context", args: { text: "hello" } }),
      textChunk("", "tool_calls"),
      DONE,
    ]),
    streamOf([textChunk("the answer", "stop"), DONE]),
  ])
  const client = createChatCompletionsClient({
    baseUrl: "http://fake.local/v1",
    model: "fake-model",
    apiKey: "test-key",
    fetch: fake.fetch,
    sleep: async () => {},
    attempts: 2,
  })
  const { turns, seen } = recordingTurns()
  let atToolTime: Reply = { status: 0, json: {} }
  const tools = [
    searchTool(hits, async () => {
      atToolTime = await callAgent(fakeContext(session.dir.split("/sessions/")[0] ?? session.dir, client, [], turns, bus))
    }),
  ]
  const ctx = fakeContext(session.dir.split("/sessions/")[0] ?? session.dir, client, tools, turns, bus)

  const started = turns.start(LOG_ID, (signal, onDelta) => runTurn(ctx, session, "hello", signal, "turn", onDelta))
  assert.equal(started, true, "the turn starts the way the messages route starts it")
  await turns.settled(LOG_ID)

  assert.deepEqual(hits, ["hello"], "the tool really ran")
  assert.equal(fake.calls, 3, "one refused attempt, then the tool step and the answer step")

  const phases = phasesOf(seen)
  for (const phase of ["waiting", "retrying", "thinking", "writing", "tool"] as const) {
    assert.ok(phases.includes(phase), `the turn never reported ${phase}: ${phases.join(",")}`)
  }
  assert.ok(
    phases.indexOf("retrying") < phases.indexOf("writing"),
    `retrying comes before the answer text starts: ${phases.join(",")}`,
  )
  assert.ok(
    phases.indexOf("thinking") < phases.indexOf("writing"),
    `thinking comes before the answer text starts: ${phases.join(",")}`,
  )
  const toolAt = seen.findIndex(([phase]) => phase === "tool")
  assert.deepEqual(seen[toolAt], ["tool", "search_context"], "the tool phase carries the tool that is running")
  assert.equal(seen[toolAt + 1]?.[0], "waiting", "the turn waits for the model again once the tool result is logged")
  assert.equal(seen[seen.length - 1]?.[0], "writing", "the last phase before the answer lands is writing")

  assert.equal(atToolTime.status, 200)
  const live = atToolTime.json.turn as Record<string, unknown>
  assert.equal(live.running, true)
  assert.equal(live.phase, "tool", "GET /api/agent reports the tool phase while the tool runs")
  assert.equal(live.tool, "search_context", "GET /api/agent names the tool that is running")
  assert.equal(typeof live.startedAt, "string")

  const settled = await callAgent(ctx)
  assert.deepEqual(settled.json.turn, { running: false, phase: "done" }, "a settled turn reports its terminal phase")
})

test("a turn publishes events.append while it runs, not only once at the end", async () => {
  const session = await newSession()
  const hits: string[] = []
  const bus: BusTap = { topics: [] }
  let publishedAtTool = -1
  const fake = fetchQueue([
    streamOf([toolChunk({ callId: "c1", name: "search_context", args: { text: "x" } }), textChunk("", "tool_calls"), DONE]),
    streamOf([textChunk("done", "stop"), DONE]),
  ])
  const client = createChatCompletionsClient({
    baseUrl: "http://fake.local/v1",
    model: "fake-model",
    apiKey: "test-key",
    fetch: fake.fetch,
    sleep: async () => {},
    attempts: 1,
  })
  const tools = [
    searchTool(hits, async () => {
      publishedAtTool = bus.topics.filter((topic) => topic === "events.append").length
    }),
  ]
  const ctx = fakeContext(session.dir.split("/sessions/")[0] ?? session.dir, client, tools, new TurnRegistry(), bus)

  await runTurn(ctx, session, "go", new AbortController().signal, "turn")

  const appends = bus.topics.filter((topic) => topic === "events.append")
  assert.ok(publishedAtTool >= 1, `the tool call must nudge the client before the tool runs, got ${publishedAtTool}`)
  assert.ok(appends.length >= 3, `one turn must publish events.append for the call, the result and the end, got ${appends.length}`)
})

test("a turn publishes its phase changes and its live usage as turn.state while it runs, never per delta", async () => {
  const session = await newSession()
  const bus: BusTap = { topics: [] }
  const fake = fetchQueue([
    pacedStreamOf([thinkingChunk("想一下"), thinkingChunk("再想一下"), textChunk("第一段，"), textChunk("第二段，"), textChunk("第三段。"), DONE], 300),
  ])
  const client = createChatCompletionsClient({
    baseUrl: "http://fake.local/v1",
    model: "fake-model",
    apiKey: "test-key",
    fetch: fake.fetch,
    sleep: async () => {},
    attempts: 1,
  })
  const turns = new TurnRegistry()
  const ctx = fakeContext(session.dir.split("/sessions/")[0] ?? session.dir, client, [], turns, bus)
  turns.start(LOG_ID, (signal, onDelta) => runTurn(ctx, session, "go", signal, "turn", onDelta))
  await turns.settled(LOG_ID)

  const states = (bus.frames ?? [])
    .filter((frame) => frame.topic === "turn.state")
    .map((frame) => (frame.payload as { turn: TurnState }).turn)
  const words = states.map((turn) => `${turn.phase ?? ""}${turn.tool ? `:${turn.tool}` : ""}`)
  const changes = words.filter((word, index) => word !== words[index - 1])
  assert.deepEqual(changes, ["thinking", "writing"], "the line learns each phase the moment it changes, and waiting is what the turn already started as")
  const bare = states.filter((turn) => turn.usage === undefined && (turn.phase === "thinking" || turn.phase === "writing"))
  assert.ok(bare.length <= 2, `a phase is published once per change, not once per delta: ${bare.length}`)
  const live = states.filter((turn) => turn.usage?.live === true)
  assert.ok(live.length >= 1, "a live reading reaches the client while the model writes")
  assert.ok(live.every((turn) => turn.phase === "thinking" || turn.phase === "writing"), "a reading only travels while the line can draw it")
})

test("a compaction reports the compacting phase and then waits for the model again", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "ctrl-phase-compaction-"))
  dirs.push(home)
  const session = createSession({ sessionId: LOG_ID, home, cwd: "/w", model: "fake-model" })
  const fill = (tag: string): string => `${tag} ${"x".repeat(60_000)}`
  for (let index = 0; index < 4; index += 1) {
    session.appendUserMessage(fill(`question ${index}`))
    session.appendAssistantMessage({ text: fill(`answer ${index}`) })
  }
  const heavy = { promptTokens: 900_000, completionTokens: 10, totalTokens: 900_010 }
  const zero = { promptTokens: 1, completionTokens: 1, totalTokens: 2 }
  let turns = 0
  const requests: LlmCompleteRequest[] = []
  const llm = {
    model: "fake-model",
    async complete(req: LlmCompleteRequest): Promise<LlmResponse> {
      requests.push(req)
      const system = req.messages.find((message) => message.role === "system")
      const text = typeof system?.content === "string" ? system.content : ""
      if (text.startsWith("You are a context summarization assistant")) {
        return { text: "THE SUMMARY", toolCalls: [], usage: zero, finishReason: "stop" }
      }
      turns += 1
      if (turns === 1) {
        return { text: "", toolCalls: [{ callId: "c1", name: "noop", args: {} }], usage: heavy, finishReason: "tool_calls" }
      }
      return { text: "after compaction", toolCalls: [], usage: zero, finishReason: "stop" }
    },
  }
  const phases: TurnPhase[] = []
  const appends: string[] = []
  const tools: ToolSpec[] = [
    {
      name: "noop",
      description: "does nothing",
      parameters: { type: "object", properties: {} },
      async execute() {
        return { ok: true, output: "ok" }
      },
    },
  ]

  const result = await runAgent({
    sessionId: LOG_ID,
    input: "one more question",
    session,
    llm,
    tools,
    cwd: "/w",
    onPhase: (phase) => {
      phases.push(phase)
    },
    onLogAppend: () => {
      appends.push("events.append")
    },
  })

  assert.equal(result.compacted, true, "the fixture really compacted the context")
  assert.ok(phases.includes("compacting"), `the compaction phase was never reported: ${phases.join(",")}`)
  const compactingAt = phases.indexOf("compacting")
  assert.equal(phases[compactingAt + 1], "waiting", `the turn waits for the model after compacting: ${phases.join(",")}`)
  assert.ok(appends.length >= 4, `the compaction and the tool each nudge the client: ${appends.length}`)
  assert.ok(requests.length >= 2)
})

test("a settled turn reports done and a run that never started reports nothing", () => {
  const turns = new TurnRegistry()
  assert.deepEqual(turns.state("main"), { running: false })
  assert.equal(turns.setPhase("main", "tool", "search_context"), false, "no running turn, no phase")
  assert.deepEqual(turns.state("main"), { running: false })
})

test("the phase domain is exactly the seven declared phases and nothing else", () => {
  assert.deepEqual(
    [...TURN_PHASES],
    ["waiting", "thinking", "writing", "tool", "compacting", "retrying", "done"],
    "every phase the client can render is declared here, and the list is closed",
  )
  for (const phase of TURN_PHASES) assert.equal(isTurnPhase(phase), true, `${phase} must be a phase`)
  for (const other of ["", "running", "spinning", "Tool", "done ", "PHASE", undefined, null, 3]) {
    assert.equal(isTurnPhase(other), false, `isTurnPhase must reject ${String(other)}`)
  }

  const turns = new TurnRegistry()
  const seen: TurnPhase[] = []
  const setPhase = turns.setPhase.bind(turns)
  turns.setPhase = (sessionId: string, phase: TurnPhase, tool?: string): boolean => {
    seen.push(phase)
    return setPhase(sessionId, phase, tool)
  }
  let release = (): void => {}
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const started = turns.start(LOG_ID, async () => {
    await gate
  })
  assert.equal(started, true)
  for (const phase of TURN_PHASES) {
    assert.equal(turns.setPhase(LOG_ID, phase, "search_context"), true, `${phase} is accepted on a running turn`)
    assert.equal(turns.state(LOG_ID).phase, phase, `the state carries ${phase}`)
  }
  assert.equal(turns.setPhase(LOG_ID, "spinning" as TurnPhase, "search_context"), false, "an undeclared phase is refused")
  assert.deepEqual(turns.state(LOG_ID).tool, undefined, "a non-tool phase carries no tool")
  assert.equal(turns.state(LOG_ID).phase, "done", "a refused phase leaves the last good phase in place")
  release()
  return turns.settled(LOG_ID)
})
