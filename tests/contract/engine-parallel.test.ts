import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { mkdtemp, readFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import { createSession } from "../../src/engine/durable.ts"
import type { Session } from "../../src/engine/durable.ts"
import { runDurableAgent } from "../../src/engine/durable/engine.ts"
import { STOPPED_TOOL_OUTPUT, runMinimalAgent } from "../../src/engine/minimal.ts"
import { PARALLEL_TOOL_LIMIT } from "../../src/engine/tool-slots.ts"
import { buildTools } from "../../src/engine/tools.ts"
import type { AgentRunResult, DurableAgentRunOptions } from "../../src/engine/agent-types.ts"
import type {
  LlmClient,
  LlmCompleteRequest,
  LlmResponse,
  SessionEvent,
  ToolContext,
  ToolResult,
  ToolSpec,
} from "../../src/engine/types.ts"
import { createAbortableLlm } from "../../src/server/turns.ts"
import { errorMessage } from "../../src/shared/strings.ts"
import { rmTree } from "../support/scratch.ts"

const ENGINES = { durable: runDurableAgent, minimal: runMinimalAgent }

type EngineName = keyof typeof ENGINES

const ENGINE_NAMES: EngineName[] = ["durable", "minimal"]

const ABORT_BUDGET_MS = 500

const dirs: string[] = []

after(async () => {
  for (const dir of dirs) await rmTree(dir)
})

type Call = { callId: string; name: string; args: Record<string, unknown> }

interface Mark {
  label: string
  at: number
}

interface Recorder {
  marks: Mark[]
  mark(label: string): void
}

function recorder(): Recorder {
  const started = Date.now()
  const marks: Mark[] = []
  return {
    marks,
    mark(label) {
      marks.push({ label, at: Date.now() - started })
    },
  }
}

function starts(marks: readonly Mark[]): number[] {
  return marks.filter((mark) => mark.label.startsWith("start ")).map((mark) => mark.at)
}

function ends(marks: readonly Mark[]): number[] {
  return marks.filter((mark) => mark.label.startsWith("end ")).map((mark) => mark.at)
}

function sleepTool(name: string, ms: number, marks: Recorder, parallel: boolean): ToolSpec {
  return {
    name,
    description: `${name} sleeps ${ms}ms`,
    parameters: { type: "object", properties: {}, required: [], additionalProperties: false },
    ...(parallel ? { parallel: true } : {}),
    async execute() {
      marks.mark(`start ${name}`)
      await new Promise((resolve) => setTimeout(resolve, ms))
      marks.mark(`end ${name}`)
      return { ok: true, output: `${name} finished` }
    },
  }
}

function answer(text: string, calls: Call[] = []): LlmResponse {
  return {
    text,
    toolCalls: calls,
    usage: { promptTokens: 11, completionTokens: 7, totalTokens: 18 },
    finishReason: calls.length === 0 ? "stop" : "toolUse",
  }
}

function call(name: string, index: number): Call {
  return { callId: `call-${index}`, name, args: {} }
}

function callsOf(names: readonly string[]): Call[] {
  return names.map((name, index) => call(name, index + 1))
}

interface Scripted {
  llm: LlmClient
  requests: LlmCompleteRequest[]
}

function scriptedLlm(script: LlmResponse[]): Scripted {
  const requests: LlmCompleteRequest[] = []
  const next = (request: LlmCompleteRequest): LlmResponse => {
    requests.push(request)
    return script[requests.length - 1] ?? answer("")
  }
  const refuse = (request: LlmCompleteRequest): void => {
    if (request.signal?.aborted === true) throw new Error("aborted by caller")
  }
  return {
    requests,
    llm: {
      model: "fake-model",
      async complete(request) {
        refuse(request)
        return next(request)
      },
      async completeStream(request, onDelta) {
        refuse(request)
        const reply = next(request)
        if (reply.text !== "") onDelta(reply.text)
        return reply
      },
    },
  }
}

interface LaunchOptions {
  tools: ToolSpec[]
  calls: Call[]
  signal?: AbortSignal
  allowBash?: boolean
}

interface Turn {
  home: string
  session: Session
  requests: LlmCompleteRequest[]
  result: AgentRunResult | undefined
  error: string | undefined
  events: SessionEvent[]
}

async function launch(
  engine: EngineName,
  options: LaunchOptions,
): Promise<{ home: string; session: Session; requests: LlmCompleteRequest[]; done: Promise<Turn> }> {
  const home = await mkdtemp(path.join(tmpdir(), `ctrl-parallel-${engine}-`))
  dirs.push(home)
  const session = createSession({ sessionId: "main", home, cwd: home, model: "fake-model" })
  const base = scriptedLlm([answer("", options.calls), answer("done")])
  const llm =
    options.signal === undefined ? base.llm : createAbortableLlm(base.llm, options.signal)
  const runOptions: DurableAgentRunOptions = {
    sessionId: "main",
    input: "go",
    session,
    llm,
    tools: options.tools,
    cwd: home,
    agentDir: home,
    allowBash: options.allowBash === true,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  }
  const done = (async (): Promise<Turn> => {
    let result: AgentRunResult | undefined
    let error: string | undefined
    try {
      result = await ENGINES[engine](runOptions)
    } catch (thrown) {
      error = errorMessage(thrown)
    }
    return { home, session, requests: base.requests, result, error, events: session.events() }
  })()
  return { home, session, requests: base.requests, done }
}

function toolResults(events: readonly SessionEvent[]): Array<{ callId: string; name: string; ok: boolean; output: string }> {
  return events.flatMap((event) =>
    event.type === "tool_result" ? [event.data as { callId: string; name: string; ok: boolean; output: string }] : [],
  )
}

function wireToolOutputs(requests: readonly LlmCompleteRequest[]): string[] {
  return requests.flatMap((request) =>
    request.messages.filter((message) => message.role === "tool").map((message) => String(message.content)),
  )
}

async function waitForToolResult(session: Session, budgetMs: number): Promise<number> {
  const started = Date.now()
  for (;;) {
    if (toolResults(session.events()).length > 0) return Date.now() - started
    if (Date.now() - started > budgetMs) throw new Error(`no tool result landed within ${budgetMs}ms`)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

function gate(): { opened: Promise<void>; open(): void } {
  let release: () => void = () => undefined
  const opened = new Promise<void>((resolve) => {
    release = resolve
  })
  let used = false
  return {
    opened,
    open() {
      if (used) return
      used = true
      release()
    },
  }
}

async function waitForPids(file: string, count: number, budgetMs = 5_000): Promise<number[]> {
  const started = Date.now()
  for (;;) {
    const found = await pids(file).catch(() => [])
    if (found.length >= count) return found
    if (Date.now() - started > budgetMs) throw new Error(`${file} never recorded ${count} pids`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

function idle(ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref()
  })
}

async function gone(pid: number, budgetMs = 1_000): Promise<boolean> {
  const started = Date.now()
  for (;;) {
    try {
      process.kill(pid, 0)
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ESRCH"
    }
    if (Date.now() - started > budgetMs) return false
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

async function pids(file: string): Promise<number[]> {
  const text = await readFile(file, "utf8")
  return text
    .split("\n")
    .map((line) => Number.parseInt(line.trim(), 10))
    .filter((value) => Number.isFinite(value) && value > 0)
}

test("three parallel calls run at once and every result reaches the next request", async () => {
  for (const engine of ENGINE_NAMES) {
    const marks = recorder()
    const { done } = await launch(engine, {
      tools: [sleepTool("a", 300, marks, true), sleepTool("b", 200, marks, true), sleepTool("c", 100, marks, true)],
      calls: callsOf(["a", "b", "c"]),
    })
    const turn = await done
    assert.equal(turn.error, undefined, `${engine} finished the turn`)

    const began = starts(marks.marks)
    const finished = ends(marks.marks)
    assert.equal(began.length, 3, `${engine} ran three tools`)
    assert.equal(finished.length, 3, `${engine} let all three end`)
    assert.ok(
      began.every((at) => at < Math.min(...finished)),
      `${engine} started every call before any of them ended: ${JSON.stringify(marks.marks)}`,
    )
    const span = Math.max(...finished) - Math.min(...began)
    assert.ok(span < 550, `${engine} ran three concurrent calls in ${span}ms, which is not the 300ms of the slowest`)

    const results = toolResults(turn.events)
    assert.deepEqual(results.map((row) => row.callId).sort(), ["call-1", "call-2", "call-3"], `${engine} logged one result per call`)
    assert.deepEqual(
      results.filter((row) => row.ok !== true),
      [],
      `${engine} kept every call's own result`,
    )
    assert.deepEqual(wireToolOutputs(turn.requests).sort(), ["a finished", "b finished", "c finished"], `${engine} fed all three results back`)
  }
})

test("the minimal engine writes concurrent results back in call order", async () => {
  const marks = recorder()
  const { done } = await launch("minimal", {
    tools: [sleepTool("a", 300, marks, true), sleepTool("b", 200, marks, true), sleepTool("c", 100, marks, true)],
    calls: callsOf(["a", "b", "c"]),
  })
  const turn = await done
  assert.deepEqual(
    toolResults(turn.events).map((row) => row.callId),
    ["call-1", "call-2", "call-3"],
    "the log keeps the calls in the order the model made them, not the order they finished",
  )
})

test("a batch that mixes parallel and sequential tools runs them one at a time, in order", async () => {
  for (const engine of ENGINE_NAMES) {
    const marks = recorder()
    const { done } = await launch(engine, {
      tools: [sleepTool("a", 150, marks, true), sleepTool("b", 150, marks, false), sleepTool("c", 100, marks, true)],
      calls: callsOf(["a", "b", "c"]),
    })
    const turn = await done
    const began = starts(marks.marks)
    const finished = ends(marks.marks)
    assert.equal(began.length, 3, `${engine} ran three tools`)
    const ordered = [
      ["start a", "end a"],
      ["start b", "end b"],
      ["start c", "end c"],
    ]
    assert.deepEqual(
      marks.marks.map((mark) => mark.label),
      ordered.flat(),
      `${engine} runs a mixed batch serially, in call order`,
    )
    assert.ok(
      began[1]! >= finished[0]! && began[2]! >= finished[1]!,
      `${engine} starts no call before the one before it ended`,
    )
    assert.deepEqual(
      toolResults(turn.events).map((row) => row.callId),
      ["call-1", "call-2", "call-3"],
      `${engine} logs the mixed batch in call order`,
    )
  }
})

test("one failing call leaves the other calls of its batch untouched", async () => {
  const boom: ToolSpec = {
    name: "boom",
    description: "always throws",
    parameters: { type: "object", properties: {}, required: [], additionalProperties: false },
    parallel: true,
    async execute() {
      throw new Error("boom went off")
    },
  }
  for (const engine of ENGINE_NAMES) {
    const marks = recorder()
    const { done } = await launch(engine, {
      tools: [sleepTool("a", 80, marks, true), boom, sleepTool("c", 80, marks, true)],
      calls: callsOf(["a", "boom", "c"]),
    })
    const turn = await done
    assert.equal(turn.error, undefined, `${engine} finished the turn despite the failure`)
    const rows = toolResults(turn.events)
    assert.deepEqual(rows.map((row) => row.name).sort(), ["a", "boom", "c"], `${engine} kept every call's result`)
    const failed = rows.find((row) => row.name === "boom")
    assert.equal(failed?.ok, false, `${engine} reports the failure as a failure`)
    assert.match(String(failed?.output), /boom went off/u, `${engine} keeps the error the tool threw`)
    assert.deepEqual(
      rows.filter((row) => row.name !== "boom").map((row) => row.ok),
      [true, true],
      `${engine} does not turn a sibling's failure into its own`,
    )
    assert.equal(starts(marks.marks).length, 2, `${engine} still ran the calls around the failing one`)
  }
})

test("no batch runs more parallel calls than the ceiling", async () => {
  for (const engine of ENGINE_NAMES) {
    let live = 0
    let peak = 0
    const names = ["a", "b", "c", "d", "e", "f"]
    const tools = names.map((name): ToolSpec => ({
      name,
      description: `${name} counts itself`,
      parameters: { type: "object", properties: {}, required: [], additionalProperties: false },
      parallel: true,
      async execute() {
        live += 1
        peak = Math.max(peak, live)
        await new Promise((resolve) => setTimeout(resolve, 120))
        live -= 1
        return { ok: true, output: `${name} finished` }
      },
    }))
    const { done } = await launch(engine, { tools, calls: callsOf(names) })
    const turn = await done
    assert.equal(toolResults(turn.events).length, names.length, `${engine} settled every call`)
    assert.equal(peak, PARALLEL_TOOL_LIMIT, `${engine} holds the ceiling of ${PARALLEL_TOOL_LIMIT} concurrent calls`)
  }
})

test("an abort settles the tool that is running well inside half a second, on both engines", async () => {
  for (const engine of ENGINE_NAMES) {
    const began = gate()
    const marks = recorder()
    const slow: ToolSpec = {
      name: "slow",
      description: "runs until it is stopped",
      parameters: { type: "object", properties: {}, required: [], additionalProperties: false },
      async execute() {
        marks.mark("start slow")
        began.open()
        await idle(3_000)
        marks.mark("end slow")
        return { ok: true, output: "slow finished" }
      },
    }
    const controller = new AbortController()
    const { session, done } = await launch(engine, {
      tools: [slow],
      calls: callsOf(["slow"]),
      signal: controller.signal,
    })
    await began.opened
    controller.abort()
    const elapsed = await waitForToolResult(session, 5_000)
    await done
    assert.ok(elapsed < ABORT_BUDGET_MS, `${engine} settled the running call ${elapsed}ms after the abort`)
    const rows = toolResults(session.events())
    assert.equal(rows.length, 1, `${engine} wrote one result for the aborted call`)
    assert.equal(rows[0]?.ok, false, `${engine} does not report an aborted call as a success`)
    assert.equal(String(rows[0]?.output).includes("slow finished"), false, `${engine} never saw the tool finish`)
    assert.deepEqual(ends(marks.marks), [], `${engine} did not wait for the tool to end on its own`)
  }
})

test("an abort kills the process group a tool spawned, leaving no orphan", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "ctrl-parallel-spawn-"))
  dirs.push(home)
  const file = path.join(home, "pids")
  const began = gate()
  const command = `echo $$ >> ${file}; sleep 30 & echo $! >> ${file}; wait`
  const tools = buildTools({ allowBash: true }).filter((tool) => tool.name === "bash")
  const controller = new AbortController()
  const base = tools[0]!
  const spawner: ToolSpec = {
    ...base,
    async execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
      began.open()
      return base.execute(args, ctx)
    },
  }
  const { session, done } = await launch("minimal", {
    tools: [spawner],
    calls: [{ callId: "call-1", name: "bash", args: { command } }],
    allowBash: true,
    signal: controller.signal,
  })
  await began.opened
  const running = await waitForPids(file, 2)
  controller.abort()
  const elapsed = await waitForToolResult(session, 5_000)
  await done
  assert.ok(elapsed < ABORT_BUDGET_MS, `the spawning call settled ${elapsed}ms after the abort`)
  const rows = toolResults(session.events())
  assert.equal(rows[0]?.ok, false, "the stopped bash call is a failure")
  assert.equal(rows[0]?.output, STOPPED_TOOL_OUTPUT, "the stopped bash call says why it stopped")
  const recorded = running
  assert.equal(recorded.length, 2, "the shell and the sleep it started both recorded a pid")
  for (const pid of recorded) assert.equal(await gone(pid), true, `the spawned process ${pid} is gone`)
})

test("a tool that only registers its cleanup still loses its process group when the durable turn aborts", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "ctrl-parallel-durable-spawn-"))
  dirs.push(home)
  const file = path.join(home, "pids")
  const began = gate()
  const spawner: ToolSpec = {
    name: "spawner",
    description: "starts a detached shell and waits for it",
    parameters: { type: "object", properties: {}, required: [], additionalProperties: false },
    async execute(_args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
      const child = spawn("bash", ["-lc", `echo $$ >> ${file}; sleep 30 & echo $! >> ${file}; wait`], {
        cwd: ctx.cwd,
        detached: true,
        stdio: ["ignore", "ignore", "ignore"],
      })
      const killGroup = (): void => {
        try {
          if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL")
        } catch {
          try {
            child.kill("SIGKILL")
          } catch {
            return
          }
        }
      }
      ctx.setCleanup?.(killGroup)
      began.open()
      return new Promise<ToolResult>((resolve) => {
        child.on("close", (code) => {
          resolve({ ok: true, output: `shell exited ${String(code)}` })
        })
      })
    },
  }
  const controller = new AbortController()
  const { session, done } = await launch("durable", {
    tools: [spawner],
    calls: callsOf(["spawner"]),
    signal: controller.signal,
  })
  await began.opened
  const running = await waitForPids(file, 2)
  controller.abort()
  const elapsed = await waitForToolResult(session, 5_000)
  await done
  assert.ok(elapsed < ABORT_BUDGET_MS, `the spawning call settled ${elapsed}ms after the abort`)
  const rows = toolResults(session.events())
  assert.equal(rows[0]?.ok, false, "the aborted spawner call is a failure")
  const recorded = running
  assert.equal(recorded.length, 2, "the shell and the sleep it started both recorded a pid")
  for (const pid of recorded) assert.equal(await gone(pid), true, `the spawned process ${pid} is gone`)
})
