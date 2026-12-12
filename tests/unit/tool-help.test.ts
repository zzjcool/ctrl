import assert from "node:assert/strict"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import type { ToolContext, ToolSpec } from "../../src/engine/types.ts"
import { JobRunner } from "../../src/jobs/runner.ts"
import { ImageAttachments } from "../../src/media/attachments.ts"
import { createMemoryIndex } from "../../src/memory/index.ts"
import type { SelfEditGate } from "../../src/selfedit/gate.ts"
import { CODEMODE_TOOL_NAMES } from "../../src/tools/codemode.ts"
import { TOOL_HELP_CATALOGUE_HEADER, TOOL_HELP_TOOL_NAME, createToolHelpTool } from "../../src/tools/help.ts"
import { CONTROL_PLANE_TOOL_NAMES, createTools } from "../../src/tools/index.ts"
import { TOOL_SUMMARY, TOOL_SUMMARY_MAX_CHARS } from "../../src/tools/summary.ts"
import { rmTree } from "../support/scratch.ts"

const dirs: string[] = []

after(async () => {
  for (const dir of dirs) await rmTree(dir)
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

function context(cwd: string): ToolContext {
  return { cwd, allowBash: false, timeoutMs: 60_000, maxOutputChars: 8_000 }
}

async function registry(devMode: boolean): Promise<{ tools: ToolSpec[]; close: () => void }> {
  const home = await mkdtemp(path.join(tmpdir(), "ctrl-tool-help-"))
  dirs.push(home)
  const index = createMemoryIndex({ agentHome: home, eventsFile: path.join(home, "events.jsonl") })
  const runner = new JobRunner({ agentHome: home, model: "fake-model", thinking: "max" })
  const tools = createTools({
    agentHome: home,
    runner,
    memory: index,
    sessionId: "main",
    attachments: new ImageAttachments(),
    selfEdit: fakeGate(),
    devMode,
  })
  return { tools, close: () => index.close() }
}

function helpOf(tools: ToolSpec[]): ToolSpec {
  const help = tools.find((tool) => tool.name === TOOL_HELP_TOOL_NAME)
  assert.ok(help !== undefined, "tool_help must be advertised")
  return help
}

test("every advertised tool carries the one-line summary the persona prints", async () => {
  const { tools, close } = await registry(true)
  try {
    assert.equal(tools.length, CONTROL_PLANE_TOOL_NAMES.length, "the registry is exactly the control plane")
    for (const tool of tools) {
      assert.ok(tool.summary !== undefined, `${tool.name} has no summary`)
      assert.equal(tool.summary, TOOL_SUMMARY[tool.name as keyof typeof TOOL_SUMMARY], `${tool.name}'s summary comes from the table`)
      assert.equal(tool.summary?.includes("\n"), false, `${tool.name}'s summary is one line`)
      assert.ok((tool.summary ?? "").length > 0)
      assert.ok(
        (tool.summary ?? "").length <= TOOL_SUMMARY_MAX_CHARS,
        `${tool.name}'s summary is ${(tool.summary ?? "").length} chars, over the ${TOOL_SUMMARY_MAX_CHARS} budget`,
      )
    }
  } finally {
    close()
  }
})

test("the summary table names exactly the tools this build can advertise", async () => {
  const { tools, close } = await registry(true)
  try {
    assert.deepEqual(tools.map((tool) => tool.name).sort(), Object.keys(TOOL_SUMMARY).sort())
  } finally {
    close()
  }
})

test("tool_help with no argument lists every advertised tool with its summary", async () => {
  const { tools, close } = await registry(false)
  try {
    const result = await helpOf(tools).execute({}, context(process.cwd()))
    assert.equal(result.ok, true)
    const lines = result.output.split("\n")
    assert.equal(lines[0], TOOL_HELP_CATALOGUE_HEADER)
    assert.equal(lines.length, tools.length + 1, "one line per tool")
    for (const tool of tools) {
      assert.ok(lines.includes(`- ${tool.name} — ${tool.summary}`), `${tool.name} is missing from the catalogue: ${result.output}`)
    }
  } finally {
    close()
  }
})

test("tool_help with names returns those tools' full description and parameter schema", async () => {
  const { tools, close } = await registry(false)
  try {
    const focusAmend = tools.find((tool) => tool.name === "focus_amend")
    const focus = tools.find((tool) => tool.name === "focus_set")
    assert.ok(focusAmend !== undefined && focus !== undefined)
    const result = await helpOf(tools).execute({ names: ["focus_amend", "focus_set"] }, context(process.cwd()))
    assert.equal(result.ok, true)
    for (const tool of [focusAmend, focus]) {
      assert.ok(result.output.includes(`## ${tool.name} — ${tool.summary}`), `${tool.name} gets a heading`)
      assert.ok(result.output.includes(tool.description), `${tool.name}'s description is quoted in full`)
      assert.ok(result.output.includes(JSON.stringify(tool.parameters)), `${tool.name}'s schema is quoted in full`)
    }
    assert.equal(result.output.includes("## recall"), false, "an unnamed tool costs nothing")
  } finally {
    close()
  }
})

test("tool_help names a tool that this turn does not advertise instead of throwing", async () => {
  const { tools, close } = await registry(false)
  try {
    const help = helpOf(tools)
    const result = await help.execute({ names: ["delegate", "ghost"] }, context(process.cwd()))
    assert.equal(result.ok, true)
    assert.match(result.output, /not advertised this turn: delegate, ghost/u)
    assert.ok(result.output.includes(TOOL_HELP_CATALOGUE_HEADER), "the catalogue is the fallback")
  } finally {
    close()
  }
})

test("tool_help reads the registry without changing it, and stays out of the codemode sandbox", async () => {
  const { tools, close } = await registry(false)
  try {
    const before = tools.map((tool) => tool.name)
    const help = helpOf(tools)
    assert.equal(help.parallel, true, "a read must not serialize the turn")
    await help.execute({}, context(process.cwd()))
    await help.execute({ names: ["read"] }, context(process.cwd()))
    assert.deepEqual(tools.map((tool) => tool.name), before, "the tool array is untouched")
    assert.equal(CODEMODE_TOOL_NAMES.includes(TOOL_HELP_TOOL_NAME), false, "the sandbox keeps its four read-only tools")
  } finally {
    close()
  }
})

test("tool_help describes itself, so the catalogue answers what the catalogue is", async () => {
  const standalone = createToolHelpTool({ tools: [] })
  const result = await standalone.execute({}, context(process.cwd()))
  assert.equal(result.ok, true)
  assert.equal(result.output, TOOL_HELP_CATALOGUE_HEADER, "an empty registry lists nothing")
})
