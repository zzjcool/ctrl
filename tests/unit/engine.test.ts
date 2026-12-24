import assert from "node:assert/strict"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import type { SessionEvent, LlmCompleteRequest, LlmResponse, MemoryEntry, ToolSpec } from "../../src/engine/durable.ts"
import { createSession, executeTool, openSession, type Session } from "../../src/engine/durable.ts"
import { runDurableAgent } from "../../src/engine/durable/engine.ts"
import { rmTree } from "../support/scratch.ts"

const dirs: string[] = []

after(async () => {
  for (const dir of dirs) await rmTree(dir)
})

function zero() {
  return { promptTokens: 1, completionTokens: 1, totalTokens: 2 }
}

function reply(text: string, calls: Array<{ callId: string; name: string; args: Record<string, unknown> }> = []): LlmResponse {
  return { text, toolCalls: calls, usage: zero(), finishReason: calls.length > 0 ? "tool_calls" : "stop" }
}

interface Scripted {
  llm: { model: string; complete: (req: LlmCompleteRequest) => Promise<LlmResponse> }
  requests: LlmCompleteRequest[]
  steps: number
}

function scriptedLlm(responses: Array<LlmResponse | ((req: LlmCompleteRequest) => LlmResponse)>): Scripted {
  const requests: LlmCompleteRequest[] = []
  let index = 0
  return {
    requests,
    get steps() {
      return index
    },
    llm: {
      model: "fake-model",
      async complete(req) {
        requests.push(req)
        const next = responses[Math.min(index, responses.length - 1)] ?? reply("(no script)")
        index += 1
        return typeof next === "function" ? next(req) : next
      },
    },
  }
}

async function newAgentHome(): Promise<string> {
  const home = await mkdtemp(path.join(tmpdir(), "ctrl-engine-"))
  dirs.push(home)
  return home
}

async function newSession(cwd = "/w"): Promise<{ home: string; session: Session }> {
  const home = await newAgentHome()
  const session = createSession({ sessionId: "main", home, cwd, model: "fake-model" })
  return { home, session }
}

function types(events: SessionEvent[]): string[] {
  return events.map((event) => event.type)
}

test("a turn mirrors the loop into the log: message, tool call, tool result", async () => {
  const { home, session } = await newSession()
  const { llm } = scriptedLlm([
    reply("", [{ callId: "c1", name: "search_context", args: { text: "hello" } }]),
    reply("the answer"),
  ])
  const seen: Array<{ timeoutMs: number; maxOutputChars: number; args: Record<string, unknown> }> = []
  const tools: ToolSpec[] = [
    {
      name: "search_context",
      description: "search memory",
      parameters: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
      async execute(args, ctx) {
        seen.push({ timeoutMs: ctx.timeoutMs, maxOutputChars: ctx.maxOutputChars, args })
        return { ok: true, output: `hit ${String(args.text)}` }
      },
    },
  ]

  const result = await runDurableAgent({
    sessionId: "main",
    input: "question",
    session,
    llm,
    tools,
    cwd: "/w",
    agentDir: home,
    systemPrompt: "You are a tester.",
  })

  assert.equal(result.reply, "the answer")
  assert.equal(result.steps, 2)
  assert.equal(result.toolCalls, 1)
  assert.deepEqual(types(session.events()), [
    "session_created",
    "user_message",
    "assistant_message",
    "tool_call",
    "tool_result",
    "assistant_message",
  ])
  const call = session.events().find((event) => event.type === "tool_call")
  assert.deepEqual(call?.data, { callId: "c1", name: "search_context", args: { text: "hello" } })
  const result_event = session.events().find((event) => event.type === "tool_result")
  const result_data = result_event?.data
  assert.equal(result_data?.callId, "c1")
  assert.equal(result_data?.name, "search_context")
  assert.equal(result_data?.ok, true)
  assert.equal(result_data?.output, "hit hello")
  assert.equal(typeof result_data?.durationMs, "number")
  assert.ok((result_data?.durationMs ?? -1) >= 0)
  assert.ok(Number.isFinite(Date.parse(result_data?.startedAt ?? "")))
  assert.ok(Number.isFinite(Date.parse(result_data?.endedAt ?? "")))

  assert.deepEqual(seen, [{ timeoutMs: 10_000, maxOutputChars: 8_000, args: { text: "hello" } }])
  const first = session.events()[2]
  assert.deepEqual(first?.type === "assistant_message" ? first.data.toolCalls : undefined, [
    { callId: "c1", name: "search_context", args: { text: "hello" } },
  ])
})

test("the deltas a turn streams add up to the text it logs", async () => {
  const { home, session } = await newSession()
  const { llm } = scriptedLlm([
    reply("first part ", [{ callId: "c1", name: "noop", args: {} }]),
    reply("second part"),
  ])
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
  const deltas: string[] = []
  const result = await runDurableAgent({
    sessionId: "main",
    input: "go",
    session,
    llm,
    tools,
    cwd: "/w",
    agentDir: home,
    onDelta: (text) => deltas.push(text),
  })

  assert.equal(result.reply, "second part")
  assert.equal(deltas.join(""), "first part second part")
  assert.equal(deltas[0], "first part ")
  const replies = session
    .events()
    .filter((event): event is Extract<SessionEvent, { type: "assistant_message" }> => event.type === "assistant_message")
    .map((event) => event.data.text)
  assert.deepEqual(replies, ["first part ", "second part"])
})

test("a tool that never returns is cut off by the shared tool cap", async () => {
  const result = await executeTool(
    {
      name: "hang",
      description: "never returns",
      parameters: { type: "object", properties: {} },
      execute: () => new Promise(() => {}),
    },
    {},
    { cwd: "/w", allowBash: false, timeoutMs: 60, maxOutputChars: 8_000 },
  )
  assert.equal(result.ok, false)
  assert.match(result.output, /timed out after 60ms/)
})

test("a tool declaring its own timeout outlives the shared cap", async () => {
  const started = Date.now()
  const result = await executeTool(
    {
      name: "slow",
      description: "finishes after the shared cap",
      parameters: { type: "object", properties: {} },
      timeoutMs: 400,
      execute: () => new Promise((resolve) => setTimeout(() => resolve({ ok: true, output: "done" }), 150)),
    },
    {},
    { cwd: "/w", allowBash: false, timeoutMs: 60, maxOutputChars: 8_000 },
  )
  assert.equal(result.ok, true)
  assert.equal(result.output, "done")
  assert.ok(Date.now() - started >= 140)
})

test("a tool still honours the shared cap when it declares none", async () => {
  const result = await executeTool(
    {
      name: "slow",
      description: "finishes after the shared cap",
      parameters: { type: "object", properties: {} },
      execute: () => new Promise((resolve) => setTimeout(() => resolve({ ok: true, output: "done" }), 200)),
    },
    {},
    { cwd: "/w", allowBash: false, timeoutMs: 60, maxOutputChars: 8_000 },
  )
  assert.equal(result.ok, false)
  assert.match(result.output, /timed out after 60ms/)
})

test("a tool call a crashed turn left open is repaired before the model sees it", async () => {
  const { home, session } = await newSession()
  session.appendUserMessage("run something")
  session.appendAssistantMessage({ text: "", toolCalls: [{ callId: "gone", name: "delegate", args: { task: "x" } }] })
  const { llm, requests } = scriptedLlm([reply("picked it up")])
  const tools: ToolSpec[] = [
    {
      name: "delegate",
      description: "delegate",
      parameters: { type: "object", properties: { task: { type: "string" } } },
      async execute() {
        return { ok: true, output: "should not run" }
      },
    },
  ]

  await runDurableAgent({ sessionId: "main", input: "continue", session, llm, tools, cwd: "/w", agentDir: home })

  const wire = requests[0]?.messages ?? []
  const assistant = wire.findIndex((message) => message.role === "assistant")
  assert.ok(assistant >= 0)
  assert.deepEqual(wire[assistant]?.toolCalls, [{ callId: "gone", name: "delegate", args: { task: "x" } }])
  assert.equal(wire[assistant + 1]?.role, "tool")
  assert.equal(wire[assistant + 1]?.toolCallId, "gone")
  assert.match(String(wire[assistant + 1]?.content), /not re-executed/, "the model is told the call was dropped")
  assert.equal(session.events().filter((event) => event.type === "tool_call").length, 0, "the dead call is not re-executed")
})

test("an assistant message that carries tool calls keeps them in the log", async () => {
  const { home, session } = await newSession()
  const { llm } = scriptedLlm([
    reply("", [{ callId: "c9", name: "unknown_tool", args: { a: 1 } }]),
    reply("done"),
  ])
  await runDurableAgent({ sessionId: "main", input: "q", session, llm, tools: [], cwd: "/w", agentDir: home })

  const calls = session
    .events()
    .flatMap((event) => (event.type === "assistant_message" && event.data.toolCalls ? event.data.toolCalls : []))
  assert.deepEqual(calls, [{ callId: "c9", name: "unknown_tool", args: { a: 1 } }])
  const results = session.events().filter((event) => event.type === "tool_result")
  assert.equal(results.length, 1, "a call the tool list cannot serve still gets an answer row")
  assert.equal(results[0]?.data.ok, false)
  assert.match(String(results[0]?.data.output), /not available/)
})

test("a turn is not stopped by a step budget: only the model ends the tool loop", async () => {
  const { home, session } = await newSession()
  const steps = 20
  const { llm } = scriptedLlm([
    ...Array.from({ length: steps }, (_, index) => reply("", [{ callId: `c${index}`, name: "noop", args: {} }])),
    reply("the model stopped on its own"),
  ])
  let executed = 0
  const tools: ToolSpec[] = [
    {
      name: "noop",
      description: "does nothing",
      parameters: { type: "object", properties: {} },
      async execute() {
        executed += 1
        return { ok: true, output: "ok" }
      },
    },
  ]

  const result = await runDurableAgent({ sessionId: "main", input: "question", session, llm, tools, cwd: "/w", agentDir: home })

  assert.equal(executed, steps, "every tool call the model made ran, with no budget cutting the loop")
  assert.equal(result.toolCalls, steps)
  assert.equal(result.steps, steps + 1)
  assert.equal(result.reply, "the model stopped on its own")
  assert.equal(result.reply.includes("Maximum steps"), false, "no step budget note reaches the reply")
})

const REMEMBERED: MemoryEntry = {
  id: "mem-1",
  seq: 0,
  ts: "2026-11-25T00:00:00.000Z",
  kind: "fact",
  text: "用户住在杭州",
  tags: [],
  salience: 0.8,
}

test("a turn fills the prompt with the words and the tail, recalls nothing, and a remember call still writes one memory", async () => {
  const { home, session } = await newSession()
  const { llm, requests } = scriptedLlm([
    reply("", [{ callId: "c1", name: "remember", args: { text: "用户住在杭州" } }]),
    reply("记住了"),
  ])
  const handed: Array<MemoryEntry | undefined> = []
  const tools: ToolSpec[] = [
    {
      name: "remember",
      description: "store one memory",
      parameters: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
      async execute(args, ctx) {
        const entry = ctx.remember?.({ kind: "fact", text: String(args.text) })
        handed.push(entry)
        return { ok: true, output: `stored ${entry?.id ?? "nothing"}` }
      },
    },
  ]
  const tail = "---\n当前 focus\n- [doing] foc-1 收尾\n---"

  const result = await runDurableAgent({
    sessionId: "main",
    input: "记住我住在杭州",
    session,
    llm,
    tools,
    cwd: "/w",
    agentDir: home,
    promptTail: tail,
    memory: { remember: () => REMEMBERED, setSources: () => REMEMBERED },
  })

  const asked = requests[0]?.messages.filter((message) => message.role === "user").at(-1)
  const askedText = typeof asked?.content === "string" ? asked.content : JSON.stringify(asked?.content)
  assert.equal(askedText, `记住我住在杭州\n\n${tail}`, "the words come first and the tail closes the message")
  const whole = requests
    .flatMap((request) => request.messages.map((message) => (typeof message.content === "string" ? message.content : "")))
    .join("\n")
  assert.doesNotMatch(whole, /Recalled memory:/, "no recall block rides into any request of the turn")

  const events = session.events()
  assert.equal(
    events.filter((event) => event.type === "memory_recall").length,
    0,
    "a turn appends no memory_recall event",
  )
  const writes = events.filter((event) => event.type === "memory_write")
  assert.equal(writes.length, 1, "one remember call is one memory_write event, not one per step")
  assert.deepEqual(writes[0]?.data, { memoryId: "mem-1", kind: "fact", text: "用户住在杭州" })
  assert.deepEqual(handed, [REMEMBERED], "ctx.remember hands the tool the entry the store wrote")
  assert.deepEqual(result.memoriesWritten, ["mem-1"])
  assert.deepEqual(result.memoriesRecalled, [])
})

test("a turn stores the reasoning it answered with on that message", async () => {
  const { home, session } = await newSession()
  const { llm } = scriptedLlm([{ ...reply("答案"), thinking: "先想一步" }])

  await runDurableAgent({ sessionId: "main", input: "q", session, llm, tools: [], cwd: "/w", agentDir: home })

  const stored = openSession("main", { home })
    .events()
    .filter((event) => event.type === "assistant_message")
    .at(-1)
  assert.deepEqual(stored?.data, { text: "答案", thinking: "先想一步" })
})

test("a turn that reasoned nothing writes no thinking key", async () => {
  const silent = await newSession()
  const blank = await newSession()
  await runDurableAgent({
    sessionId: "main",
    input: "q",
    session: silent.session,
    llm: scriptedLlm([reply("答案")]).llm,
    tools: [],
    cwd: "/w",
    agentDir: silent.home,
  })
  await runDurableAgent({
    sessionId: "main",
    input: "q",
    session: blank.session,
    llm: scriptedLlm([{ ...reply("答案"), thinking: "" }]).llm,
    tools: [],
    cwd: "/w",
    agentDir: blank.home,
  })

  for (const { home } of [silent, blank]) {
    const stored = openSession("main", { home })
      .events()
      .filter((event) => event.type === "assistant_message")
      .at(-1)
    assert.equal(Object.hasOwn(stored?.data ?? {}, "thinking"), false, "an empty reasoning is absent, never an empty string")
    assert.deepEqual(stored?.data, { text: "答案" })
  }
})

test("the reasoning travels back to the llm client", async () => {
  const { home, session } = await newSession()
  const { llm, requests } = scriptedLlm([
    { ...reply("", [{ callId: "c1", name: "search_context", args: { text: "x" } }]), thinking: "先想一步" },
    { ...reply("答案"), thinking: "再想一步" },
  ])
  const tools: ToolSpec[] = [
    {
      name: "search_context",
      description: "search memory",
      parameters: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
      async execute() {
        return { ok: true, output: "hit" }
      },
    },
  ]

  await runDurableAgent({ sessionId: "main", input: "q", session, llm, tools, cwd: "/w", agentDir: home })

  const wire = requests[1]?.messages ?? []
  const assistant = wire.filter((message) => message.role === "assistant")
  assert.equal(assistant.length, 1, "the replay carries the message the turn already answered with")
  assert.equal(assistant[0]?.thinking, "先想一步", "history thinking travels with the assistant message")
  assert.equal(JSON.stringify(requests[0]?.messages ?? []).includes("先想一步"), false, "the first request has no prior thinking")
})
