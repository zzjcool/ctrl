import assert from "node:assert/strict"
import { mkdtemp, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import type { SessionEvent, LlmCompleteRequest, LlmResponse, MemoryHit, ToolSpec } from "../../src/engine/durable.ts"
import { createSession, executeTool, openSession, runAgent, type Session } from "../../src/engine/durable.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import { recordCompactionSummary } from "../../src/memory/window.ts"

const dirs: string[] = []

after(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true })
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

async function walk(dir: string): Promise<string[]> {
  const found: string[] = []
  const visit = async (current: string): Promise<void> => {
    let entries
    try {
      entries = await readdir(current, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name)
      if (entry.isDirectory()) {
        await visit(full)
        continue
      }
      found.push(full)
    }
  }
  await visit(dir)
  return found.sort()
}

test("a turn mirrors the loop into the log: pending, message, tool call, tool result", async () => {
  const { session } = await newSession()
  const { llm } = scriptedLlm([
    reply("", [{ callId: "c1", name: "recall", args: { text: "hello" } }]),
    reply("the answer"),
  ])
  const seen: Array<{ timeoutMs: number; maxOutputChars: number; args: Record<string, unknown> }> = []
  const tools: ToolSpec[] = [
    {
      name: "recall",
      description: "search memory",
      parameters: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
      async execute(args, ctx) {
        seen.push({ timeoutMs: ctx.timeoutMs, maxOutputChars: ctx.maxOutputChars, args })
        return { ok: true, output: `hit ${String(args.text)}` }
      },
    },
  ]

  const result = await runAgent({
    sessionId: "main",
    input: "question",
    session,
    llm,
    tools,
    cwd: "/w",
    systemPrompt: "You are a tester.",
  })

  assert.equal(result.reply, "the answer")
  assert.equal(result.steps, 2)
  assert.equal(result.toolCalls, 1)
  assert.deepEqual(types(session.events()), [
    "session_created",
    "user_message",
    "assistant_pending",
    "assistant_message",
    "tool_call",
    "tool_result",
    "assistant_pending",
    "assistant_message",
  ])
  const call = session.events().find((event) => event.type === "tool_call")
  assert.deepEqual(call?.data, { callId: "c1", name: "recall", args: { text: "hello" } })
  const result_event = session.events().find((event) => event.type === "tool_result")
  assert.deepEqual(result_event?.data, { callId: "c1", name: "recall", ok: true, output: "hit hello" })

  assert.deepEqual(seen, [{ timeoutMs: 10_000, maxOutputChars: 8_000, args: { text: "hello" } }])
  const first = session.events()[3]
  assert.deepEqual(first?.type === "assistant_message" ? first.data.toolCalls : undefined, [
    { callId: "c1", name: "recall", args: { text: "hello" } },
  ])
})

test("the deltas a turn streams add up to the text it logs", async () => {
  const { session } = await newSession()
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
  const result = await runAgent({
    sessionId: "main",
    input: "go",
    session,
    llm,
    tools,
    cwd: "/w",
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

test("the SDK session stays in memory: no session, settings or model file is written", async () => {
  const { home, session } = await newSession("/w")
  const agentDir = await newAgentHome()
  const { llm } = scriptedLlm([reply("in memory")])

  await runAgent({
    sessionId: "main",
    input: "hello",
    session,
    llm,
    tools: [],
    cwd: "/w",
    agentDir,
    systemPrompt: "You are a tester.",
  })

  assert.deepEqual(await walk(agentDir), [], "the SDK wrote nothing next to the agent")
  const written = (await walk(home)).filter((file) => !file.includes("store.sqlite"))
  assert.deepEqual(written, [`${home}/sessions/main/events.jsonl`, `${home}/sessions/main/meta.json`])
})

test("the official compaction lands in the log and in the summaries table", async () => {
  const { session } = await newSession("/w")
  const fill = (tag: string) => `${tag} ${"x".repeat(60_000)}`
  for (let index = 0; index < 4; index += 1) {
    session.appendUserMessage(fill(`question ${index}`))
    session.appendAssistantMessage({ text: fill(`answer ${index}`) })
  }
  const heavy = { promptTokens: 900_000, completionTokens: 10, totalTokens: 900_010 }
  let turns = 0
  const { llm, requests } = scriptedLlm([
    (req) => {
      const system = req.messages.find((message) => message.role === "system")
      const text = typeof system?.content === "string" ? system.content : ""
      if (text.startsWith("You are a context summarization assistant")) {
        return { text: "THE SUMMARY", toolCalls: [], usage: zero(), finishReason: "stop" }
      }
      turns += 1
      if (turns === 1) {
        return { text: "", toolCalls: [{ callId: "c1", name: "noop", args: {} }], usage: heavy, finishReason: "tool_calls" }
      }
      return reply("after compaction")
    },
  ])
  const records: Array<{ summary: string; firstKeptSeq: number; fromSeq: number; toSeq: number }> = []
  const db = openMemoryDb(":memory:")
  try {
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
      sessionId: "main",
      input: "one more question",
      session,
      llm,
      tools,
      cwd: "/w",
      onCompaction: (record) => {
        records.push(record)
        recordCompactionSummary(db, record)
      },
    })

    assert.equal(result.compacted, true)
    const summarised = requests.filter((request) => {
      const system = request.messages.find((message) => message.role === "system")
      const text = typeof system?.content === "string" ? system.content : ""
      return text.startsWith("You are a context summarization assistant")
    })
    assert.ok(summarised.length >= 1, `expected a summarization request, got ${requests.length}`)
    assert.equal(records.length, 1, "one compaction record")
    const record = records[0]
    assert.ok(record !== undefined)
    assert.match(record.summary, /THE SUMMARY/)
    assert.ok(record.firstKeptSeq > 0, `the window moved forward (got ${record.firstKeptSeq})`)
    assert.equal(record.fromSeq, 0)
    assert.equal(record.toSeq, record.firstKeptSeq - 1)

    const compaction = session.events().find((event) => event.type === "compaction")
    assert.deepEqual(compaction?.data, { summary: record.summary, firstKeptSeq: record.firstKeptSeq })

    const row = db.prepare("SELECT * FROM summaries").get() as Record<string, unknown> | undefined
    assert.equal(row?.level, "window")
    assert.equal(row?.text, record.summary)
    assert.equal(row?.from_seq, 0)
    assert.equal(row?.to_seq, record.firstKeptSeq - 1)
  } finally {
    db.close()
  }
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
  const { session } = await newSession()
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

  await runAgent({ sessionId: "main", input: "continue", session, llm, tools, cwd: "/w" })

  const repaired = session.events().find((event) => event.type === "tool_result")
  assert.equal(repaired?.data.callId, "gone")
  assert.equal(repaired?.data.ok, false)
  assert.match(String(repaired?.data.output), /not re-executed/)

  const wire = requests[0]?.messages ?? []
  const assistant = wire.findIndex((message) => message.role === "assistant")
  assert.ok(assistant >= 0)
  assert.deepEqual(wire[assistant]?.toolCalls, [{ callId: "gone", name: "delegate", args: { task: "x" } }])
  assert.equal(wire[assistant + 1]?.role, "tool")
  assert.equal(wire[assistant + 1]?.toolCallId, "gone")
  assert.equal(session.events().filter((event) => event.type === "tool_call").length, 0, "the dead call is not re-executed")
})

test("an assistant message that carries tool calls keeps them in the log", async () => {
  const { session } = await newSession()
  const { llm } = scriptedLlm([
    reply("", [{ callId: "c9", name: "unknown_tool", args: { a: 1 } }]),
    reply("done"),
  ])
  await runAgent({ sessionId: "main", input: "q", session, llm, tools: [], cwd: "/w" })

  const calls = session
    .events()
    .flatMap((event) => (event.type === "assistant_message" && event.data.toolCalls ? event.data.toolCalls : []))
  assert.deepEqual(calls, [{ callId: "c9", name: "unknown_tool", args: { a: 1 } }])
  assert.equal(session.events().filter((event) => event.type === "tool_result").length, 0)
})

test("a turn never recalls the message it is answering", async () => {
  const { session } = await newSession()
  const { llm, requests } = scriptedLlm([reply("answered")])
  const stamped = "这是什么图？[image:/tmp/shot.png]"
  const hits = (): MemoryHit[] => [
    {
      entry: {
        id: "event:0",
        seq: 0,
        ts: "2026-11-26T00:00:00.000Z",
        kind: "event",
        text: "昨天问过同一件事",
        tags: [],
        salience: 0,
      },
      score: 8,
      source: "event",
    },
    {
      entry: {
        id: "event:1",
        seq: 1,
        ts: "2026-11-27T00:00:00.000Z",
        kind: "event",
        text: stamped,
        tags: [],
        salience: 0,
      },
      score: 9,
      source: "event",
    },
    {
      entry: {
        id: "mem-1",
        seq: 0,
        ts: "2026-11-25T00:00:00.000Z",
        kind: "fact",
        text: "用户住在杭州",
        tags: [],
        salience: 0,
      },
      score: 4,
      source: "memory",
    },
  ]

  await runAgent({
    sessionId: "main",
    input: stamped,
    session,
    llm,
    tools: [],
    cwd: "/w",
    memory: {
      remember: () => {
        throw new Error("this turn writes no memory")
      },
      recall: () => hits(),
    },
  })

  const prompt = requests[0]?.messages.filter((message) => message.role === "user").at(-1)
  const text = typeof prompt?.content === "string" ? prompt.content : JSON.stringify(prompt?.content)
  assert.doesNotMatch(text, /event:1/, "the turn must not quote the message it is answering")
  assert.match(text, /昨天问过同一件事/, "an earlier event still rides along")
  assert.match(text, /用户住在杭州/, "a stored memory still rides along")
  assert.equal(
    session.events().find((event) => event.type === "user_message")?.seq,
    1,
    "the recalled event really is this turn's own message",
  )
  const recall = session.events().find((event) => event.type === "memory_recall")
  assert.deepEqual(recall?.data.memoryIds, ["event:0", "mem-1"])
})

test("a turn reinforces exactly the memories that reached the block, not the ones the budget withheld", async () => {
  const { session } = await newSession()
  const { llm } = scriptedLlm([reply("answered")])
  const fat = (index: number): MemoryHit => ({
    entry: {
      id: `mem-fat-${index}`,
      seq: 0,
      ts: "2026-11-25T00:00:00.000Z",
      kind: "lesson",
      text: `第${index}条`.repeat(120),
      tags: [],
      salience: 0.8,
    },
    score: 9 - index,
    source: "memory",
  })
  const reinforced: string[][] = []

  await runAgent({
    sessionId: "main",
    input: "q",
    session,
    llm,
    tools: [],
    cwd: "/w",
    maxRecall: 8,
    memory: {
      remember: () => {
        throw new Error("this turn writes no memory")
      },
      recall: () => Array.from({ length: 8 }, (_, index) => fat(index)),
      reinforce: (ids) => reinforced.push([...ids]),
    },
  })

  const record = session.events().find((event) => event.type === "memory_recall")
  const rendered = (record?.data.memoryIds ?? []) as string[]
  assert.ok(rendered.length > 0, "something has to reach the prompt")
  assert.ok(rendered.length < 8, `the budget withheld part of the eight: ${rendered.length}`)
  assert.deepEqual(reinforced, [rendered], "a withheld memory was never recalled, so it must not be reinforced")
})

test("a recall event keeps the ids and a short preview instead of a second copy of the prompt", async () => {
  const { session } = await newSession()
  const { llm } = scriptedLlm([reply("answered"), reply("answered again")])
  const hit: MemoryHit = {
    entry: {
      id: "mem-1",
      seq: 0,
      ts: "2026-11-25T00:00:00.000Z",
      kind: "fact",
      text: "用户住在杭州",
      tags: [],
      salience: 0.8,
    },
    score: 4,
    source: "memory",
  }
  const question = `提问 ${`很长的内容`.repeat(120)} 结束`

  await runAgent({
    sessionId: "main",
    input: question,
    session,
    llm,
    tools: [],
    cwd: "/w",
    maxRecall: 4,
    memory: {
      remember: () => {
        throw new Error("this turn writes no memory")
      },
      recall: () => [hit],
    },
  })

  const events = session.events()
  const asked = events.find((event) => event.type === "user_message")
  const recall = events.find((event) => event.type === "memory_recall")
  assert.equal(asked?.data.text, question, "the whole question is stored once, on the message")
  assert.ok(recall, "the turn still records that it recalled")
  assert.deepEqual(recall?.data.memoryIds, ["mem-1"], "the recalled ids stay on the event")
  const preview = typeof recall?.data.query === "string" ? recall.data.query : ""
  assert.equal(Array.from(preview).length, 200, `the stored query is capped at a preview, got ${preview.length}`)
  assert.ok(preview.endsWith("…(query truncated)"), `the preview says it was cut: ${preview.slice(-40)}`)
  assert.ok(question.startsWith(preview.slice(0, -"…(query truncated)".length)), "the preview begins with what was asked")
  assert.ok(!preview.includes("结束"), "the tail of the prompt never rides on the event")

  await runAgent({
    sessionId: "main",
    input: "还问一句",
    session,
    llm,
    tools: [],
    cwd: "/w",
    maxRecall: 4,
    memory: {
      remember: () => {
        throw new Error("this turn writes no memory")
      },
      recall: () => [hit],
    },
  })

  const last = session
    .events()
    .filter((event) => event.type === "memory_recall")
    .at(-1)
  assert.equal(last?.data.query, "还问一句", "a short question is kept as it was asked")
})

test("a turn that recalls the same memory on several steps reinforces it once", async () => {
  const { session } = await newSession()
  const hit = (): MemoryHit => ({
    entry: {
      id: "mem-turn",
      seq: 0,
      ts: "2026-11-25T00:00:00.000Z",
      kind: "lesson",
      text: "缓存要查实例生命周期",
      tags: [],
      salience: 0.8,
    },
    score: 5,
    source: "memory",
  })
  const { llm } = scriptedLlm([
    reply("", [{ callId: "c1", name: "recall", args: { text: "缓存" } }]),
    reply("", [{ callId: "c2", name: "recall", args: { text: "缓存" } }]),
    reply("answered"),
  ])
  const recallTool: ToolSpec = {
    name: "recall",
    description: "recall memory",
    parameters: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
    execute: async (args, ctx) => ({ ok: true, output: JSON.stringify(ctx.recall?.({ text: String(args.text) }) ?? []) }),
  }
  const reinforced: string[][] = []

  await runAgent({
    sessionId: "main",
    input: "缓存怎么查",
    session,
    llm,
    tools: [recallTool],
    cwd: "/w",
    memory: {
      remember: () => {
        throw new Error("this turn writes no memory")
      },
      recall: () => [hit()],
      reinforce: (ids) => reinforced.push([...ids]),
    },
  })

  assert.deepEqual(
    reinforced.flat(),
    ["mem-turn"],
    "three recalls inside one turn are one recalled turn for the counter, not three",
  )
})

test("a turn stores the reasoning it answered with on that message", async () => {
  const { home, session } = await newSession()
  const { llm } = scriptedLlm([{ ...reply("答案"), thinking: "先想一步" }])

  await runAgent({ sessionId: "main", input: "q", session, llm, tools: [], cwd: "/w" })

  const stored = openSession("main", { home })
    .events()
    .filter((event) => event.type === "assistant_message")
    .at(-1)
  assert.deepEqual(stored?.data, { text: "答案", thinking: "先想一步" })
})

test("a turn that reasoned nothing writes no thinking key", async () => {
  const silent = await newSession()
  const blank = await newSession()
  await runAgent({
    sessionId: "main",
    input: "q",
    session: silent.session,
    llm: scriptedLlm([reply("答案")]).llm,
    tools: [],
    cwd: "/w",
  })
  await runAgent({
    sessionId: "main",
    input: "q",
    session: blank.session,
    llm: scriptedLlm([{ ...reply("答案"), thinking: "" }]).llm,
    tools: [],
    cwd: "/w",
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

test("the reasoning never travels back to the model", async () => {
  const { session } = await newSession()
  const { llm, requests } = scriptedLlm([
    { ...reply("", [{ callId: "c1", name: "recall", args: { text: "x" } }]), thinking: "先想一步" },
    { ...reply("答案"), thinking: "再想一步" },
  ])
  const tools: ToolSpec[] = [
    {
      name: "recall",
      description: "search memory",
      parameters: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
      async execute() {
        return { ok: true, output: "hit" }
      },
    },
  ]

  await runAgent({ sessionId: "main", input: "q", session, llm, tools, cwd: "/w" })

  const wire = requests[1]?.messages ?? []
  const assistant = wire.filter((message) => message.role === "assistant")
  assert.equal(assistant.length, 1, "the replay carries the message the turn already answered with")
  assert.equal(JSON.stringify(wire).includes("先想一步"), false, "the reasoning is not replayed into the prompt")
  for (const message of wire) {
    assert.deepEqual(
      Object.keys(message).filter((key) => /thinking|reasoning/i.test(key)),
      [],
      "no wire message carries a reasoning field",
    )
  }
})
