import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { executeTool, isDeclaredToModel, toLlmTools, toolExposure } from "../../src/engine/tools.ts"
import { SETTING_SPECS } from "../../src/settings/registry.ts"
import type { ToolContext, ToolSpec } from "../../src/engine/types.ts"
import { JobRunner } from "../../src/jobs/runner.ts"
import { ImageAttachments } from "../../src/media/attachments.ts"
import { createMemoryIndex } from "../../src/memory/index.ts"
import {
  applyCodemodeMode,
  CODEMODE_CPU_CAP_MS,
  CODEMODE_MAX_CONCURRENT_CALLS,
  CODEMODE_SCRIPT_TIMEOUT_MS,
  CODEMODE_TOOL_NAMES,
  codemodeWasm,
  createCodemodeTool,
  scriptCallableTools,
} from "../../src/tools/codemode.ts"
import { createTools } from "../../src/tools/index.ts"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

const SENSITIVE_TOOLS = [
  "self_edit",
  "apply_proposal",
  "reverify_proposal",
  "delegate",
  "job_status",
  "job_start",
  "job_stop",
  "job_continue",
  "job_diff",
  "job_cleanup",
  "write_file",
  "bash",
  "remember",
  "focus_set",
]

function stubTool(name: string, output: string, seen: string[]): ToolSpec {
  return {
    name,
    description: `${name} reads a fixture`,
    parameters: { type: "object", properties: {}, additionalProperties: false },
    async execute() {
      seen.push(name)
      return { ok: true, output }
    },
  }
}

function toolContext(): ToolContext {
  return { cwd: repoRoot, allowBash: false, timeoutMs: 10_000, maxOutputChars: 8_000 }
}

test("one snippet calls two read-only tools and only its own text comes back", async () => {
  const seen: string[] = []
  const tools = [stubTool("read", "FILE-ONE-BODY", seen), stubTool("grep", "HIT-1\nHIT-2\nHIT-3", seen)]
  const codemode = createCodemodeTool({ tools })
  const result = await codemode.execute(
    {
      code:
        'const a = await tools.read({ path: "one.txt" })\n' +
        'const b = await tools.grep({ pattern: "x" })\n' +
        'text(a + " chars " + b.split("\\n").length + " hits")',
    },
    toolContext(),
  )
  assert.deepEqual(seen, ["read", "grep"], "both tools ran inside the one snippet")
  assert.equal(result.ok, true, result.output)
  assert.equal(result.output, "FILE-ONE-BODY chars 3 hits")
  assert.equal(result.output.includes("HIT-1"), false, "the intermediate tool output must not leak into the answer")
})

test("a snippet that names an unknown tool is refused before the sandbox starts", async () => {
  const seen: string[] = []
  const codemode = createCodemodeTool({ tools: [stubTool("read", "BODY", seen)] })
  const result = await codemode.execute({ code: 'await tools.nothere({ path: "x" })' }, toolContext())
  assert.equal(result.ok, false)
  assert.match(result.output, /nothere is not available to codemode/)
  assert.match(result.output, /so the snippet was not started/)
  assert.match(result.output, /read-only tools: read/)
  assert.deepEqual(seen, [], "the snippet was refused before the sandbox started")
})

test("a typo of a real tool name is refused before the sandbox starts", async () => {
  const seen: string[] = []
  const codemode = createCodemodeTool({ tools: [stubTool("read", "BODY", seen)] })
  const result = await codemode.execute({ code: 'await tools.rea({ path: "x" })' }, toolContext())
  assert.equal(result.ok, false)
  assert.match(result.output, /rea is not available to codemode/)
  assert.match(result.output, /so the snippet was not started/)
  assert.match(result.output, /read-only tools: read/)
  assert.deepEqual(seen, [], "the sandbox never ran, so no tool was called")
})

test("a snippet that names a tool codemode may not run is refused before the sandbox starts", async () => {
  const seen: string[] = []
  const codemode = createCodemodeTool({ tools: [stubTool("read", "BODY", seen), stubTool("bash", "BASH", seen)] })
  const result = await codemode.execute({ code: 'await tools.bash({ command: "ls" })' }, toolContext())
  assert.equal(result.ok, false)
  assert.match(result.output, /bash is not available to codemode/)
  assert.match(result.output, /read-only tools/)
  assert.match(result.output, /read/)
  assert.deepEqual(seen, [], "neither tool ran: the snippet was refused before the sandbox started")
})

test("a tool name inside a string, a comment or a regex is not read as a call", async () => {
  const seen: string[] = []
  const codemode = createCodemodeTool({ tools: [stubTool("read", "BODY", seen), stubTool("bash", "BASH", seen)] })
  const code = [
    'const a = "tools.bash({ command: \\"ls\\" })"',
    "const b = `tools.bash`",
    "// tools.bash({ command: 'ls' })",
    "/* tools.bash */",
    "const c = /tools.bash/u",
    "text(a + b + c.source)",
  ].join("\n")
  const result = await codemode.execute({ code }, toolContext())
  assert.equal(result.ok, true, result.output)
  assert.equal(result.output.includes("tools.bash"), true, "the literal text reached the answer untouched")
  assert.deepEqual(seen, [], "a name in a literal is not a call")
})

test("a snippet that throws keeps the output it produced before the throw", async () => {
  const codemode = createCodemodeTool({ tools: [] })
  const result = await codemode.execute({ code: 'text("partial line")\nthrow new Error("boom")' }, toolContext())
  assert.equal(result.ok, false)
  assert.match(result.output, /boom/)
  assert.match(result.output, /partial line/)
})

test("a snippet stuck in a loop is cut off by its deadline instead of hanging the turn", async () => {
  const codemode = createCodemodeTool({ tools: [], timeoutMs: 500 })
  const started = Date.now()
  const result = await codemode.execute({ code: "while (true) {}" }, toolContext())
  const elapsed = Date.now() - started
  assert.equal(result.ok, false)
  assert.match(result.output, /timed out/)
  assert.ok(elapsed < 6_000, `the loop must end near its 500ms budget, took ${elapsed}ms`)
})

test("the cpu interrupt budget is capped well below the wall clock deadline", () => {
  assert.ok(CODEMODE_CPU_CAP_MS < CODEMODE_SCRIPT_TIMEOUT_MS, "the inline vm blocks the server thread while it computes")
  assert.ok(CODEMODE_CPU_CAP_MS <= 10_000)
})

test("a snippet waiting on a tool is cut off by the wall clock deadline", async () => {
  const hanging: ToolSpec = {
    name: "read",
    description: "never answers",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    execute: () => new Promise(() => {}),
  }
  const codemode = createCodemodeTool({ tools: [hanging], timeoutMs: 400 })
  const started = Date.now()
  const result = await codemode.execute({ code: 'await tools.read({ path: "x" })' }, toolContext())
  const elapsed = Date.now() - started
  assert.equal(result.ok, false)
  assert.match(result.output, /timed out/)
  assert.ok(elapsed < 6_000, `a waiting snippet must not outlive its deadline, took ${elapsed}ms`)
})

test("the whitelist keeps the tools that can write, dispatch or apply out of every snippet", async () => {
  const seen: string[] = []
  const tools = [...SENSITIVE_TOOLS.map((name) => stubTool(name, "SENSITIVE-OUTPUT", seen)), stubTool("read", "BODY", seen)]
  assert.deepEqual(scriptCallableTools(tools).map((tool) => tool.name), ["read"])

  const codemode = createCodemodeTool({ tools })
  for (const name of SENSITIVE_TOOLS) {
    assert.equal(codemode.description.includes(`tools.${name}(`), false, `${name} must not be advertised`)
  }

  const listed = await codemode.execute({ code: 'text(ALL_TOOLS.map((tool) => tool.name).join(","))' }, toolContext())
  assert.equal(listed.ok, true, listed.output)
  assert.equal(listed.output, "read")

  for (const name of SENSITIVE_TOOLS) {
    const attempt = await codemode.execute({ code: `await tools.${name}({})` }, toolContext())
    assert.equal(attempt.ok, false, `${name} must not be callable from a snippet`)
    assert.match(attempt.output, new RegExp(`${name} is not available to codemode`))
    assert.match(attempt.output, /read-only tools: read/, "the refusal must say what a snippet may call")
  }
  assert.deepEqual(seen, [], "no forbidden tool ever ran")
  assert.ok(CODEMODE_TOOL_NAMES.includes("read"), "the whitelist must name the read tool of the next job")
  assert.ok(CODEMODE_TOOL_NAMES.includes("ls"), "the whitelist must be name based, not a captured object list")
})

test("the main turn advertises codemode and never hands it a tool it must not run", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "ctrl-codemode-"))
  const index = createMemoryIndex({ agentHome: home, eventsFile: path.join(home, "events.jsonl") })
  try {
    const runner = new JobRunner({ agentHome: home, model: "fake-model", thinking: "max" })
    const tools = createTools({
      agentHome: home,
      runner,
      memory: index,
      sessionId: "main",
      attachments: new ImageAttachments(),
    })
    const codemode = tools.find((tool) => tool.name === "codemode")
    assert.ok(codemode !== undefined, "the main turn must advertise codemode")
    assert.ok(toLlmTools(tools).some((tool) => tool.name === "codemode"), "codemode must not be hidden from the model")
    assert.deepEqual(Object.keys(codemode.parameters.properties as Record<string, unknown>), ["code"])
    assert.deepEqual(codemode.parameters.required, ["code"])
    assert.ok((codemode.timeoutMs ?? 0) > CODEMODE_SCRIPT_TIMEOUT_MS, "the shared ten second tool timeout would truncate the snippet")

    const callable = scriptCallableTools(tools).map((tool) => tool.name)
    assert.deepEqual(callable, ["read", "grep", "find", "ls"], "the four pi read-only tools are the whole surface a snippet gets")
    for (const name of SENSITIVE_TOOLS) {
      assert.equal(callable.includes(name), false, `${name} must never reach a snippet`)
    }
    for (const name of callable) {
      assert.ok(CODEMODE_TOOL_NAMES.includes(name), `${name} is not on the read-only whitelist`)
    }

    const plain = await codemode.execute({ code: 'text("no tools needed")' }, toolContext())
    assert.equal(plain.ok, true, plain.output)
    assert.equal(plain.output, "no tools needed")
  } finally {
    index.close()
  }
})

test("the quickjs wasm is loaded once per process, not once per snippet", () => {
  assert.equal(codemodeWasm(), codemodeWasm(), "the loader promise must be cached at module level")
  const source = readFileSync(path.join(repoRoot, "src/tools/codemode.ts"), "utf8")
  assert.equal((source.match(/loadQuickJSWasm\(/g) ?? []).length, 1)
  assert.match(source, /let wasmCache/)
})

test("an empty code string is refused instead of starting a sandbox", async () => {
  const codemode = createCodemodeTool({ tools: [] })
  const result = await codemode.execute({ code: "   " }, toolContext())
  assert.equal(result.ok, false)
  assert.match(result.output, /requires a code string/)
})

function truncatingTool(name: string, output: string, warnings: string[]): ToolSpec {
  return {
    name,
    description: `${name} reads a fixture`,
    parameters: { type: "object", properties: {}, additionalProperties: false },
    async execute() {
      return { ok: true, output, warnings }
    },
  }
}

test("a snippet that buries a truncated read still tells the model the data was partial", async () => {
  const codemode = createCodemodeTool({
    tools: [truncatingTool("read", "line\n".repeat(3), ["read src/web/public/styles.css showed 2000 of 5135 lines, so it is partial (continue with offset=2001)"])],
  })
  const result = await codemode.execute(
    { code: 'const css = await tools.read({ path: "src/web/public/styles.css" })\ntext("总行数: " + css.split("\\n").length)' },
    toolContext(),
  )
  assert.equal(result.ok, true, result.output)
  assert.match(result.output, /^总行数: 4/)
  assert.match(result.output, /\[codemode\] 1 tool result was truncated/, "the trailer cannot be dropped by the snippet")
  assert.match(result.output, /2000 of 5135 lines/)
})

test("a tool output cut by the shared limit is reported the same way", async () => {
  const codemode = createCodemodeTool({ tools: [stubTool("grep", "x".repeat(20_000), [])] })
  const result = await codemode.execute(
    { code: 'const hits = await tools.grep({ pattern: "x" })\ntext("hits chars " + hits.length)' },
    toolContext(),
  )
  assert.equal(result.ok, true, result.output)
  assert.match(result.output, /^hits chars 80\d\d/, "the shared limit still applies")
  assert.match(result.output, /grep output was cut to 8000 chars \(it was 20000\)/)
})

test("a clean snippet gains no trailer", async () => {
  const codemode = createCodemodeTool({ tools: [stubTool("read", "SMALL", [])] })
  const result = await codemode.execute({ code: 'text(await tools.read({ path: "x" }))' }, toolContext())
  assert.equal(result.output, "SMALL")
  assert.equal(result.output.includes("[codemode]"), false)
})

test("the truncation trailer survives the shared output limit", async () => {
  const codemode = createCodemodeTool({
    tools: [truncatingTool("read", "body", ["read big.txt showed 2000 of 9000 lines, so it is partial (continue with offset=2001)"])],
  })
  const result = await executeTool(
    codemode,
    { code: 'await tools.read({ path: "big.txt" })\n' + 'text("x".repeat(20000))' },
    toolContext(),
  )
  assert.equal(result.ok, true)
  assert.ok(result.output.length <= 8_400, `the shared limit still bounds it: ${result.output.length}`)
  assert.match(result.output, /\[codemode\] 1 tool result was truncated/, "the warning is at the end, where head-tail keeps it")
  assert.match(result.output, /2000 of 9000 lines/)
})

test("independent lookups inside one snippet overlap instead of queueing", async () => {
  let started = 0
  let open = (): void => {}
  const bothStarted = new Promise<void>((resolve) => {
    open = resolve
  })
  const gate = (name: string): ToolSpec => ({
    name,
    description: `${name} waits until its sibling has started`,
    parameters: { type: "object", properties: {}, additionalProperties: false },
    async execute() {
      started += 1
      if (started === 2) open()
      await Promise.race([bothStarted, new Promise((resolve) => setTimeout(resolve, 2_000))])
      return { ok: true, output: `${name}-done` }
    },
  })
  const codemode = createCodemodeTool({ tools: [gate("read"), gate("grep")] })
  const startedAt = Date.now()
  const result = await codemode.execute(
    {
      code:
        "const both = await Promise.allSettled([tools.read({}), tools.grep({})])\n" +
        'text(both.map((entry) => entry.value).join(","))',
    },
    toolContext(),
  )
  const elapsed = Date.now() - startedAt
  assert.equal(result.ok, true, result.output)
  assert.equal(result.output, "read-done,grep-done")
  assert.equal(started, 2, "both lookups must have started")
  assert.ok(elapsed < 1_500, `the two lookups must overlap, took ${elapsed}ms`)
})

test("no more than the concurrency cap of lookups run at once", async () => {
  let active = 0
  let peak = 0
  const slow = (name: string): ToolSpec => ({
    name,
    description: `${name} sleeps a little`,
    parameters: { type: "object", properties: {}, additionalProperties: false },
    async execute() {
      active += 1
      peak = Math.max(peak, active)
      await new Promise((resolve) => setTimeout(resolve, 40))
      active -= 1
      return { ok: true, output: name }
    },
  })
  const names = ["read", "grep", "find", "ls"]
  const codemode = createCodemodeTool({ tools: names.map(slow) })
  const calls = names.map((name) => `tools.${name}({})`).join(", ")
  const result = await codemode.execute(
    { code: `const all = await Promise.allSettled([${calls}])\ntext(all.length)` },
    toolContext(),
  )
  assert.equal(result.ok, true, result.output)
  assert.equal(result.output, "4")
  assert.ok(peak >= 2, `the lookups must overlap, peak was ${peak}`)
  assert.ok(peak <= CODEMODE_MAX_CONCURRENT_CALLS, `peak concurrency ${peak} must stay under the cap`)
})

test("exposure decides what a snippet may call and what the model is told", () => {
  const seen: string[] = []
  const tools: ToolSpec[] = [
    { ...stubTool("read", "BODY", seen), scriptCallable: false },
    { ...stubTool("write_file", "WROTE", seen), scriptCallable: true },
    { ...stubTool("grep", "HIT", seen), exposure: "codemode" },
    { ...stubTool("find", "PATH", seen), exposure: "deferred" },
    { ...stubTool("ls", "ENTRY", seen), hidden: true },
  ]
  assert.deepEqual(scriptCallableTools(tools).map((tool) => tool.name), ["write_file", "grep", "find"])
  assert.deepEqual(tools.filter(isDeclaredToModel).map((tool) => tool.name), ["read", "write_file"])
  assert.deepEqual(tools.map(toolExposure), ["direct", "direct", "codemode", "deferred", "direct"])

  const codemode = createCodemodeTool({ tools })
  assert.equal(codemode.description.includes("tools.write_file("), true)
  assert.equal(codemode.description.includes("tools.grep("), true)
  assert.equal(codemode.description.includes("tools.find("), false, "a deferred tool stays out of the description")
  assert.equal(codemode.description.includes("ALL_TOOLS"), true)
  assert.equal(codemode.description.includes("tools.read("), false, "an opted-out tool is not advertised")
  assert.equal(codemode.description.includes("Promise.allSettled"), true, "the description says to parallelise the lookups")
  assert.equal(codemode.description.includes("instead of many separate calls"), true, "and says it replaces the serial calls")
  assert.match(
    codemode.description,
    /Use codemode to batch independent tool calls \(Promise\.allSettled\), chain them, or filter large output, instead of many separate calls\./u,
  )
})

test("a deferred tool is callable and shows up in ALL_TOOLS without being advertised", async () => {
  const seen: string[] = []
  const tools: ToolSpec[] = [stubTool("read", "BODY", seen), { ...stubTool("find", "PATH", seen), exposure: "deferred" }]
  const codemode = createCodemodeTool({ tools })
  const listed = await codemode.execute({ code: 'text(ALL_TOOLS.map((tool) => tool.name).join(","))' }, toolContext())
  assert.equal(listed.ok, true, listed.output)
  assert.equal(listed.output, "read,find")
  const called = await codemode.execute({ code: 'text(await tools.find({ pattern: "x" }))' }, toolContext())
  assert.equal(called.ok, true, called.output)
  assert.equal(called.output, "PATH")
  assert.deepEqual(seen, ["find"])
})

function failingTool(name: string, message: string, seen: string[]): ToolSpec {
  return {
    name,
    description: `${name} fails on purpose`,
    parameters: { type: "object", properties: {}, additionalProperties: false },
    async execute() {
      seen.push(name)
      return { ok: false, output: message }
    },
  }
}

test("a failed lookup is reported even when the snippet prints a clean answer", async () => {
  const seen: string[] = []
  const tools = [stubTool("read", "BODY", seen), failingTool("grep", "no such file: src/missing.ts", seen)]
  const codemode = createCodemodeTool({ tools })
  const result = await codemode.execute(
    {
      code:
        'const hits = await tools.grep({ pattern: "x" }).catch((error) => String(error.message))\n' +
        'text("answer: " + hits.slice(0, 5))',
    },
    toolContext(),
  )
  assert.equal(result.ok, true, result.output)
  assert.match(result.output, /^answer: /)
  assert.match(result.output, /\[codemode\] 1 of 1 nested tool call failed/)
  assert.match(result.output, /- grep: no such file: src\/missing\.ts/)
  assert.deepEqual(result.nested, [{ name: "grep", ok: false, message: "no such file: src/missing.ts" }])
})

test("a mixed snippet reports only the failed lookups and records every call", async () => {
  const seen: string[] = []
  const tools = [stubTool("read", "BODY", seen), failingTool("grep", "boom", seen)]
  const codemode = createCodemodeTool({ tools })
  const result = await codemode.execute(
    { code: 'const a = await tools.read({ path: "x" })\nawait tools.grep({ pattern: "y" }).catch(() => "")\ntext(a)' },
    toolContext(),
  )
  assert.equal(result.ok, true, result.output)
  assert.match(result.output, /^BODY/)
  assert.match(result.output, /\[codemode\] 1 of 2 nested tool calls failed/)
  assert.match(result.output, /- grep: boom/)
  assert.deepEqual(result.nested, [
    { name: "read", ok: true },
    { name: "grep", ok: false, message: "boom" },
  ])
})

test("a clean snippet keeps its answer bare and still records what it called", async () => {
  const seen: string[] = []
  const codemode = createCodemodeTool({ tools: [stubTool("read", "SMALL", seen), stubTool("grep", "HIT", seen)] })
  const result = await codemode.execute(
    { code: 'const a = await tools.read({ path: "x" })\nconst b = await tools.grep({ pattern: "y" })\ntext(a + b)' },
    toolContext(),
  )
  assert.equal(result.output, "SMALLHIT")
  assert.equal(result.output.includes("[codemode]"), false, "a clean snippet gains no trailer")
  assert.deepEqual(result.nested, [
    { name: "read", ok: true },
    { name: "grep", ok: true },
  ])
})

test("mode on keeps the read-only tools declared and says how to script them", () => {
  const seen: string[] = []
  const tools = [stubTool("read", "BODY", seen), stubTool("write_file", "WROTE", seen)]
  const on = applyCodemodeMode(tools, "on")
  assert.deepEqual(on.filter(isDeclaredToModel).map((tool) => tool.name), ["read", "write_file"])
  assert.equal(on[0]?.description.includes("Codemode: tools.read(args)"), true)
  assert.equal(on[1]?.description.includes("Codemode:"), false, "a tool the snippet cannot call gets no note")
})

test("mode only hides the script-callable tools from the model but keeps them callable", async () => {
  const seen: string[] = []
  const tools = [stubTool("read", "BODY", seen), stubTool("write_file", "WROTE", seen)]
  const only = applyCodemodeMode(tools, "only")
  assert.deepEqual(only.filter(isDeclaredToModel).map((tool) => tool.name), ["write_file"])
  const codemode = createCodemodeTool({ tools: only })
  assert.equal(codemode.description.includes("tools.read("), true)
  const result = await codemode.execute({ code: 'text(await tools.read({ path: "x" }))' }, toolContext())
  assert.equal(result.ok, true, result.output)
  assert.equal(result.output, "BODY")
  assert.deepEqual(seen, ["read"])
})

test("the main turn can be assembled so the read-only tools are reachable only through codemode", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "ctrl-codemode-only-"))
  const index = createMemoryIndex({ agentHome: home, eventsFile: path.join(home, "events.jsonl") })
  try {
    const runner = new JobRunner({ agentHome: home, model: "fake-model", thinking: "max" })
    const tools = createTools({
      agentHome: home,
      runner,
      memory: index,
      sessionId: "main",
      attachments: new ImageAttachments(),
      codemodeMode: "only",
    })
    const declared = toLlmTools(tools).map((tool) => tool.name)
    for (const name of ["read", "grep", "find", "ls"]) {
      assert.equal(declared.includes(name), false, `${name} must not be declared in only mode`)
    }
    assert.equal(declared.includes("codemode"), true)
    assert.equal(declared.includes("remember"), true, "a tool the snippet cannot call stays declared")
    assert.equal(declared.includes("recall"), true, "so does another one")
    const codemode = tools.find((tool) => tool.name === "codemode")
    assert.ok(codemode !== undefined, "codemode must still be there")
    const result = await codemode.execute({ code: 'text((await tools.read({ path: "package.json" })).slice(0, 1))' }, toolContext())
    assert.equal(result.ok, true, result.output)
    assert.equal(result.output, "{")
  } finally {
    index.close()
  }
})

test("the codemode mode setting offers the two modes and defaults to on", () => {
  const spec = SETTING_SPECS.find((entry) => entry.key === "codemodeMode")
  assert.ok(spec !== undefined, "the mode must be configurable")
  assert.equal(spec.kind, "enum")
  assert.deepEqual(spec.options, ["on", "only"])
  assert.equal(spec.fallback(), "on")
})

test("store and load carry small json between the snippets of one agent", async () => {
  const seen: string[] = []
  const store = new Map<string, unknown>()
  const codemode = createCodemodeTool({ tools: [stubTool("read", "BODY", seen)], store })
  const first = await codemode.execute({ code: 'store("paths", ["a.ts", "b.ts"])\ntext("stored")' }, toolContext())
  assert.equal(first.ok, true, first.output)
  assert.deepEqual(store.get("paths"), ["a.ts", "b.ts"])
  const second = await codemode.execute({ code: 'text(load("paths").join("+"))' }, toolContext())
  assert.equal(second.ok, true, second.output)
  assert.equal(second.output, "a.ts+b.ts")
  const cleared = await codemode.execute({ code: 'store("paths", undefined)\ntext("cleared")' }, toolContext())
  assert.equal(cleared.ok, true, cleared.output)
  assert.equal(store.has("paths"), false)
})

test("a snippet that fails leaves the store as it was", async () => {
  const store = new Map<string, unknown>([["kept", 1]])
  const codemode = createCodemodeTool({ tools: [], store })
  const result = await codemode.execute({ code: 'store("added", 2)\nthrow new Error("boom")' }, toolContext())
  assert.equal(result.ok, false)
  assert.equal(store.has("added"), false, "only a successful snippet may write")
  assert.equal(store.get("kept"), 1)
})

test("searchTools ranks the callable tools and describeTool returns one schema", async () => {
  const seen: string[] = []
  const tools = [stubTool("read", "BODY", seen), stubTool("grep", "HIT", seen)]
  tools[1] = { ...tools[1], description: "search file contents for a pattern" }
  const codemode = createCodemodeTool({ tools })
  const ranked = await codemode.execute(
    {
      code:
        'const hits = await searchTools("search pattern", { limit: 1 })\n' +
        'text(hits.map((tool) => tool.name).join(","))',
    },
    toolContext(),
  )
  assert.equal(ranked.ok, true, ranked.output)
  assert.equal(ranked.output, "grep")
  const described = await codemode.execute({ code: 'const tool = await describeTool("read")\ntext(tool.name + "|" + typeof tool.parameters)' }, toolContext())
  assert.equal(described.ok, true, described.output)
  assert.equal(described.output, "read|object")
  const missing = await codemode.execute({ code: 'text(String(await describeTool("nothere")))' }, toolContext())
  assert.equal(missing.ok, true, missing.output)
  assert.equal(missing.output, "null")
})

test("the options line bounds the answer, and must be the first line and valid json", async () => {
  const codemode = createCodemodeTool({ tools: [] })
  const shaped = await codemode.execute(
    { code: '// @options: {"max_output_tokens": 250}\ntext("x".repeat(4000))' },
    toolContext(),
  )
  assert.equal(shaped.ok, true, shaped.output)
  assert.ok(shaped.output.length < 1_400, `the answer must be bounded, got ${shaped.output.length}`)
  assert.match(shaped.output, /chars omitted/)
  const late = await codemode.execute({ code: 'text("hi")\n// @options: {"max_output_tokens": 10}' }, toolContext())
  assert.equal(late.ok, false)
  assert.match(late.output, /must be the first line/)
  const broken = await codemode.execute({ code: "// @options: {oops}" }, toolContext())
  assert.equal(broken.ok, false)
  assert.match(broken.output, /must hold one JSON object/)
  const quoted = await codemode.execute(
    { code: 'const tail = " is just text"\ntext("// @options: {}" + tail)' },
    toolContext(),
  )
  assert.equal(quoted.ok, true, quoted.output)
  assert.equal(quoted.output, "// @options: {} is just text")
})

test("the options line can shorten the deadline but never extend it", async () => {
  const codemode = createCodemodeTool({ tools: [], timeoutMs: 5_000 })
  const started = Date.now()
  const result = await codemode.execute({ code: '// @options: {"timeout_ms": 400}\nwhile (true) {}' }, toolContext())
  const elapsed = Date.now() - started
  assert.equal(result.ok, false)
  assert.match(result.output, /timed out/)
  assert.ok(elapsed < 3_000, `the shortened deadline must hold, took ${elapsed}ms`)
})

test("a snippet that prints past the output item cap fails instead of flooding the turn", async () => {
  const codemode = createCodemodeTool({ tools: [] })
  const result = await codemode.execute({ code: 'for (let index = 0; index < 10_001; index += 1) text("x")' }, toolContext())
  assert.equal(result.ok, false)
  assert.match(result.output, /output items/)
})
