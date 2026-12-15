import assert from "node:assert/strict"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import type { ToolContext, ToolSpec } from "../../src/engine/types.ts"
import type { DatabaseSync } from "node:sqlite"
import { createSqliteAgentMemory } from "../../src/memory/agent-memory.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import { getMemory } from "../../src/memory/memories.ts"
import type { FocusBudgetVerdict } from "../../src/kernel/focus/actor-state.ts"
import { NO_DEPLOY_CHECK, type FocusCheck } from "../../src/kernel/focus/checks.ts"
import { FocusGuardrails } from "../../src/focus/guardrails.ts"
import {
  FOCUS_AGENT_TOOL_NAMES,
  createFocusAgentTools,
  type ChecksGateVerdict,
  type FocusToolDeps,
  type SubagentDispatchRequest,
  type SubagentStatusView,
} from "../../src/focus/tools.ts"
import { verifyChecksGate } from "../../src/server/focus-verify.ts"
import type { CommandResult, RunCommandFn } from "../../src/selfedit/git.ts"
import { rmTreeSync } from "../support/scratch.ts"

const CTX: ToolContext = { cwd: "/tmp", allowBash: false, timeoutMs: 0, maxOutputChars: 0 }

function commandResult(ok: boolean, code: number): CommandResult {
  return { ok, code, signal: null, stdout: ok ? "all green" : "boom", stderr: ok ? "" : "err", timedOut: false }
}

function fakeRun(result: CommandResult): RunCommandFn {
  return async () => result
}

function answeringFetch(body = "timeline", status = 200): typeof fetch {
  return (async () => new Response(body, { status })) as unknown as typeof fetch
}

interface Harness {
  deps: FocusToolDeps
  tools: ToolSpec[]
  tool(name: string): ToolSpec
  calls: {
    dispatches: SubagentDispatchRequest[]
    stops: Array<{ jobId: string; reason?: string }>
    progress: Array<{ stage?: string; summary: string }>
    asks: Array<{ question: string; options?: string[] }>
    verified: Array<{ summary: string; evidence: string[]; deliverable: string }>
    human: Array<{ summary: string; reason: string; deliverable: string }>
    budgets: FocusBudgetVerdict[]
  }
  state: { value: string }
}

interface HarnessOptions {
  focusId?: string
  cwd?: string
  checks?: readonly FocusCheck[]
  deployRequired?: boolean
  guardrails?: FocusGuardrails
  tokens?: number
  steps?: number
  globalTokens?: number
  maxTokens?: number
  maxSteps?: number
  globalMaxTokens?: number
  run?: RunCommandFn
  fetchImpl?: typeof fetch
  dispatchReply?: { ok: boolean; jobId?: string; id?: string; output?: string }
  views?: SubagentStatusView[]
  stopReply?: { ok: boolean; detail: string }
  memoryDb?: DatabaseSync
}

function harness(options: HarnessOptions = {}): Harness {
  const cwd = options.cwd ?? mkdtempSync(join(tmpdir(), "focus-tools-"))
  const calls: Harness["calls"] = {
    dispatches: [],
    stops: [],
    progress: [],
    asks: [],
    verified: [],
    human: [],
    budgets: [],
  }
  const state = { value: "active" }
  const guardrails = options.guardrails ?? new FocusGuardrails()
  const views = options.views ?? []
  const deps: FocusToolDeps = {
    focusId: options.focusId ?? "focus-a",
    cwd, ...(options.memoryDb === undefined ? {} : { memoryDb: options.memoryDb }),
    repo: "repo",
    checks: options.checks ?? [],
    deployRequired: options.deployRequired ?? false,
    guardrails,
    usage: () => ({
      tokens: options.tokens ?? 0,
      steps: options.steps ?? 0,
      globalTokens: options.globalTokens ?? 0,
    }),
    limits: {
      ...(options.maxTokens === undefined ? {} : { maxTokens: options.maxTokens }),
      ...(options.maxSteps === undefined ? {} : { maxSteps: options.maxSteps }),
      ...(options.globalMaxTokens === undefined ? {} : { globalMaxTokens: options.globalMaxTokens }),
    },
    dispatchSubagent: async (input) => {
      calls.dispatches.push(input)
      return options.dispatchReply ?? { ok: true, jobId: "job-new", output: "started" }
    },
    readSubagent: (jobId) => (jobId === undefined ? views : views.filter((view) => view.jobId === jobId || view.id === jobId)),
    stopSubagent: async (jobId, reason) => {
      calls.stops.push({ jobId, ...(reason === undefined ? {} : { reason }) })
      return options.stopReply ?? { ok: true, detail: `stopped ${jobId}` }
    },
    verifyChecks: async (checks, opts): Promise<ChecksGateVerdict> =>
      await verifyChecksGate(checks, {
        cwd: opts.cwd,
        deployRequired: opts.deployRequired,
        run: options.run ?? fakeRun(commandResult(true, 0)),
        fetchImpl: options.fetchImpl ?? answeringFetch(),
      }),
    onProgress: (input) => {
      calls.progress.push(input)
    },
    onAskUser: async (input) => {
      calls.asks.push(input)
      state.value = "waiting_human"
      return { questionId: "q-1" }
    },
    onVerifiedDone: async (input) => {
      calls.verified.push(input)
      state.value = "done"
    },
    onNeedsHumanReview: async (input) => {
      calls.human.push(input)
      state.value = "waiting_human"
    },
    onBudgetExceeded: async (verdict) => {
      calls.budgets.push(verdict)
    },
  }
  const tools = createFocusAgentTools(deps)
  return {
    deps,
    tools,
    tool: (name) => {
      const found = tools.find((tool) => tool.name === name)
      assert.ok(found, `missing tool ${name}`)
      return found
    },
    calls,
    state,
  }
}

test("createFocusAgentTools exposes the controlled focus tools plus shared recall and remember", () => {
  const h = harness()
  assert.deepEqual(h.tools.map((tool) => tool.name), [...FOCUS_AGENT_TOOL_NAMES])
  assert.deepEqual([...FOCUS_AGENT_TOOL_NAMES], [
    "dispatch_subagent",
    "subagent_status",
    "subagent_stop",
    "focus_report_progress",
    "focus_ask_user",
    "focus_submit_completion",
    "recall",
    "remember",
  ])
  for (const tool of h.tools) {
    assert.equal(typeof tool.execute, "function")
    assert.equal(tool.parameters.additionalProperties, false)
  }
})

test("focus remember and recall share the memory db and carry the focus origin", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const h = harness({ focusId: "foc-memory-1", memoryDb: db })
    const written = await h.tool("remember").execute(
      { kind: "lesson", text: "focus 写下的共享教训", tags: ["focus"], salience: 0.8 },
      CTX,
    )
    assert.equal(written.ok, true, written.output)
    const entry = JSON.parse(written.output) as { id: string; origin?: string; kind: string; salience: number }
    assert.equal(entry.kind, "lesson")
    assert.equal(entry.salience, 0.8)
    assert.equal(entry.origin, "focus:foc-memory-1")
    assert.equal(getMemory(db, entry.id)?.origin, "focus:foc-memory-1")

    const main = createSqliteAgentMemory({ db, origin: "main" })
    const mainEntry = main.remember({ kind: "decision", text: "main 写下的共享决策" })
    const recalled = await h.tool("recall").execute({ mode: "grep", pattern: "共享决策" }, CTX)
    assert.equal(recalled.ok, true, recalled.output)
    assert.ok(recalled.output.includes(mainEntry.id), recalled.output)

    const own = await h.tool("recall").execute({ mode: "read", ids: [entry.id] }, CTX)
    assert.match(own.output, /origin focus:foc-memory-1/u)
  } finally {
    db.close()
  }
})

test("non-deploy checks pass and the completion tool records done with evidence", async () => {
  const home = mkdtempSync(join(tmpdir(), "focus-tools-pass-"))
  try {
    writeFileSync(join(home, "artifact.txt"), "ready", "utf8")
    const checks: FocusCheck[] = [
      { kind: "command", run: "npm test" },
      { kind: "file", path: "artifact.txt", expect: "ready" },
    ]
    const h = harness({ cwd: home, checks, deployRequired: false })
    const result = await h.tool("focus_submit_completion").execute(
      { summary: "all done", deliverable: "## 做了什么\n- 修好测试\n- 产物：`src/focus/tools.ts`" },
      CTX,
    )
    assert.equal(result.ok, true, result.output)
    assert.equal(h.state.value, "done")
    assert.equal(h.calls.verified.length, 1)
    assert.equal(h.calls.verified[0]?.summary, "all done")
    assert.equal(h.calls.verified[0]?.deliverable, "## 做了什么\n- 修好测试\n- 产物：`src/focus/tools.ts`")
    assert.equal(h.calls.verified[0]?.evidence.length, 2)
    assert.ok(h.calls.verified[0]?.evidence.some((line) => line.includes("check:command:ok")))
    assert.ok(h.calls.verified[0]?.evidence.some((line) => line.includes("check:file:ok")))
  } finally {
    rmTreeSync(home)
  }
})

test("a deploy focus is refused when the deploy check is missing", async () => {
  const h = harness({ checks: [{ kind: "command", run: "npm test" }], deployRequired: true })
  const result = await h.tool("focus_submit_completion").execute({ summary: "done", deliverable: "done" }, CTX)
  assert.equal(result.ok, false)
  assert.match(result.output, new RegExp(NO_DEPLOY_CHECK, "u"))
  assert.equal(h.calls.verified.length, 0)
  assert.equal(h.state.value, "active")
})

test("a deploy focus with a passing deploy check lands done", async () => {
  const checks: FocusCheck[] = [{ kind: "deploy", url: "http://127.0.0.1:7333/app.js", expect: "timeline" }]
  const h = harness({ checks, deployRequired: true, fetchImpl: answeringFetch("timeline", 200) })
  const result = await h.tool("focus_submit_completion").execute({ summary: "deployed", deliverable: "deployed" }, CTX)
  assert.equal(result.ok, true, result.output)
  assert.equal(h.state.value, "done")
  assert.ok(h.calls.verified[0]?.evidence.some((line) => line.startsWith("deploy:")))
})

test("no machine checks parks the focus in waiting_human", async () => {
  const h = harness({ checks: [], deployRequired: false })
  const verdict = await verifyChecksGate([], { cwd: h.deps.cwd, deployRequired: false })
  assert.deepEqual(verdict, { passed: false, outcomes: [], evidence: [], requiresHumanReview: true })
  const result = await h.tool("focus_submit_completion").execute({ summary: "finished", deliverable: "finished" }, CTX)
  assert.equal(result.ok, true, result.output)
  assert.equal(h.state.value, "waiting_human")
  assert.equal(h.calls.human.length, 1)
  assert.equal(h.calls.human[0]?.deliverable, "finished")
  assert.equal(h.calls.verified.length, 0)
})

test("a failed check keeps the focus active and returns precise failure details", async () => {
  const checks: FocusCheck[] = [{ kind: "command", run: "npm test" }]
  const h = harness({ checks, deployRequired: false, run: fakeRun(commandResult(false, 1)) })
  const result = await h.tool("focus_submit_completion").execute({ summary: "tried", deliverable: "tried" }, CTX)
  assert.equal(result.ok, false)
  assert.match(result.output, /npm test/u)
  assert.match(result.output, /exit=1/u)
  assert.match(result.output, /验收未通过/u)
  assert.equal(h.calls.verified.length, 0)
  assert.equal(h.state.value, "active")
})

test("focus_submit_completion requires a non-empty deliverable before any check runs", async () => {
  const h = harness({ checks: [{ kind: "command", run: "npm test" }] })
  const missing = await h.tool("focus_submit_completion").execute({ summary: "done" }, CTX)
  assert.equal(missing.ok, false)
  assert.match(missing.output, /deliverable is required/u)
  const blank = await h.tool("focus_submit_completion").execute({ summary: "done", deliverable: "   " }, CTX)
  assert.equal(blank.ok, false)
  assert.match(blank.output, /deliverable must be a non-empty string/u)
  assert.equal(h.calls.verified.length, 0)
  assert.equal(h.state.value, "active")
})

test("focus_ask_user requires a question, records options and enters waiting_human", async () => {
  const h = harness()
  const bad = await h.tool("focus_ask_user").execute({ question: "  " }, CTX)
  assert.equal(bad.ok, false)
  assert.equal(h.calls.asks.length, 0)
  const result = await h
    .tool("focus_ask_user")
    .execute({ question: "Ship now?", options: ["yes", "no"] }, CTX)
  assert.equal(result.ok, true, result.output)
  assert.match(result.output, /q-1/u)
  assert.equal(h.state.value, "waiting_human")
  assert.deepEqual(h.calls.asks, [{ question: "Ship now?", options: ["yes", "no"] }])
})

test("focus_report_progress validates and updates stage plus summary", async () => {
  const h = harness()
  const missing = await h.tool("focus_report_progress").execute({}, CTX)
  assert.equal(missing.ok, false)
  const result = await h.tool("focus_report_progress").execute({ stage: "verify", summary: "tests running" }, CTX)
  assert.equal(result.ok, true, result.output)
  assert.deepEqual(h.calls.progress, [{ stage: "verify", summary: "tests running" }])
})

test("dispatch_subagent hard-stops on focus tokens, focus steps and global tokens", async () => {
  for (const scenario of [
    { tokens: 100, maxTokens: 100, scope: "focus_tokens" },
    { steps: 3, maxSteps: 3, scope: "focus_steps" },
    { globalTokens: 500, globalMaxTokens: 500, scope: "global_tokens" },
  ]) {
    const h = harness(scenario)
    const result = await h.tool("dispatch_subagent").execute({ task: "do work" }, CTX)
    assert.equal(result.ok, false, scenario.scope)
    assert.match(result.output, /预算熔断/u)
    assert.equal(h.calls.dispatches.length, 0)
    assert.equal(h.calls.budgets.length, 1)
    assert.equal(h.calls.budgets[0]?.scope, scenario.scope)
  }
})

test("dispatch_subagent sends a non-nested leaf with the focus cwd and tracks its slot", async () => {
  const h = harness({ focusId: "focus-a", cwd: "/work/focus-a" })
  const result = await h.tool("dispatch_subagent").execute({ task: "inspect files", role: "scout" }, CTX)
  assert.equal(result.ok, true, result.output)
  assert.equal(h.calls.dispatches.length, 1)
  const request = h.calls.dispatches[0] as SubagentDispatchRequest
  assert.equal(request.task, "inspect files")
  assert.equal(request.cwd, "/work/focus-a")
  assert.equal(request.focusId, "focus-a")
  assert.equal(request.leaf, true)
  assert.equal(request.nested, false)
  assert.equal(request.role, "scout")
  assert.equal(h.deps.guardrails.scopes.ownsSubagent("focus-a", "job-new"), true)
  const nestedRole = await h.tool("dispatch_subagent").execute({ task: "split", role: "centurion" }, CTX)
  assert.equal(nestedRole.ok, false)
  assert.equal(h.calls.dispatches.length, 1)
})

test("dispatch_subagent refuses once global or per-focus concurrency is exhausted", async () => {
  const globalGuard = new FocusGuardrails({ maxConcurrent: 1, maxPerFocus: 1 })
  const globalH = harness({ guardrails: globalGuard })
  assert.equal((await globalH.tool("dispatch_subagent").execute({ task: "one" }, CTX)).ok, true)
  const second = await globalH.tool("dispatch_subagent").execute({ task: "two" }, CTX)
  assert.equal(second.ok, false)
  assert.match(second.output, /global subagent concurrency limit/u)
  assert.equal(globalH.calls.dispatches.length, 1)
  const focusGuard = new FocusGuardrails({ maxConcurrent: 4, maxPerFocus: 1 })
  const focusH = harness({ guardrails: focusGuard })
  assert.equal((await focusH.tool("dispatch_subagent").execute({ task: "one" }, CTX)).ok, true)
  const over = await focusH.tool("dispatch_subagent").execute({ task: "two" }, CTX)
  assert.equal(over.ok, false)
  assert.match(over.output, /focus focus-a subagent limit/u)
})

test("subagent status and stop enforce focus scope isolation", async () => {
  const guardrails = new FocusGuardrails({ maxConcurrent: 4, maxPerFocus: 2 })
  guardrails.scopes.acquire("focus-a", "job-a")
  guardrails.scopes.acquire("focus-b", "job-b")
  const views: SubagentStatusView[] = [
    { jobId: "job-a", focusId: "focus-a", state: "running" },
    { jobId: "job-b", focusId: "focus-b", state: "running" },
  ]
  const h = harness({ focusId: "focus-a", guardrails, views })
  const foreignStatus = await h.tool("subagent_status").execute({ jobId: "job-b" }, CTX)
  assert.equal(foreignStatus.ok, false)
  assert.match(foreignStatus.output, /does not belong to focus focus-a/u)
  const ownStatus = await h.tool("subagent_status").execute({ jobId: "job-a" }, CTX)
  assert.equal(ownStatus.ok, true, ownStatus.output)
  assert.match(ownStatus.output, /job-a/u)
  assert.doesNotMatch(ownStatus.output, /job-b/u)
  const list = await h.tool("subagent_status").execute({}, CTX)
  assert.equal(list.ok, true, list.output)
  assert.match(list.output, /job-a/u)
  assert.doesNotMatch(list.output, /job-b/u)
  const foreignStop = await h.tool("subagent_stop").execute({ jobId: "job-b" }, CTX)
  assert.equal(foreignStop.ok, false)
  assert.equal(h.calls.stops.length, 0)
  assert.equal(guardrails.scopes.ownsSubagent("focus-b", "job-b"), true)
  const ownStop = await h.tool("subagent_stop").execute({ jobId: "job-a", reason: "done" }, CTX)
  assert.equal(ownStop.ok, true, ownStop.output)
  assert.deepEqual(h.calls.stops, [{ jobId: "job-a", reason: "done" }])
  assert.equal(guardrails.scopes.ownsSubagent("focus-a", "job-a"), false)
})

test("tools reject malformed and unexpected parameters strictly", async () => {
  const h = harness()
  assert.equal((await h.tool("dispatch_subagent").execute({ task: "x", nested: true }, CTX)).ok, false)
  assert.equal((await h.tool("dispatch_subagent").execute({}, CTX)).ok, false)
  assert.equal((await h.tool("subagent_stop").execute({}, CTX)).ok, false)
  assert.equal((await h.tool("focus_ask_user").execute({ question: "q", options: "yes" }, CTX)).ok, false)
  h.calls.dispatches.length = 0
  const bad = await h.tool("subagent_status").execute({ jobId: "job-b" }, CTX)
  assert.equal(bad.ok, false)
})
