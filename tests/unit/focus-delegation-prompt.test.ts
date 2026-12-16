import assert from "node:assert/strict"
import { test } from "node:test"
import { FocusGuardrails } from "../../src/focus/guardrails.ts"
import type { ActorFocusRecord } from "../../src/memory/focus-actor-ledger.ts"
import {
  FOCUS_PROTOCOL_VERSION,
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

test("the focus prompt leads with the static protocol and appends dynamic context last", () => {
  const record = focusRecord()
  const prompt = buildFocusSystemPrompt(record)
  assert.match(prompt, new RegExp(`\\[Focus 角色协议 v${FOCUS_PROTOCOL_VERSION}\\]`, "u"))
  assert.ok(prompt.startsWith(`[Focus 角色协议 v${FOCUS_PROTOCOL_VERSION}]\n执行协议：`))
  const staticEnd = prompt.indexOf("共享记忆")
  assert.ok(staticEnd > 0)
  for (const marker of [
    "当前任务上下文：",
    `你是 Focus Agent ${record.id}`,
    `目标：${record.goal}`,
    "全机器 focus worker 并发 ≤",
  ]) {
    assert.ok(prompt.indexOf(marker) > staticEnd, `${marker} after static protocol`)
  }
  for (const needle of [
    "优先派 worker",
    "别自己一把梭",
    "dispatch_workers({tasks:[...]})",
    "在一条消息里并发起 N 个",
    "git worktree",
    "dispatch_subagent",
    "readOnly:true",
    "read/grep/find/ls + recall/remember",
    "read/bash/edit/write/grep/find/ls + recall/remember + codemode",
    "交付物与回报格式",
    "改了什么文件",
    "跑了什么测试",
    "证据",
    "未决项",
    "整批被拒",
    "把批次拆小",
    "subagent_wait",
    "any:true",
    "600000",
    "subagent_status",
    "别轮询",
    "legion 的 subagent / vexillatio / legion_output",
    "单一委派入口",
    "focus_report_progress",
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
  const spec = buildSpec(record)
  assert.equal(spec.protocolVersion, FOCUS_PROTOCOL_VERSION)
  assert.equal(spec.systemPrompt, prompt)
})

test("focus prompts share one static protocol prefix before their dynamic context", () => {
  const first = buildFocusSystemPrompt(focusRecord())
  const second = buildFocusSystemPrompt({
    ...focusRecord(),
    id: "foc-other",
    title: "other focus",
    goal: "a different goal",
    cwd: "/work/other",
    repo: "other",
    deployRequired: true,
    checks: [],
  })
  const firstDynamic = first.indexOf("当前任务上下文：")
  assert.ok(firstDynamic > 0)
  assert.equal(second.indexOf("当前任务上下文："), firstDynamic)
  const sharedPrefix = first.slice(0, firstDynamic)
  assert.equal(second.slice(0, firstDynamic), sharedPrefix)
  assert.ok(sharedPrefix.includes("共享记忆"))
  assert.ok(sharedPrefix.includes("Code Mode"))
  assert.ok(sharedPrefix.includes("focus_submit_completion"))
  assert.notEqual(first.slice(firstDynamic), second.slice(firstDynamic))
})

test("the prompt carries the live concurrency settings instead of hard-coded numbers", () => {
  const db = openMemoryDb(":memory:")
  try {
    setSettings(db, { focusMaxConcurrent: 13, focusMaxPerFocus: 7, maxWorkers: 9 })
    const limits = focusDispatchLimits()
    assert.equal(limits.focusMaxConcurrent, 13)
    assert.equal(limits.maxWorkers, 9)
    assert.equal(limits.globalLimit, 9)
    assert.equal(limits.perFocusLimit, 7)
    assert.equal(limits.batchLimit, 7)
    const prompt = buildFocusSystemPrompt(focusRecord())
    assert.match(prompt, /focusMaxConcurrent=13/u)
    assert.match(prompt, /maxWorkers=9/u)
    assert.match(prompt, /focusMaxPerFocus=7/u)
    assert.match(prompt, /全机器 focus worker 并发 ≤ 9/u)
    assert.match(prompt, /单个 focus 同时最多 7 个/u)
    assert.match(prompt, /单批最多 7 个/u)
    setSettings(db, { focusMaxConcurrent: 12, focusMaxPerFocus: 64, maxWorkers: 48 })
    const live = focusDispatchLimits()
    assert.equal(live.globalLimit, 12)
    assert.equal(live.batchLimit, 12)
    assert.match(buildFocusSystemPrompt(focusRecord()), /单批最多 12 个（硬上限 16）/u)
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
  assert.match(dispatchWorkers.description, /whole batch is refused/u)
  assert.match(dispatchWorkers.description, /subagent_wait/u)
  assert.match(dispatchWorkers.description, /deliverable/u)
  assert.match(dispatchWorkers.description, /readOnly:true/u)
  const dispatchSubagent = byName.get("dispatch_subagent")
  assert.ok(dispatchSubagent !== undefined)
  assert.match(dispatchSubagent.description, /Dispatch ONE worker/u)
  assert.match(dispatchSubagent.description, /readOnly:true/u)
  assert.match(dispatchSubagent.description, /git worktree/u)
  assert.match(dispatchSubagent.description, /report format/u)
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

  const specs = createFocusAgentTools({ guardrails: new FocusGuardrails() } as unknown as FocusToolDeps)
  const specByName = new Map(specs.map((tool) => [tool.name, tool]))
  const serverWorkers = specByName.get("dispatch_workers")
  assert.ok(serverWorkers !== undefined)
  assert.match(serverWorkers.description, /PREFER this over doing the work yourself/u)
  assert.match(serverWorkers.description, new RegExp(`Accepts up to ${FOCUS_WORKER_BATCH_LIMIT} items`, "u"))
  assert.match(serverWorkers.description, /whole batch is refused/u)
  const serverWait = specByName.get("subagent_wait")
  assert.ok(serverWait !== undefined)
  assert.match(serverWait.description, /subagent_status/u)
  assert.match(serverWait.description, /polling/u)
})

test("focus sessions keep the pi-legion delegation tools excluded as defense in depth", () => {
  assert.deepEqual([...FOCUS_SESSION_EXCLUDED_TOOLS], ["subagent", "vexillatio", "legion_output"])
})

test("workers get the unified worker prompt with the report format and the read-only rule", () => {
  const full = workerSystemAppend(workerSpec(false))
  assert.ok(full.startsWith(WORKER_SYSTEM_PROMPT))
  for (const needle of ["focus 派出的 worker", "git worktree", "改了什么文件", "跑了什么测试", "证据", "未决项"]) {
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
