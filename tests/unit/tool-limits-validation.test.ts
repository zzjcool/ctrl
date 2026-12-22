import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { buildTools } from "../../src/engine/tools.ts"
import type { ToolContext, ToolSpec } from "../../src/engine/types.ts"
import { createJobTools } from "../../src/jobs/tools.ts"
import type { JobRunner } from "../../src/jobs/runner.ts"
import { createAskTool } from "../../src/memory/ask.ts"
import { createAnswerQuestionTool } from "../../src/memory/answer-question.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import { createRecallTool, RECALL_TOOL_DESCRIPTION } from "../../src/memory/recall.ts"
import { createSharedRememberTool, parseRememberArgs } from "../../src/memory/remember-tool.ts"
import { ImageAttachments } from "../../src/media/attachments.ts"
import { createViewImageTool } from "../../src/media/tool.ts"
import { createRemoteFocusTools } from "../../src/runtime/focus-tool-bridge.ts"
import { createPreviewTool, PREVIEW_TOOL_MAX_BYTES } from "../../src/tools/preview.ts"
import { focusChecksRefusal, focusCheckProblem, normalizeFocusChecks } from "../../src/kernel/focus/checks.ts"
import { rmTreeSync } from "../support/scratch.ts"

const CTX: ToolContext = { cwd: "/tmp", allowBash: false, timeoutMs: 10_000, maxOutputChars: 8_000 }

function findTool(tools: ToolSpec[], name: string): ToolSpec {
  const tool = tools.find((entry) => entry.name === name)
  assert.ok(tool !== undefined, `missing tool ${name}`)
  return tool
}

test("ask_user advertises limits and rejects oversized question, options and key with exact values", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const tool = createAskTool({ db })
    const props = tool.parameters.properties as Record<string, Record<string, unknown>>
    assert.match(tool.description, /at most 2000 Unicode characters/u)
    assert.match(tool.description, /at most 6 items each at most 400 characters/u)
    assert.match(tool.description, /max 60 characters/u)
    assert.match(tool.description, /never truncated/u)
    assert.match(String(props.question?.description), /1–2000/u)
    assert.match(String(props.options?.description), /6 options and 400 chars each/u)
    assert.equal(props.options?.maxItems, 6)
    assert.match(String(props.key?.description), /at most 60 characters/u)

    const longQuestion = await tool.execute({ question: "问".repeat(2001) }, CTX)
    assert.equal(longQuestion.ok, false)
    assert.match(longQuestion.output, /ask_user: question 当前 2001 字，超过上限 2000 字/u)
    assert.match(longQuestion.output, /has 2001 characters, max 2000/u)
    assert.match(longQuestion.output, /≤2000 字/u)
    assert.match(longQuestion.output, /拆成多个问题/u)

    const tooMany = await tool.execute(
      { question: "选哪个？", options: Array.from({ length: 61 }, (_, index) => `选项 ${index}`) },
      CTX,
    )
    assert.equal(tooMany.ok, false)
    assert.match(tooMany.output, /ask_user: options 收到 61 项，超过上限 6 项/u)
    assert.match(tooMany.output, /got 61, max 6/u)
    assert.match(tooMany.output, /≤6 个选项/u)

    const longOption = await tool.execute({ question: "选哪个？", options: ["可行", "选".repeat(401)] }, CTX)
    assert.equal(longOption.ok, false)
    assert.match(longOption.output, /ask_user: options\[1\]（第 2 项）/u)
    assert.match(longOption.output, /当前 401 字，超过上限 400 字/u)
    assert.match(longOption.output, /has 401 characters, max 400/u)
    assert.match(longOption.output, /缩短该选项到 ≤400 字/u)

    const longKey = await tool.execute({ question: "按 key 去重", key: "a".repeat(61) }, CTX)
    assert.equal(longKey.ok, false)
    assert.match(longKey.output, /ask_user: key 归一化后为/u)
    assert.match(longKey.output, /当前 61 字，超过上限 60 字/u)
    assert.match(longKey.output, /has 61 characters, max 60/u)
    assert.match(longKey.output, /≤60 字/u)

    const badFocus = await tool.execute({ question: "绑定 focus", focus_id: 42 }, CTX)
    assert.equal(badFocus.ok, false)
    assert.match(badFocus.output, /focus_id must be a string/u)

    const valid = await tool.execute(
      {
        question: "问".repeat(2000),
        options: Array.from({ length: 6 }, () => "答".repeat(400)),
        key: "a".repeat(60),
      },
      CTX,
    )
    assert.equal(valid.ok, true, valid.output)
  } finally {
    db.close()
  }
})

test("focus_ask_user remote schema and bridge describe the same ask_user limits", () => {
  const tools = createRemoteFocusTools("f1", async () => ({ ok: true, output: "" }))
  const ask = tools.find((tool) => tool.name === "focus_ask_user")
  assert.ok(ask !== undefined)
  assert.match(ask.description, /1–2000 Unicode characters/u)
  assert.match(ask.description, /at most 6 items, each 1–400 characters/u)
  assert.match(ask.description, /never truncated/u)
  const schema = ask.parameters as { properties?: Record<string, Record<string, unknown>> }
  assert.match(String(schema.properties?.question?.description), /2000/u)
  assert.match(String(schema.properties?.options?.description), /6 options/u)
  assert.equal(schema.properties?.options?.maxItems, 6)
})

test("answer_question rejects oversized or empty answers with length, max and fix hint", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const tool = createAnswerQuestionTool({ db })
    const long = await tool.execute({ answer: "答".repeat(4001) }, CTX)
    assert.equal(long.ok, false)
    assert.match(long.output, /answer_question: answer 当前 4001 字，超过上限 4000 字/u)
    assert.match(long.output, /has 4001 characters, max 4000/u)
    assert.match(long.output, /≤4000 字/u)
    const empty = await tool.execute({ answer: "   " }, CTX)
    assert.equal(empty.ok, false)
    assert.match(empty.output, /non-empty answer/u)
  } finally {
    db.close()
  }
})

test("remember enforces text, tag, salience and entries limits without silently clipping", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const tool = createSharedRememberTool({ db })
    assert.match(tool.description, /2000/u)
    assert.match(tool.description, /tags/u)
    assert.match(tool.description, /salience/u)
    const props = tool.parameters.properties as Record<string, Record<string, unknown>>
    assert.match(String(props.text?.description), /2000/u)
    assert.match(String(props.tags?.description), /12/u)
    assert.match(String(props.salience?.description), /0–1/u)

    const longText = await tool.execute({ kind: "fact", text: "长".repeat(2001) }, CTX)
    assert.equal(longText.ok, false)
    assert.match(longText.output, /remember: text 当前 2001 字，超过上限 2000 字/u)
    assert.match(longText.output, /has 2001 characters, max 2000/u)
    assert.match(longText.output, /≤2000 字/u)

    const badTags = await tool.execute({ kind: "fact", text: "bad tags", tags: "a,b" }, CTX)
    assert.equal(badTags.ok, false)
    assert.match(badTags.output, /tags must be an array of strings/u)
    assert.match(badTags.output, /最多 12 个不重复标签/u)

    const mixedTags = await tool.execute({ kind: "fact", text: "mixed tags", tags: ["ok", 7] }, CTX)
    assert.equal(mixedTags.ok, false)
    assert.match(mixedTags.output, /tags\[1\]（第 2 个）必须是字符串/u)

    const longTag = await tool.execute({ kind: "fact", text: "long tag", tags: ["标".repeat(65)] }, CTX)
    assert.equal(longTag.ok, false)
    assert.match(longTag.output, /当前 65 字，超过上限 64 字/u)
    assert.match(longTag.output, /has 65 characters, max 64/u)
    assert.match(longTag.output, /≤64 字/u)

    const manyTags = await tool.execute(
      { kind: "fact", text: "many tags", tags: Array.from({ length: 13 }, (_, index) => `t${index}`) },
      CTX,
    )
    assert.equal(manyTags.ok, false)
    assert.match(manyTags.output, /tags 收到 13 个不重复标签，超过上限 12 个/u)
    assert.match(manyTags.output, /unique tags, max 12/u)
    assert.match(manyTags.output, /≤12 个标签/u)

    for (const salience of [2, -1, "0.5"]) {
      const bad = await tool.execute({ kind: "fact", text: `salience ${String(salience)}`, salience }, CTX)
      assert.equal(bad.ok, false, `salience=${String(salience)} must be rejected`)
      assert.match(bad.output, /salience 当前/u)
      assert.match(bad.output, /0–1/u)
      assert.match(bad.output, /默认 0\.5/u)
    }

    const manyEntries = await tool.execute(
      { entries: Array.from({ length: 11 }, (_, index) => ({ kind: "fact", text: `entry ${index}` })) },
      CTX,
    )
    assert.equal(manyEntries.ok, false)
    assert.match(manyEntries.output, /remember entries takes 1 to 10 items \(got 11\)/u)
    assert.match(manyEntries.output, /当前 11 项，上限 10 项/u)
    assert.match(manyEntries.output, /≤10 条/u)

    const valid = await tool.execute(
      { kind: "fact", text: "合".repeat(2000), tags: Array.from({ length: 12 }, (_, i) => `t${i}`), salience: 0 },
      CTX,
    )
    assert.equal(valid.ok, true, valid.output)
    assert.equal(parseRememberArgs({ kind: "fact", text: "ok", salience: 1 }).ok, true)
  } finally {
    db.close()
  }
})

test("recall advertises strict ranges and rejects out-of-range values instead of clamping", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const tool = createRecallTool({ db })
    const props = tool.parameters.properties as Record<string, Record<string, unknown>>
    assert.match(RECALL_TOOL_DESCRIPTION, /limit 1–100/u)
    assert.match(RECALL_TOOL_DESCRIPTION, /context 0–200/u)
    assert.match(RECALL_TOOL_DESCRIPTION, /never clamped/u)
    assert.match(String(props.limit?.description), /1–100/u)
    assert.match(String(props.context?.description), /0–200/u)
    assert.equal(props.patterns?.maxItems, 6)
    assert.equal(props.ids?.maxItems, 20)
    const limit = await tool.execute({ mode: "ls", limit: 101 }, CTX)
    assert.equal(limit.ok, false)
    assert.match(limit.output, /recall: limit 当前 101，超出范围 1–100/u)
    assert.match(limit.output, /got 101, range 1–100/u)
    assert.match(limit.output, /默认 20/u)
    const context = await tool.execute({ mode: "grep", pattern: "x", context: -1 }, CTX)
    assert.equal(context.ok, false)
    assert.match(context.output, /recall: context 当前 -1，超出范围 0–200/u)
    assert.match(context.output, /got -1, range 0–200/u)
  } finally {
    db.close()
  }
})

test("checks reject 13 items, 401-char fields, bad timeout and unknown fields with index and fix", () => {
  const thirteen = focusChecksRefusal(Array.from({ length: 13 }, () => ({ kind: "command", run: "npm test" })))
  assert.match(String(thirteen), /checks 收到 13 项，超过上限 12 条/u)
  assert.match(String(thirteen), /has 13 entries, max 12/u)
  assert.match(String(thirteen), /≤12 条/u)
  const longRun = focusChecksRefusal([
    { kind: "command", run: "npm test" },
    { kind: "command", run: "x".repeat(401) },
  ])
  assert.match(String(longRun), /^checks\[1\]（第 2 项）：run 当前 401 字，超过上限 400 字/u)
  assert.match(String(longRun), /has 401 characters, max 400/u)
  assert.match(String(longRun), /≤400 字/u)
  assert.match(String(longRun), /401/u)
  for (const bad of [999, 600_001, 1.5, "1000"]) {
    const problem = focusCheckProblem({ kind: "command", run: "npm test", timeoutMs: bad })
    assert.match(String(problem), /^timeoutMs 当前/u)
    assert.match(String(problem), /range 1000–600000/u)
    assert.match(String(problem), /如 120000/u)
  }
  assert.match(
    String(focusCheckProblem({ kind: "command", run: "npm test", extra: true })),
    /不支持的字段 extra/u,
  )
  assert.equal(normalizeFocusChecks(Array.from({ length: 13 }, () => ({ kind: "command", run: "npm test" }))), undefined)
  assert.equal(focusChecksRefusal([{ kind: "command", run: "x".repeat(400), timeoutMs: 600_000 }]), undefined)
})

test("example engine tools advertise hard limits and reject empty or non-string paths", async () => {
  const tools = buildTools({ allowBash: true })
  const read = findTool(tools, "read_file")
  const write = findTool(tools, "write_file")
  const list = findTool(tools, "list_dir")
  const bash = findTool(tools, "bash")
  assert.match(read.description, /20000/u)
  assert.match(read.description, /never silently/u)
  assert.match(write.description, /4096/u)
  assert.match(list.description, /non-empty/u)
  assert.match(bash.description, /4096/u)
  assert.match(bash.description, /disabled/u)
  const emptyPath = await write.execute({ path: "   ", content: "x" }, CTX)
  assert.equal(emptyPath.ok, false)
  assert.match(emptyPath.output, /path 不能为空/u)
  const nonString = await read.execute({ path: 42 }, CTX)
  assert.equal(nonString.ok, false)
  assert.match(nonString.output, /path 必须是字符串/u)
  const emptyBash = await bash.execute({ command: "   " }, { ...CTX, allowBash: true })
  assert.equal(emptyBash.ok, false)
  assert.match(emptyBash.output, /command 必须是非空字符串且 ≤4096 字符/u)
})

test("preview, job, view_image and focus bridge schemas state their hard limits", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "ctrl-tool-limits-preview-"))
  try {
    const preview = createPreviewTool({ previewDir: path.join(root, "preview") })
    const previewProps = preview.parameters.properties as Record<string, Record<string, unknown>>
    assert.match(preview.description, /1048576/u)
    assert.match(preview.description, /1–120/u)
    assert.match(preview.description, /exactly one of content or file/u)
    assert.match(String(previewProps.content?.description), /1 MB/u)
    assert.match(String(previewProps.name?.description), /1–120/u)
    const unexpected = await preview.execute({ content: "# hi", extra: 1 }, { ...CTX, cwd: root })
    assert.equal(unexpected.ok, false)
    assert.match(unexpected.output, /unexpected parameter\(s\): extra; accepted: content, file, format, name/u)
    const badName = await preview.execute({ content: "# hi", name: "a".repeat(121) }, { ...CTX, cwd: root })
    assert.equal(badName.ok, false)
    assert.match(badName.output, /name .* 当前 121 字符，不符合文件名规则/u)
    assert.match(badName.output, /1–120 chars/u)
    assert.match(badName.output, /report\.html/u)
    const tooBig = await preview.execute(
      { content: "a".repeat(PREVIEW_TOOL_MAX_BYTES + 1) },
      { ...CTX, cwd: root },
    )
    assert.equal(tooBig.ok, false)
    assert.match(tooBig.output, /over the 1048576 byte preview limit/u)
    assert.match(tooBig.output, /分|split it into a few smaller previews/u)
    const notString = await preview.execute({ content: 42 }, { ...CTX, cwd: root })
    assert.equal(notString.ok, false)
    assert.match(notString.output, /content must be a string/u)
  } finally {
    rmTreeSync(root)
  }

  const jobs = createJobTools({ agentHome: "/tmp", runner: {} as JobRunner })
  const status = findTool(jobs, "job_status")
  const stop = findTool(jobs, "job_stop")
  const statusProps = status.parameters.properties as Record<string, Record<string, unknown>>
  assert.match(status.description, /up to 16 jobs/u)
  assert.match(status.description, /lines defaults to 40/u)
  assert.match(status.description, /capped at 20000 characters/u)
  assert.equal(statusProps.ids?.maxItems, 16)
  assert.equal(statusProps.lines?.minimum, 1)
  assert.match(stop.description, /up to 16 jobs/u)
  const badLines = await status.execute({ id: "j1", lines: 0 }, CTX)
  assert.equal(badLines.ok, false)
  assert.match(badLines.output, /job_status: lines 当前 0，必须是 ≥1 的整数/u)
  assert.match(badLines.output, /默认 40/u)

  const view = createViewImageTool({ agentHome: "/tmp", sessionId: "s", attachments: new ImageAttachments() })
  const viewProps = view.parameters.properties as Record<string, Record<string, unknown>>
  assert.match(view.description, /5 MB/u)
  assert.match(view.description, /up to 8 images/u)
  assert.equal(viewProps.paths?.maxItems, 8)

  const remote = createRemoteFocusTools("f1", async () => ({ ok: true, output: "" }))
  const wait = remote.find((tool) => tool.name === "subagent_wait")
  const dispatch = remote.find((tool) => tool.name === "dispatch_workers")
  assert.ok(wait !== undefined && dispatch !== undefined)
  assert.match(wait.description, /600000/u)
  assert.match(String((wait.parameters as { properties?: Record<string, Record<string, unknown>> }).properties?.timeoutMs?.description), /range 1–600000/u)
  assert.match(dispatch.description, /at most 16 tasks per batch/u)
  assert.match(String((dispatch.parameters as { properties?: Record<string, Record<string, unknown>> }).properties?.tasks?.description), /1–16/u)
})
