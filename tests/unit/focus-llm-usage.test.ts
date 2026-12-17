import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import type { IncomingMessage, ServerResponse } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent"
import type { ToolContext } from "../../src/engine/types.ts"
import { FocusGuardrails } from "../../src/focus/guardrails.ts"
import { createMainFocusTools } from "../../src/focus/main-tools.ts"
import { createFocusActorService } from "../../src/focus/service.ts"
import { completeFocusActorUsage, FocusUsageRecorder, focusViewUsage } from "../../src/focus/usage-accounting.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import { focusUsageSummary, recordLlmRequest } from "../../src/memory/llm-requests.ts"
import { FakeFocusActorRuntime } from "../../src/ports/fake-focus-actor.ts"
import { mapPiSessionEvent } from "../../src/runtime/focus-session.ts"
import { handleMemoryRoutes } from "../../src/server/memory-routes.ts"
import type { AppContext } from "../../src/server/routes.ts"
import { rmTreeSync } from "../support/scratch.ts"

const CTX: ToolContext = { cwd: "/tmp", allowBash: false, timeoutMs: 0, maxOutputChars: 0 }

function fakeRequest(): IncomingMessage {
  return {
    async *[Symbol.asyncIterator]() {},
  } as unknown as IncomingMessage
}

async function callRoute(ctx: AppContext, method: string, target: string): Promise<{ status: number; json: any }> {
  let status = 0
  let payload = ""
  const raw = {
    writableEnded: false,
    writeHead(code: number) {
      status = code
      return raw
    },
    end(chunk?: string) {
      payload = typeof chunk === "string" ? chunk : ""
      raw.writableEnded = true
      return raw
    },
  }
  const response = raw as unknown as ServerResponse
  const url = new URL(target, "http://127.0.0.1")
  const segments = url.pathname.split("/").filter((part) => part !== "")
  await handleMemoryRoutes(fakeRequest(), response, ctx, url, method, segments)
  return { status, json: payload === "" ? {} : JSON.parse(payload) }
}

function seedRecorderEvents(recorder: FocusUsageRecorder): void {
  const focusEvent = {
    focusId: "foc-1",
    seq: 7,
    kind: "usage" as const,
    at: "2026-05-04T10:00:00.000Z",
    data: {
      promptTokens: 100,
      completionTokens: 20,
      cachedTokens: 30,
      model: "model-a",
      provider: "anthropic",
      thoughtTokens: 4,
      ok: false,
      error: "boom",
    },
  }
  recorder.record("foc-1", focusEvent)
  recorder.record("foc-1", focusEvent)
  recorder.record("foc-1", {
    focusId: "foc-1",
    seq: 8,
    kind: "usage",
    at: "2026-05-04T10:00:01.000Z",
    data: {
      promptTokens: 200,
      completionTokens: 10,
      cachedTokens: 50,
      source: "compaction",
      model: "compact-model",
    },
  })
}

function recordedLlmRows(db: ReturnType<typeof openMemoryDb>): Array<Record<string, unknown>> {
  return db
    .prepare(
      "SELECT id, ts, kind, agent_kind, focus_id, job_id, model, provider, input_tokens, output_tokens, " +
        "cached_tokens, cache_rate, thought_tokens, total_tokens, duration_ms, ttft_ms, ok, error " +
        "FROM llm_requests ORDER BY ts ASC, id ASC",
    )
    .all()
    .map((row) => ({ ...(row as Record<string, unknown>) }))
}

function expectedFocusLlmRow(): Record<string, unknown> {
  return {
    id: "llm:focus:foc-1:2026-05-04T10:00:00.000Z:7",
    ts: "2026-05-04T10:00:00.000Z",
    kind: "focus_actor",
    agent_kind: "focus",
    focus_id: "foc-1",
    job_id: "focus:foc-1:2026-05-04T10:00:00.000Z:7",
    model: "model-a",
    provider: "anthropic",
    input_tokens: 100,
    output_tokens: 20,
    cached_tokens: 30,
    cache_rate: 0.3,
    thought_tokens: 4,
    total_tokens: 120,
    duration_ms: 0,
    ttft_ms: null,
    ok: 0,
    error: "boom",
  }
}

function expectedCompactionLlmRow(): Record<string, unknown> {
  return {
    id: "llm:focus:foc-1:2026-05-04T10:00:01.000Z:8",
    ts: "2026-05-04T10:00:01.000Z",
    kind: "focus_compaction",
    agent_kind: "compaction",
    focus_id: "foc-1",
    job_id: "focus:foc-1:2026-05-04T10:00:01.000Z:8",
    model: "compact-model",
    provider: "pi",
    input_tokens: 200,
    output_tokens: 10,
    cached_tokens: 50,
    cache_rate: 0.25,
    thought_tokens: 0,
    total_tokens: 210,
    duration_ms: 0,
    ttft_ms: null,
    ok: 1,
    error: null,
  }
}

function seedSummaryRows(db: ReturnType<typeof openMemoryDb>): void {
  assert.equal(
    recordLlmRequest(db, {
      id: "r-focus",
      ts: "2026-05-04T10:00:00.000Z",
      kind: "focus_actor",
      agentKind: "focus",
      focusId: "foc-sum",
      jobId: "job-focus",
      model: "model-a",
      inputTokens: 100,
      outputTokens: 20,
      cachedTokens: 30,
      thoughtTokens: 5,
      durationMs: 400,
    }),
    true,
  )
  recordLlmRequest(db, {
    id: "r-worker",
    ts: "2026-05-04T10:00:01.000Z",
    kind: "worker",
    agentKind: "worker",
    focusId: "foc-sum",
    jobId: "job-worker",
    model: "model-b",
    inputTokens: 200,
    outputTokens: 50,
    cachedTokens: 250,
    thoughtTokens: 10,
    durationMs: 600,
    ttftMs: 120,
  })
  recordLlmRequest(db, {
    id: "r-compaction",
    ts: "2026-05-04T10:00:02.000Z",
    kind: "focus_compaction",
    agentKind: "compaction",
    focusId: "foc-sum",
    jobId: "job-compaction",
    model: "model-a",
    inputTokens: 50,
    outputTokens: 10,
    cachedTokens: 50,
    thoughtTokens: 1,
    durationMs: 200,
    ok: false,
    error: "failed",
  })
}

function serviceForTest(db: ReturnType<typeof openMemoryDb>, home: string): ReturnType<typeof createFocusActorService> {
  return createFocusActorService({
    db,
    agentHome: home,
    defaultWorkspace: "/workspace",
    runtime: new FakeFocusActorRuntime(),
    guardrails: new FocusGuardrails({ db }),
    verifyChecks: async () => ({ passed: true, outcomes: [], evidence: [] }),
    dispatchSubagent: async () => ({ ok: true, jobId: "job-1", output: "dispatched" }),
    readSubagents: () => [],
    stopSubagent: async (jobId) => ({ ok: true, detail: `stopped ${jobId}` }),
    autoSettleOnIdle: false,
  })
}

test("focus and compaction usage events write per-request llm rows and replay with a stable id", () => {
  const db = openMemoryDb(":memory:")
  try {
    const recorder = new FocusUsageRecorder(db)
    seedRecorderEvents(recorder)
    const rows = recordedLlmRows(db)
    assert.equal(rows.length, 2)
    assert.deepEqual(rows[0], expectedFocusLlmRow())
    assert.deepEqual(rows[1], expectedCompactionLlmRow())
    const usageRows = db.prepare("SELECT kind FROM usage ORDER BY rowid ASC").all() as Array<Record<string, unknown>>
    assert.deepEqual(usageRows.map((row) => row.kind), ["focus_actor", "focus_actor"])
    const summary = focusUsageSummary(db, "foc-1")
    assert.equal(summary.calls, 2)
    assert.equal(summary.promptTokens, 300)
    assert.equal(summary.cachedTokens, 80)
    assert.equal(summary.cacheRate, 0.2667)
    assert.deepEqual(summary.byAgent.map((entry) => [entry.agentKind, entry.calls]), [
      ["compaction", 1],
      ["focus", 1],
    ])
    assert.deepEqual(summary.models.map((entry) => [entry.model, entry.calls]), [
      ["compact-model", 1],
      ["model-a", 1],
    ])
  } finally {
    db.close()
  }
})

test("focusUsageSummary merges focus worker and compaction rows into totals and breakdowns", () => {
  const db = openMemoryDb(":memory:")
  try {
    seedSummaryRows(db)
    assert.equal(
      recordLlmRequest(db, {
        id: "r-focus",
        kind: "focus_actor",
        agentKind: "focus",
        focusId: "foc-sum",
        inputTokens: 999,
        outputTokens: 999,
      }),
      false,
    )
    const summary = focusUsageSummary(db, "foc-sum")
    assert.equal(summary.calls, 3)
    assert.equal(summary.inputTokens, 350)
    assert.equal(summary.outputTokens, 80)
    assert.equal(summary.promptTokens, 350)
    assert.equal(summary.completionTokens, 80)
    assert.equal(summary.cachedTokens, 330)
    assert.equal(summary.cacheRate, 0.9429)
    assert.equal(summary.thoughtTokens, 16)
    assert.equal(summary.totalTokens, 430)
    assert.equal(summary.durationMs, 1200)
    assert.equal(summary.ms, 1200)
    assert.equal(summary.avgMs, 400)
    assert.equal(summary.ttftMs, 120)
    assert.equal(summary.ttftSamples, 1)
    assert.equal(summary.okCalls, 2)
    assert.equal(summary.errorCalls, 1)
    assert.equal(summary.steps, 0)
    const focus = summary.byAgent.find((entry) => entry.agentKind === "focus")
    const worker = summary.byAgent.find((entry) => entry.agentKind === "worker")
    const compaction = summary.byAgent.find((entry) => entry.agentKind === "compaction")
    assert.equal(focus?.calls, 1)
    assert.equal(focus?.cacheRate, 0.3)
    assert.equal(focus?.avgMs, 400)
    assert.equal(worker?.calls, 1)
    assert.equal(worker?.cachedTokens, 250)
    assert.equal(worker?.cacheRate, 1)
    assert.equal(worker?.avgMs, 600)
    assert.equal(worker?.ttftMs, 120)
    assert.equal(compaction?.calls, 1)
    assert.equal(compaction?.errorCalls, 1)
    assert.equal(compaction?.okCalls, 0)
    assert.deepEqual(summary.models.map((entry) => [entry.model, entry.calls, entry.cacheRate, entry.durationMs]), [
      ["model-a", 2, 0.5333, 600],
      ["model-b", 1, 1, 600],
    ])
  } finally {
    db.close()
  }
})

test("completeFocusActorUsage and focusViewUsage merge db totals with live steps", () => {
  const db = openMemoryDb(":memory:")
  try {
    const live = { calls: 1, promptTokens: 100, completionTokens: 20, cachedTokens: 30, steps: 2 }
    const completed = completeFocusActorUsage(live, "foc-live")
    assert.equal(completed.calls, 1)
    assert.equal(completed.cacheRate, 0.3)
    assert.equal(completed.thoughtTokens, 0)
    assert.equal(completed.totalTokens, 120)
    assert.equal(completed.durationMs, 0)
    assert.equal(completed.avgMs, 0)
    assert.equal(completed.ttftMs, null)
    assert.equal(completed.okCalls, 1)
    assert.equal(completed.errorCalls, 0)
    assert.deepEqual(completed.byAgent?.map((entry) => [entry.agentKind, entry.calls, entry.cacheRate]), [
      ["focus", 1, 0.3],
    ])
    assert.deepEqual(completed.models?.map((entry) => [entry.model, entry.calls]), [["unknown", 1]])
    const empty = completeFocusActorUsage({ calls: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, steps: 0 })
    assert.deepEqual(empty.byAgent, [])
    assert.deepEqual(empty.models, [])
    assert.equal(empty.avgMs, null)
    const liveOnly = focusViewUsage(db, "foc-live", live)
    assert.equal(liveOnly.steps, 2)
    assert.equal(liveOnly.cacheRate, 0.3)
    assert.equal(liveOnly.totalTokens, 120)
    recordLlmRequest(db, {
      id: "view-focus",
      kind: "focus_actor",
      agentKind: "focus",
      focusId: "foc-live",
      model: "model-live",
      inputTokens: 80,
      outputTokens: 10,
      cachedTokens: 40,
      durationMs: 300,
    })
    const fromDb = focusViewUsage(db, "foc-live", live)
    assert.equal(fromDb.calls, 1)
    assert.equal(fromDb.promptTokens, 80)
    assert.equal(fromDb.completionTokens, 10)
    assert.equal(fromDb.steps, 2)
    assert.equal(fromDb.cacheRate, 0.5)
    assert.equal(fromDb.totalTokens, 90)
    assert.equal(fromDb.durationMs, 300)
    assert.equal(fromDb.avgMs, 300)
    assert.equal(fromDb.byAgent?.[0]?.agentKind, "focus")
    assert.equal(fromDb.models?.[0]?.model, "model-live")
  } finally {
    db.close()
  }
})

test("focus_inspect and the focus list expose the extended usage summary", async () => {
  const home = mkdtempSync(join(tmpdir(), "ctrl-focus-llm-view-"))
  const db = openMemoryDb(":memory:")
  const service = serviceForTest(db, home)
  try {
    const focus = await service.openFocus({ title: "usage view", goal: "show usage", stages: ["计划", "实现"] })
    recordLlmRequest(db, {
      id: "svc-focus",
      kind: "focus_actor",
      agentKind: "focus",
      focusId: focus.id,
      model: "model-a",
      inputTokens: 100,
      outputTokens: 20,
      cachedTokens: 25,
      durationMs: 400,
    })
    recordLlmRequest(db, {
      id: "svc-worker",
      kind: "worker",
      agentKind: "worker",
      focusId: focus.id,
      model: "model-b",
      inputTokens: 50,
      outputTokens: 10,
      cachedTokens: 10,
      durationMs: 600,
      ttftMs: 100,
    })
    const view = service.inspectFocus(focus.id)
    assert.ok(view)
    const usage = view.usage
    assert.equal(usage.calls, 2)
    assert.equal(usage.promptTokens, 150)
    assert.equal(usage.completionTokens, 30)
    assert.equal(usage.cachedTokens, 35)
    assert.equal(usage.cacheRate, 0.2333)
    assert.equal(usage.thoughtTokens, 0)
    assert.equal(usage.totalTokens, 180)
    assert.equal(usage.durationMs, 1000)
    assert.equal(usage.avgMs, 500)
    assert.equal(usage.ttftMs, 100)
    assert.equal(usage.okCalls, 2)
    assert.equal(usage.errorCalls, 0)
    assert.equal(usage.steps, 1)
    assert.deepEqual(usage.byAgent?.map((entry) => entry.agentKind).sort(), ["focus", "worker"])
    assert.deepEqual(usage.models?.map((entry) => entry.model).sort(), ["model-a", "model-b"])
    const inspectTool = createMainFocusTools(service).find((tool) => tool.name === "focus_inspect")
    assert.ok(inspectTool)
    const inspected = await inspectTool.execute({ focus_id: focus.id }, CTX)
    assert.equal(inspected.ok, true, inspected.output)
    const parsed = JSON.parse(inspected.output) as Record<string, any>
    assert.equal(parsed.usage.cacheRate, 0.2333)
    assert.equal(parsed.usage.byAgent.length, 2)
    assert.equal(parsed.usage.models.length, 2)
    const ctx = { agentHome: home, memory: { handle: () => db }, focusActors: service } as unknown as AppContext
    const list = await callRoute(ctx, "GET", "/api/focus?all=1&limit=all")
    assert.equal(list.status, 200)
    const row = (list.json.items as Array<Record<string, any>>).find((entry) => entry.id === focus.id)
    assert.ok(row)
    assert.equal(row.usage.calls, 2)
    assert.equal(row.usage.cacheRate, 0.2333)
    assert.equal(row.usage.steps, 1)
    assert.equal(row.usage.byAgent.length, 2)
  } finally {
    await service.close()
    db.close()
    rmTreeSync(home)
  }
})

test("GET /api/usage supports focus_id and focus aliases while keeping the ledger summary", async () => {
  const db = openMemoryDb(":memory:")
  try {
    recordLlmRequest(db, {
      id: "api-focus",
      kind: "focus_actor",
      agentKind: "focus",
      focusId: "foc-api",
      model: "api-model",
      inputTokens: 100,
      outputTokens: 20,
      cachedTokens: 40,
      durationMs: 300,
    })
    recordLlmRequest(db, {
      id: "api-worker",
      kind: "worker",
      agentKind: "worker",
      focusId: "foc-api",
      model: "worker-model",
      inputTokens: 50,
      outputTokens: 10,
      cachedTokens: 5,
      durationMs: 500,
      ttftMs: 80,
    })
    const ctx = { agentHome: "/tmp", memory: { handle: () => db } } as unknown as AppContext
    const byId = await callRoute(ctx, "GET", "/api/usage?focus_id=foc-api")
    assert.equal(byId.status, 200)
    assert.deepEqual(byId.json, focusUsageSummary(db, "foc-api"))
    assert.equal(byId.json.calls, 2)
    assert.equal(byId.json.byAgent.length, 2)
    const byAlias = await callRoute(ctx, "GET", "/api/usage?focus=foc-api")
    assert.equal(byAlias.status, 200)
    assert.deepEqual(byAlias.json, focusUsageSummary(db, "foc-api"))
    const legacy = await callRoute(ctx, "GET", "/api/usage?days=1&byKind=1")
    assert.equal(legacy.status, 200)
    assert.ok(legacy.json.byKind)
    assert.ok(Array.isArray(legacy.json.days))
  } finally {
    db.close()
  }
})

test("pi usage mapping adds thought tokens and error fields only when present", () => {
  const normal = mapPiSessionEvent({
    type: "message_end",
    message: {
      model: "model-m",
      usage: { input: 10, output: 5, cacheRead: 2, cacheWrite: 0, reasoning: 0 },
    },
  } as unknown as AgentSessionEvent)
  assert.deepEqual(normal, [
    { kind: "usage", data: { promptTokens: 12, completionTokens: 5, cachedTokens: 2, model: "model-m" } },
  ])
  const rich = mapPiSessionEvent({
    type: "message_end",
    message: {
      model: "model-m",
      usage: { input: 10, output: 5, cacheRead: 2, cacheWrite: 0, reasoning: 3 },
      stopReason: "error",
      errorMessage: "boom",
    },
  } as unknown as AgentSessionEvent)
  assert.deepEqual(rich, [
    {
      kind: "usage",
      data: {
        promptTokens: 12,
        completionTokens: 5,
        cachedTokens: 2,
        model: "model-m",
        thoughtTokens: 3,
        ok: false,
        error: "boom",
      },
    },
  ])
  const compaction = mapPiSessionEvent({
    type: "compaction_end",
    reason: "threshold",
    aborted: false,
    model: "compact-model",
    result: { usage: { input: 20, output: 4, cacheRead: 0, cacheWrite: 0, reasoning: 2 } },
  } as unknown as AgentSessionEvent)
  assert.deepEqual(compaction, [
    { kind: "progress", data: { phase: "compaction_end", reason: "threshold", aborted: false } },
    {
      kind: "usage",
      data: {
        promptTokens: 20,
        completionTokens: 4,
        cachedTokens: 0,
        source: "compaction",
        model: "compact-model",
        thoughtTokens: 2,
      },
    },
  ])
})
