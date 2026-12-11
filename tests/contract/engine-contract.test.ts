import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import { createSession, runAgent } from "../../src/engine/durable.ts"
import type { AgentRunResult, DurableAgentRunOptions, LlmClient, LlmResponse, ToolSpec } from "../../src/engine/durable.ts"
import {
  EMPTY_RESPONSE_NOTE as DURABLE_EMPTY_NOTE,
  MAX_EMPTY_ATTEMPTS as DURABLE_EMPTY_ATTEMPTS,
  STOPPED_TOOL_OUTPUT as DURABLE_STOPPED,
} from "../../src/engine/sdk-agent.ts"
import { EMPTY_RESPONSE_NOTE, MAX_EMPTY_ATTEMPTS, STOPPED_TOOL_OUTPUT, runMinimalAgent } from "../../src/engine/minimal.ts"
import { buildTools } from "../../src/engine/tools.ts"
import type { LlmCompleteRequest, LlmDeltaInfo, LlmMessage, MemoryEntry, RememberInput, SessionEvent } from "../../src/engine/types.ts"
import { createAbortableLlm } from "../../src/server/turns.ts"
import { errorMessage } from "../../src/shared/strings.ts"

const dirs: string[] = []

after(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true })
})

const ENGINES = { durable: runAgent, minimal: runMinimalAgent }

type EngineName = keyof typeof ENGINES

const DURABLE_ONLY_EVENTS = new Set(["assistant_pending", "tool_call"])

interface Scripted {
  llm: LlmClient
  requests: LlmCompleteRequest[]
}

function usage(promptTokens = 11, completionTokens = 7, cacheReadTokens?: number): LlmResponse["usage"] {
  return {
    promptTokens,
    completionTokens,
    totalTokens: promptTokens + completionTokens,
    ...(cacheReadTokens === undefined ? {} : { cacheReadTokens }),
  }
}

function answer(
  text: string,
  calls: LlmResponse["toolCalls"] = [],
  extra: Partial<LlmResponse> = {},
): LlmResponse {
  return { text, toolCalls: calls, usage: usage(), finishReason: calls.length === 0 ? "stop" : "toolUse", ...extra }
}

function scriptedLlm(script: LlmResponse[], stream: boolean): Scripted {
  const requests: LlmCompleteRequest[] = []
  const next = (request: LlmCompleteRequest): LlmResponse => {
    requests.push(request)
    return script[requests.length - 1] ?? answer("")
  }
  const refuse = (request: LlmCompleteRequest): void => {
    if (request.signal?.aborted === true) throw new Error("aborted by caller")
  }
  const llm: LlmClient = {
    model: "fake-model",
    async complete(request) {
      refuse(request)
      return next(request)
    },
  }
  if (stream) {
    llm.completeStream = async (request, onDelta) => {
      refuse(request)
      const reply = next(request)
      if (reply.text !== "") onDelta(reply.text)
      return reply
    }
  }
  return { llm, requests }
}

interface Scenario {
  script: LlmResponse[]
  input?: string
  tools?: (abort: AbortController) => ToolSpec[]
  stream?: boolean
  abortable?: boolean
  seed?: (append: (text: string) => void) => void
  options?: { systemPrompt?: string; promptTail?: string; promptTailFocusIds?: readonly string[] }
  memory?: (calls: RememberInput[]) => { remember(input: RememberInput): MemoryEntry; setSources(): MemoryEntry | undefined }
}

interface Outcome {
  engine: EngineName
  home: string
  result: AgentRunResult | undefined
  error: string | undefined
  events: SessionEvent[]
  requests: LlmCompleteRequest[]
  deltas: [string, LlmDeltaInfo | undefined][]
  memories: RememberInput[]
}

function fakeMemory(calls: RememberInput[]) {
  let count = 0
  return {
    remember(input: RememberInput): MemoryEntry {
      count += 1
      calls.push(input)
      return {
        id: `m-${count}`,
        seq: count,
        ts: "2026-01-01T00:00:00.000Z",
        kind: input.kind,
        text: input.text,
        tags: input.tags ?? [],
        salience: 0.5,
      }
    },
    setSources(): MemoryEntry | undefined {
      return undefined
    },
  }
}

async function play(engine: EngineName, scenario: Scenario): Promise<Outcome> {
  const home = await mkdtemp(path.join(tmpdir(), `ctrl-engine-contract-${engine}-`))
  dirs.push(home)
  const session = createSession({ sessionId: "main", home, cwd: home, model: "fake-model" })
  scenario.seed?.((text) => {
    session.appendUserMessage(text)
  })
  const abort = new AbortController()
  const base = scriptedLlm(scenario.script, scenario.stream !== false)
  const llm = scenario.abortable === true ? createAbortableLlm(base.llm, abort.signal) : base.llm
  const memories: RememberInput[] = []
  const deltas: Outcome["deltas"] = []
  let result: AgentRunResult | undefined
  let error: string | undefined
  try {
    result = await ENGINES[engine]({
      sessionId: "main",
      input: scenario.input ?? "ping",
      session,
      llm,
      tools: scenario.tools?.(abort) ?? [],
      cwd: home,
      agentDir: home,
      allowBash: false,
      signal: abort.signal,
      onDelta: (text, info) => deltas.push([text, info]),
      ...(scenario.memory === undefined ? {} : { memory: scenario.memory(memories) }),
      ...scenario.options,
    })
  } catch (thrown) {
    error = errorMessage(thrown)
  }
  return { engine, home, result, error, events: session.events(), requests: base.requests, deltas, memories }
}

function kept(events: readonly SessionEvent[]): SessionEvent[] {
  return events.filter((event) => !DURABLE_ONLY_EVENTS.has(event.type))
}

function normalize(value: unknown, home: string): unknown {
  return JSON.parse(JSON.stringify(value).split(home).join("<home>")) as unknown
}

function wire(requests: readonly LlmCompleteRequest[]): LlmMessage[][] {
  return requests.map((request) => request.messages.filter((message) => message.role !== "system"))
}

function contract(outcome: Outcome): Record<string, unknown> {
  const { result } = outcome
  return {
    reply: result?.reply,
    steps: result?.steps,
    toolCalls: result?.toolCalls,
    memoriesWritten: result?.memoriesWritten,
    memoriesRecalled: result?.memoriesRecalled,
    compacted: result?.compacted,
    usage: result?.usage,
    error: outcome.error,
    events: kept(outcome.events).map((event) => normalize({ type: event.type, data: event.data }, outcome.home)),
    wire: normalize(wire(outcome.requests), outcome.home),
    tools: outcome.requests.map((request) => (request.tools ?? []).map((tool) => tool.name)),
    deltas: outcome.deltas,
    memories: outcome.memories,
  }
}

async function sameOnBothEngines(scenario: Scenario): Promise<[Outcome, Outcome]> {
  const durable = await play("durable", scenario)
  const minimal = await play("minimal", scenario)
  assert.deepEqual(contract(minimal), contract(durable), "minimal and durable must agree on this turn")
  return [durable, minimal]
}

function countOf(events: readonly SessionEvent[], type: SessionEvent["type"]): number {
  return events.filter((event) => event.type === type).length
}

function assertDurableOnlyEvents(durable: Outcome, minimal: Outcome): void {
  assert.equal(countOf(minimal.events, "assistant_pending"), 0, "the minimal engine writes no assistant_pending marker")
  assert.equal(countOf(minimal.events, "tool_call"), 0, "the minimal engine keeps tool calls on the assistant message only")
  assert.ok(countOf(durable.events, "assistant_pending") >= 1, "durable marks each step it is about to take")
  assert.equal(countOf(durable.events, "tool_call"), countOf(durable.events, "tool_result"))
  for (const event of minimal.events) {
    assert.notEqual(event.type, "assistant_pending")
    assert.notEqual(event.type, "tool_call")
  }
}

function echoTool(): ToolSpec {
  return {
    name: "echo",
    description: "echo the text back",
    parameters: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
    async execute(args) {
      return { ok: true, output: `echoed ${String(args.text)}` }
    },
  }
}

function boomTool(): ToolSpec {
  return {
    name: "boom",
    description: "always throws",
    parameters: { type: "object", properties: {}, required: [] },
    async execute() {
      throw new Error("boom went off")
    },
  }
}

function slowTool(abort: AbortController): ToolSpec {
  return {
    name: "slow",
    description: "aborts the turn while it runs",
    parameters: { type: "object", properties: {}, required: [] },
    async execute() {
      abort.abort()
      await new Promise((resolve) => setTimeout(resolve, 20))
      return { ok: true, output: "late" }
    },
  }
}

test("both engines share one vocabulary for retries, empty answers and stopped tools", () => {
  assert.equal(MAX_EMPTY_ATTEMPTS, DURABLE_EMPTY_ATTEMPTS)
  assert.equal(EMPTY_RESPONSE_NOTE, DURABLE_EMPTY_NOTE)
  assert.equal(STOPPED_TOOL_OUTPUT, DURABLE_STOPPED)
})

test("the minimal engine is a drop-in for the durable one at the type level", () => {
  const interchangeable: (options: DurableAgentRunOptions) => Promise<AgentRunResult> = runMinimalAgent
  const durable: (options: DurableAgentRunOptions) => Promise<AgentRunResult> = runAgent
  assert.equal(typeof interchangeable, "function")
  assert.equal(typeof durable, "function")
})

test("a plain answer lands in the same log, the same wire and the same result", async () => {
  const [durable, minimal] = await sameOnBothEngines({ script: [answer("hello")] })
  assert.equal(minimal.result?.reply, "hello")
  assert.deepEqual(
    kept(durable.events).map((event) => event.type),
    ["session_created", "user_message", "assistant_message"],
  )
  assertDurableOnlyEvents(durable, minimal)
})

test("one tool round produces the same assistant, tool result and reply", async () => {
  const [durable, minimal] = await sameOnBothEngines({
    script: [answer("", [{ callId: "call-1", name: "echo", args: { text: "hi" } }]), answer("the echo ran")],
    tools: () => [echoTool()],
  })
  assert.equal(minimal.result?.toolCalls, 1)
  assert.equal(minimal.result?.steps, 2)
  assert.deepEqual(
    kept(durable.events).map((event) => event.type),
    ["session_created", "user_message", "assistant_message", "tool_result", "assistant_message"],
  )
  const toolResult = minimal.events.find((event) => event.type === "tool_result")
  assert.deepEqual(toolResult?.type === "tool_result" ? toolResult.data : undefined, {
    callId: "call-1",
    name: "echo",
    ok: true,
    output: "echoed hi",
  })
  assertDurableOnlyEvents(durable, minimal)
})

test("a tool that throws reaches the model as the same failed tool result", async () => {
  const [durable, minimal] = await sameOnBothEngines({
    script: [answer("", [{ callId: "call-1", name: "boom", args: {} }]), answer("recovered")],
    tools: () => [boomTool()],
  })
  assert.equal(minimal.result?.reply, "recovered")
  const toolResult = minimal.events.find((event) => event.type === "tool_result")
  assert.deepEqual(toolResult?.type === "tool_result" ? toolResult.data : undefined, {
    callId: "call-1",
    name: "boom",
    ok: false,
    output: "boom went off",
  })
  assertDurableOnlyEvents(durable, minimal)
})

test("an empty answer is retried the same number of times before the error row", async () => {
  const [durable, minimal] = await sameOnBothEngines({ script: [] })
  assert.equal(minimal.requests.length, MAX_EMPTY_ATTEMPTS)
  assert.equal(durable.requests.length, MAX_EMPTY_ATTEMPTS)
  assert.equal(minimal.result?.reply, "")
  assert.deepEqual(
    kept(minimal.events).map((event) => event.type),
    ["session_created", "user_message", "error", "assistant_message"],
  )
  const error = minimal.events.find((event) => event.type === "error")
  assert.deepEqual(error?.type === "error" ? error.data : undefined, { message: EMPTY_RESPONSE_NOTE, fatal: false })
  assertDurableOnlyEvents(durable, minimal)
})

test("aborting a tool stops the turn on both engines with the same rows and the same error", async () => {
  const [durable, minimal] = await sameOnBothEngines({
    script: [answer("", [{ callId: "call-1", name: "slow", args: {} }]), answer("never asked")],
    tools: (abort) => [slowTool(abort)],
    abortable: true,
  })
  assert.equal(minimal.result, undefined)
  assert.match(minimal.error ?? "", /^LLM request failed: /u)
  assert.equal(minimal.error, durable.error)
  assert.deepEqual(
    kept(minimal.events).map((event) => event.type),
    ["session_created", "user_message", "assistant_message", "tool_result"],
  )
  const toolResult = minimal.events.find((event) => event.type === "tool_result")
  assert.deepEqual(toolResult?.type === "tool_result" ? toolResult.data : undefined, {
    callId: "call-1",
    name: "slow",
    ok: false,
    output: STOPPED_TOOL_OUTPUT,
  })
  assertDurableOnlyEvents(durable, minimal)
})

test("a remember call writes the same memory and the same memory_write row", async () => {
  const [durable, minimal] = await sameOnBothEngines({
    script: [
      answer("", [{ callId: "call-1", name: "remember", args: { kind: "fact", text: "the sky is blue" } }]),
      answer("stored"),
    ],
    tools: () => buildTools().filter((tool) => tool.name === "remember"),
    memory: fakeMemory,
  })
  assert.deepEqual(minimal.result?.memoriesWritten, ["m-1"])
  assert.deepEqual(minimal.memories, [{ kind: "fact", text: "the sky is blue", sourceSeqs: [1] }])
  const row = minimal.events.find((event) => event.type === "memory_write")
  assert.deepEqual(row?.type === "memory_write" ? row.data : undefined, {
    memoryId: "m-1",
    kind: "fact",
    text: "the sky is blue",
  })
  assertDurableOnlyEvents(durable, minimal)
})

test("the prompt tail rides on the current turn only and is noted the same way", async () => {
  const [durable, minimal] = await sameOnBothEngines({
    script: [answer("noted")],
    options: { promptTail: "[ctrl] project rules\nsecond line", promptTailFocusIds: ["focus-1"] },
  })
  const user = minimal.events.find((event) => event.type === "user_message")
  assert.deepEqual(user?.type === "user_message" ? user.data : undefined, {
    text: "ping",
    promptTail: { bytes: 32, lines: 2, focus: 1, ids: ["focus-1"] },
  })
  assert.deepEqual(wire(minimal.requests)[0], [{ role: "user", content: "ping\n\n[ctrl] project rules\nsecond line" }])
  assertDurableOnlyEvents(durable, minimal)
})

test("a client without completeStream produces the same thinking and text deltas", async () => {
  const [durable, minimal] = await sameOnBothEngines({
    script: [answer("hello", [], { thinking: "let me think" })],
    stream: false,
  })
  assert.deepEqual(minimal.deltas, [["let me think", { kind: "thinking" }], ["hello", undefined], ["", { reset: true }]])
  assert.equal(minimal.result?.reply, "hello")
  assertDurableOnlyEvents(durable, minimal)
})

test("usage is summed across steps the same way", async () => {
  const script = [
    answer("", [{ callId: "call-1", name: "echo", args: { text: "ping" } }], { usage: usage(5, 3) }),
    answer("done", [], { usage: usage(9, 4, 2) }),
  ]
  const [, minimal] = await sameOnBothEngines({ script, tools: () => [echoTool()] })
  assert.deepEqual(minimal.result?.usage, {
    promptTokens: 14,
    completionTokens: 7,
    totalTokens: 21,
    cacheReadTokens: 2,
  })
})

test("the system prompt reaches the model through a different channel, and that is the whole difference", async () => {
  const [durable, minimal] = await sameOnBothEngines({ script: [answer("hi")], options: { systemPrompt: "You are ctrl." } })
  const durableSystem = durable.requests[0]?.messages[0]
  const minimalSystem = minimal.requests[0]?.messages[0]
  assert.equal(durableSystem?.role, "system")
  assert.match(String(durableSystem?.content), /^You are ctrl\.\n\n<cwd>/u, "durable lets the sdk append the cwd block")
  assert.deepEqual(minimalSystem, { role: "system", content: "You are ctrl." }, "minimal sends the prompt verbatim")
  assert.deepEqual(wire(minimal.requests), wire(durable.requests), "everything after the system message is identical")
})

test("without a system prompt durable still sends the sdk default while minimal sends none", async () => {
  const [durable, minimal] = await sameOnBothEngines({ script: [answer("hi")] })
  assert.equal(durable.requests[0]?.messages[0]?.role, "system")
  assert.equal(minimal.requests[0]?.messages[0]?.role, "user")
  assert.deepEqual(wire(minimal.requests), wire(durable.requests))
})

test("an already logged user message is reused by minimal and appended again by durable", async () => {
  const durable = await play("durable", { script: [answer("hi")], seed: (append) => append("ping") })
  const minimal = await play("minimal", { script: [answer("hi")], seed: (append) => append("ping") })
  assert.equal(countOf(durable.events, "user_message"), 2, "durable always appends the turn's user row")
  assert.equal(countOf(minimal.events, "user_message"), 1, "minimal reuses the row that is already there")
  assert.equal(minimal.result?.reply, durable.result?.reply)
  assert.deepEqual(kept(minimal.events).map((event) => event.type), [
    "session_created",
    "user_message",
    "assistant_message",
  ])
  assert.deepEqual(wire(minimal.requests), [[{ role: "user", content: "ping" }]])
  assert.deepEqual(wire(durable.requests), [[{ role: "user", content: "ping" }, { role: "user", content: "ping" }]])
})
