import assert from "node:assert/strict"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import { entryText, openDurableHost } from "../../src/engine/durable/host.ts"
import { createCtrlRegistry } from "../../src/engine/durable/registry.ts"
import { buildTools } from "../../src/engine/tools.ts"
import { ACTION_PROMISE_CONTINUATION_PROMPT } from "../../src/kernel/focus/action-promise.ts"
import type {
  LlmClient,
  LlmCompleteRequest,
  LlmResponse,
  MemoryEntry,
  RememberInput,
  ToolContext,
  ToolResult,
  ToolSpec,
} from "../../src/engine/types.ts"
import { rmTree } from "../support/scratch.ts"

const FINAL = "the transcript shows the echo"

const PROMPT_TAIL = "tail-marker: the focus block"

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

function toolSpec(name: string, overrides: Partial<ToolSpec> = {}): ToolSpec {
  return {
    name,
    description: `${name} for the durable registry test`,
    parameters: {
      type: "object",
      properties: { text: { type: "string" } },
      required: ["text"],
      additionalProperties: false,
    },
    async execute(args: Record<string, unknown>): Promise<ToolResult> {
      return { ok: true, output: `${name} saw ${String(args.text)}` }
    },
    ...overrides,
  }
}

function rememberTool(): ToolSpec {
  const tool = buildTools().find((entry) => entry.name === "remember")
  assert.ok(tool !== undefined, "the engine ships a remember tool")
  return tool
}

async function newHome(): Promise<string> {
  const home = await mkdtemp(path.join(tmpdir(), "ctrl-durable-tools-"))
  dirs.push(home)
  return home
}

test("a model tool call runs once, lands in the transcript, and the run answers", async () => {
  const home = await newHome()
  let echoCalls = 0
  let sideEffectCalls = 0
  const echo = toolSpec("echo", {
    async execute(args) {
      echoCalls += 1
      return { ok: true, output: `echoed ${String(args.text)}` }
    },
  })
  const sideEffect = toolSpec("side_effect", {
    async execute(args) {
      sideEffectCalls += 1
      return { ok: true, output: `wrote ${String(args.text)}` }
    },
  })
  const hidden = toolSpec("hidden_probe", { hidden: true })
  const registry = createCtrlRegistry({
    tools: [echo, sideEffect, hidden],
    sections: { profile: "profile block", agentsMd: "agents block", memory: "memory block" },
  })
  const scripted = scriptedLlm([response("", [{ callId: "call-1", name: "echo", args: { text: "hi" } }]), response(FINAL)])

  const host = await openDurableHost({
    home,
    llm: scripted.llm,
    model: "fake-model",
    contextWindow: 32_000,
    maxTokens: 1_024,
    cwd: home,
    registry,
    instructions: "answer in one line",
  })

  try {
    const answer = await host.ask("please echo", { promptTail: PROMPT_TAIL })
    assert.equal(answer.status, "done")
    assert.equal(answer.answer, FINAL)
    assert.equal(echoCalls, 1)
    assert.equal(sideEffectCalls, 0)
    assert.equal(scripted.requests.length, 2)
    assert.ok(JSON.stringify(scripted.requests[0]?.messages).includes(PROMPT_TAIL))
    assert.ok(JSON.stringify(scripted.requests[0]?.messages).includes("profile block"))
    assert.ok(JSON.stringify(scripted.requests[0]?.messages).includes("answer in one line"))

    const transcript = await host.entries()
    const results = transcript.filter((entry) => entry.kind === "pi.tool-result")
    assert.equal(results.length, 1)
    assert.ok(entryText(results[0]!).includes("echoed hi"))
    const assistants = transcript.filter((entry) => entry.kind === "pi.assistant")
    assert.equal(entryText(assistants[assistants.length - 1]!), FINAL)
  } finally {
    await host.close()
  }
})

test("only read-only tools replay safe, codemode is model-only, hidden tools never register", () => {
  const safe = [
    "read",
    "grep",
    "find",
    "ls",
    "recall",
    "search_context",
    "capability_get",
    "capability_list",
    "focus_list",
    "focus_inspect",
    "job_status",
    "role_list",
    "role_get",
    "tool_help",
  ]
  const unsafe = ["delegate", "self_edit", "apply_proposal", "ask_user", "preview"]
  const registry = createCtrlRegistry({
    tools: [
      ...safe.map((name) => toolSpec(name)),
      ...unsafe.map((name) => toolSpec(name)),
      toolSpec("codemode"),
      toolSpec("hidden_probe", { hidden: true }),
      toolSpec("script_only", { exposure: "codemode" }),
    ],
  })

  const installed = registry.snapshot().tools().map((entry) => entry.tool)
  const named = new Map(installed.map((tool) => [tool.name, tool]))
  for (const name of safe) assert.equal(named.get(name)?.replay, "safe", `${name} replays safe`)
  for (const name of unsafe) {
    assert.ok(named.has(name), `${name} is registered`)
    assert.notEqual(named.get(name)?.replay, "safe", `${name} is not replay safe`)
  }
  assert.deepEqual(named.get("codemode")?.callers, ["model"])
  assert.equal(named.has("hidden_probe"), false)
  assert.equal(named.has("script_only"), false)
  assert.deepEqual(named.get("read")?.parameters, {
    type: "object",
    properties: { text: { type: "string" } },
    required: ["text"],
    additionalProperties: false,
  })
  assert.deepEqual(
    registry.snapshot().sections().map((entry) => entry.section.key),
    ["ctrl-profile", "ctrl-agents-md", "ctrl-memory"],
  )
})

test("an injected remember runs on the durable path and the stored entry comes back", async () => {
  const home = await newHome()
  const seen: RememberInput[] = []
  const stored: MemoryEntry[] = []
  const remember = (input: RememberInput): MemoryEntry => {
    seen.push(input)
    const entry: MemoryEntry = {
      id: `mem-${stored.length + 1}`,
      seq: 41 + stored.length,
      ts: "2026-02-03T04:05:06.000Z",
      kind: input.kind,
      text: input.text,
      tags: input.tags ?? [],
      salience: input.salience ?? 0.5,
    }
    stored.push(entry)
    return entry
  }
  const registry = createCtrlRegistry({ tools: [rememberTool()], toolContext: { remember } })
  const scripted = scriptedLlm([
    response("", [
      {
        callId: "call-remember",
        name: "remember",
        args: {
          kind: "decision",
          text: "the durable registry injects the tool context",
          tags: ["durable", "ctx"],
          salience: 0.7,
        },
      },
    ]),
    response(FINAL),
  ])

  const host = await openDurableHost({
    home,
    llm: scripted.llm,
    model: "fake-model",
    contextWindow: 32_000,
    maxTokens: 1_024,
    cwd: home,
    registry,
  })

  try {
    const answer = await host.ask("remember this")
    assert.equal(answer.status, "done")
    assert.equal(answer.answer, FINAL)
    assert.deepEqual(seen, [
      {
        kind: "decision",
        text: "the durable registry injects the tool context",
        tags: ["durable", "ctx"],
        salience: 0.7,
      },
    ])
    assert.equal(stored.length, 1)
    const results = (await host.entries()).filter((entry) => entry.kind === "pi.tool-result")
    assert.equal(results.length, 1)
    const text = entryText(results[0]!)
    assert.ok(text.includes(JSON.stringify(stored[0])), `the tool returned the stored entry: ${text}`)
  } finally {
    await host.close()
  }
})

test("injected tool context reaches the tool but allowBash stays false", async () => {
  const home = await newHome()
  const probe = toolSpec("probe", {
    parameters: { type: "object", properties: {}, required: [], additionalProperties: false },
    async execute(_args, ctx: ToolContext): Promise<ToolResult> {
      return {
        ok: true,
        output: JSON.stringify({
          cwd: ctx.cwd,
          allowBash: ctx.allowBash,
          timeoutMs: ctx.timeoutMs,
          maxOutputChars: ctx.maxOutputChars,
          hasRemember: typeof ctx.remember === "function",
        }),
      }
    },
  })
  const registry = createCtrlRegistry({
    tools: [probe],
    toolContext: {
      allowBash: true,
      cwd: "/injected/cwd",
      timeoutMs: 4_321,
      maxOutputChars: 4_000,
      remember: (input: RememberInput): MemoryEntry => ({
        id: "mem-probe",
        seq: 1,
        ts: "2026-02-03T04:05:06.000Z",
        kind: input.kind,
        text: input.text,
        tags: [],
        salience: 0.5,
      }),
    },
  })
  const scripted = scriptedLlm([
    response("", [{ callId: "call-probe", name: "probe", args: {} }]),
    response(FINAL),
  ])

  const host = await openDurableHost({
    home,
    llm: scripted.llm,
    model: "fake-model",
    contextWindow: 32_000,
    maxTokens: 1_024,
    cwd: home,
    registry,
  })

  try {
    const answer = await host.ask("probe the context")
    assert.equal(answer.status, "done")
    const results = (await host.entries()).filter((entry) => entry.kind === "pi.tool-result")
    assert.equal(results.length, 1)
    assert.deepEqual(JSON.parse(entryText(results[0]!)), {
      cwd: "/injected/cwd",
      allowBash: false,
      timeoutMs: 4_321,
      maxOutputChars: 4_000,
      hasRemember: true,
    })
  } finally {
    await host.close()
  }
})

test("remember without an injected writer still answers memory unavailable", async () => {
  const home = await newHome()
  const registry = createCtrlRegistry({ tools: [rememberTool()], toolContext: { cwd: "/injected/cwd" } })
  const scripted = scriptedLlm([
    response("", [{ callId: "call-remember", name: "remember", args: { kind: "fact", text: "nothing writes this" } }]),
    response(FINAL),
  ])

  const host = await openDurableHost({
    home,
    llm: scripted.llm,
    model: "fake-model",
    contextWindow: 32_000,
    maxTokens: 1_024,
    cwd: home,
    registry,
  })

  try {
    const answer = await host.ask("remember this anyway")
    assert.equal(answer.status, "done")
    const results = (await host.entries()).filter((entry) => entry.kind === "pi.tool-result")
    assert.equal(results.length, 1)
    assert.equal(entryText(results[0]!).trim(), "memory unavailable")
  } finally {
    await host.close()
  }
})

function userTextOf(request: LlmCompleteRequest | undefined): string {
  const users = (request?.messages ?? []).filter((message) => message.role === "user")
  const content = users.at(-1)?.content
  if (typeof content === "string") return content
  return (content ?? []).map((part) => (part.type === "text" ? part.text : "")).join("")
}

test("the prompt tail stays frozen in the sent message and never enters the display text", async () => {
  const home = await newHome()
  const registry = createCtrlRegistry({ tools: [] })
  const scripted = scriptedLlm([response("first answer"), response("second answer")])

  const host = await openDurableHost({
    home,
    llm: scripted.llm,
    model: "fake-model",
    contextWindow: 32_000,
    maxTokens: 1_024,
    cwd: home,
    registry,
    instructions: "answer in one line",
  })

  try {
    assert.equal((await host.ask("first question", { promptTail: "tail-marker: foc-one" })).answer, "first answer")
    assert.equal((await host.ask("second question", { promptTail: "tail-marker: foc-two" })).answer, "second answer")

    const first = JSON.stringify(scripted.requests[0]?.messages)
    assert.ok(first.includes("tail-marker: foc-one"), "the first turn carries its own tail")
    const current = userTextOf(scripted.requests[1])
    assert.ok(current.startsWith("second question"), current)
    assert.ok(current.includes("tail-marker: foc-two"), `the new tail closes the current turn: ${current}`)
    const replay = JSON.stringify(scripted.requests[1]?.messages)
    assert.equal(replay.includes("tail-marker: foc-one"), true, "the earlier turn replays with the tail it was sent with")
    assert.deepEqual(
      JSON.stringify(scripted.requests[1]?.messages.slice(0, scripted.requests[0]?.messages.length)),
      JSON.stringify(scripted.requests[0]?.messages),
      "the earlier turn prefix is byte for byte identical",
    )

    const users = (await host.entries()).filter((entry) => entry.kind === "ctrl.user" || entry.kind === "pi.user")
    assert.deepEqual(
      users.map((entry) => entryText(entry)),
      ["first question", "second question"],
      "the transcript keeps the question alone",
    )
    for (const entry of users) {
      assert.equal(typeof (entry.data as { text?: unknown }).text, "string")
      assert.equal(String((entry.data as { text?: unknown }).text).includes("tail-marker"), false)
    }
    assert.equal(JSON.stringify(users[0]?.model).includes("tail-marker: foc-one"), true)
    assert.equal(JSON.stringify(users[1]?.model).includes("tail-marker: foc-two"), true)
  } finally {
    await host.close()
  }
})

test("the request carries the tool declarations the registry installed", async () => {
  const home = await newHome()
  const registry = createCtrlRegistry({ tools: [toolSpec("echo"), toolSpec("search_context")] })
  const scripted = scriptedLlm([response("no tool needed")])

  const host = await openDurableHost({
    home,
    llm: scripted.llm,
    model: "fake-model",
    contextWindow: 32_000,
    maxTokens: 1_024,
    cwd: home,
    registry,
  })

  try {
    await host.ask("which tools do you have?")
    const offered = scripted.requests[0]?.tools ?? []
    assert.deepEqual(offered.map((tool) => tool.name).sort(), ["echo", "search_context"])
    assert.deepEqual(offered.find((tool) => tool.name === "echo")?.parameters, {
      type: "object",
      properties: { text: { type: "string" } },
      required: ["text"],
      additionalProperties: false,
    })
  } finally {
    await host.close()
  }
})

test("an unfulfilled focus promise continues the turn so focus_open runs", async () => {
  const home = await newHome()
  let openCalls = 0
  const focusOpen = toolSpec("focus_open", {
    async execute(args) {
      openCalls += 1
      return { ok: true, output: `focus_open saw ${String(args.text)}` }
    },
  })
  const registry = createCtrlRegistry({ tools: [focusOpen] })
  const scripted = scriptedLlm([
    response("6 个并行包全部完成。接下来我开集成验收 Focus：合并构建测试"),
    response("", [{ callId: "call-focus-open", name: "focus_open", args: { text: "集成验收" } }]),
    response(FINAL),
  ])
  const host = await openDurableHost({
    home,
    llm: scripted.llm,
    model: "fake-model",
    contextWindow: 32_000,
    maxTokens: 1_024,
    cwd: home,
    registry,
  })

  try {
    const answer = await host.ask("run the waves")
    assert.equal(answer.status, "done")
    assert.equal(answer.answer, FINAL)
    assert.equal(openCalls, 1)
    assert.equal(scripted.requests.length, 3)
    assert.ok(JSON.stringify(scripted.requests[1]?.messages).includes(ACTION_PROMISE_CONTINUATION_PROMPT))
    const results = (await host.entries()).filter((entry) => entry.kind === "pi.tool-result")
    assert.equal(results.length, 1)
    assert.ok(entryText(results[0]!).includes("focus_open saw 集成验收"))
  } finally {
    await host.close()
  }
})

test("the action promise guardrail stops after one continuation", async () => {
  const home = await newHome()
  const registry = createCtrlRegistry({ tools: [toolSpec("focus_open")] })
  const promiseText = "接下来我开集成验收 Focus：合并构建测试"
  const scripted = scriptedLlm([response(promiseText), response(promiseText)])
  const host = await openDurableHost({
    home,
    llm: scripted.llm,
    model: "fake-model",
    contextWindow: 32_000,
    maxTokens: 1_024,
    cwd: home,
    registry,
  })

  try {
    const answer = await host.ask("keep promising")
    assert.equal(answer.status, "done")
    assert.equal(answer.answer, promiseText)
    assert.equal(scripted.requests.length, 2)
  } finally {
    await host.close()
  }
})

test("the action promise guardrail stays quiet when the action ran or the promise is conditional", async () => {
  const home = await newHome()
  let openCalls = 0
  const focusOpen = toolSpec("focus_open", {
    async execute(args) {
      openCalls += 1
      return { ok: true, output: `opened ${String(args.text)}` }
    },
  })
  const acted = scriptedLlm([
    response("", [{ callId: "call-open", name: "focus_open", args: { text: "first" } }]),
    response("6 个并行包全部完成。接下来我开集成验收 Focus：合并构建测试"),
  ])
  const firstHost = await openDurableHost({
    home,
    llm: acted.llm,
    model: "fake-model",
    contextWindow: 32_000,
    maxTokens: 1_024,
    cwd: home,
    registry: createCtrlRegistry({ tools: [focusOpen] }),
  })

  try {
    const answer = await firstHost.ask("open it")
    assert.equal(answer.status, "done")
    assert.equal(openCalls, 1)
    assert.equal(acted.requests.length, 2)
  } finally {
    await firstHost.close()
  }

  const conditional = scriptedLlm([response("等 A–F 完成后再开集成验收 Focus")])
  const secondHost = await openDurableHost({
    home: await newHome(),
    llm: conditional.llm,
    model: "fake-model",
    contextWindow: 32_000,
    maxTokens: 1_024,
    cwd: home,
    registry: createCtrlRegistry({ tools: [toolSpec("focus_open")] }),
  })

  try {
    const answer = await secondHost.ask("what comes next?")
    assert.equal(answer.status, "done")
    assert.equal(conditional.requests.length, 1)
  } finally {
    await secondHost.close()
  }
})
