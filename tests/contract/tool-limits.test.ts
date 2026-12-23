import assert from "node:assert/strict"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import type { ToolContext, ToolSpec } from "../../src/engine/types.ts"
import type { FocusActorService } from "../../src/focus/service.ts"
import { JobRunner } from "../../src/jobs/runner.ts"
import { ImageAttachments } from "../../src/media/attachments.ts"
import { createMemoryIndex } from "../../src/memory/index.ts"
import { agentSystemPrompt } from "../../src/server/system-prompt.ts"
import { CONTROL_PLANE_TOOL_NAMES, createTools } from "../../src/tools/index.ts"
import { TOOL_SUMMARY, TOOL_SUMMARY_MAX_CHARS } from "../../src/tools/summary.ts"
import { rmTreeSync } from "../support/scratch.ts"

const CTX: ToolContext = { cwd: "/tmp", allowBash: false, timeoutMs: 10_000, maxOutputChars: 8_000 }

function toolOf(tools: ToolSpec[], name: string): ToolSpec {
  const found = tools.find((tool) => tool.name === name)
  assert.ok(found !== undefined, `missing control plane tool ${name}`)
  return found
}

test("the control plane exposes strict limits in schemas and system prompt, and refuses oversized ask_user", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "ctrl-contract-limits-"))
  const index = createMemoryIndex({ agentHome: home, eventsFile: path.join(home, "events.jsonl") })
  const runner = new JobRunner({ agentHome: home, model: "fake-model", thinking: "max" })
  try {
    const tools = createTools({
      agentHome: home,
      runner,
      memory: index,
      sessionId: "main",
      attachments: new ImageAttachments(),
      focusActors: {} as FocusActorService,
    })
    assert.deepEqual(tools.map((tool) => tool.name).sort(), [...CONTROL_PLANE_TOOL_NAMES].sort())
    for (const [name, summary] of Object.entries(TOOL_SUMMARY)) {
      assert.ok(summary.length <= TOOL_SUMMARY_MAX_CHARS, `${name} summary ${summary.length} > ${TOOL_SUMMARY_MAX_CHARS}`)
    }
    const ask = toolOf(tools, "ask_user")
    assert.match(ask.description, /2000 Unicode characters/u)
    assert.match(ask.description, /6 items each at most 400 characters/u)
    assert.match(ask.description, /never truncated/u)
    const askProps = ask.parameters.properties as Record<string, Record<string, unknown>>
    assert.equal(askProps.options?.maxItems, 6)
    assert.match(String(askProps.key?.description), /60/u)
    const refusedQuestion = await ask.execute({ question: "问".repeat(2001) }, CTX)
    assert.equal(refusedQuestion.ok, false)
    assert.match(refusedQuestion.output, /当前 2001 字，超过上限 2000 字/u)
    assert.match(refusedQuestion.output, /has 2001 characters, max 2000/u)
    const refusedOptions = await ask.execute(
      { question: "选哪个", options: Array.from({ length: 7 }, (_, index) => `选项 ${index}`) },
      CTX,
    )
    assert.equal(refusedOptions.ok, false)
    assert.match(refusedOptions.output, /options 收到 7 项，超过上限 6 项/u)

    const open = toolOf(tools, "focus_open")
    const openProps = open.parameters.properties as Record<string, Record<string, unknown>>
    const checkItems = (openProps.checks?.items as { properties?: Record<string, Record<string, unknown>>; required?: string[] }) ?? {}
    assert.match(open.description, /title must be 1–120 Unicode characters/u)
    assert.match(open.description, /stages is required on every focus_open: 2–6 unique short names, each 1–24 Unicode characters/u)
    const itemsSchema = openProps.items as { items?: { properties?: Record<string, Record<string, unknown>> } }
    assert.match(String(itemsSchema.items?.properties?.stages?.description), /1–24 Unicode characters/u)
    assert.match(open.description, /checks is optional/u)
    assert.match(open.description, /timeoutMs is an integer 1000–600000 ms/u)
    assert.equal(checkItems.required?.includes("kind"), true)
    assert.equal(checkItems.properties?.timeoutMs?.minimum, 1000)
    assert.equal(checkItems.properties?.timeoutMs?.maximum, 600000)
    assert.match(String(checkItems.properties?.run?.description), /at most 400 Unicode/u)
    const longTitle = await open.execute(
      { title: "题".repeat(121), goal: "g", stages: ["调研", "实现"] },
      CTX,
    )
    assert.equal(longTitle.ok, false)
    assert.match(longTitle.output, /title 当前 121 字，超过上限 120 字/u)
    assert.match(longTitle.output, /has 121 characters, max 120/u)
    const longStage = await open.execute(
      { title: "long stage", goal: "g", stages: ["查tdmq-cloud 1.8", "查tdmq-cloud 1.8 限流配置验证报告!"] },
      CTX,
    )
    assert.equal(longStage.ok, false)
    assert.match(longStage.output, /25 Unicode characters/u)
    assert.match(longStage.output, /上限 24 字/u)
    assert.match(longStage.output, /查接口现状/u)
    const thirteen = await open.execute(
      {
        title: "checks",
        goal: "g",
        stages: ["调研", "实现"],
        checks: Array.from({ length: 13 }, () => ({ kind: "command", run: "npm test" })),
      },
      CTX,
    )
    assert.equal(thirteen.ok, false)
    assert.match(thirteen.output, /checks 收到 13 项，超过上限 12 条/u)
  } finally {
    index.close()
    rmTreeSync(home)
  }
})

test("the control plane schemas, summaries and system prompt carry consistent hard limits", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "ctrl-contract-limits-"))
  const index = createMemoryIndex({ agentHome: home, eventsFile: path.join(home, "events.jsonl") })
  const runner = new JobRunner({ agentHome: home, model: "fake-model", thinking: "max" })
  try {
    const tools = createTools({
      agentHome: home,
      runner,
      memory: index,
      sessionId: "main",
      attachments: new ImageAttachments(),
      focusActors: {} as FocusActorService,
    })
    const remember = toolOf(tools, "remember")
    const rememberProps = remember.parameters.properties as Record<string, Record<string, unknown>>
    assert.match(remember.description, /2000 Unicode characters/u)
    assert.equal(rememberProps.tags?.maxItems, 12)
    const preview = toolOf(tools, "preview")
    assert.match(preview.description, /1048576 bytes \(1 MB\)/u)
    const recall = toolOf(tools, "recall")
    assert.match(recall.description, /limit 1–100/u)
    assert.match(recall.description, /never clamped/u)

    const install = toolOf(tools, "install_capability")
    const installProps = install.parameters.properties as Record<string, Record<string, unknown>>
    assert.match(install.description, /mcp name ≤80/u)
    assert.match(install.description, /skill name ≤64/u)
    assert.match(install.description, /description ≤2000/u)
    assert.match(install.description, /role bindings ≤64/u)
    assert.match(install.description, /https except localhost/u)
    assert.match(String(installProps.path?.description), /Symlinks and sensitive dirs/u)
    assert.equal(install.parameters.additionalProperties, false)
    assert.deepEqual(install.parameters.required, ["kind"])

    const prompt = agentSystemPrompt({ name: "main", cwd: "/root/code/ctrl" })
    assert.match(prompt, /install_capability/u)
    assert.match(prompt, /needsAuth/u)
    assert.match(prompt, /Argument limits are strict and rejected with a fix hint, never silently truncated/u)
    assert.match(prompt, /focus_open\/focus_update title ≤120 Unicode chars/u)
    assert.match(prompt, /stages 2–6 names each ≤24 Unicode chars/u)
    assert.match(prompt, /checks ≤12 items, each text field ≤400 chars, timeoutMs 1000–600000/u)
    assert.match(TOOL_SUMMARY.focus_open, /stages 2–6 short names ≤24 chars/u)
    assert.match(prompt, /ask_user question ≤2000 chars and ≤6 options each ≤400 chars/u)
    assert.match(prompt, /HTML report policy/u)
    assert.match(prompt, /default to plain-text deliverables/u)
    assert.match(prompt, /Small tasks \(creating, querying, configuring, simple data operations, small edits\) must not write HTML reports/u)
    assert.match(prompt, /deliverable\/evidence as plain text/u)
    assert.match(prompt, /long-form analysis\/research\/retrospective/u)
  } finally {
    index.close()
    rmTreeSync(home)
  }
})
