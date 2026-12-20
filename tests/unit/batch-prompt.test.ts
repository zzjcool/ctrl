import assert from "node:assert/strict"
import { test } from "node:test"
import {
  FOCUS_CODEMODE_AND_BATCH_GUIDANCE,
  MAIN_BATCH_TOOL_GUIDANCE,
  workerBatchAndCodemodePrompt,
} from "../../src/shared/batch-prompt.ts"

const ABSENCE = /\b(do not (?:edit|run|read|access|see|execute)|cannot (?:edit|run|read|access|see|execute)|(?:has|have) no|lack(?:s)?)\b/iu

const RETIRED_OR_FORBIDDEN = [
  "focus_set",
  "focus_amend",
  "focus_list",
  "focus_heartbeat",
  "dispatch_kind",
  "checkpoint",
  "doing",
  "plan",
  "codemode",
  "delegate",
  "focus_ack",
]

test("main batch guidance says when to say it as what the agent holds", () => {
  assert.equal(ABSENCE.test(MAIN_BATCH_TOOL_GUIDANCE), false, String(MAIN_BATCH_TOOL_GUIDANCE.match(ABSENCE)?.[0]))
  for (const word of RETIRED_OR_FORBIDDEN) {
    assert.equal(MAIN_BATCH_TOOL_GUIDANCE.includes(word), false, `main guidance must not name ${word}`)
  }
  assert.doesNotMatch(MAIN_BATCH_TOOL_GUIDANCE, /\bdoing\b/u)
  assert.doesNotMatch(MAIN_BATCH_TOOL_GUIDANCE, /\bplan\b/u)
})

test("main batch guidance pushes parallel single-turn calls and independent routing actions", () => {
  assert.match(MAIN_BATCH_TOOL_GUIDANCE, /single turn/iu)
  assert.match(MAIN_BATCH_TOOL_GUIDANCE, /parallel/iu)
  assert.match(MAIN_BATCH_TOOL_GUIDANCE, /instead of spreading/iu)
  for (const tool of [
    "capability_get",
    "capability_list",
    "focus_inspect",
    "job_status",
    "search_context",
    "recall",
    "role_get",
    "role_list",
    "tool_help",
    "focus_open",
    "focus_message",
    "focus_drop",
    "answer_question",
    "remember",
  ]) {
    assert.ok(MAIN_BATCH_TOOL_GUIDANCE.includes(tool), `${tool} is named in the main guidance`)
  }
})

test("main batch guidance prefers each tool's batch parameter", () => {
  for (const needle of [
    "batch parameter",
    "focus_open(items)",
    "focus_inspect(focus_ids)",
    "focus_drop(focus_ids)",
    "job_status(ids)",
    "job_stop(ids)",
    "search_context(queries)",
    "recall(patterns",
    "ids for read",
    "remember(entries)",
    "memory_pin(ids)",
    "view_image(paths)",
    "tool_help(names)",
  ]) {
    assert.ok(MAIN_BATCH_TOOL_GUIDANCE.includes(needle), `${needle} is in the main batch hint`)
  }
})

test("focus guidance keeps every Code Mode phrase asserted elsewhere", () => {
  const prompt = FOCUS_CODEMODE_AND_BATCH_GUIDANCE
  for (const phrase of [
    "Code Mode",
    "多文件 read、批量 grep/find 搜索、多条 bash 命令",
    "优先用 codemode 写一段 JS",
    "tools.<name>(args)",
    "Promise.allSettled",
    "中间工具结果不进入上下文，可减少单步 LLM 往返",
  ]) {
    assert.ok(prompt.includes(phrase), `${phrase} stays in the focus guidance`)
  }
  assert.match(prompt, /多文件 read、批量 grep\/find 搜索、多条 bash 命令/u)
  assert.match(prompt, /优先用 codemode 写一段 JS/u)
  assert.match(prompt, /中间工具结果不进入上下文，可减少单步 LLM 往返/u)
})

test("focus guidance prefers batch parameters for workers and memory and parallel direct calls", () => {
  const prompt = FOCUS_CODEMODE_AND_BATCH_GUIDANCE
  for (const needle of [
    "dispatch_workers({tasks:[...]})",
    "subagent_wait({jobIds:[...]})",
    "subagent_status({jobIds:[...]})",
    "subagent_stop({jobIds:[...]})",
    "recall(grep 用 patterns 数组 / read 用 ids 数组)",
    "remember(entries 数组)",
    "同一条消息里一起发出",
    "并行执行",
    "避免串行 LLM 往返",
  ]) {
    assert.ok(prompt.includes(needle), `${needle} in the focus batch guidance`)
  }
  assert.equal(prompt.includes("当前任务上下文"), false, "focus guidance stays static")
  assert.equal(prompt.includes("focusMaxConcurrent"), false, "focus guidance stays static")
})

test("worker prompt starts with Code Mode and actively prefers batching in both modes", () => {
  for (const readOnly of [true, false]) {
    const prompt = workerBatchAndCodemodePrompt(readOnly)
    assert.ok(prompt.startsWith("Code Mode："), `readOnly=${readOnly} starts with the Code Mode lead`)
    for (const needle of [
      "多文件 read",
      "批量 grep/find",
      "筛选/聚合大输出",
      "优先用 codemode",
      "tools.<name>(args)",
      "Promise.allSettled",
      "只打印需要的结论",
      "中间工具结果不进入上下文",
      "可减少单步 LLM 往返",
      "只有单文件单条命令才直接调用对应工具",
      "recall(grep 用 patterns 数组 / read 用 ids 数组)",
      "remember(entries 数组)",
      "同一条消息里一起发出",
      "并行执行",
      "避免串行 LLM 往返",
    ]) {
      assert.ok(prompt.includes(needle), `${needle} in worker prompt readOnly=${readOnly}`)
    }
  }
})

test("read-only worker prompt omits bash and edit guidance while full worker includes it", () => {
  const readOnly = workerBatchAndCodemodePrompt(true)
  assert.equal(readOnly.includes("bash"), false, "read-only workers are never pointed at bash")
  assert.equal(/\bedit\b/u.test(readOnly), false, "read-only workers are never pointed at edit")
  assert.equal(readOnly.includes("非只读"), false)

  const full = workerBatchAndCodemodePrompt(false)
  assert.match(full, /多条 bash 命令/u)
  assert.match(full, /多条 bash 检查/u)
  assert.match(full, /互不重叠文件的多文件 edit/u)
  assert.match(full, /对不同文件并行 edit/u)
  assert.match(full, /非只读场景下/u)
})
