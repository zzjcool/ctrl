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
import { FOCUS_STAGE_MAX_NAME_HARD, FOCUS_STAGE_MAX_NAME_LENGTH, FOCUS_STAGE_MAX_STAGES, FOCUS_STAGE_MAX_STAGES_HARD, FOCUS_STAGE_MIN_STAGES } from "../../src/focus/stage.ts"
import { FOCUS_OPEN_BATCH_LIMIT } from "../../src/focus/main-tools.ts"
import { MAX_FOCUS_CHECKS, MAX_FOCUS_CHECKS_HARD, MAX_FOCUS_CHECK_TEXT, MAX_FOCUS_CHECK_TEXT_HARD } from "../../src/kernel/focus/checks.ts"
import { MAX_FOCUS_TITLE, MAX_FOCUS_TITLE_HARD } from "../../src/kernel/focus/state.ts"
import { QUESTION_KEY_MAX, QUESTION_OPTIONS_MAX, QUESTION_OPTIONS_MAX_HARD, QUESTION_OPTION_MAX, QUESTION_TEXT_MAX, QUESTION_TEXT_MAX_HARD } from "../../src/kernel/ask/questions.ts"
import { MAX_MEMORY_TAGS, MAX_MEMORY_TEXT } from "../../src/memory/domain.ts"
import { MAX_MEMORY_POINTER_REFS } from "../../src/memory/pointers.ts"
import { RECALL_GREP_MAX_PATTERNS, RECALL_MAX_CONTEXT, RECALL_MAX_LIMIT, RECALL_READ_MAX_IDS } from "../../src/memory/recall.ts"
import { agentSystemPrompt } from "../../src/server/system-prompt.ts"
import { PREVIEW_TOOL_MAX_BYTES, PREVIEW_TOOL_NAME_MAX_CHARS } from "../../src/tools/preview.ts"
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
    assert.ok(ask.description.includes(`at most ${QUESTION_TEXT_MAX} Unicode characters`), ask.description)
    assert.ok(ask.description.includes(`at most ${QUESTION_OPTIONS_MAX} items each at most ${QUESTION_OPTION_MAX} characters`), ask.description)
    assert.match(ask.description, /never truncated/u)
    const askProps = ask.parameters.properties as Record<string, Record<string, unknown>>
    assert.equal(askProps.options?.maxItems, QUESTION_OPTIONS_MAX)
    assert.match(String(askProps.key?.description), new RegExp(String(QUESTION_KEY_MAX), "u"))
    const questionOver = QUESTION_TEXT_MAX_HARD + 1
    const refusedQuestion = await ask.execute({ question: "问".repeat(questionOver) }, CTX)
    assert.equal(refusedQuestion.ok, false)
    assert.ok(refusedQuestion.output.includes(`ask_user: question 当前 ${questionOver} 字，超过上限（提示上限 ${QUESTION_TEXT_MAX} 字，实际可接受至 ${QUESTION_TEXT_MAX_HARD} 字；超出 1 字）`), refusedQuestion.output)
    assert.ok(refusedQuestion.output.includes(`has ${questionOver} characters, hint max ${QUESTION_TEXT_MAX}, hard max ${QUESTION_TEXT_MAX_HARD}`), refusedQuestion.output)
    assert.ok(refusedQuestion.output.includes(`≤${QUESTION_TEXT_MAX} 字`), refusedQuestion.output)
    assert.ok(refusedQuestion.output.includes("拆成多个问题"), refusedQuestion.output)
    const optionsOver = QUESTION_OPTIONS_MAX_HARD + 1
    const refusedOptions = await ask.execute(
      { question: "选哪个", options: Array.from({ length: optionsOver }, (_, index) => `选项 ${index}`) },
      CTX,
    )
    assert.equal(refusedOptions.ok, false)
    assert.ok(refusedOptions.output.includes(`ask_user: options 收到 当前 ${optionsOver} 项，超过上限（提示上限 ${QUESTION_OPTIONS_MAX} 项，实际可接受至 ${QUESTION_OPTIONS_MAX_HARD} 项；超出 1 项）`), refusedOptions.output)
    assert.ok(refusedOptions.output.includes(`has ${optionsOver} entries, hint max ${QUESTION_OPTIONS_MAX}, hard max ${QUESTION_OPTIONS_MAX_HARD}`), refusedOptions.output)
    assert.ok(refusedOptions.output.includes(`≤${QUESTION_OPTIONS_MAX} 个选项`), refusedOptions.output)
  } finally {
    index.close()
    rmTreeSync(home)
  }
})

test("the control plane focus_open schema describes its strict limits", async () => {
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
    const open = toolOf(tools, "focus_open")
    const openProps = open.parameters.properties as Record<string, Record<string, unknown>>
    const checkItems = (openProps.checks?.items as { properties?: Record<string, Record<string, unknown>>; required?: string[] }) ?? {}
    assert.ok(open.description.includes(`title must be 1–${MAX_FOCUS_TITLE} Unicode characters`), open.description)
    assert.ok(open.description.includes(`stages is required on every focus_open: ${FOCUS_STAGE_MIN_STAGES}–${FOCUS_STAGE_MAX_STAGES} unique short names, each 1–${FOCUS_STAGE_MAX_NAME_LENGTH} Unicode characters`), open.description)
    const itemsSchema = openProps.items as { maxItems?: number; items?: { properties?: Record<string, Record<string, unknown>> } }
    assert.equal(openProps.items?.maxItems, FOCUS_OPEN_BATCH_LIMIT)
    assert.equal(itemsSchema.maxItems, FOCUS_OPEN_BATCH_LIMIT)
    assert.equal(openProps.checks?.maxItems, MAX_FOCUS_CHECKS)
    assert.ok(open.description.includes(`up to ${MAX_FOCUS_CHECKS} checks`), open.description)
    assert.ok(open.description.includes(`≤${MAX_FOCUS_CHECK_TEXT} Unicode characters`), open.description)
    assert.match(String(itemsSchema.items?.properties?.stages?.description), new RegExp(`1–${FOCUS_STAGE_MAX_NAME_LENGTH} Unicode characters`, "u"))
    assert.match(open.description, /checks is optional/u)
    assert.match(open.description, /timeoutMs is an integer 1000–600000 ms/u)
    assert.equal(checkItems.required?.includes("kind"), true)
    assert.equal(checkItems.properties?.timeoutMs?.minimum, 1000)
    assert.equal(checkItems.properties?.timeoutMs?.maximum, 600000)
    assert.match(String(checkItems.properties?.run?.description), new RegExp(`at most ${MAX_FOCUS_CHECK_TEXT} Unicode`, "u"))
  } finally {
    index.close()
    rmTreeSync(home)
  }
})

test("focus_open rejects oversized titles and stage names with hard-limit messages", async () => {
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
    const open = toolOf(tools, "focus_open")
    const titleOver = MAX_FOCUS_TITLE_HARD + 1
    const longTitle = await open.execute(
      { title: "题".repeat(titleOver), goal: "g", stages: ["调研", "实现"] },
      CTX,
    )
    assert.equal(longTitle.ok, false)
    assert.ok(longTitle.output.includes(`title 当前 ${titleOver} 字，超过上限（提示上限 ${MAX_FOCUS_TITLE} 字，实际可接受至 ${MAX_FOCUS_TITLE_HARD} 字；超出 1 字）`), longTitle.output)
    assert.ok(longTitle.output.includes(`has ${titleOver} characters, hint max ${MAX_FOCUS_TITLE}, hard max ${MAX_FOCUS_TITLE_HARD}`), longTitle.output)
    assert.ok(longTitle.output.includes(`≤${MAX_FOCUS_TITLE} 字`), longTitle.output)
    assert.ok(longTitle.output.includes(`容错上限 ${MAX_FOCUS_TITLE_HARD} 字`), longTitle.output)
    const stageOver = "查".repeat(FOCUS_STAGE_MAX_NAME_HARD + 1)
    const longStage = await open.execute(
      { title: "long stage", goal: "g", stages: ["查现状", stageOver] },
      CTX,
    )
    assert.equal(longStage.ok, false)
    assert.ok(longStage.output.includes(`stages[1]（第 2 项）`), longStage.output)
    assert.ok(longStage.output.includes(`当前 ${FOCUS_STAGE_MAX_NAME_HARD + 1} 字，超过上限（提示上限 ${FOCUS_STAGE_MAX_NAME_LENGTH} 字，实际可接受至 ${FOCUS_STAGE_MAX_NAME_HARD} 字；超出 1 字）`), longStage.output)
    assert.ok(longStage.output.includes(`has ${FOCUS_STAGE_MAX_NAME_HARD + 1} characters, hint max ${FOCUS_STAGE_MAX_NAME_LENGTH}, hard max ${FOCUS_STAGE_MAX_NAME_HARD}`), longStage.output)
    assert.ok(longStage.output.includes(`请缩短到 ≤${FOCUS_STAGE_MAX_NAME_LENGTH} 字`), longStage.output)
    assert.ok(longStage.output.includes(`容错上限 ${FOCUS_STAGE_MAX_NAME_HARD} 字`), longStage.output)
    assert.match(longStage.output, /查接口现状/u)
    const tooManyStages = await open.execute(
      {
        title: "many stages",
        goal: "g",
        stages: Array.from({ length: FOCUS_STAGE_MAX_STAGES_HARD + 1 }, (_, index) => `阶段${index}`),
      },
      CTX,
    )
    assert.equal(tooManyStages.ok, false)
    assert.ok(tooManyStages.output.includes(`stages 收到 当前 ${FOCUS_STAGE_MAX_STAGES_HARD + 1} 项，超过上限（提示上限 ${FOCUS_STAGE_MAX_STAGES} 项，实际可接受至 ${FOCUS_STAGE_MAX_STAGES_HARD} 项；超出 1 项）`), tooManyStages.output)
    assert.ok(tooManyStages.output.includes(`has ${FOCUS_STAGE_MAX_STAGES_HARD + 1} entries, hint max ${FOCUS_STAGE_MAX_STAGES}, hard max ${FOCUS_STAGE_MAX_STAGES_HARD}`), tooManyStages.output)
    assert.ok(tooManyStages.output.includes(`最多 ${FOCUS_STAGE_MAX_STAGES} 项`), tooManyStages.output)
  } finally {
    index.close()
    rmTreeSync(home)
  }
})

test("focus_open rejects too many checks and overlong check text", async () => {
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
    const open = toolOf(tools, "focus_open")
    const checksOver = MAX_FOCUS_CHECKS_HARD + 1
    const thirteen = await open.execute(
      {
        title: "checks",
        goal: "g",
        stages: ["调研", "实现"],
        checks: Array.from({ length: checksOver }, () => ({ kind: "command", run: "npm test" })),
      },
      CTX,
    )
    assert.equal(thirteen.ok, false)
    assert.ok(thirteen.output.includes(`checks 收到 当前 ${checksOver} 项，超过上限（提示上限 ${MAX_FOCUS_CHECKS} 项，实际可接受至 ${MAX_FOCUS_CHECKS_HARD} 项；超出 1 项）`), thirteen.output)
    assert.ok(thirteen.output.includes(`has ${checksOver} entries, hint max ${MAX_FOCUS_CHECKS}, hard max ${MAX_FOCUS_CHECKS_HARD}`), thirteen.output)
    assert.ok(thirteen.output.includes(`≤${MAX_FOCUS_CHECKS} 条`), thirteen.output)
    assert.ok(thirteen.output.includes(`容错上限 ${MAX_FOCUS_CHECKS_HARD} 条`), thirteen.output)
    const checkTextOver = MAX_FOCUS_CHECK_TEXT_HARD + 1
    const longRun = await open.execute(
      {
        title: "long run",
        goal: "g",
        stages: ["调研", "实现"],
        checks: [{ kind: "command", run: "x".repeat(checkTextOver) }],
      },
      CTX,
    )
    assert.equal(longRun.ok, false)
    assert.ok(longRun.output.includes(`checks[0]（第 1 项）：run 当前 ${checkTextOver} 字，超过上限（提示上限 ${MAX_FOCUS_CHECK_TEXT} 字，实际可接受至 ${MAX_FOCUS_CHECK_TEXT_HARD} 字；超出 1 字）`), longRun.output)
    assert.ok(longRun.output.includes(`has ${checkTextOver} characters, hint max ${MAX_FOCUS_CHECK_TEXT}, hard max ${MAX_FOCUS_CHECK_TEXT_HARD}`), longRun.output)
    assert.ok(longRun.output.includes(`≤${MAX_FOCUS_CHECK_TEXT} 字`), longRun.output)
    assert.ok(longRun.output.includes("当前值"), longRun.output)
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
    assert.ok(remember.description.includes(`${MAX_MEMORY_TEXT} Unicode characters`), remember.description)
    assert.match(String((rememberProps.text as Record<string, unknown> | undefined)?.description), new RegExp(`1–${MAX_MEMORY_TEXT} Unicode`, "u"))
    assert.equal(rememberProps.tags?.maxItems, MAX_MEMORY_TAGS)
    assert.equal(rememberProps.refs?.maxItems, MAX_MEMORY_POINTER_REFS)
    const preview = toolOf(tools, "preview")
    const previewProps = preview.parameters.properties as Record<string, Record<string, unknown>>
    assert.ok(preview.description.includes(`${PREVIEW_TOOL_MAX_BYTES} bytes (1 MB)`), preview.description)
    assert.ok(preview.description.includes(`1–${PREVIEW_TOOL_NAME_MAX_CHARS} chars`), preview.description)
    assert.match(String(previewProps.name?.description), new RegExp(`1–${PREVIEW_TOOL_NAME_MAX_CHARS} chars`, "u"))
    const recall = toolOf(tools, "recall")
    const recallProps = recall.parameters.properties as Record<string, Record<string, unknown>>
    assert.ok(recall.description.includes(`limit 1–${RECALL_MAX_LIMIT}`), recall.description)
    assert.ok(recall.description.includes(`context 0–${RECALL_MAX_CONTEXT}`), recall.description)
    assert.ok(recall.description.includes(`patterns ≤${RECALL_GREP_MAX_PATTERNS}`), recall.description)
    assert.ok(recall.description.includes(`ids ≤${RECALL_READ_MAX_IDS}`), recall.description)
    assert.equal(recallProps.patterns?.maxItems, RECALL_GREP_MAX_PATTERNS)
    assert.equal(recallProps.ids?.maxItems, RECALL_READ_MAX_IDS)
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
    assert.ok(prompt.includes(`focus_open/focus_update title ≤${MAX_FOCUS_TITLE} Unicode chars`))
    assert.ok(prompt.includes(`stages ${FOCUS_STAGE_MIN_STAGES}–${FOCUS_STAGE_MAX_STAGES} names each ≤${FOCUS_STAGE_MAX_NAME_LENGTH} Unicode chars`))
    assert.ok(prompt.includes(`checks ≤${MAX_FOCUS_CHECKS} items, each text field ≤${MAX_FOCUS_CHECK_TEXT} chars, timeoutMs 1000–600000`))
    assert.ok(prompt.includes(`ask_user question ≤${QUESTION_TEXT_MAX} chars and ≤${QUESTION_OPTIONS_MAX} options each ≤${QUESTION_OPTION_MAX} chars`))
    assert.ok(prompt.includes(`validators accept up to ${MAX_FOCUS_TITLE_HARD}`))
    assert.ok(prompt.includes(`each stage name over ${FOCUS_STAGE_MAX_NAME_HARD} characters or more than ${FOCUS_STAGE_MAX_STAGES_HARD} stages are rejected`))
    assert.ok(prompt.includes(`the prompt target stays ${FOCUS_STAGE_MAX_NAME_LENGTH} chars / ${FOCUS_STAGE_MAX_STAGES} stages`))
    assert.ok(prompt.includes(`(title ${MAX_FOCUS_TITLE_HARD}, stage names ${FOCUS_STAGE_MAX_NAME_HARD}, checks ${MAX_FOCUS_CHECKS_HARD}×${MAX_FOCUS_CHECK_TEXT_HARD})`))
    assert.match(TOOL_SUMMARY.focus_open, new RegExp(`stages ${FOCUS_STAGE_MIN_STAGES}–${FOCUS_STAGE_MAX_STAGES} short names ≤${FOCUS_STAGE_MAX_NAME_LENGTH} chars`, "u"))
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
