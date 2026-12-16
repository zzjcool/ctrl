import assert from "node:assert/strict"
import { test } from "node:test"
import type { ResourceLoader } from "@earendil-works/pi-coding-agent"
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
import {
  FOCUS_EXCLUDED_SKILLS,
  FOCUS_SESSION_EXCLUDED_TOOLS,
  stripLegionDelegationSections,
  withFocusDelegationFilter,
} from "../../src/runtime/focus-session.ts"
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

test("the focus prompt leads with delegation-first rules and the versioned header", () => {
  const prompt = buildFocusSystemPrompt(focusRecord())
  assert.match(prompt, new RegExp(`\\[Focus 角色协议 v${FOCUS_PROTOCOL_VERSION}\\]`, "u"))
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
  ]) {
    assert.ok(prompt.includes(needle), `${needle} in focus prompt`)
  }
  const spec = buildSpec(focusRecord())
  assert.equal(spec.protocolVersion, FOCUS_PROTOCOL_VERSION)
  assert.equal(spec.systemPrompt, prompt)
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

test("focus sessions exclude the pi-legion delegation tools and strip their instructions", () => {
  assert.deepEqual([...FOCUS_SESSION_EXCLUDED_TOOLS], ["subagent", "vexillatio", "legion_output"])
  assert.deepEqual([...FOCUS_EXCLUDED_SKILLS], ["pi-legion"])
  const agents = [
    "# 无人值守行为约束",
    "",
    "## 安全",
    "- 禁止 sudo",
    "",
    "## 子 agent 调度（pi-legion 插件）",
    "",
    "- 只读侦察走 vexillatio/scout，写代码走 worker，多阶段交付走 centurion。",
    "",
    "## 并行工具调用",
    "",
    "- 批量读文件",
  ].join("\n")
  const stripped = stripLegionDelegationSections(agents)
  assert.ok(stripped.includes("禁止 sudo"), "unrelated sections survive")
  assert.ok(stripped.includes("批量读文件"), "later sections survive")
  assert.equal(stripped.includes("vexillatio"), false)
  assert.equal(stripped.includes("pi-legion"), false)
  assert.equal(stripLegionDelegationSections("## 子 agent 调度（pi-legion 插件）\n- only this"), "")

  const loader = {
    getExtensions: () => ({ extensions: [], errors: [] }),
    getSkills: () => ({
      skills: [
        { name: "pi-legion", description: "vexillatio everywhere", filePath: "/s/SKILL.md", baseDir: "/s", sourceInfo: {}, disableModelInvocation: false },
        { name: "agent-browser", description: "browser", filePath: "/b/SKILL.md", baseDir: "/b", sourceInfo: {}, disableModelInvocation: false },
      ],
      diagnostics: [],
    }),
    getPrompts: () => ({ prompts: [], diagnostics: [] }),
    getThemes: () => ({ themes: [], diagnostics: [] }),
    getAgentsFiles: () => ({ agentsFiles: [{ path: "/root/.pi/agent/AGENTS.md", content: agents }] }),
    getSystemPrompt: () => undefined,
    getSystemPromptSource: () => undefined,
    getAppendSystemPrompt: () => [],
    getAppendSystemPromptSources: () => [],
    extendResources: () => undefined,
    reload: async () => undefined,
  } as unknown as ResourceLoader
  const filtered = withFocusDelegationFilter(loader)
  assert.deepEqual(filtered.getSkills().skills.map((skill) => skill.name), ["agent-browser"])
  const files = filtered.getAgentsFiles().agentsFiles
  assert.equal(files.length, 1)
  assert.equal(files[0]?.content.includes("vexillatio"), false)
  assert.ok(files[0]?.content.includes("批量读文件"))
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
