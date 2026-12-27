import assert from "node:assert/strict"
import { test } from "node:test"
import { FocusGuardrails } from "../../src/focus/guardrails.ts"
import type { ActorFocusRecord } from "../../src/memory/focus-actor-ledger.ts"
import {
  FOCUS_PROTOCOL_VERSION,
  buildFocusInitialMessage,
  buildFocusSystemPrompt,
  buildSpec,
  focusDispatchLimits,
} from "../../src/focus/service-helpers.ts"
import { FOCUS_WORKER_BATCH_LIMIT, createFocusAgentTools } from "../../src/focus/tools.ts"
import type { FocusToolDeps } from "../../src/focus/tools.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import { createRemoteFocusTools } from "../../src/runtime/focus-tool-bridge.ts"
import { FOCUS_SESSION_EXCLUDED_TOOLS } from "../../src/runtime/focus-session.ts"
import {
  WORKER_READ_ONLY_SYSTEM_PROMPT,
  WORKER_SYSTEM_PROMPT,
  workerSystemAppend,
} from "../../src/runtime/inprocess-worker.ts"
import type { WorkerRunSpec } from "../../src/runtime/inprocess-worker.ts"
import { clearSettingsCache, setSettings } from "../../src/settings/settings.ts"

function focusRecord(): ActorFocusRecord {
  return {
    id: "foc-delegate",
    title: "delegation protocol",
    goal: "prefer workers",
    actorState: "active",
    actorStatus: "idle",
    cwd: "/work/repo",
    repo: "ctrl",
    sessionDir: "/tmp/focus-sessions",
    checks: [{ kind: "command", run: "npm test" }],
    deployRequired: false,
    evidence: [],
    updatedAt: "2026-12-16T00:00:00.000Z",
  }
}

function workerSpec(readOnly: boolean): WorkerRunSpec {
  return {
    jobId: "20260101T000000Z-ffffff",
    cwd: "/work/repo",
    task: "task",
    readOnly,
    sessionDir: "/tmp/worker-sessions",
    logPath: "/tmp/worker.log",
  }
}

test("the focus system prompt is 100% static protocol text", () => {
  const record = focusRecord()
  const prompt = buildFocusSystemPrompt(record)
  assert.match(prompt, new RegExp(`\\[Focus 角色协议 v${FOCUS_PROTOCOL_VERSION}\\]`, "u"))
  assert.ok(prompt.startsWith(`[Focus 角色协议 v${FOCUS_PROTOCOL_VERSION}]\n执行协议：`))
  const staticEnd = prompt.indexOf("历史检索")
  assert.ok(staticEnd > 0)
  for (const needle of [
    "优先派 worker",
    "别自己一把梭",
    "工作目录：Focus 自身在专属工作目录里工作",
    "自动分配的 worktree 槽位",
    "派出的 worker 直接在当前同一工作目录下执行",
    "不再各自另建 git worktree",
    "多个 readOnly:true 侦察/审查 worker 可自由并发",
    "划清互不重叠的文件边界或串行执行",
    "避免互相覆盖",
    "dispatch_workers({tasks:[...]})",
    "在一条消息里并发起 N 个",
    "git worktree",
    "dispatch_subagent",
    "readOnly:true",
    "read/grep/find/ls + search_context/recall/remember",
    "read/bash/edit/write/grep/find/ls + search_context/recall/remember + codemode",
    "交付物与回报格式",
    "改了什么文件",
    "跑了什么测试",
    "证据",
    "未决项",
    "一次提交的 N 个任务全部受理",
    "自动按 FIFO 排队",
    "不会只受理一半、也不报错",
    "subagent_wait",
    "any:true",
    "600000",
    "subagent_status",
    "subagent_status({jobIds:[...]})",
    "subagent_stop({jobIds:[...]})",
    "recall(grep",
    "remember(entries",
    "直接调用工具（不走 codemode）时",
    "合并在同一条消息里一起发出",
    "并行执行",
    "别轮询",
    "legion 的 subagent / vexillatio / legion_output",
    "单一委派入口",
    "focus_report_progress",
    "focus_stage",
    "让用户从卡片知道到哪步",
    "focus_ask_user",
    "focus_submit_completion",
    "codemode",
    "tools.<name>(args)",
    "多文件 read",
    "批量 grep/find",
    "多条 bash 命令",
    "Promise.allSettled",
    "减少单步 LLM 往返",
  ]) {
    assert.ok(prompt.includes(needle), `${needle} in focus prompt`)
  }
  assert.match(prompt, /多文件 read、批量 grep\/find 搜索、多条 bash 命令/u)
  assert.match(prompt, /优先用 codemode 写一段 JS/u)
  assert.match(prompt, /中间工具结果不进入上下文，可减少单步 LLM 往返/u)
  for (const dynamic of [record.id, record.title, record.goal, "npm test", "deployRequired=", "当前任务上下文：", "focusMaxConcurrent"]) {
    assert.equal(prompt.includes(dynamic), false, `${dynamic} must not appear in the static system prompt`)
  }
  const spec = buildSpec(record)
  assert.equal(spec.protocolVersion, FOCUS_PROTOCOL_VERSION)
  assert.equal(spec.systemPrompt, prompt)
})

test("the focus prompt defaults to plain-text deliverables and limits HTML reports", () => {
  const prompt = buildFocusSystemPrompt(focusRecord())
  for (const needle of [
    "交付默认纯文本",
    "默认不写 HTML 报告",
    "小任务（创建/查询/改配置/简单数据操作/小改动等）不要写",
    "只有任务明确需要可视化",
    ".previews/<name>.html",
    "<300KB 自包含",
    "无外链/CDN",
    "关键 id/链接",
    "确实写了报告才附报告链接",
    "不会再有最终回复",
    "必须完整放进 deliverable",
    "查现状/改代码/验证上线/回报",
  ]) {
    assert.ok(prompt.includes(needle), `${needle} in focus prompt`)
  }
  assert.equal(prompt.includes("验证上线/报告"), false)
})

test("different focuses share one byte-identical static system prompt", () => {
  const firstRecord = focusRecord()
  const secondRecord: ActorFocusRecord = {
    ...focusRecord(),
    id: "foc-other",
    title: "other focus",
    goal: "a different goal",
    cwd: "/work/other",
    repo: "other",
    deployRequired: true,
    checks: [],
  }
  const first = buildFocusSystemPrompt(firstRecord)
  const second = buildFocusSystemPrompt(secondRecord)
  assert.equal(first, second)
  assert.equal(Buffer.from(first).toString("hex"), Buffer.from(second).toString("hex"))
  for (const dynamic of [firstRecord.id, firstRecord.title, firstRecord.goal, secondRecord.id, secondRecord.title, secondRecord.goal, "/work/repo", "/work/other"]) {
    assert.equal(second.includes(dynamic), false, `${dynamic} must not appear in the static system prompt`)
  }
  assert.ok(first.includes("历史检索"))
  assert.ok(first.includes("Code Mode"))
  assert.ok(first.includes("focus_submit_completion"))
})

test("buildFocusInitialMessage carries the full dynamic task context and goal", () => {
  const record = focusRecord()
  const message = buildFocusInitialMessage(record, { branch: "focus/12345678", repoRoot: "/work/repo-root" })
  for (const needle of [
    "当前任务上下文：",
    `你是 Focus Agent ${record.id}，标题：${record.title}。`,
    `工作目录：${record.cwd}（仓库 ${record.repo}）（分支 focus/12345678）。`,
    "主仓库路径：/work/repo-root（你和派出的 worker 都在本 worktree 里工作，交付合入主仓库时再合回主分支）。",
    "验收检查：command: npm test；deployRequired=false。",
    "同时在跑的 focus 最多",
    "单个 focus 同时最多",
    "dispatch_workers 单批最多",
    `\n\n目标：\n${record.goal}`,
  ]) {
    assert.ok(message.includes(needle), `${needle} in initial message`)
  }
  const plain = buildFocusInitialMessage({ ...record, repo: undefined })
  assert.ok(plain.includes("工作目录：/work/repo。"))
  assert.equal(plain.includes("主仓库路径："), false)
  const sameRoot = buildFocusInitialMessage({ ...record, cwd: "/work/repo-root" }, { repoRoot: "/work/repo-root" })
  assert.equal(sameRoot.includes("主仓库路径："), false)
  const staged = buildFocusInitialMessage({ ...record, stages: ["调研", "实现", "验收"], stageCurrent: "实现" })
  assert.ok(staged.includes("阶段：调研 → 实现 → 验收"))
  assert.ok(staged.includes("当前阶段 2/3 实现"))
  assert.match(staged, /推进用 focus_stage/u)
})

test("the focus system prompt carries current stage progress and tells the actor to advance with focus_stage", () => {
  const record: ActorFocusRecord = {
    ...focusRecord(),
    stages: ["调研", "实现", "验收"],
    stageCurrent: "实现",
  }
  const prompt = buildFocusSystemPrompt(record)
  assert.match(prompt, /当前阶段：2\/3 实现/u)
  assert.match(prompt, /阶段：调研 → 实现 → 验收/u)
  assert.match(prompt, /推进用 focus_stage/u)
  assert.match(prompt, /advance:true/u)
  assert.match(prompt, /current/u)
  assert.match(prompt, /stages/u)
  assert.match(prompt, /阶段是进度上报/u)
  assert.match(prompt, /2–6 个不重复短名、每个 1–24 个 Unicode 字符/u)
  assert.equal(prompt.includes("每个 1–12 个 Unicode 字符"), false)
  assert.equal(buildSpec(record).systemPrompt, prompt)
})

test("the initial message carries the live concurrency settings instead of hard-coded numbers", () => {
  const db = openMemoryDb(":memory:")
  try {
    setSettings(db, { focusMaxConcurrent: 13, focusMaxPerFocus: 7 })
    const limits = focusDispatchLimits()
    assert.equal(limits.focusMaxConcurrent, 13)
    assert.equal(limits.perFocusLimit, 7)
    assert.equal(limits.batchLimit, 7)
    const message = buildFocusInitialMessage(focusRecord())
    assert.match(message, /focusMaxConcurrent=13/u)
    assert.match(message, /focusMaxPerFocus=7/u)
    assert.match(message, /同时在跑的 focus 最多 13 个/u)
    assert.match(message, /单个 focus 同时最多跑 7 个 worker/u)
    assert.match(message, /dispatch_workers 单批最多 7 个/u)
    assert.match(message, /超出自动排队/u)
    assert.equal(buildFocusSystemPrompt(focusRecord()).includes("focusMaxConcurrent"), false)
    setSettings(db, { focusMaxConcurrent: 12, focusMaxPerFocus: 64 })
    const live = focusDispatchLimits()
    assert.equal(live.batchLimit, 16, "batch cap is the hard 16 when per-focus allows more")
    assert.match(buildFocusInitialMessage(focusRecord()), /dispatch_workers 单批最多 16 个（硬上限 16）/u)
  } finally {
    clearSettingsCache()
    db.close()
  }
})

test("focus tool descriptions tell the model to prefer workers and state the batch constraints", () => {
  const tools = createRemoteFocusTools("foc-1", async () => ({ ok: true, output: "" }))
  const byName = new Map(tools.map((tool) => [tool.name, tool]))
  const dispatchWorkers = byName.get("dispatch_workers")
  assert.ok(dispatchWorkers !== undefined)
  assert.match(dispatchWorkers.description, /PREFER this over doing the work yourself/u)
  assert.match(dispatchWorkers.description, new RegExp(`at most ${FOCUS_WORKER_BATCH_LIMIT} tasks per batch`, "u"))
  assert.match(dispatchWorkers.description, /FIFO queue/u)
  assert.doesNotMatch(dispatchWorkers.description, /whole batch is refused/u)
  assert.match(dispatchWorkers.description, /subagent_wait/u)
  assert.match(dispatchWorkers.description, /deliverable/u)
  assert.match(dispatchWorkers.description, /readOnly:true/u)
  const dispatchSubagent = byName.get("dispatch_subagent")
  assert.ok(dispatchSubagent !== undefined)
  assert.match(dispatchSubagent.description, /Dispatch ONE worker/u)
  assert.match(dispatchSubagent.description, /readOnly:true/u)
  assert.match(dispatchSubagent.description, /shares the focus cwd/u)
  assert.doesNotMatch(dispatchSubagent.description, /own git worktree/u)
  assert.ok(byName.get("search_context") !== undefined, "focus bridge exposes search_context")
  assert.ok(byName.get("search_context")?.description.includes("Default way to recall anything from the past"))
  const wait = byName.get("subagent_wait")
  assert.ok(wait !== undefined)
  assert.match(wait.description, /any:true/u)
  assert.match(wait.description, /timeoutMs/u)
  assert.match(wait.description, /600000/u)
  assert.match(wait.description, /subagent_status/u)
  assert.match(wait.description, /polling/u)
  const taskParam = (dispatchWorkers.parameters as { properties?: { tasks?: { items?: { properties?: { task?: { description?: string } } } } } })
    .properties?.tasks?.items?.properties?.task?.description
  assert.match(String(taskParam), /deliverable/u)

  const stageTool = byName.get("focus_stage")
  assert.ok(stageTool !== undefined)
  assert.match(stageTool.description, /advance:true/u)
  assert.match(stageTool.description, /current/u)
  assert.match(stageTool.description, /stages/u)
  assert.match(stageTool.description, /proactively/u)
  assert.match(stageTool.description, /progress reporting/u)

  const specs = createFocusAgentTools({ guardrails: new FocusGuardrails() } as unknown as FocusToolDeps)
  const specByName = new Map(specs.map((tool) => [tool.name, tool]))
  const serverWorkers = specByName.get("dispatch_workers")
  assert.ok(serverWorkers !== undefined)
  assert.match(serverWorkers.description, /PREFER this over doing the work yourself/u)
  assert.match(serverWorkers.description, new RegExp(`Accepts up to ${FOCUS_WORKER_BATCH_LIMIT} items`, "u"))
  assert.match(serverWorkers.description, /FIFO queue/u)
  assert.doesNotMatch(serverWorkers.description, /whole batch is refused/u)
  const serverWait = specByName.get("subagent_wait")
  assert.ok(serverWait !== undefined)
  assert.match(serverWait.description, /subagent_status/u)
  assert.match(serverWait.description, /polling/u)

  const status = byName.get("subagent_status")
  assert.ok(status !== undefined)
  const statusProps = (status.parameters as { properties?: Record<string, Record<string, unknown>> }).properties
  assert.equal(statusProps?.jobIds?.type, "array")
  assert.match(status.description, /jobIds/u)
  const stop = byName.get("subagent_stop")
  assert.ok(stop !== undefined)
  const stopProps = (stop.parameters as { properties?: Record<string, Record<string, unknown>> }).properties
  assert.equal(stopProps?.jobIds?.type, "array")
  assert.match(stop.description, /jobIds/u)
  const stopRequired = (stop.parameters as { required?: string[] }).required ?? []
  assert.equal(stopRequired.includes("jobId"), false, "subagent_stop must not require a single jobId")

  const serverStatus = specByName.get("subagent_status")
  assert.ok(serverStatus !== undefined)
  const serverStatusProps = serverStatus.parameters.properties as Record<string, Record<string, unknown>>
  assert.equal(serverStatusProps.jobIds?.type, "array")
  assert.match(serverStatus.description, /jobIds/u)
  const serverStop = specByName.get("subagent_stop")
  assert.ok(serverStop !== undefined)
  const serverStopProps = serverStop.parameters.properties as Record<string, Record<string, unknown>>
  assert.equal(serverStopProps.jobIds?.type, "array")
  assert.match(serverStop.description, /jobIds/u)
  const serverStopRequired = Array.isArray(serverStop.parameters.required) ? serverStop.parameters.required : []
  assert.equal(serverStopRequired.includes("jobId"), false, "subagent_stop must not require a single jobId")
})

test("focus tool descriptions tell workers and completion to default to plain text", () => {
  const tools = createRemoteFocusTools("foc-1", async () => ({ ok: true, output: "" }))
  const byName = new Map(tools.map((tool) => [tool.name, tool]))
  const dispatchSubagent = byName.get("dispatch_subagent")
  assert.ok(dispatchSubagent !== undefined)
  assert.match(dispatchSubagent.description, /plain-text report format/u)
  assert.match(dispatchSubagent.description, /no HTML report by default/u)
  const submit = byName.get("focus_submit_completion")
  assert.ok(submit !== undefined)
  assert.match(submit.description, /plain text by default/u)
  assert.match(submit.description, /intelligent-ui fence must be inside deliverable/u)
  assert.match(submit.description, /no separate final reply/u)
  const submitDeliverable = String(
    (submit.parameters as { properties?: Record<string, Record<string, unknown>> }).properties?.deliverable?.description ?? "",
  )
  assert.match(submitDeliverable, /plain text by default/u)
  assert.match(submitDeliverable, /intelligent-ui fence/u)
  assert.match(submitDeliverable, /no later final reply/u)
  assert.match(submitDeliverable, /\.previews\/\*\.html/u)
})

test("focus sessions keep the pi-legion delegation tools excluded as defense in depth", () => {
  assert.deepEqual([...FOCUS_SESSION_EXCLUDED_TOOLS], ["subagent", "vexillatio", "legion_output"])
})

test("workers get the unified worker prompt with the report format and the read-only rule", () => {
  const full = workerSystemAppend(workerSpec(false))
  assert.ok(full.startsWith(WORKER_SYSTEM_PROMPT))
  for (const needle of [
    "focus 派出的 worker",
    "回报默认纯文本",
    "不写 HTML 报告",
    ".previews/<name>.html",
    "<300KB 自包含",
    "共用同一个工作目录",
    "不要切换 git 分支",
    "改了什么文件",
    "跑了什么测试",
    "证据",
    "未决项",
  ]) {
    assert.ok(full.includes(needle), `${needle} in worker prompt`)
  }
  assert.equal(full.includes(WORKER_READ_ONLY_SYSTEM_PROMPT), false)
  const readOnly = workerSystemAppend(workerSpec(true))
  assert.ok(readOnly.includes(WORKER_READ_ONLY_SYSTEM_PROMPT))
  assert.match(readOnly, /只读侦察/u)
  assert.match(readOnly, /禁止修改任何文件/u)
  assert.equal(readOnly.includes("scout 角色纪律"), false)
  assert.match(readOnly, /Code Mode/u)
  assert.match(full, /Code Mode/u)
})
