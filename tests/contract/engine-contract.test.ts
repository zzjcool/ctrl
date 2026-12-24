import assert from "node:assert/strict"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import { createSession } from "../../src/engine/durable.ts"
import { runDurableAgent } from "../../src/engine/durable/engine.ts"
import type { AgentRunResult, DurableAgentRunOptions, LlmClient, LlmResponse, ToolSpec } from "../../src/engine/durable.ts"
import {
  EMPTY_RESPONSE_NOTE as DURABLE_EMPTY_NOTE,
  MAX_EMPTY_ATTEMPTS as DURABLE_EMPTY_ATTEMPTS,
} from "../../src/engine/agent-types.ts"
import { EMPTY_RESPONSE_NOTE, MAX_EMPTY_ATTEMPTS, STOPPED_TOOL_OUTPUT, runMinimalAgent } from "../../src/engine/minimal.ts"
import { buildTools } from "../../src/engine/tools.ts"
import type { LlmCompleteRequest, LlmDeltaInfo, LlmMessage, MemoryEntry, RememberInput, SessionEvent } from "../../src/engine/types.ts"
import { createAbortableLlm } from "../../src/server/turns.ts"
import { errorMessage } from "../../src/shared/strings.ts"
import { rmTree } from "../support/scratch.ts"

const dirs: string[] = []

after(async () => {
  for (const dir of dirs) await rmTree(dir)
})

const ENGINES = { durable: runDurableAgent, minimal: runMinimalAgent }

type EngineName = keyof typeof ENGINES

const DURABLE_ONLY_EVENTS = new Set(["tool_call"])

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

function spoken(deltas: readonly [string, LlmDeltaInfo | undefined][]): [string, LlmDeltaInfo | undefined][] {
  return deltas.filter(([text, info]) => text !== "" || info?.reset !== true)
}

function comparableData(event: SessionEvent): unknown {
  const data = { ...(event.data as unknown as Record<string, unknown>) }
  if (event.type === "tool_result") {
    delete data.durationMs
    delete data.startedAt
    delete data.endedAt
  }
  return data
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
    events: kept(outcome.events).map((event) => normalize({ type: event.type, data: comparableData(event) }, outcome.home)),
    wire: normalize(wire(outcome.requests), outcome.home),
    tools: outcome.requests.map((request) => (request.tools ?? []).map((tool) => tool.name)),
    deltas: spoken(outcome.deltas),
    memories: outcome.memories,
  }
}

async function sameOnBothEngines(scenario: Scenario): Promise<[Outcome, Outcome]> {
  const durable = await play("durable", scenario)
  const minimal = await play("minimal", scenario)
  assert.deepEqual(contract(minimal), contract(durable), "minimal and durable must agree on this turn")
  return [durable, minimal]
}

function toolResultOf(outcome: Outcome): Record<string, unknown> | undefined {
  const row = outcome.events.find((event) => event.type === "tool_result")
  return row?.type === "tool_result" ? (row.data as unknown as Record<string, unknown>) : undefined
}

function memoryWriteOf(outcome: Outcome): Record<string, unknown> | undefined {
  const row = outcome.events.find((event) => event.type === "memory_write")
  return row?.type === "memory_write" ? (row.data as unknown as Record<string, unknown>) : undefined
}

function countOf(events: readonly SessionEvent[], type: SessionEvent["type"]): number {
  return events.filter((event) => event.type === type).length
}

function assertDurableOnlyEvents(durable: Outcome, minimal: Outcome): void {
  assert.equal(countOf(minimal.events, "tool_call"), 0, "the minimal engine keeps tool calls on the assistant message only")
  assert.equal(countOf(durable.events, "tool_call"), countOf(durable.events, "tool_result"))
  for (const event of minimal.events) assert.notEqual(event.type, "tool_call")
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

test("both engines share one vocabulary for retries and empty answers", () => {
  assert.equal(MAX_EMPTY_ATTEMPTS, DURABLE_EMPTY_ATTEMPTS)
  assert.equal(EMPTY_RESPONSE_NOTE, DURABLE_EMPTY_NOTE)
})

test("the minimal engine is a drop-in for the durable one at the type level", () => {
  const interchangeable: (options: DurableAgentRunOptions) => Promise<AgentRunResult> = runMinimalAgent
  const durable: (options: DurableAgentRunOptions) => Promise<AgentRunResult> = runDurableAgent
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
  const durable = await play("durable", { script: [] })
  const minimal = await play("minimal", { script: [] })
  for (const outcome of [durable, minimal]) {
    assert.equal(outcome.requests.length, MAX_EMPTY_ATTEMPTS, `${outcome.engine} must retry the empty answer`)
    assert.equal(outcome.result?.reply, "")
    assert.deepEqual(kept(outcome.events).map((event) => event.type), [
      "session_created",
      "user_message",
      "error",
      "assistant_message",
    ])
    const error = outcome.events.find((event) => event.type === "error")
    assert.deepEqual(error?.type === "error" ? error.data : undefined, { message: EMPTY_RESPONSE_NOTE, fatal: false })
  }
  assertDurableOnlyEvents(durable, minimal)
})

test("an abort ends the turn on both engines and settles the tool that was running", async () => {
  const scenario: Scenario = {
    script: [answer("", [{ callId: "call-1", name: "slow", args: {} }]), answer("never asked")],
    tools: (abort) => [slowTool(abort)],
    abortable: true,
  }
  const durable = await play("durable", scenario)
  const minimal = await play("minimal", scenario)
  for (const outcome of [durable, minimal]) {
    assert.equal(outcome.result, undefined)
    assert.match(outcome.error ?? "", /^LLM request failed: /u)
  }
  assert.deepEqual(toolResultOf(minimal), { callId: "call-1", name: "slow", ok: false, output: STOPPED_TOOL_OUTPUT })
  const stopped = toolResultOf(durable)
  assert.equal(stopped?.ok, false, "the durable engine stops the tool it started instead of letting it finish")
  assert.match(String(stopped?.output), /aborted|stopped/u, "the result says the call was cut off, not that it answered")
  assert.equal(String(stopped?.output).includes("late"), false, "the tool never reached its own end")
  assertDurableOnlyEvents(durable, minimal)
})

test("a remember call writes the same memory and the same memory_write row", async () => {
  const scenario: Scenario = {
    script: [
      answer("", [{ callId: "call-1", name: "remember", args: { kind: "fact", text: "the sky is blue" } }]),
      answer("stored"),
    ],
    tools: () => buildTools().filter((tool) => tool.name === "remember"),
    memory: fakeMemory,
  }
  const durable = await play("durable", scenario)
  const minimal = await play("minimal", scenario)
  for (const outcome of [durable, minimal]) {
    assert.deepEqual(outcome.result?.memoriesWritten, ["m-1"])
    assert.deepEqual(
      outcome.memories.map((call) => ({ kind: call.kind, text: call.text })),
      [{ kind: "fact", text: "the sky is blue" }],
    )
    assert.deepEqual(memoryWriteOf(outcome), { memoryId: "m-1", kind: "fact", text: "the sky is blue" })
  }
  assert.deepEqual(minimal.memories, [{ kind: "fact", text: "the sky is blue", sourceSeqs: [1] }], "minimal names the turn on the call")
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
  assert.match(String(durableSystem?.content), /^<instructions>\nYou are ctrl\.\n<\/instructions>/u, "durable wraps the prompt in its own section")
  assert.deepEqual(minimalSystem, { role: "system", content: "You are ctrl." }, "minimal sends the prompt verbatim")
  assert.deepEqual(wire(minimal.requests), wire(durable.requests), "everything after the system message is identical")
})

test("without a system prompt neither engine sends one", async () => {
  const [durable, minimal] = await sameOnBothEngines({ script: [answer("hi")] })
  assert.equal(durable.requests[0]?.messages[0]?.role, "user")
  assert.equal(minimal.requests[0]?.messages[0]?.role, "user")
  assert.deepEqual(wire(minimal.requests), wire(durable.requests))
})

test("an already logged user message is logged once by both engines", async () => {
  const durable = await play("durable", { script: [answer("hi")], seed: (append) => append("ping") })
  const minimal = await play("minimal", { script: [answer("hi")], seed: (append) => append("ping") })
  assert.equal(countOf(durable.events, "user_message"), 1, "the durable engine adopts the open question")
  assert.equal(countOf(minimal.events, "user_message"), 1, "minimal reuses the row that is already there")
  assert.equal(minimal.result?.reply, durable.result?.reply)
  assert.deepEqual(kept(durable.events).map((event) => event.type), ["session_created", "user_message", "assistant_message"])
  assert.deepEqual(wire(minimal.requests), [[{ role: "user", content: "ping" }]])
  assert.deepEqual(
    wire(durable.requests),
    [[{ role: "user", content: "ping" }, { role: "user", content: "ping" }]],
    "the durable request replays the imported question and then asks it again",
  )
})
