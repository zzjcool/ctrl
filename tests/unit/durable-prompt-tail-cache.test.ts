import assert from "node:assert/strict"
import { mkdtemp, readFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import type { Message } from "@earendil-works/pi-ai"
import { toWire } from "../../src/engine/agent-types.ts"
import { createSession, resolvePaths } from "../../src/engine/durable.ts"
import { runDurableAgent } from "../../src/engine/durable/engine.ts"
import type { LlmCompleteRequest, LlmResponse, ToolSpec } from "../../src/engine/types.ts"
import { rmTree } from "../support/scratch.ts"

const dirs: string[] = []

after(async () => {
  for (const dir of dirs) await rmTree(dir)
})

async function newHome(): Promise<string> {
  const home = await mkdtemp(path.join(tmpdir(), "ctrl-tail-cache-"))
  dirs.push(home)
  return home
}

function response(text: string, calls: { callId: string; name: string; args: Record<string, unknown> }[] = []): LlmResponse {
  return {
    text,
    toolCalls: calls,
    usage: { promptTokens: 11, completionTokens: 7, totalTokens: 18 },
    finishReason: calls.length === 0 ? "stop" : "toolUse",
  }
}

function scriptedLlm(script: LlmResponse[]): { llm: { model: string; complete: (req: LlmCompleteRequest) => Promise<LlmResponse> }; requests: LlmCompleteRequest[] } {
  const requests: LlmCompleteRequest[] = []
  return {
    requests,
    llm: {
      model: "fake-model",
      async complete(req: LlmCompleteRequest): Promise<LlmResponse> {
        requests.push(req)
        return script[callsSeen(requests)] ?? response("")
      },
    },
  }
}

function callsSeen(requests: readonly LlmCompleteRequest[]): number {
  return requests.length - 1
}

function echoTool(): ToolSpec {
  return {
    name: "echo",
    description: "echo the text back",
    parameters: {
      type: "object",
      properties: { text: { type: "string" } },
      required: ["text"],
      additionalProperties: false,
    },
    async execute(args) {
      return { ok: true, output: `echoed ${String(args.text)}` }
    },
  }
}

test("two turns with different prompt tails keep the earlier model prefix byte for byte", async () => {
  const home = await newHome()
  const session = createSession({ sessionId: "main", home, cwd: home, model: "fake-model" })
  const first = scriptedLlm([response("", [{ callId: "call-1", name: "echo", args: { text: "hi" } }]), response("turn one done")])
  const tailA = "TAIL-A focus alpha"
  const tailB = "TAIL-B focus beta"
  await runDurableAgent({
    sessionId: "main",
    input: "turn one question",
    session,
    llm: first.llm,
    tools: [echoTool()],
    cwd: home,
    agentDir: home,
    allowBash: false,
    promptTail: tailA,
  })
  const second = scriptedLlm([response("turn two done")])
  await runDurableAgent({
    sessionId: "main",
    input: "turn two question",
    session,
    llm: second.llm,
    tools: [],
    cwd: home,
    agentDir: home,
    allowBash: false,
    promptTail: tailB,
  })

  assert.equal(first.requests.length, 2)
  assert.equal(second.requests.length, 1)
  const firstStep = first.requests[0] as LlmCompleteRequest
  const firstLast = first.requests[1] as LlmCompleteRequest
  const nextTurn = second.requests[0] as LlmCompleteRequest
  assert.equal(JSON.stringify(firstLast.messages.slice(0, firstStep.messages.length)), JSON.stringify(firstStep.messages))
  assert.deepEqual(
    firstLast.messages[0],
    { role: "user", content: `turn one question\n\n${tailA}` },
    "the tail is frozen into the message the model received",
  )
  assert.deepEqual(
    nextTurn.messages.slice(0, firstLast.messages.length),
    firstLast.messages,
    "the next turn keeps every earlier message byte for byte",
  )
  assert.deepEqual(
    nextTurn.messages.at(-1),
    { role: "user", content: `turn two question\n\n${tailB}` },
    "the new tail rides on the new turn only",
  )
  assert.equal(JSON.stringify(nextTurn.messages).includes("TAIL-A"), true)
  assert.equal(JSON.stringify(nextTurn.messages.slice(0, -1)).includes("TAIL-B"), false)
})

test("prompt tails stay out of events.jsonl user text", async () => {
  const home = await newHome()
  const session = createSession({ sessionId: "main", home, cwd: home, model: "fake-model" })
  const tailA = "TAIL-A focus alpha"
  const tailB = "TAIL-B focus beta"
  await runDurableAgent({
    sessionId: "main",
    input: "clean one",
    session,
    llm: scriptedLlm([response("answer one")]).llm,
    tools: [],
    cwd: home,
    agentDir: home,
    promptTail: tailA,
  })
  await runDurableAgent({
    sessionId: "main",
    input: "clean two",
    session,
    llm: scriptedLlm([response("answer two")]).llm,
    tools: [],
    cwd: home,
    agentDir: home,
    promptTail: tailB,
  })
  const raw = await readFile(resolvePaths(home).eventsFile("main"), "utf8")
  const users = raw
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as { type?: string; data?: { text?: string } })
    .filter((event) => event.type === "user_message")
  assert.deepEqual(users.map((event) => event.data?.text), ["clean one", "clean two"])
  assert.equal(raw.includes(tailA), false)
  assert.equal(raw.includes(tailB), false)
})

function systemMessage(content: string): Message {
  return { role: "system", content, timestamp: 1 } as unknown as Message
}

function userMessage(content: string): Message {
  return { role: "user", content, timestamp: 2 } as unknown as Message
}

function assistantMessage(content: string): Message {
  return {
    role: "assistant",
    content: [{ type: "text", text: content }],
    api: "ctrl",
    provider: "ctrl",
    model: "ctrl",
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: {} },
    stopReason: "stop",
    timestamp: 3,
  } as unknown as Message
}

test("toWire keeps leading systems together and late systems in place", () => {
  const wire = toWire([
    systemMessage("base"),
    systemMessage("extra"),
    userMessage("q1"),
    assistantMessage("a1"),
    systemMessage("late update"),
    userMessage("q2"),
  ])
  assert.deepEqual(wire[0], { role: "system", content: "base\n\nextra" })
  assert.deepEqual(wire[1], { role: "user", content: "q1" })
  assert.deepEqual(wire[2], { role: "assistant", content: "a1" })
  assert.deepEqual(wire[3], { role: "user", content: "late update" })
  assert.deepEqual(wire[4], { role: "user", content: "q2" })
  assert.equal(wire.filter((message) => message.role === "system").length, 1)
})

test("toWire never invents a leading system message for a late one", () => {
  const wire = toWire([userMessage("q1"), systemMessage("late"), userMessage("q2")])
  assert.equal(wire.length, 3)
  assert.deepEqual(wire[0], { role: "user", content: "q1" })
  assert.deepEqual(wire[1], { role: "user", content: "late" })
  assert.deepEqual(wire[2], { role: "user", content: "q2" })
  assert.equal(wire.some((message) => message.role === "system"), false)
})
