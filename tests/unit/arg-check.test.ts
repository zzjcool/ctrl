import assert from "node:assert/strict"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { checkArgs } from "../../src/engine/arg-check.ts"
import { createSession } from "../../src/engine/durable.ts"
import { runDurableAgent } from "../../src/engine/durable/engine.ts"
import type { LlmCompleteRequest, LlmResponse } from "../../src/engine/durable.ts"
import { executeTool } from "../../src/engine/tools.ts"
import type { ToolContext, ToolSpec } from "../../src/engine/types.ts"
import { JobRunner } from "../../src/jobs/runner.ts"
import { ImageAttachments } from "../../src/media/attachments.ts"
import { createMemoryIndex } from "../../src/memory/index.ts"
import type { SelfEditGate } from "../../src/selfedit/gate.ts"
import { createCodemodeTool } from "../../src/tools/codemode.ts"
import { CONTROL_PLANE_TOOL_NAMES, createTools } from "../../src/tools/index.ts"
import { rmTree } from "../support/scratch.ts"

const tool: Record<string, unknown> = {
  type: "object",
  properties: {
    path: { type: "string" },
    limit: { type: "number" },
    mode: { type: "string", enum: ["fast", "slow"] },
    deep: { type: "object", properties: { inner: { type: "string" } } },
  },
  required: ["path"],
  additionalProperties: false,
}

function messages(parameters: Record<string, unknown>, args: Record<string, unknown>): string[] {
  return checkArgs(parameters, args).map((issue) => issue.message)
}

function context(cwd: string): ToolContext {
  return { cwd, allowBash: false, timeoutMs: 60_000, maxOutputChars: 8_000 }
}

test("an unknown key is reported with the keys the schema allows", () => {
  const warnings = messages(tool, { path: "a.txt", colour: "red" })
  assert.deepEqual(warnings, ['unknown key "colour" (allowed: path, limit, mode, deep)'])
})

test("a missing required key is reported", () => {
  const warnings = messages(tool, { limit: 3 })
  assert.deepEqual(warnings, ['missing required "path"'])
})

test("a value of the wrong type is reported with what was expected and what arrived", () => {
  const warnings = messages(tool, { path: 7 })
  assert.deepEqual(warnings, ['"path" should be a string, got a number'])
})

test("a value outside its enum is reported with the allowed values and the actual one", () => {
  const warnings = messages(tool, { path: "a.txt", mode: "medium" })
  assert.deepEqual(warnings, ['"mode" must be one of: fast, slow (got "medium")'])
})

test("each violation carries the kind the observation period counts it under", () => {
  assert.deepEqual(checkArgs(tool, { path: "a.txt", colour: "red" }).map((issue) => issue.kind), ["unknown-key"])
  assert.deepEqual(checkArgs(tool, { limit: 3 }).map((issue) => issue.kind), ["missing-required"])
  assert.deepEqual(checkArgs(tool, { path: 7 }).map((issue) => issue.kind), ["type"])
  assert.deepEqual(checkArgs(tool, { path: "a.txt", mode: "medium" }).map((issue) => issue.kind), ["enum"])
})

test("the kind stays paired with the message that reports it", () => {
  assert.deepEqual(checkArgs(tool, { path: 7 }), [
    { kind: "type", message: '"path" should be a string, got a number' },
  ])
})

test("a legal argument object produces no warning at all", () => {
  assert.deepEqual(messages(tool, { path: "a.txt", limit: 2, mode: "fast", deep: { inner: "x" } }), [])
})

test("an empty or unrecognised parameters shape is silent instead of throwing", () => {
  assert.deepEqual(messages({}, { anything: 1 }), [])
  assert.deepEqual(messages({ properties: "nope", required: 5 }, { anything: 1 }), [])
  assert.deepEqual(messages({ properties: {} }, {}), [])
  assert.deepEqual(messages({ properties: {} }, { anything: 1 }), [], "a schema that describes nothing cannot call a key unknown")
  assert.deepEqual(messages(null as unknown as Record<string, unknown>, { a: 1 }), [])
})

test("only the top level is inspected: a bad nested value stays silent", () => {
  assert.deepEqual(messages(tool, { path: "a.txt", deep: { inner: 7 } }), [])
})

test("an integer schema rejects a fraction while a number schema accepts it", () => {
  const parameters: Record<string, unknown> = {
    type: "object",
    properties: { seq: { type: "integer" }, ratio: { type: "number" } },
    required: [],
  }
  assert.deepEqual(messages(parameters, { seq: 1.5, ratio: 1.5 }), ['"seq" should be an integer, got a number'])
})

test("executeTool turns argument violations into warnings and still runs the tool", async () => {
  let ran = false
  const spec: ToolSpec = {
    name: "lookup",
    description: "reads a file",
    parameters: tool as Record<string, unknown>,
    async execute(args): Promise<{ ok: boolean; output: string }> {
      ran = true
      return { ok: true, output: `read ${String(args.path)}` }
    },
  }
  const result = await executeTool(spec, { path: "a.txt", colour: "red" }, context(process.cwd()))
  assert.equal(ran, true, "phase one warns, it never refuses to run")
  assert.equal(result.ok, true)
  assert.equal(result.output, "read a.txt")
  assert.deepEqual(result.warnings, ['argument check: unknown key "colour" (allowed: path, limit, mode, deep)'])
})

test("executeTool keeps the tool's own warnings next to the argument check ones", async () => {
  const spec: ToolSpec = {
    name: "lookup",
    description: "reads a file",
    parameters: tool as Record<string, unknown>,
    async execute(): Promise<{ ok: boolean; output: string; warnings: string[] }> {
      return { ok: true, output: "body", warnings: ["lookup says hi"] }
    },
  }
  const result = await executeTool(spec, { limit: 1 }, context(process.cwd()))
  assert.deepEqual(result.warnings, ['argument check: missing required "path"', "lookup says hi"])
})

test("codemode reports an argument violation as itself, never as a truncated result", async () => {
  const read: ToolSpec = {
    name: "read",
    description: "reads a file",
    parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
    async execute(): Promise<{ ok: boolean; output: string }> {
      return { ok: true, output: "body" }
    },
  }
  const codemode = createCodemodeTool({ tools: [read] })
  const result = await executeTool(codemode, { code: 'await tools.read({ file: "a.txt" })' }, context(process.cwd()))
  assert.match(result.output, /2 argument problems in nested tool calls:/)
  assert.match(result.output, /argument check: unknown key "file" \(allowed: path\)/)
  assert.match(result.output, /argument check: missing required "path"/)
  assert.doesNotMatch(result.output, /truncated/)
})

test("an unknown argument key is refused by the tool schema before the tool runs", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "ctrl-arg-visible-"))
  try {
    const session = createSession({ sessionId: "main", home, cwd: "/w", model: "fake-model" })
    const requests: LlmCompleteRequest[] = []
    const replies: LlmResponse[] = [
      {
        text: "",
        toolCalls: [{ callId: "c1", name: "lookup", args: { path: "a.txt", colour: "red" } }],
        usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
        finishReason: "tool_calls",
      },
      { text: "done", toolCalls: [], usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 }, finishReason: "stop" },
    ]
    const llm = {
      model: "fake-model",
      async complete(request: LlmCompleteRequest): Promise<LlmResponse> {
        requests.push(request)
        return replies[Math.min(requests.length - 1, replies.length - 1)] as LlmResponse
      },
    }
    const spec: ToolSpec = {
      name: "lookup",
      description: "reads a file",
      parameters: tool as Record<string, unknown>,
      async execute(): Promise<{ ok: boolean; output: string }> {
        return { ok: true, output: "read a.txt" }
      },
    }
    await runDurableAgent({ sessionId: "main", input: "go", session, llm, tools: [spec], cwd: "/w", agentDir: home })
    assert.equal(requests.length, 2)
    const second = requests[1]?.messages.find((message) => message.role === "tool")
    const text = typeof second?.content === "string" ? second.content : ""
    assert.match(text, /colour: unknown field/)
    assert.doesNotMatch(text, /read a.txt/, "the tool never ran on the illegal argument object")
    const logged = session.events().find((event) => event.type === "tool_result")
    assert.equal(logged?.type, "tool_result")
    assert.equal(logged.type === "tool_result" ? logged.data.ok : true, false)
    assert.match(logged.type === "tool_result" ? logged.data.output : "", /Validation failed for tool "lookup"/)
  } finally {
    await rmTree(home)
  }
})

function fakeGate(): SelfEditGate {
  const stub = {
    start: async () => ({ ok: true, output: "started" }),
    apply: async () => {
      throw new Error("unused")
    },
    scheduleRestart: () => {},
  }
  return stub as unknown as SelfEditGate
}

function dummyFor(declared: unknown): unknown {
  const spec = declared as Record<string, unknown>
  const allowed = spec.enum
  if (Array.isArray(allowed) && allowed.length > 0) return allowed[0]
  if (spec.type === "string") return "x"
  if (spec.type === "number" || spec.type === "integer") return 1
  if (spec.type === "boolean") return true
  if (spec.type === "array") return []
  if (spec.type === "object") return {}
  return "x"
}

function validArgs(parameters: Record<string, unknown>): Record<string, unknown> {
  const properties = parameters.properties as Record<string, Record<string, unknown>>
  const required = Array.isArray(parameters.required) ? (parameters.required as string[]) : []
  const args: Record<string, unknown> = {}
  for (const key of required) args[key] = dummyFor(properties[key])
  return args
}

async function registry(): Promise<{ tools: ToolSpec[]; close: () => void }> {
  const home = await mkdtemp(path.join(tmpdir(), "ctrl-arg-check-"))
  const index = createMemoryIndex({ agentHome: home, eventsFile: path.join(home, "events.jsonl") })
  const runner = new JobRunner({ agentHome: home, model: "fake-model", thinking: "max" })
  const tools = createTools({
    agentHome: home,
    runner,
    memory: index,
    sessionId: "main",
    attachments: new ImageAttachments(),
    selfEdit: fakeGate(),
    devMode: true,
  })
  return {
    tools,
    close: () => {
      index.close()
      void rmTree(home)
    },
  }
}

test("every registered tool accepts a legal argument object without a warning", async () => {
  const { tools, close } = await registry()
  try {
    assert.equal(tools.length, CONTROL_PLANE_TOOL_NAMES.length, `the registry is the real one: ${tools.length} tools`)
    for (const spec of tools) {
      const args = validArgs(spec.parameters)
      assert.deepEqual(messages(spec.parameters, args), [], `${spec.name} warned on its own required fields`)
    }
  } finally {
    close()
  }
})

test("every registered tool declares required keys it actually describes", async () => {
  const { tools, close } = await registry()
  try {
    const known = new Set(["string", "number", "integer", "boolean", "array", "object", "null"])
    for (const spec of tools) {
      const properties = spec.parameters.properties as Record<string, Record<string, unknown>>
      assert.equal(typeof properties, "object", `${spec.name} has no properties object`)
      const required = Array.isArray(spec.parameters.required) ? (spec.parameters.required as string[]) : []
      for (const key of required) {
        assert.ok(Object.hasOwn(properties, key), `${spec.name} requires ${key} without describing it`)
      }
      for (const [key, declared] of Object.entries(properties)) {
        if (declared.type === undefined) continue
        assert.ok(known.has(declared.type as string), `${spec.name}.${key} declares an unknown type ${String(declared.type)}`)
      }
    }
  } finally {
    close()
  }
})
