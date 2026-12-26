import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { validateToolArguments } from "@earendil-works/pi-ai/utils/validation"
import { checkArgs } from "../../src/engine/arg-check.ts"
import { buildTools } from "../../src/engine/tools.ts"
import type { ToolContext, ToolSpec } from "../../src/engine/types.ts"
import { FocusGuardrails } from "../../src/focus/guardrails.ts"
import type { FocusActorService } from "../../src/focus/service.ts"
import { createFocusAgentTools } from "../../src/focus/tools.ts"
import type { FocusToolDeps } from "../../src/focus/tools.ts"
import { JobRunner } from "../../src/jobs/runner.ts"
import { ImageAttachments } from "../../src/media/attachments.ts"
import { createAnswerQuestionTool } from "../../src/memory/answer-question.ts"
import { createAskTool } from "../../src/memory/ask.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import { createMemoryIndex } from "../../src/memory/index.ts"
import { addMemory } from "../../src/memory/memories.ts"
import { createRecallTool } from "../../src/memory/recall.ts"
import { createRemoteFocusTools } from "../../src/runtime/focus-tool-bridge.ts"
import { workerMemoryToolDefinitions } from "../../src/runtime/worker-memory-tools.ts"
import { createTools } from "../../src/tools/index.ts"

interface ToolLike {
  name: string
  description: string
  summary?: string
  parameters: Record<string, unknown>
}

interface ToolGroup {
  label: string
  tools: ToolLike[]
}

function schemaOf(tool: ToolLike): { properties: Record<string, Record<string, unknown>>; required: string[] } {
  const properties = (tool.parameters.properties ?? {}) as Record<string, Record<string, unknown>>
  const required = Array.isArray(tool.parameters.required)
    ? (tool.parameters.required as unknown[]).filter((key): key is string => typeof key === "string")
    : []
  return { properties, required }
}

function validateToolExample(tool: ToolLike, args: Record<string, unknown>): void {
  const issues = checkArgs(tool.parameters, args)
  assert.equal(issues.length, 0, `${tool.name} checkArgs ${JSON.stringify(args)}: ${issues.map((issue) => issue.message).join("; ")}`)
  assert.doesNotThrow(
    () =>
      validateToolArguments(
        { name: tool.name, description: tool.description, parameters: tool.parameters } as never,
        { name: tool.name, arguments: args } as never,
      ),
    `${tool.name} must accept ${JSON.stringify(args)} through the harness schema validator`,
  )
}

const MINIMAL_CALLS: Record<string, Record<string, unknown>[]> = {
  job_status: [{}, { id: "20260101T000000Z-abcdef" }],
  job_stop: [{ id: "20260101T000000Z-abcdef" }],
  proposal_action: [{ id: "prop-1", action: "apply" }],
  focus_open: [{ title: "体检", goal: "核对工具上下文", stages: ["调研", "实现"] }],
  focus_message: [{ focus_id: "foc-1", text: "继续" }, { focus_id: "foc-1", text: "重开", reopen: true }],
  focus_update: [{ focus_id: "foc-1", title: "新标题" }],
  focus_inspect: [{}, { focus_id: "foc-1", section: "report", offset: 0, limit: 100 }],
  focus_drop: [{ focus_id: "foc-1", reason: "不再需要" }],
  role_capability: [{ resource: "role", action: "list" }],
  install_capability: [{ kind: "skill", path: "/tmp/SKILL.md" }],
  machine_manage: [{ action: "list" }, { action: "get", id: "local" }, { action: "test", id: "local" }, { action: "probe", id: "local" }],
  trigger_manage: [
    { action: "list" },
    { action: "list", query: "每日", enabled: true, limit: 20 },
    { action: "get", id: "trg-1" },
    { action: "preview", schedule: { kind: "cron", expr: "0 9 * * *" }, timezone: "Asia/Shanghai", count: 3 },
    {
      action: "create",
      name: "每日提醒",
      schedule: { kind: "cron", expr: "0 9 * * *" },
      timezone: "Asia/Shanghai",
      template: { title: "每日提醒", goal: "汇总日程", stages: ["查日程", "发提醒"], role: "ctrl", repo: "/root/code/ctrl" },
      overlap: "skip",
      catchUp: "once_within",
      graceMs: 600000,
      maxRunsPerDay: 3,
      notifyFailures: true,
      enabled: true,
    },
    { action: "update", id: "trg-1", name: "新名字", schedule: { expr: "every 2h" }, enabled: false },
    { action: "pause", id: "trg-1" },
    { action: "resume", id: "trg-1" },
    { action: "run", id: "trg-1" },
    { action: "runs", id: "trg-1", limit: 20, status: "failed", cursor: "run-1" },
    { action: "delete", id: "trg-1" },
  ],
  ask_user: [{ question: "选哪一个？" }],
  answer_question: [{}, { question_id: "q-1", answer: "采用 A" }],
  search_context: [{ query: "设计页面" }, { seq: 1, since: "1767225600000", until: "1767312000000" }],
  recall: [
    {},
    { pattern: "设计页面", limit: 20 },
    { patterns: ["设计页面", "部署"] },
    { ids: ["mem-xxx"] },
    { mode: "ls" },
    { mode: "grep", pattern: "设计页面" },
    { mode: "read", ids: ["mem-xxx"] },
  ],
  remember: [{ kind: "fact", text: "一条事实" }, { refs: [1], note: "一句标注" }],
  memory_pin: [{ id: "mem-1" }],
  memory_rollback: [{ runId: "run-1" }],
  view_image: [{ path: "/tmp/shot.png" }],
  preview: [{ content: "# 预览", name: "demo" }],
  tool_help: [{}, { names: ["recall"] }],
  dispatch_subagent: [{ task: "只读检查" }],
  dispatch_workers: [{ tasks: [{ task: "只读检查" }] }],
  subagent_wait: [{}, { timeoutMs: 120000 }],
  subagent_status: [{}, { jobIds: ["job-1"] }],
  subagent_stop: [{ jobId: "job-1" }],
  focus_report_progress: [{ summary: "已完成体检" }],
  focus_stage: [{ advance: true }, { current: "实现" }, { stages: ["调研", "实现"] }],
  focus_ask_user: [{ question: "选哪一个？", options: ["A", "B"] }],
  focus_submit_completion: [{ summary: "完成", deliverable: "结果" }],
  read_file: [{ path: "README.md" }],
  write_file: [{ path: "tmp.txt", content: "x" }],
  list_dir: [{ path: "." }],
  bash: [{ command: "echo hi" }],
}

function toolGroups(): { groups: ToolGroup[]; close: () => void } {
  const home = mkdtempSync(path.join(tmpdir(), "ctrl-tool-consistency-"))
  const index = createMemoryIndex({ agentHome: home, eventsFile: path.join(home, "events.jsonl") })
  const runner = new JobRunner({ agentHome: home, model: "fake-model", thinking: "max" })
  const main = createTools({
    agentHome: home,
    runner,
    memory: index,
    sessionId: "main",
    attachments: new ImageAttachments(),
    focusActors: {} as FocusActorService,
  })
  const focus = createFocusAgentTools({
    focusId: "foc-consistency",
    cwd: home,
    memoryDb: undefined,
    agentHome: undefined,
    repo: undefined,
    checks: [],
    deployRequired: false,
    guardrails: new FocusGuardrails(),
    usage: () => ({ tokens: 0, steps: 0, globalTokens: 0 }),
    limits: { tokenBudget: undefined, maxSteps: undefined } as never,
    dispatchSubagent: async () => ({ ok: false }),
    readSubagent: () => [],
    stopSubagent: async () => ({ ok: false, detail: "" }),
    verifyChecks: async () => ({ passed: true, outcomes: [], evidence: [] }),
    onProgress: () => {},
    onStage: () => {},
    onAskUser: async () => ({ questionId: "q-1" }),
    onVerifiedDone: async () => {},
    onBudgetExceeded: async () => {},
  } as unknown as FocusToolDeps)
  const remote = createRemoteFocusTools("foc-consistency", async () => ({ ok: true, output: "" }))
  const worker = workerMemoryToolDefinitions(":memory:", "worker:consistency")
  const engine = buildTools({ allowBash: true })
  const groups: ToolGroup[] = [
    { label: "main control plane", tools: main as unknown as ToolLike[] },
    { label: "focus agent", tools: focus as unknown as ToolLike[] },
    { label: "focus bridge", tools: remote as unknown as ToolLike[] },
    { label: "worker memory", tools: worker as unknown as ToolLike[] },
    { label: "engine", tools: engine as unknown as ToolLike[] },
  ]
  return {
    groups,
    close: () => {
      index.close()
      rmSync(home, { recursive: true, force: true })
    },
  }
}

test("every advertised ctrl tool documents each schema-required parameter in its description or summary", () => {
  const { groups, close } = toolGroups()
  try {
    for (const group of groups) {
      for (const tool of group.tools) {
        const { required } = schemaOf(tool)
        const text = `${tool.description} ${tool.summary ?? ""}`.toLowerCase()
        for (const key of required) {
          assert.ok(
            text.includes(key.toLowerCase()),
            `${group.label} tool ${tool.name} requires "${key}" but neither description nor summary names it`,
          )
        }
      }
    }
  } finally {
    close()
  }
})

test("each ctrl tool's minimal calls pass both ctrl argument checks and the harness schema validator", () => {
  const { groups, close } = toolGroups()
  try {
    for (const group of groups) {
      for (const tool of group.tools) {
        const examples = MINIMAL_CALLS[tool.name]
        assert.ok(examples !== undefined, `${group.label} tool ${tool.name} has no minimal call example in the consistency table`)
        for (const args of examples) validateToolExample(tool, args)
      }
    }
  } finally {
    close()
  }
})

test("recall infers ls/grep/read without mode, honors explicit mode and rejects ambiguous combinations with a fix hint", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const seeded = addMemory(db, { text: "设计页面 的间距口径是 8 的倍数", kind: "decision" })
    const tool = createRecallTool({ db })
    const toolLike = tool as unknown as ToolLike
    const ctx: ToolContext = { cwd: "/tmp", allowBash: false, timeoutMs: 5_000, maxOutputChars: 8_000 }

    for (const args of [{}, { pattern: "设计页面", limit: 20 }, { patterns: ["设计页面", "间距"] }, { ids: [seeded.memory.id] }]) {
      validateToolExample(toolLike, args)
    }

    const inferredGrep = await tool.execute({ pattern: "设计页面", limit: 20 }, ctx)
    assert.equal(inferredGrep.ok, true, inferredGrep.output)
    assert.ok(inferredGrep.output.includes(seeded.memory.id), inferredGrep.output)

    const inferredMulti = await tool.execute({ patterns: ["设计页面", "间距"] }, ctx)
    assert.equal(inferredMulti.ok, true, inferredMulti.output)
    assert.ok(inferredMulti.output.includes(seeded.memory.id), inferredMulti.output)

    const inferredRead = await tool.execute({ ids: [seeded.memory.id] }, ctx)
    assert.equal(inferredRead.ok, true, inferredRead.output)
    assert.ok(inferredRead.output.includes("设计页面"), inferredRead.output)

    const inferredList = await tool.execute({}, ctx)
    assert.equal(inferredList.ok, true, inferredList.output)

    const explicitList = await tool.execute({ mode: "ls", pattern: "设计页面" }, ctx)
    assert.equal(explicitList.ok, true, explicitList.output)
    assert.ok(!explicitList.output.includes(`rows 1 for`), explicitList.output)
    assert.ok(explicitList.output.includes("live") || explicitList.output.includes("raw"), explicitList.output)

    const ambiguous = await tool.execute({ ids: [seeded.memory.id], pattern: "设计页面" }, ctx)
    assert.equal(ambiguous.ok, false)
    assert.match(ambiguous.output, /不能同时使用/u)
    assert.match(ambiguous.output, /mode:"grep"/u)
    assert.match(ambiguous.output, /mode:"read"/u)

    const badMode = await tool.execute({ mode: "score" }, ctx)
    assert.equal(badMode.ok, false)
    assert.match(badMode.output, /recall: mode 必须是 ls、grep、read 之一/u)
    assert.match(badMode.output, /自动推断/u)
    assert.match(badMode.output, /mode:"grep"/u)

    const emptyGrep = await tool.execute({ mode: "grep" }, ctx)
    assert.equal(emptyGrep.ok, false)
    assert.match(emptyGrep.output, /recall grep needs pattern or patterns/u)
    assert.match(emptyGrep.output, /如 recall\(\{pattern:"部署"\}\)/u)

    const emptyRead = await tool.execute({ mode: "read" }, ctx)
    assert.equal(emptyRead.ok, false)
    assert.match(emptyRead.output, /recall read needs ids/u)
    assert.match(emptyRead.output, /recall\(\{ids:\["mem-xxx"\]\}\)/u)

    assert.throws(
      () =>
        validateToolArguments(
          { name: tool.name, description: tool.description, parameters: tool.parameters } as never,
          { name: tool.name, arguments: { mode: "score" } } as never,
        ),
      /Validation failed for tool "recall"[\s\S]*mode[\s\S]*ls[\s\S]*grep[\s\S]*read/u,
    )
  } finally {
    db.close()
  }
})

test("search_context accepts numeric and numeric-string millisecond bounds through schema validation", async () => {
  const db = openMemoryDb(":memory:")
  const home = mkdtempSync(path.join(tmpdir(), "ctrl-search-consistency-"))
  const index = createMemoryIndex({ agentHome: home, eventsFile: path.join(home, "events.jsonl") })
  try {
    const search = createRemoteFocusTools("foc-consistency", async () => ({ ok: true, output: "" })).find(
      (tool) => tool.name === "search_context",
    )
    assert.ok(search !== undefined)
    validateToolExample(search as unknown as ToolLike, { query: "x", since: "1767225600000", until: "1767312000000" })
    const tool = createTools({
      agentHome: home,
      runner: new JobRunner({ agentHome: home, model: "fake-model", thinking: "max" }),
      memory: index,
      sessionId: "main",
      attachments: new ImageAttachments(),
      focusActors: {} as FocusActorService,
    }).find((candidate) => candidate.name === "search_context")
    assert.ok(tool !== undefined)
    const ctx: ToolContext = { cwd: home, allowBash: false, timeoutMs: 5_000, maxOutputChars: 8_000 }
    const numeric = await tool.execute({ query: "x", since: 1767225600000, until: 1767312000000 }, ctx)
    const asString = await tool.execute({ query: "x", since: "1767225600000", until: "1767312000000" }, ctx)
    assert.equal(numeric.ok, true, numeric.output)
    assert.equal(asString.ok, true, asString.output)
  } finally {
    index.close()
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test("answer_question accepts a bare listing call through schema validation and returns the open-question list", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const ctx: ToolContext = { cwd: "/tmp", allowBash: false, timeoutMs: 5_000, maxOutputChars: 8_000 }
    const ask = createAskTool({ db })
    const asked = await ask.execute({ question: "选哪一个？", options: ["A", "B"] }, ctx)
    assert.equal(asked.ok, true, asked.output)
    const answer = createAnswerQuestionTool({ db })
    const toolLike = answer as unknown as ToolLike
    validateToolExample(toolLike, {})
    validateToolExample(toolLike, { question_id: "q-1", answer: "A" })
    const listed = await answer.execute({}, ctx)
    assert.equal(listed.ok, true, listed.output)
    assert.match(listed.output, /开着的问句有 1 条/u)
    const missingAnswer = await answer.execute({ question_id: "q-1" }, ctx)
    assert.equal(missingAnswer.ok, false)
    assert.match(missingAnswer.output, /requires a non-empty answer/u)
    assert.match(missingAnswer.output, /如 answer:/u)
  } finally {
    db.close()
  }
})
