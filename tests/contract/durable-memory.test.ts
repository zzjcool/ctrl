import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import type { DatabaseSync } from "node:sqlite"
import { createSession, isSessionEvent, resolvePaths } from "../../src/engine/durable.ts"
import type { Session, SessionEvent } from "../../src/engine/durable.ts"
import { runDurableAgent } from "../../src/engine/durable/engine.ts"
import type { AgentRunResult, SessionSink } from "../../src/engine/agent-types.ts"
import { buildTools } from "../../src/engine/tools.ts"
import type { LlmClient, LlmCompleteRequest, LlmResponse, ToolSpec } from "../../src/engine/types.ts"
import { createSqliteAgentMemory } from "../../src/memory/agent-memory.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import { getMemory } from "../../src/memory/memories.ts"
import { rmTree } from "../support/scratch.ts"

const REMEMBERED = "the durable engine writes remember through the log"

const dirs: string[] = []

after(async () => {
  for (const dir of dirs) await rmTree(dir)
})

function response(text: string, calls: { callId: string; name: string; args: Record<string, unknown> }[] = []): LlmResponse {
  return {
    text,
    toolCalls: calls,
    usage: { promptTokens: 11, completionTokens: 7, totalTokens: 18 },
    finishReason: calls.length === 0 ? "stop" : "toolUse",
  }
}

interface Scripted {
  llm: LlmClient
  requests: LlmCompleteRequest[]
}

function scriptedLlm(script: LlmResponse[]): Scripted {
  const requests: LlmCompleteRequest[] = []
  const next = (request: LlmCompleteRequest): LlmResponse => {
    requests.push(request)
    return script[requests.length - 1] ?? response("")
  }
  return {
    requests,
    llm: {
      model: "fake-model",
      async complete(request) {
        return next(request)
      },
      async completeStream(request, onDelta) {
        const answer = next(request)
        if (answer.text !== "") onDelta(answer.text)
        return answer
      },
    },
  }
}

async function newHome(): Promise<string> {
  const home = await mkdtemp(path.join(tmpdir(), "ctrl-durable-memory-"))
  dirs.push(home)
  return home
}

function openLog(home: string): Session {
  return createSession({ sessionId: "main", home, cwd: home, model: "fake-model" })
}

function loggedEvents(home: string): SessionEvent[] {
  const file = resolvePaths(home).eventsFile("main")
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as unknown)
    .filter(isSessionEvent)
}

function rememberTool(): ToolSpec {
  const tool = buildTools().find((entry) => entry.name === "remember")
  assert.ok(tool !== undefined, "the engine ships a remember tool")
  return tool
}

function rememberCall(text: string): LlmResponse {
  return response("", [{ callId: "call-remember", name: "remember", args: { kind: "decision", text } }])
}

function turn(
  home: string,
  session: Session,
  scripted: Scripted,
  input: string,
  memory?: DatabaseSync,
): Promise<AgentRunResult> {
  return runDurableAgent({
    sessionId: "main",
    input,
    session,
    llm: scripted.llm,
    tools: [rememberTool()],
    cwd: home,
    agentDir: home,
    allowBash: false,
    ...(memory === undefined ? {} : { memory: createSqliteAgentMemory({ db: memory }) }),
  })
}

test("a durable remember reaches the memory store, the log, and memoriesWritten", async () => {
  const home = await newHome()
  const session = openLog(home)
  const db = openMemoryDb(":memory:")
  try {
    const scripted = scriptedLlm([rememberCall(REMEMBERED), response("remembered it")])

    const result = await turn(home, session, scripted, "remember this", db)

    assert.equal(result.reply, "remembered it")
    assert.equal(result.toolCalls, 1)
    assert.equal(result.steps, 2)
    assert.equal(result.memoriesWritten.length, 1, "the turn reports the memory it wrote")
    const id = result.memoriesWritten[0] as string

    const stored = getMemory(db, id)
    assert.ok(stored !== undefined, "the memory row exists")
    assert.equal(stored.text, REMEMBERED)
    assert.equal(stored.kind, "decision")

    const events = loggedEvents(home)
    const writes = events.filter((event) => event.type === "memory_write")
    assert.equal(writes.length, 1, "exactly one memory_write event landed")
    const write = writes[0]
    assert.equal(write?.type === "memory_write" ? write.data.memoryId : undefined, id)
    assert.equal(write?.type === "memory_write" ? write.data.text : undefined, REMEMBERED)
    assert.equal(write?.type === "memory_write" ? write.data.kind : undefined, "decision")

    const users = events.filter((event) => event.type === "user_message")
    assert.equal(users.length, 1)
    const userSeq = users[0]?.seq as number
    assert.equal(stored.sourceFrom, userSeq, "the memory points at the user message that asked for it")
    assert.equal(stored.sourceTo, write?.seq, "and it ends at its own memory_write event")
    assert.ok((write?.seq as number) > userSeq, "the write event follows the user message")

    const entries = events.filter((event) => event.type === "tool_result")
    assert.equal(entries.length, 1)
    const output = entries[0]?.type === "tool_result" ? entries[0].data.output : ""
    assert.ok(output.includes(id), `the tool answered with the stored entry: ${output}`)

    let previous = -1
    for (const event of events) {
      assert.ok(event.seq > previous, `seq ${event.seq} must follow ${previous}`)
      previous = event.seq
    }
  } finally {
    db.close()
  }
})

test("without an injected memory the durable remember still answers memory unavailable", async () => {
  const home = await newHome()
  const session = openLog(home)
  const scripted = scriptedLlm([rememberCall(REMEMBERED), response("nothing was written")])

  const result = await turn(home, session, scripted, "remember this anyway")

  assert.equal(result.reply, "nothing was written")
  assert.deepEqual(result.memoriesWritten, [], "no memory is reported as written")

  const events = loggedEvents(home)
  assert.equal(events.filter((event) => event.type === "memory_write").length, 0, "no memory_write event is invented")
  const results = events.filter((event) => event.type === "tool_result")
  assert.equal(results.length, 1)
  const output = results[0]?.type === "tool_result" ? results[0].data.output : ""
  assert.equal(output.trim(), "memory unavailable")
})

test("a memory_write event that cannot be appended is reported without failing the turn", async () => {
  const home = await newHome()
  const session = openLog(home)
  const db = openMemoryDb(":memory:")
  try {
    const sink: SessionSink = {
      sessionId: session.sessionId,
      events: () => session.events(),
      appendUserMessage: (text, tail) => session.appendUserMessage(text, tail),
      appendAssistantMessage: (input) => session.appendAssistantMessage(input),
      appendAssistantPending: (input) => session.appendAssistantPending(input),
      appendToolCall: (input) => session.appendToolCall(input),
      appendToolResult: (input) => session.appendToolResult(input),
      appendMemoryWrite: () => {
        throw new Error("the log refused the memory_write event")
      },
      appendCompaction: (input) => session.appendCompaction(input),
      appendError: (input) => session.appendError(input),
      append: (event) => session.append(event),
    }
    const scripted = scriptedLlm([rememberCall(REMEMBERED), response("remembered anyway")])

    const result = await runDurableAgent({
      sessionId: "main",
      input: "remember this",
      session: sink,
      llm: scripted.llm,
      tools: [rememberTool()],
      cwd: home,
      agentDir: home,
      memory: createSqliteAgentMemory({ db }),
    })

    assert.equal(result.reply, "remembered anyway", "the turn still answers")
    assert.equal(result.memoriesWritten.length, 1)
    const id = result.memoriesWritten[0] as string
    assert.equal(getMemory(db, id)?.text, REMEMBERED, "the row itself survives")

    const events = loggedEvents(home)
    assert.equal(events.filter((event) => event.type === "memory_write").length, 0)
    const errors = events.filter((event) => event.type === "error")
    assert.equal(errors.length, 1, "the loss is reported once")
    const error = errors[0]
    assert.equal(error?.type === "error" ? error.data.fatal : true, false, "the loss is not fatal")
    assert.match(error?.type === "error" ? error.data.message : "", /did not reach the log/u)
  } finally {
    db.close()
  }
})
