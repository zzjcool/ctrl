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
import { applyFocusStage } from "../../src/focus/stage.ts"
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
  dispatchSubagent?: FocusToolDeps["dispatchSubagent"]
  readSubagent?: FocusToolDeps["readSubagent"]
  views?: SubagentStatusView[]
  stopReply?: { ok: boolean; detail: string }
  memoryDb?: DatabaseSync
}

function stageRecorder(): FocusToolDeps["onStage"] {
  const state: { stages?: string[]; stageCurrent?: string } = {}
  return (input) => {
    const outcome = applyFocusStage(state, input)
    if (!outcome.ok) throw new Error(outcome.error)
    state.stages = outcome.stages
    state.stageCurrent = outcome.current
    return outcome.result
  }
}

function harness(options: HarnessOptions = {}): Harness {
  const cwd = options.cwd ?? mkdtempSync(join(tmpdir(), "focus-tools-"))
  const calls: Harness["calls"] = {
    dispatches: [],
    stops: [],
    progress: [],
    asks: [],
    verified: [],
    budgets: [],
  }
  const state = { value: "active" }
  const guardrails = options.guardrails ?? new FocusGuardrails(), views = options.views ?? []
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
    dispatchSubagent: options.dispatchSubagent ?? (async (input) => {
      calls.dispatches.push(input)
      return options.dispatchReply ?? { ok: true, jobId: "job-new", output: "started" }
    }),
    readSubagent: options.readSubagent ?? ((jobId) => (jobId === undefined ? views : views.filter((view) => view.jobId === jobId || view.id === jobId))),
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
    onStage: stageRecorder(),
    onAskUser: async (input) => {
      calls.asks.push(input)
      state.value = "waiting_human"
      return { questionId: "q-1" }
    },
    onVerifiedDone: async (input) => {
      calls.verified.push(input)
      state.value = "done"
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

test("createFocusAgentTools exposes the controlled focus tools plus search_context, recall and remember", () => {
  const h = harness()
  assert.deepEqual(h.tools.map((tool) => tool.name), [...FOCUS_AGENT_TOOL_NAMES])
  assert.deepEqual([...FOCUS_AGENT_TOOL_NAMES], [
    "dispatch_subagent",
    "dispatch_workers",
    "subagent_wait",
    "subagent_status",
    "subagent_stop",
    "focus_report_progress",
    "focus_stage",
    "focus_ask_user",
    "focus_submit_completion",
    "search_context",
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

test("no machine checks records report-only done from the deliverable and evidence", async () => {
  const h = harness({ checks: [], deployRequired: false })
  const verdict = await verifyChecksGate([], { cwd: h.deps.cwd, deployRequired: false })
  assert.deepEqual(verdict, { passed: true, outcomes: [], evidence: [] })
  const result = await h.tool("focus_submit_completion").execute(
    { summary: "finished", deliverable: "finished report", evidence: ["artifact: report.html"] },
    CTX,
  )
  assert.equal(result.ok, true, result.output)
  assert.match(result.output, /done/u)
  assert.doesNotMatch(result.output, /没有可机器执行的检查/u)
  assert.equal(h.state.value, "done")
  assert.equal(h.calls.verified.length, 1)
  assert.equal(h.calls.verified[0]?.deliverable, "finished report")
  assert.deepEqual(h.calls.verified[0]?.evidence, ["artifact: report.html"])
})

test("no machine checks with deploy_required still fails the deploy gate", async () => {
  const h = harness({ checks: [], deployRequired: true })
  const verdict = await verifyChecksGate([], { cwd: h.deps.cwd, deployRequired: true })
  assert.equal(verdict.passed, false)
  assert.equal(verdict.failureSummary, NO_DEPLOY_CHECK)
  const result = await h.tool("focus_submit_completion").execute({ summary: "done", deliverable: "done" }, CTX)
  assert.equal(result.ok, false)
  assert.match(result.output, new RegExp(NO_DEPLOY_CHECK, "u"))
  assert.equal(h.state.value, "active")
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

test("dispatch_subagent accepts work beyond guard limits because excess queues in the runner", async () => {
  const globalGuard = new FocusGuardrails({ maxConcurrent: 1, maxPerFocus: 1 })
  const globalH = harness({ guardrails: globalGuard })
  assert.equal((await globalH.tool("dispatch_subagent").execute({ task: "one" }, CTX)).ok, true)
  const second = await globalH.tool("dispatch_subagent").execute({ task: "two" }, CTX)
  assert.equal(second.ok, true, second.output)
  assert.equal(globalH.calls.dispatches.length, 2)
  const focusGuard = new FocusGuardrails({ maxConcurrent: 4, maxPerFocus: 1 })
  const focusH = harness({ guardrails: focusGuard })
  assert.equal((await focusH.tool("dispatch_subagent").execute({ task: "one" }, CTX)).ok, true)
  const over = await focusH.tool("dispatch_subagent").execute({ task: "two" }, CTX)
  assert.equal(over.ok, true, over.output)
  assert.equal(focusH.calls.dispatches.length, 2)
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

test("dispatch_subagent forwards readOnly and maps the legacy scout and reviewer roles to it", async () => {
  const h = harness()
  const direct = await h.tool("dispatch_subagent").execute({ task: "recon", readOnly: true }, CTX)
  assert.equal(direct.ok, true, direct.output)
  assert.equal(h.calls.dispatches[0]?.readOnly, true)
  assert.match(direct.output, /readOnly/u)
  const scout = await h.tool("dispatch_subagent").execute({ task: "recon", role: "scout" }, CTX)
  assert.equal(scout.ok, true, scout.output)
  assert.equal(h.calls.dispatches[1]?.readOnly, true)
  const writer = await h.tool("dispatch_subagent").execute({ task: "edit", role: "worker" }, CTX)
  assert.equal(writer.ok, true, writer.output)
  assert.equal(h.calls.dispatches[2]?.readOnly, false)
  const bad = await h.tool("dispatch_subagent").execute({ task: "recon", readOnly: "yes" }, CTX)
  assert.equal(bad.ok, false)
  assert.match(bad.output, /readOnly must be a boolean/u)
})

test("dispatch_workers starts a whole batch at once and tracks one slot per worker", async () => {
  const guardrails = new FocusGuardrails({ maxConcurrent: 8, maxPerFocus: 4 })
  let active = 0
  let peak = 0
  const dispatches: SubagentDispatchRequest[] = []
  const h = harness({
    guardrails,
    dispatchSubagent: async (input) => {
      dispatches.push(input)
      const index = dispatches.length
      active += 1
      peak = Math.max(peak, active)
      await new Promise((resolve) => setTimeout(resolve, 40))
      active -= 1
      return { ok: true, jobId: `job-${index}`, output: `worker ${index}` }
    },
  })
  const started = Date.now()
  const result = await h.tool("dispatch_workers").execute(
    {
      tasks: [
        { task: "first", readOnly: true },
        { task: "second", cwd: "/repo" },
        { task: "third", model: "m-1", thinking: "high" },
      ],
    },
    CTX,
  )
  assert.equal(result.ok, true, result.output)
  assert.ok(Date.now() - started < 110, "all three dispatches overlapped")
  assert.equal(peak, 3, "the batch ran the dispatches concurrently")
  assert.equal(dispatches.length, 3)
  assert.equal(dispatches[0]?.readOnly, true)
  assert.equal(dispatches[0]?.cwd, h.deps.cwd)
  assert.equal(dispatches[1]?.cwd, "/repo")
  assert.equal(dispatches[2]?.model, "m-1")
  assert.equal(dispatches[2]?.thinking, "high")
  for (const id of ["job-1", "job-2", "job-3"]) {
    assert.ok(result.output.includes(id), result.output)
    assert.equal(guardrails.scopes.ownsSubagent("focus-a", id), true)
  }
  assert.equal(guardrails.scopes.activeCount("focus-a"), 3)
  assert.match(result.output, /3 dispatched, 0 failed/u)
})

test("dispatch_workers reports a failed worker dispatch back to the focus agent", async () => {
  const h = harness({
    dispatchSubagent: async (input) => {
      h.calls.dispatches.push(input)
      if (input.task === "bad") return { ok: false, detail: "worker start failed: boom" }
      return { ok: true, jobId: "job-good", output: "started" }
    },
  })
  const result = await h.tool("dispatch_workers").execute(
    { tasks: [{ task: "bad" }, { task: "good" }] },
    CTX,
  )
  assert.equal(result.ok, true, "the successful part of the batch still starts")
  assert.match(result.output, /1 dispatched, 1 failed/u)
  assert.match(result.output, /worker start failed: boom/u, "the worker error is returned to the focus agent")
})

test("dispatch_workers accepts the whole batch beyond the slots and validates its items", async () => {
  const guardrails = new FocusGuardrails({ maxConcurrent: 8, maxPerFocus: 2 })
  let counter = 0
  const h = harness({
    guardrails,
    dispatchSubagent: async (input) => {
      h.calls.dispatches.push(input)
      counter += 1
      return { ok: true, jobId: `job-${counter}`, output: `worker ${counter}` }
    },
  })
  const tooMany = await h.tool("dispatch_workers").execute(
    { tasks: [{ task: "a" }, { task: "b" }, { task: "c" }] },
    CTX,
  )
  assert.equal(tooMany.ok, true, tooMany.output)
  assert.match(tooMany.output, /3 dispatched, 0 failed/u)
  assert.equal(h.calls.dispatches.length, 3, "every item is accepted and queued by the runner")
  const empty = await h.tool("dispatch_workers").execute({ tasks: [] }, CTX)
  assert.equal(empty.ok, false)
  const missing = await h.tool("dispatch_workers").execute({ tasks: [{ cwd: "/tmp" }] }, CTX)
  assert.equal(missing.ok, false)
  assert.match(missing.output, /tasks\[0\]/u)
  const badReadOnly = await h.tool("dispatch_workers").execute({ tasks: [{ task: "a", readOnly: 1 }] }, CTX)
  assert.equal(badReadOnly.ok, false)
  const extra = await h.tool("dispatch_workers").execute({ tasks: [{ task: "a" }], role: "worker" }, CTX)
  assert.equal(extra.ok, false)
  assert.match(extra.output, /unexpected parameter/u)
  const oversized = await h.tool("dispatch_workers").execute(
    { tasks: Array.from({ length: 17 }, (_, index) => ({ task: `t-${index}` })) },
    CTX,
  )
  assert.equal(oversized.ok, false)
  assert.match(oversized.output, /at most 16/u)
  const partial = await h.tool("dispatch_workers").execute({ tasks: [{ task: "a" }, { task: "b" }] }, CTX)
  assert.equal(partial.ok, true, partial.output)
  const full = await h.tool("dispatch_workers").execute({ tasks: [{ task: "c" }] }, CTX)
  assert.equal(full.ok, true, full.output)
})

test("subagent_wait waits for every worker, returns each output and frees the slots", async () => {
  const guardrails = new FocusGuardrails({ maxConcurrent: 8, maxPerFocus: 4 })
  const views: SubagentStatusView[] = [
    { jobId: "job-a", id: "job-a", focusId: "focus-a", state: "running", output: "still going" },
    { jobId: "job-b", id: "job-b", focusId: "focus-a", state: "running", output: "still going" },
  ]
  const h = harness({
    guardrails,
    views,
    dispatchSubagent: async (input) => {
      h.calls.dispatches.push(input)
      return { ok: true, jobId: h.calls.dispatches.length === 1 ? "job-a" : "job-b", output: "started" }
    },
  })
  await h.tool("dispatch_workers").execute({ tasks: [{ task: "a" }, { task: "b" }] }, CTX)
  assert.equal(guardrails.scopes.activeCount("focus-a"), 2)
  const pending = h.tool("subagent_wait").execute({ jobIds: ["job-a", "job-b"], timeoutMs: 2_000 }, CTX)
  setTimeout(() => {
    views[0] = { ...views[0]!, state: "exited", output: "worker a says hi", elapsedMs: 120, worktree: "/tmp/wt-a", branch: "delegate/a" }
    views[1] = { ...views[1]!, state: "failed", output: "worker b broke" }
  }, 60)
  const result = await pending
  assert.equal(result.ok, true, result.output)
  const payload = JSON.parse(result.output) as Record<string, any>
  assert.deepEqual(payload.settled, ["job-a", "job-b"])
  assert.deepEqual(payload.running, [])
  assert.equal(payload.timedOut, false)
  const workers = payload.workers as Array<Record<string, any>>
  assert.equal(workers[0]?.output, "worker a says hi")
  assert.equal(workers[0]?.worktree, "/tmp/wt-a")
  assert.equal(workers[1]?.state, "failed")
  assert.match(String(workers[1]?.output), /worker b broke/u)
  assert.equal(guardrails.scopes.activeCount("focus-a"), 0, "settled workers release their slots")
})

test("subagent_wait any returns on the first settle and the timeout reports still-running workers", async () => {
  const guardrails = new FocusGuardrails({ maxConcurrent: 8, maxPerFocus: 4 })
  const views: SubagentStatusView[] = [
    { jobId: "job-done", id: "job-done", focusId: "focus-a", state: "exited", output: "finished fast" },
    { jobId: "job-slow", id: "job-slow", focusId: "focus-a", state: "running", output: "halfway" },
  ]
  const h = harness({ guardrails, views })
  const anyResult = await h.tool("subagent_wait").execute({ jobIds: ["job-done", "job-slow"], any: true }, CTX)
  assert.equal(anyResult.ok, true, anyResult.output)
  const anyPayload = JSON.parse(anyResult.output) as Record<string, any>
  assert.deepEqual(anyPayload.settled, ["job-done"])
  assert.deepEqual(anyPayload.running, ["job-slow"])
  const timed = await h.tool("subagent_wait").execute({ jobIds: ["job-done", "job-slow"], timeoutMs: 80 }, CTX)
  assert.equal(timed.ok, true, timed.output)
  const timedPayload = JSON.parse(timed.output) as Record<string, any>
  assert.equal(timedPayload.timedOut, true)
  assert.deepEqual(timedPayload.running, ["job-slow"])
  assert.ok(Number(timedPayload.elapsedMs) >= 60, `expected ~80ms wait, got ${String(timedPayload.elapsedMs)}`)
  const both = await h.tool("subagent_wait").execute({ jobIds: ["job-done"], all: true, any: true }, CTX)
  assert.equal(both.ok, false)
  const foreignViews: SubagentStatusView[] = [
    { jobId: "job-x", id: "job-x", focusId: "focus-other", state: "running", output: "" },
  ]
  const other = harness({ views: foreignViews })
  const refused = await other.tool("subagent_wait").execute({ jobIds: ["job-x"], timeoutMs: 100 }, CTX)
  assert.equal(refused.ok, false)
  assert.match(refused.output, /does not belong to focus focus-a/u)
})

test("subagent_wait with no jobIds waits for the focus's active workers", async () => {
  const guardrails = new FocusGuardrails({ maxConcurrent: 8, maxPerFocus: 4 })
  const views: SubagentStatusView[] = [
    { jobId: "job-1", id: "job-1", focusId: "focus-a", state: "running", output: "working" },
  ]
  const h = harness({
    guardrails,
    views,
    dispatchSubagent: async (input) => {
      h.calls.dispatches.push(input)
      return { ok: true, jobId: "job-1", output: "started" }
    },
  })
  await h.tool("dispatch_subagent").execute({ task: "a" }, CTX)
  setTimeout(() => {
    views[0] = { ...views[0]!, state: "exited", output: "done at last" }
  }, 50)
  const result = await h.tool("subagent_wait").execute({ timeoutMs: 2_000 }, CTX)
  assert.equal(result.ok, true, result.output)
  const payload = JSON.parse(result.output) as Record<string, any>
  assert.deepEqual(payload.waited, ["job-1"])
  assert.deepEqual(payload.settled, ["job-1"])
  assert.equal(guardrails.scopes.activeCount("focus-a"), 0)
  const nothing = await h.tool("subagent_wait").execute({}, CTX)
  assert.equal(nothing.ok, true, nothing.output)
  assert.deepEqual(JSON.parse(nothing.output).waited, [])
})

test("subagent_status jobIds inspects only requested owned subagents and refuses foreign batches", async () => {
  const guardrails = new FocusGuardrails({ maxConcurrent: 8, maxPerFocus: 4 })
  guardrails.scopes.acquire("focus-a", "job-a")
  guardrails.scopes.acquire("focus-a", "job-c")
  guardrails.scopes.acquire("focus-b", "job-b")
  const views: SubagentStatusView[] = [
    { jobId: "job-a", focusId: "focus-a", state: "running" },
    { jobId: "job-b", focusId: "focus-b", state: "running" },
    { jobId: "job-c", focusId: "focus-a", state: "exited" },
  ]
  const h = harness({ focusId: "focus-a", guardrails, views })
  const own = await h.tool("subagent_status").execute({ jobIds: ["job-a", "job-c"] }, CTX)
  assert.equal(own.ok, true, own.output)
  const ownViews = JSON.parse(own.output) as SubagentStatusView[]
  assert.deepEqual(ownViews.map((view) => view.jobId), ["job-a", "job-c"])
  assert.doesNotMatch(own.output, /job-b/u)

  const foreign = await h.tool("subagent_status").execute({ jobIds: ["job-a", "job-b"] }, CTX)
  assert.equal(foreign.ok, false)
  assert.match(foreign.output, /subagent job-b does not belong to focus focus-a/u)

  const unowned = await h.tool("subagent_status").execute({ jobIds: ["job-a", "job-ghost"] }, CTX)
  assert.equal(unowned.ok, false)
  assert.match(unowned.output, /subagent job-ghost does not belong to focus focus-a/u)

  const overflow = await h.tool("subagent_status").execute(
    { jobIds: Array.from({ length: 17 }, (_, index) => `job-${index}`) },
    CTX,
  )
  assert.equal(overflow.ok, false)
  assert.match(overflow.output, /at most 16/u)

  const single = await h.tool("subagent_status").execute({ jobId: "job-a" }, CTX)
  assert.equal(single.ok, true, single.output)
  assert.match(single.output, /job-a/u)
})

test("subagent_stop jobIds stops owned subagents concurrently, releases slots and refuses foreign batches", async () => {
  const guardrails = new FocusGuardrails({ maxConcurrent: 8, maxPerFocus: 4 })
  for (const id of ["job-a", "job-b", "job-c"]) guardrails.scopes.acquire("focus-a", id)
  guardrails.scopes.acquire("focus-b", "job-b-other")
  const views: SubagentStatusView[] = [
    { jobId: "job-a", focusId: "focus-a", state: "running" },
    { jobId: "job-b", focusId: "focus-a", state: "running" },
    { jobId: "job-c", focusId: "focus-a", state: "running" },
    { jobId: "job-b-other", focusId: "focus-b", state: "running" },
  ]
  const h = harness({ focusId: "focus-a", guardrails, views })
  const stops: Array<{ jobId: string; reason?: string }> = []
  let active = 0
  let peak = 0
  h.deps.stopSubagent = async (jobId, reason) => {
    stops.push({ jobId, ...(reason === undefined ? {} : { reason }) })
    active += 1
    peak = Math.max(peak, active)
    await new Promise((resolve) => setTimeout(resolve, 40))
    active -= 1
    return { ok: true, detail: `stopped ${jobId}` }
  }
  const started = Date.now()
  const result = await h.tool("subagent_stop").execute({ jobIds: ["job-a", "job-c"], reason: "cleanup" }, CTX)
  assert.equal(result.ok, true, result.output)
  assert.ok(Date.now() - started < 110, "the batch stops overlapped")
  assert.equal(peak, 2)
  assert.deepEqual(stops.map((entry) => entry.jobId), ["job-a", "job-c"])
  assert.ok(stops.every((entry) => entry.reason === "cleanup"))
  assert.match(result.output, /batch 2 subagent_stop: 2 ok, 0 failed/u)
  assert.match(result.output, /ok job-a: stopped job-a/u)
  assert.match(result.output, /ok job-c: stopped job-c/u)
  assert.equal(guardrails.scopes.ownsSubagent("focus-a", "job-a"), false)
  assert.equal(guardrails.scopes.ownsSubagent("focus-a", "job-c"), false)
  assert.equal(guardrails.scopes.ownsSubagent("focus-a", "job-b"), true)
  assert.equal(guardrails.scopes.activeCount("focus-a"), 1)

  const foreign = await h.tool("subagent_stop").execute({ jobIds: ["job-b", "job-b-other"] }, CTX)
  assert.equal(foreign.ok, false)
  assert.match(foreign.output, /subagent job-b-other does not belong to focus focus-a/u)
  assert.equal(stops.length, 2, "no foreign or partially-batched worker was stopped")
  assert.equal(guardrails.scopes.ownsSubagent("focus-a", "job-b"), true)
  assert.equal(guardrails.scopes.ownsSubagent("focus-b", "job-b-other"), true)

  const empty = await h.tool("subagent_stop").execute({}, CTX)
  assert.equal(empty.ok, false)
  const emptyBatch = await h.tool("subagent_stop").execute({ jobIds: [] }, CTX)
  assert.equal(emptyBatch.ok, false)
  const overflow = await h.tool("subagent_stop").execute(
    { jobIds: Array.from({ length: 17 }, (_, index) => `job-x-${index}`) },
    CTX,
  )
  assert.equal(overflow.ok, false)
  assert.match(overflow.output, /at most 16/u)
})
