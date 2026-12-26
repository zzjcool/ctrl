import assert from "node:assert/strict"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import { createSession } from "../../src/engine/durable.ts"
import { runDurableAgent } from "../../src/engine/durable/engine.ts"
import { runMinimalAgent } from "../../src/engine/minimal.ts"
import { createChatCompletionsClient } from "../../src/engine/llm.ts"
import type { DurableAgentRunOptions } from "../../src/engine/agent-types.ts"
import type {
  LlmClient,
  LlmCompleteRequest,
  LlmResponse,
  SessionEvent,
  ToolContext,
  ToolResult,
  ToolSpec,
} from "../../src/engine/types.ts"
import { STOPPED_TOOL_OUTPUT } from "../../src/engine/tools.ts"
import { rmTree } from "../support/scratch.ts"

const dirs: string[] = []

after(async () => {
  for (const dir of dirs) await rmTree(dir)
})

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

interface Mark {
  label: string
  at: number
}

function recorder(): { marks: Mark[]; mark(label: string): void; at(label: string): number | undefined } {
  const started = Date.now()
  const marks: Mark[] = []
  return {
    marks,
    mark(label) {
      marks.push({ label, at: Date.now() - started })
    },
    at(label) {
      return marks.find((mark) => mark.label === label)?.at
    },
  }
}

interface ToolOptions {
  parallel?: boolean
  ms?: number
  marks?: ReturnType<typeof recorder>
  counter?: { count: number }
  starts?: Record<string, number>
  cleanup?: () => void
  fail?: string
}

function makeTool(name: string, options: ToolOptions = {}): ToolSpec {
  return {
    name,
    description: `${name} test tool`,
    parameters: {
      type: "object",
      properties: { q: { type: "string" } },
      required: ["q"],
      additionalProperties: false,
    },
    ...(options.parallel === true ? { parallel: true } : {}),
    async execute(args, ctx: ToolContext): Promise<ToolResult> {
      if (options.counter !== undefined) options.counter.count += 1
      options.marks?.mark(`start ${name}`)
      if (options.starts !== undefined) options.starts[name] = Date.now()
      if (options.cleanup !== undefined) ctx.setCleanup?.(options.cleanup)
      await sleep(options.ms ?? 20)
      options.marks?.mark(`end ${name}`)
      if (options.fail !== undefined) throw new Error(options.fail)
      return { ok: true, output: `${name}:${String(args.q)}` }
    },
  }
}

function response(text: string, calls: LlmResponse["toolCalls"] = []): LlmResponse {
  return {
    text,
    toolCalls: calls,
    usage: { promptTokens: 11, completionTokens: 7, totalTokens: 18 },
    finishReason: calls.length === 0 ? "stop" : "toolUse",
  }
}

function wireCalls(...calls: Array<{ callId: string; name: string; args: Record<string, unknown> }>): LlmResponse["toolCalls"] {
  return calls
}

async function launch(
  tools: ToolSpec[],
  llm: LlmClient,
  options: { signal?: AbortSignal; requests?: LlmCompleteRequest[] } = {},
): Promise<{
  home: string
  session: ReturnType<typeof createSession>
  done: Promise<{ reply: string; error: string | undefined }>
}> {
  const home = await mkdtemp(path.join(tmpdir(), "ctrl-eager-"))
  dirs.push(home)
  const session = createSession({ sessionId: "main", home, cwd: home, model: "fake-model" })
  const runOptions: DurableAgentRunOptions = {
    sessionId: "main",
    input: "go",
    session,
    llm,
    tools,
    cwd: home,
    agentDir: home,
    allowBash: false,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  }
  const done = runDurableAgent(runOptions).then(
    (result) => ({ reply: result.reply, error: undefined }),
    (error: unknown) => ({ reply: "", error: error instanceof Error ? error.message : String(error) }),
  )
  return { home, session, done }
}

function toolResults(events: readonly SessionEvent[]): Array<{
  callId: string
  name: string
  ok: boolean
  output: string
  durationMs?: number
  startedAt?: string
  endedAt?: string
}> {
  return events.flatMap((event) =>
    event.type === "tool_result"
      ? [{
          callId: event.data.callId,
          name: event.data.name,
          ok: event.data.ok,
          output: event.data.output,
          ...(event.data.durationMs === undefined ? {} : { durationMs: event.data.durationMs }),
          ...(event.data.startedAt === undefined ? {} : { startedAt: event.data.startedAt }),
          ...(event.data.endedAt === undefined ? {} : { endedAt: event.data.endedAt }),
        }]
      : [],
  )
}

function toolMessages(request: LlmCompleteRequest | undefined): Array<{ id: string; output: string }> {
  return (request?.messages ?? []).flatMap((message) =>
    message.role === "tool" ? [{ id: message.toolCallId ?? "", output: String(message.content) }] : [],
  )
}

test("a fast parallel tool starts while its slow sibling is still streaming arguments", async () => {
  const marks = recorder()
  const starts: Record<string, number> = {}
  const countA = { count: 0 }
  const countB = { count: 0 }
  const requests: LlmCompleteRequest[] = []
  const toolA = makeTool("tool_a", { parallel: true, ms: 80, marks, counter: countA, starts })
  const toolB = makeTool("tool_b", { parallel: true, ms: 20, marks, counter: countB })
  const llm: LlmClient = {
    model: "fake-model",
    async complete() {
      throw new Error("complete should not be used")
    },
    async completeStream(req, onDelta) {
      requests.push(req)
      if (requests.length > 1) {
        marks.mark("request 2")
        onDelta("done")
        return response("done")
      }
      marks.mark("request 1")
      onDelta("", { kind: "tool", tool: { index: 0, callId: "call-a", name: "tool_a", args: '{"q":"a"}', chars: 9 } })
      req.onToolCallStart?.({ index: 0, callId: "call-a", name: "tool_a" })
      req.onToolCallReady?.({ index: 0, callId: "call-a", name: "tool_a", args: { q: "a" } })
      marks.mark("A ready")
      await sleep(180)
      onDelta("", { kind: "tool", tool: { index: 1, callId: "call-b", name: "tool_b", args: '{"q":"b"}', chars: 9 } })
      req.onToolCallStart?.({ index: 1, callId: "call-b", name: "tool_b" })
      req.onToolCallReady?.({ index: 1, callId: "call-b", name: "tool_b", args: { q: "b" } })
      marks.mark("B ready")
      await sleep(20)
      marks.mark("message end")
      return response("", wireCalls(
        { callId: "call-a", name: "tool_a", args: { q: "a" } },
        { callId: "call-b", name: "tool_b", args: { q: "b" } },
      ))
    },
  }
  const { session, done } = await launch([toolA, toolB], llm)
  const turn = await done
  assert.equal(turn.error, undefined)
  assert.equal(countA.count, 1)
  assert.equal(countB.count, 1)
  assert.ok(starts.tool_a !== undefined, "tool_a executed")
  const startA = marks.at("start tool_a")
  const readyB = marks.at("B ready")
  assert.ok(startA !== undefined && readyB !== undefined)
  assert.ok(startA < readyB, `tool_a started at ${startA}ms before tool_b args were ready at ${readyB}ms`)
  assert.equal(requests.length, 2, "one follow-up request after all results")
  const firstResultSeen = toolMessages(requests[1])
  assert.deepEqual(firstResultSeen.map((entry) => entry.id).sort(), ["call-a", "call-b"])
  assert.deepEqual(firstResultSeen.map((entry) => entry.output).sort(), ["tool_a:a", "tool_b:b"])
  const rows = toolResults(session.events())
  assert.deepEqual(rows.map((row) => row.callId).sort(), ["call-a", "call-b"])
  const rowA = rows.find((row) => row.callId === "call-a")
  assert.ok((rowA?.durationMs ?? 0) >= 50, `tool_a duration kept its real ${rowA?.durationMs}ms rather than message-end wait`)
  assert.ok(rowA?.startedAt !== undefined)
  assert.ok(Math.abs(Date.parse(rowA.startedAt) - starts.tool_a!) < 300, "tool result startedAt matches eager execution start")
  assert.ok((marks.at("request 2") ?? 0) >= Math.max(marks.at("end tool_a") ?? 0, marks.at("end tool_b") ?? 0))
})

test("a sequential round still runs in call order while the first call starts eagerly", async () => {
  const marks = recorder()
  const countA = { count: 0 }
  const countB = { count: 0 }
  const toolA = makeTool("tool_a", { ms: 120, marks, counter: countA })
  const toolB = makeTool("tool_b", { ms: 20, marks, counter: countB })
  const requests: LlmCompleteRequest[] = []
  const llm: LlmClient = {
    model: "fake-model",
    async complete() {
      throw new Error("complete should not be used")
    },
    async completeStream(req, onDelta) {
      requests.push(req)
      if (requests.length > 1) {
        onDelta("done")
        return response("done")
      }
      req.onToolCallStart?.({ index: 0, callId: "call-a", name: "tool_a" })
      req.onToolCallReady?.({ index: 0, callId: "call-a", name: "tool_a", args: { q: "a" } })
      marks.mark("A ready")
      await sleep(30)
      req.onToolCallStart?.({ index: 1, callId: "call-b", name: "tool_b" })
      req.onToolCallReady?.({ index: 1, callId: "call-b", name: "tool_b", args: { q: "b" } })
      marks.mark("B ready")
      await sleep(180)
      marks.mark("message end")
      return response("", wireCalls(
        { callId: "call-a", name: "tool_a", args: { q: "a" } },
        { callId: "call-b", name: "tool_b", args: { q: "b" } },
      ))
    },
  }
  const { session, done } = await launch([toolA, toolB], llm)
  const turn = await done
  assert.equal(turn.error, undefined)
  assert.equal(countA.count, 1)
  assert.equal(countB.count, 1)
  const startA = marks.at("start tool_a")
  const endA = marks.at("end tool_a")
  const readyB = marks.at("B ready")
  const startB = marks.at("start tool_b")
  const messageEnd = marks.at("message end")
  assert.ok(startA !== undefined && endA !== undefined && readyB !== undefined && startB !== undefined && messageEnd !== undefined)
  assert.ok(startA < readyB, "the first sequential call starts before the second call finishes streaming")
  assert.ok(startB >= endA, `sequential call_b started at ${startB}ms after call_a ended at ${endA}ms`)
  assert.ok(startB < messageEnd, `call_b started at ${startB}ms before message end at ${messageEnd}ms`)
  assert.deepEqual(toolResults(session.events()).map((row) => row.callId), ["call-a", "call-b"])
})

test("a tool with invalid arguments is not eager-executed and keeps the durable validation error", async () => {
  const marks = recorder()
  const count = { count: 0 }
  const tool = makeTool("tool_a", { parallel: true, ms: 5, marks, counter: count })
  const requests: LlmCompleteRequest[] = []
  const llm: LlmClient = {
    model: "fake-model",
    async complete() {
      throw new Error("complete should not be used")
    },
    async completeStream(req, onDelta) {
      requests.push(req)
      if (requests.length > 1) {
        onDelta("done")
        return response("done")
      }
      req.onToolCallStart?.({ index: 0, callId: "call-bad", name: "tool_a" })
      req.onToolCallReady?.({ index: 0, callId: "call-bad", name: "tool_a", args: {} })
      return response("", wireCalls({ callId: "call-bad", name: "tool_a", args: {} }))
    },
  }
  const { session, done } = await launch([tool], llm)
  const turn = await done
  assert.equal(turn.error, undefined)
  assert.equal(count.count, 0, "invalid arguments never execute the tool")
  const rows = toolResults(session.events())
  assert.equal(rows.length, 1)
  assert.equal(rows[0]?.ok, false)
  assert.match(rows[0]?.output ?? "", /Validation failed/u)
})

test("a throwing tool executes once and its error reaches the next request", async () => {
  const marks = recorder()
  const count = { count: 0 }
  const tool = makeTool("boom", { parallel: true, ms: 20, marks, counter: count, fail: "boom went off" })
  const requests: LlmCompleteRequest[] = []
  const llm: LlmClient = {
    model: "fake-model",
    async complete() {
      throw new Error("complete should not be used")
    },
    async completeStream(req, onDelta) {
      requests.push(req)
      if (requests.length > 1) {
        onDelta("done")
        return response("done")
      }
      req.onToolCallStart?.({ index: 0, callId: "call-boom", name: "boom" })
      req.onToolCallReady?.({ index: 0, callId: "call-boom", name: "boom", args: { q: "x" } })
      return response("", wireCalls({ callId: "call-boom", name: "boom", args: { q: "x" } }))
    },
  }
  const { session, done } = await launch([tool], llm)
  const turn = await done
  assert.equal(turn.error, undefined)
  assert.equal(count.count, 1, "a failing eager tool is not retried")
  const rows = toolResults(session.events())
  assert.equal(rows.length, 1)
  assert.equal(rows[0]?.ok, false)
  assert.match(rows[0]?.output ?? "", /boom went off/u)
  assert.ok((rows[0]?.durationMs ?? 0) >= 10)
  assert.match(toolMessages(requests[1])[0]?.output ?? "", /boom went off/u)
})

test("a discarded stream attempt cancels its eager tool and does not reuse the result", async () => {
  const marks = recorder()
  const countA = { count: 0 }
  const countB = { count: 0 }
  let cleaned = false
  const toolA = makeTool("tool_a", { parallel: true, ms: 1_500, marks, counter: countA, cleanup: () => { cleaned = true } })
  const toolB = makeTool("tool_b", { parallel: true, ms: 10, marks, counter: countB })
  const requests: LlmCompleteRequest[] = []
  const llm: LlmClient = {
    model: "fake-model",
    async complete() {
      throw new Error("complete should not be used")
    },
    async completeStream(req, onDelta) {
      requests.push(req)
      if (requests.length > 1) {
        onDelta("done")
        return response("done")
      }
      req.onToolCallStart?.({ index: 0, callId: "call-lost", name: "tool_a" })
      req.onToolCallReady?.({ index: 0, callId: "call-lost", name: "tool_a", args: { q: "lost" } })
      await sleep(20)
      req.onToolCallsDiscard?.("error")
      await sleep(20)
      req.onToolCallStart?.({ index: 0, callId: "call-ok", name: "tool_b" })
      req.onToolCallReady?.({ index: 0, callId: "call-ok", name: "tool_b", args: { q: "ok" } })
      return response("", wireCalls({ callId: "call-ok", name: "tool_b", args: { q: "ok" } }))
    },
  }
  const { session, done } = await launch([toolA, toolB], llm)
  const turn = await done
  assert.equal(turn.error, undefined)
  assert.equal(countA.count, 1)
  assert.equal(countB.count, 1)
  assert.equal(cleaned, true, "the discarded eager call ran its cleanup")
  const rows = toolResults(session.events())
  assert.deepEqual(rows.map((row) => row.callId), ["call-ok"])
  assert.deepEqual(toolMessages(requests[1]).map((entry) => entry.id), ["call-ok"])
})

test("aborting cancels a running eager tool, cleans up, and never starts queued calls", async () => {
  const marks = recorder()
  const countA = { count: 0 }
  const countB = { count: 0 }
  let cleaned = false
  let releaseStart: () => void = () => undefined
  const startedA = new Promise<void>((resolve) => {
    releaseStart = resolve
  })
  const toolA: ToolSpec = {
    ...makeTool("tool_a", { ms: 3_000, marks, counter: countA }),
    async execute(args, ctx) {
      countA.count += 1
      marks.mark("start tool_a")
      ctx.setCleanup?.(() => {
        cleaned = true
      })
      releaseStart()
      await sleep(3_000)
      marks.mark("end tool_a")
      return { ok: true, output: `tool_a:${String(args.q)}` }
    },
  }
  const toolB = makeTool("tool_b", { ms: 3_000, marks, counter: countB })
  const controller = new AbortController()
  let requests = 0
  const llm: LlmClient = {
    model: "fake-model",
    async complete() {
      throw new Error("complete should not be used")
    },
    async completeStream(req, onDelta) {
      requests += 1
      if (requests > 1) return response("done")
      req.onToolCallStart?.({ index: 0, callId: "call-a", name: "tool_a" })
      req.onToolCallReady?.({ index: 0, callId: "call-a", name: "tool_a", args: { q: "a" } })
      req.onToolCallStart?.({ index: 1, callId: "call-b", name: "tool_b" })
      req.onToolCallReady?.({ index: 1, callId: "call-b", name: "tool_b", args: { q: "b" } })
      return response("", wireCalls(
        { callId: "call-a", name: "tool_a", args: { q: "a" } },
        { callId: "call-b", name: "tool_b", args: { q: "b" } },
      ))
    },
  }
  const { session, done } = await launch([toolA, toolB], llm, { signal: controller.signal })
  await startedA
  await sleep(30)
  const startedAt = Date.now()
  controller.abort()
  const settled = await Promise.race([
    (async () => {
      for (;;) {
        if (cleaned) return true
        await sleep(10)
      }
    })(),
    sleep(3_000).then(() => false),
  ])
  const elapsed = Date.now() - startedAt
  await done
  assert.equal(settled, true, `abort cleanup did not run within ${elapsed}ms`)
  assert.ok(elapsed < 2_000, `abort settled eager work in ${elapsed}ms`)
  assert.equal(cleaned, true, "the eager tool cleanup ran on abort")
  assert.equal(countA.count, 1)
  assert.equal(countB.count, 0, "the serialized queued call never started")
  assert.equal(marks.at("end tool_a"), undefined, "the aborted tool never reached its own end")
  const rows = toolResults(session.events())
  for (const row of rows) assert.equal(row.ok, false, "aborted calls are not reported as successes")
  assert.ok(
    rows.every((row) => row.output === STOPPED_TOOL_OUTPUT || /aborted/u.test(row.output)),
    `unexpected aborted output: ${rows.map((row) => row.output).join(" | ")}`,
  )
})

function sseLine(payload: unknown): string {
  return `data: ${JSON.stringify(payload)}\n\n`
}

function sseToolChunk(toolCalls: unknown[], finishReason?: string): string {
  return sseLine({
    choices: [
      {
        index: 0,
        delta: { tool_calls: toolCalls },
        ...(finishReason === undefined ? {} : { finish_reason: finishReason }),
      },
    ],
  })
}

function sseEagerFetch(marks: ReturnType<typeof recorder>, gateB: Promise<void>): { fetchImpl: typeof fetch; calls: () => number } {
  let fetchCalls = 0
  const encoder = new TextEncoder()
  const textChunk = (content: string, finishReason?: string): string =>
    sseLine({ choices: [{ index: 0, delta: { content }, ...(finishReason === undefined ? {} : { finish_reason: finishReason }) }] })
  const fetchImpl: typeof fetch = async () => {
    fetchCalls += 1
    if (fetchCalls > 1) {
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode(textChunk("done", "stop") + "data: [DONE]\n\n"))
            controller.close()
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      )
    }
    const chunks = [
      sseToolChunk([{ index: 0, id: "call-a", type: "function", function: { name: "tool_a", arguments: '{"q":' } }]),
      sseToolChunk([{ index: 0, function: { arguments: '"a"}' } }]),
      sseToolChunk([{ index: 1, id: "call-b", type: "function", function: { name: "tool_b", arguments: '{"q":"b"}' } }], "tool_calls"),
      "data: [DONE]\n\n",
    ]
    return new Response(
      new ReadableStream<Uint8Array>({
        async start(controller) {
          for (let index = 0; index < chunks.length; index += 1) {
            if (index === 2) {
              marks.mark("waiting B")
              await gateB
              marks.mark("B sent")
            }
            await sleep(5)
            controller.enqueue(encoder.encode(chunks[index]!))
          }
          controller.close()
        },
      }),
      { status: 200, headers: { "content-type": "text/event-stream" } },
    )
  }
  return { fetchImpl, calls: () => fetchCalls }
}

async function realSseEagerRun(): Promise<{
  marks: ReturnType<typeof recorder>
  starts: Record<string, number>
  countA: { count: number }
  countB: { count: number }
  session: ReturnType<typeof createSession>
  executionEvents: Array<{ phase: string; callId: string; name: string; startedAt: string }>
  result: { reply: string }
  early: boolean
  fetchCalls: number
}> {
  const marks = recorder()
  const starts: Record<string, number> = {}
  const countA = { count: 0 }
  const countB = { count: 0 }
  const toolA = makeTool("tool_a", { parallel: true, ms: 60, marks, counter: countA, starts })
  const toolB = makeTool("tool_b", { parallel: true, ms: 20, marks, counter: countB, starts })
  let releaseB: () => void = () => undefined
  const gateB = new Promise<void>((resolve) => {
    releaseB = resolve
  })
  let resolveStarted: () => void = () => undefined
  const started = new Promise<void>((resolve) => {
    resolveStarted = resolve
  })
  const { fetchImpl, calls } = sseEagerFetch(marks, gateB)
  const client = createChatCompletionsClient({
    baseUrl: "http://fake.local/v1",
    model: "fake-model",
    apiKey: "test-key",
    fetch: fetchImpl,
    attempts: 1,
  })
  const home = await mkdtemp(path.join(tmpdir(), "ctrl-eager-sse-"))
  dirs.push(home)
  const session = createSession({ sessionId: "main", home, cwd: home, model: "fake-model" })
  const executionEvents: Array<{ phase: string; callId: string; name: string; startedAt: string }> = []
  const run = runDurableAgent({
    sessionId: "main",
    input: "go",
    session,
    llm: client,
    tools: [toolA, toolB],
    cwd: home,
    agentDir: home,
    allowBash: false,
    onToolExecution: (event) => {
      executionEvents.push({ phase: event.phase, callId: event.callId, name: event.name, startedAt: event.startedAt })
      if (event.phase === "start" && event.callId === "call-a") resolveStarted()
    },
  })
  const early = await Promise.race([started.then(() => true), sleep(2_000).then(() => false)])
  const finishDeadline = Date.now() + 3_000
  while (marks.at("end tool_a") === undefined && Date.now() < finishDeadline) await sleep(10)
  releaseB()
  const result = await run
  return { marks, starts, countA, countB, session, executionEvents, result, early, fetchCalls: calls() }
}

test("a real OpenAI-compatible SSE stream starts tool A before tool B finishes streaming", async () => {
  const scenario = await realSseEagerRun()
  assert.equal(scenario.early, true, "tool_a started before tool_b's SSE chunk was released")
  const { marks, starts, countA, countB, session, executionEvents, result, fetchCalls } = scenario
  assert.equal(result.reply, "done")
  assert.equal(fetchCalls, 2)
  assert.equal(countA.count, 1)
  assert.equal(countB.count, 1)
  const startA = marks.at("start tool_a")
  const bSent = marks.at("B sent")
  assert.ok(startA !== undefined && bSent !== undefined)
  assert.ok(startA < bSent, `tool_a started at ${startA}ms before B streamed at ${bSent}ms`)
  assert.ok((marks.at("end tool_a") ?? Infinity) <= bSent, `tool_a finished before tool_b streamed its arguments: ${JSON.stringify(marks.marks)}`)
  const startEvents = executionEvents.filter((event) => event.phase === "start")
  assert.deepEqual(startEvents.map((event) => event.callId), ["call-a", "call-b"])
  const rows = toolResults(session.events())
  assert.deepEqual(rows.map((row) => row.callId).sort(), ["call-a", "call-b"])
  const rowA = rows.find((row) => row.callId === "call-a")
  assert.ok((rowA?.durationMs ?? 0) >= 40)
  assert.ok(rowA?.startedAt !== undefined && Math.abs(Date.parse(rowA.startedAt) - starts.tool_a!) < 300)
})

test("the minimal engine also starts a tool while its sibling is still streaming arguments", async () => {
  const marks = recorder()
  const countA = { count: 0 }
  const countB = { count: 0 }
  const toolA = makeTool("tool_a", { ms: 120, marks, counter: countA })
  const toolB = makeTool("tool_b", { ms: 20, marks, counter: countB })
  const requests: LlmCompleteRequest[] = []
  const llm: LlmClient = {
    model: "fake-model",
    async complete() {
      throw new Error("complete should not be used")
    },
    async completeStream(req, onDelta) {
      requests.push(req)
      if (requests.length > 1) {
        onDelta("done")
        return response("done")
      }
      req.onToolCallStart?.({ index: 0, callId: "call-a", name: "tool_a" })
      req.onToolCallReady?.({ index: 0, callId: "call-a", name: "tool_a", args: { q: "a" } })
      marks.mark("A ready")
      await sleep(180)
      req.onToolCallStart?.({ index: 1, callId: "call-b", name: "tool_b" })
      req.onToolCallReady?.({ index: 1, callId: "call-b", name: "tool_b", args: { q: "b" } })
      marks.mark("B ready")
      await sleep(20)
      marks.mark("message end")
      return response("", wireCalls(
        { callId: "call-a", name: "tool_a", args: { q: "a" } },
        { callId: "call-b", name: "tool_b", args: { q: "b" } },
      ))
    },
  }
  const home = await mkdtemp(path.join(tmpdir(), "ctrl-eager-min-"))
  dirs.push(home)
  const session = createSession({ sessionId: "main", home, cwd: home, model: "fake-model" })
  const result = await runMinimalAgent({
    sessionId: "main",
    input: "go",
    session,
    llm,
    tools: [toolA, toolB],
    cwd: home,
    agentDir: home,
    allowBash: false,
  })
  assert.equal(result.reply, "done")
  assert.equal(countA.count, 1)
  assert.equal(countB.count, 1)
  const startA = marks.at("start tool_a")
  const endA = marks.at("end tool_a")
  const readyB = marks.at("B ready")
  const startB = marks.at("start tool_b")
  const messageEnd = marks.at("message end")
  assert.ok(startA !== undefined && endA !== undefined && readyB !== undefined && startB !== undefined && messageEnd !== undefined)
  assert.ok(startA < readyB, `minimal tool_a started at ${startA}ms before tool_b args arrived at ${readyB}ms`)
  assert.ok(startB >= endA, "minimal sequential tool_b started after tool_a ended")
  assert.ok(startB < messageEnd, "minimal tool_b started before the message ended")
  const rows = toolResults(session.events())
  assert.deepEqual(rows.map((row) => row.callId), ["call-a", "call-b"])
  assert.ok((rows[0]?.durationMs ?? 0) >= 80)
  assert.deepEqual(toolMessages(requests[1]).map((entry) => entry.id).sort(), ["call-a", "call-b"])
})
