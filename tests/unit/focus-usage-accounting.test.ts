import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { FocusGuardrails } from "../../src/focus/guardrails.ts"
import { createFocusActorService } from "../../src/focus/service.ts"
import { buildFocusInitialMessage } from "../../src/focus/service-helpers.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import { listFocusMessages } from "../../src/memory/focus-actor-ledger.ts"
import { focusFromRow } from "../../src/memory/focus-from-row.ts"
import type { MemoryDb } from "../../src/memory/store-sqlite.ts"
import { usageSummaryByKind } from "../../src/memory/usage.ts"
import { buildCost } from "../../src/server/observe-cost.ts"
import { emptyFocusActorUsage } from "../../src/ports/focus-actor.ts"
import type {
  FocusActorEvent,
  FocusActorEventKind,
  FocusActorHandle,
  FocusActorRuntime,
  FocusActorSpec,
  FocusActorStatus,
  FocusActorSummary,
  FocusActorUsage,
} from "../../src/ports/focus-actor.ts"
import { rmTreeSync } from "../support/scratch.ts"

class ControlledRuntime implements FocusActorRuntime {
  private readonly listeners = new Map<string, Set<(event: FocusActorEvent) => void>>()
  private readonly usages = new Map<string, FocusActorUsage>()
  private readonly statuses = new Map<string, FocusActorStatus>()
  private seq = 0

  async open(spec: FocusActorSpec): Promise<FocusActorHandle> {
    this.usages.set(spec.focusId, emptyFocusActorUsage())
    this.statuses.set(spec.focusId, "idle")
    if (!this.listeners.has(spec.focusId)) this.listeners.set(spec.focusId, new Set())
    return this.handleFor(spec.focusId)
  }

  async attach(focusId: string): Promise<FocusActorHandle | undefined> {
    return this.usages.has(focusId) ? this.handleFor(focusId) : undefined
  }

  async listActive(): Promise<FocusActorSummary[]> {
    return []
  }

  async close(): Promise<void> {
    this.listeners.clear()
  }

  emit(focusId: string, kind: FocusActorEventKind, at: string, data: Record<string, unknown> = {}): FocusActorEvent {
    this.seq += 1
    const event: FocusActorEvent = { focusId, seq: this.seq, kind, at, data }
    this.deliver(event)
    return event
  }

  deliver(event: FocusActorEvent): void {
    for (const listener of this.listeners.get(event.focusId) ?? []) listener(event)
  }

  private handleFor(focusId: string): FocusActorHandle {
    return {
      focusId,
      send: async () => ({ ok: true, disposition: "started" }),
      abort: async () => undefined,
      hibernate: async () => undefined,
      onEvent: (listener) => {
        const listeners = this.listeners.get(focusId) ?? new Set<(event: FocusActorEvent) => void>()
        listeners.add(listener)
        this.listeners.set(focusId, listeners)
        return () => {
          listeners.delete(listener)
        }
      },
      status: () => this.statuses.get(focusId) ?? "idle",
      usage: () => ({ ...(this.usages.get(focusId) ?? emptyFocusActorUsage()) }),
    }
  }
}

function serviceFor(prefix: string): {
  home: string
  db: MemoryDb
  runtime: ControlledRuntime
  service: ReturnType<typeof createFocusActorService>
  close: () => Promise<void>
} {
  const home = mkdtempSync(join(tmpdir(), prefix))
  const db = openMemoryDb(":memory:")
  const runtime = new ControlledRuntime()
  const service = createFocusActorService({
    db,
    agentHome: home,
    defaultWorkspace: "/workspace",
    runtime,
    guardrails: new FocusGuardrails({ db }),
    verifyChecks: async () => ({ passed: true, outcomes: [], evidence: [] }),
    dispatchSubagent: async () => ({ ok: true, jobId: "job-1", output: "dispatched" }),
    readSubagents: () => [],
    stopSubagent: async (jobId) => ({ ok: true, detail: `stopped ${jobId}` }),
    autoSettleOnIdle: false,
  })
  return {
    home,
    db,
    runtime,
    service,
    close: async () => {
      await service.close()
      db.close()
      rmTreeSync(home)
    },
  }
}

test("focus actor usage events land in the usage table once per event with step durations", async () => {
  const h = serviceFor("ctrl-focus-usage-")
  const { db, runtime, service } = h
  try {
    const focus = await service.openFocus({ title: "usage", goal: "account usage", stages: ["计划", "实现", "验收"] })
    runtime.emit(focus.id, "turn_start", "2026-05-04T10:00:00.000Z")
    runtime.emit(focus.id, "progress", "2026-05-04T10:00:00.100Z", { phase: "step_start" })
    const firstUsage = runtime.emit(focus.id, "usage", "2026-05-04T10:00:00.350Z", {
      promptTokens: 100,
      completionTokens: 20,
      cachedTokens: 30,
      model: "model-a",
    })
    runtime.deliver(firstUsage)

    const first = db
      .prepare("SELECT kind, model, prompt_tokens, completion_tokens, cached_tokens, ms, ok FROM usage ORDER BY rowid ASC")
      .all() as Array<Record<string, unknown>>
    assert.equal(first.length, 1)
    assert.deepEqual({ ...first[0] }, {
      kind: "focus_actor",
      model: "model-a",
      prompt_tokens: 100,
      completion_tokens: 20,
      cached_tokens: 30,
      ms: 250,
      ok: 1,
    })

    runtime.emit(focus.id, "turn_start", "2026-05-04T10:00:01.000Z")
    runtime.emit(focus.id, "usage", "2026-05-04T10:00:01.400Z", {
      usage: { promptTokens: 50, completionTokens: 5, cachedTokens: 10, model: "model-b" },
    })
    runtime.emit(focus.id, "usage", "2026-05-04T10:00:01.900Z", {
      promptTokens: 1,
      completionTokens: 1,
      cachedTokens: 0,
    })
    runtime.emit(focus.id, "progress", "2026-05-04T10:00:05.000Z", { phase: "step_start" })
    runtime.emit(focus.id, "usage", "2026-05-04T10:00:04.000Z", {
      promptTokens: 0,
      completionTokens: 0,
      cachedTokens: 0,
    })

    const rows = db
      .prepare("SELECT kind, model, prompt_tokens, completion_tokens, cached_tokens, ms FROM usage ORDER BY rowid ASC")
      .all()
      .map((row) => ({ ...(row as Record<string, unknown>) }))
    assert.deepEqual(rows, [
      { kind: "focus_actor", model: "model-a", prompt_tokens: 100, completion_tokens: 20, cached_tokens: 30, ms: 250 },
      { kind: "focus_actor", model: "model-b", prompt_tokens: 50, completion_tokens: 5, cached_tokens: 10, ms: 400 },
      { kind: "focus_actor", model: null, prompt_tokens: 1, completion_tokens: 1, cached_tokens: 0, ms: 0 },
      { kind: "focus_actor", model: null, prompt_tokens: 0, completion_tokens: 0, cached_tokens: 0, ms: 0 },
    ])

    const summary = usageSummaryByKind(db, { days: 1, now: new Date() })
    assert.equal(summary.byKind.focus_actor?.calls, 4)
    assert.equal(summary.byKind.focus_actor?.promptTokens, 151)
    assert.equal(summary.byKind.focus_actor?.completionTokens, 26)
    assert.equal(summary.byKind.focus_actor?.cachedTokens, 40)
    assert.equal(summary.byKind.focus_actor?.ms, 650)

    const cost = buildCost(db, 1, new Date(), "UTC")
    const focusCost = cost.byKind.find((entry) => entry.kind === "focus_actor")
    assert.equal(focusCost?.calls, 4)
    assert.equal(focusCost?.ms, 650)
  } finally {
    await h.close()
  }
})

test("compaction usage events land with compaction timing and a safe prompt total", async () => {
  const h = serviceFor("ctrl-focus-usage-compaction-")
  const { db, runtime, service } = h
  try {
    const focus = await service.openFocus({ title: "compaction", goal: "account compaction usage", stages: ["计划", "实现", "验收"] })
    runtime.emit(focus.id, "progress", "2026-05-04T11:00:00.000Z", { phase: "compaction_start", reason: "threshold" })
    runtime.emit(focus.id, "progress", "2026-05-04T11:00:01.500Z", { phase: "compaction_end", reason: "threshold" })
    runtime.emit(focus.id, "usage", "2026-05-04T11:00:01.500Z", {
      promptTokens: 130_500,
      completionTokens: 700,
      cachedTokens: 500,
      source: "compaction",
      model: "compact-model",
    })
    runtime.emit(focus.id, "progress", "2026-05-04T11:01:00.000Z", { phase: "compaction_start" })
    runtime.emit(focus.id, "usage", "2026-05-04T11:01:00.900Z", {
      promptTokens: 5,
      completionTokens: 1,
      cachedTokens: 20,
      source: "compaction",
    })
    const rows = db
      .prepare("SELECT kind, model, prompt_tokens, completion_tokens, cached_tokens, ms FROM usage ORDER BY rowid ASC")
      .all()
      .map((row) => ({ ...(row as Record<string, unknown>) }))
    assert.deepEqual(rows, [
      {
        kind: "focus_actor",
        model: "compact-model",
        prompt_tokens: 130_500,
        completion_tokens: 700,
        cached_tokens: 500,
        ms: 1500,
      },
      { kind: "focus_actor", model: null, prompt_tokens: 20, completion_tokens: 1, cached_tokens: 20, ms: 900 },
    ])
    const cost = buildCost(db, 1, new Date(), "UTC")
    const focusCost = cost.byKind.find((entry) => entry.kind === "focus_actor")
    assert.equal(focusCost?.promptTokens, 130_520)
    assert.equal(focusCost?.cachedTokens, 520)
    assert.ok((focusCost?.cacheHitRate ?? 1) < 1, "a low real hit rate must not be painted as 100%")
  } finally {
    await h.close()
  }
})

test("a usage event without a recorded step start still writes a row with zero ms", async () => {
  const h = serviceFor("ctrl-focus-usage-zero-")
  const { db, runtime, service } = h
  try {
    const focus = await service.openFocus({ title: "zero", goal: "no step start", stages: ["计划", "实现", "验收"] })
    runtime.emit(focus.id, "turn_start", "2026-05-04T10:00:00.000Z")
    runtime.emit(focus.id, "usage", "not-a-date", { promptTokens: 7, completionTokens: 3, cachedTokens: 1 })
    runtime.emit(focus.id, "turn_start", "2026-05-04T10:00:02.000Z")
    runtime.emit(focus.id, "turn_end", "2026-05-04T10:00:02.100Z")
    runtime.emit(focus.id, "usage", "2026-05-04T10:00:03.000Z", {
      promptTokens: 1,
      completionTokens: 1,
      cachedTokens: 0,
    })
    const rows = db
      .prepare("SELECT kind, prompt_tokens, completion_tokens, cached_tokens, ms FROM usage ORDER BY rowid ASC")
      .all()
      .map((row) => ({ ...(row as Record<string, unknown>) }))
    assert.deepEqual(rows, [
      { kind: "focus_actor", prompt_tokens: 7, completion_tokens: 3, cached_tokens: 1, ms: 0 },
      { kind: "focus_actor", prompt_tokens: 1, completion_tokens: 1, cached_tokens: 0, ms: 0 },
    ])
  } finally {
    await h.close()
  }
})

test("trigger origin is persisted, shown in the initial message and carried into usage rows", async () => {
  const h = serviceFor("ctrl-focus-usage-trigger-")
  const { db, runtime, service } = h
  try {
    await assert.rejects(
      () => service.openFocus({ title: "bad", goal: "bad trigger", stages: ["计划", "验收"], triggerId: "  " }),
      /triggerId must be a non-empty string/u,
    )
    await assert.rejects(
      () => service.openFocus({ title: "bad", goal: "bad trigger", stages: ["计划", "验收"], triggerName: 7 as unknown as string }),
      /triggerName must be a non-empty string/u,
    )
    const focus = await service.openFocus({
      title: "triggered",
      goal: "account trigger usage",
      stages: ["计划", "实现", "验收"],
      triggerId: "trg-daily",
      triggerName: "每日简报",
    })
    assert.equal(focus.triggerId, "trg-daily")
    assert.equal(focus.triggerName, "每日简报")
    const row = db.prepare("SELECT * FROM focus WHERE id = ?").get(focus.id) as Record<string, unknown>
    assert.equal(row.source, "focus_actor")
    assert.equal(row.trigger_id, "trg-daily")
    assert.equal(row.trigger_name, "每日简报")
    const initial = listFocusMessages(db, focus.id, 5)[0]
    assert.equal(initial?.meta?.triggerId, "trg-daily")
    assert.equal(initial?.meta?.triggerName, "每日简报")
    assert.match(buildFocusInitialMessage(focus), /来源：触发器「每日简报」/u)
    const mapped = focusFromRow(row)
    assert.equal(mapped.triggerId, "trg-daily")
    assert.equal(mapped.triggerName, "每日简报")
    const view = service.inspectFocus(focus.id)
    assert.equal(view?.triggerId, "trg-daily")
    assert.equal(view?.triggerName, "每日简报")
    runtime.emit(focus.id, "turn_start", "2026-05-04T10:00:00.000Z")
    runtime.emit(focus.id, "usage", "2026-05-04T10:00:00.500Z", { promptTokens: 40, completionTokens: 5, model: "model-a" })
    const usage = db.prepare("SELECT kind, trigger_id FROM usage ORDER BY rowid ASC").all() as Array<Record<string, unknown>>
    assert.deepEqual(usage.map((entry) => ({ ...entry })), [{ kind: "focus_actor", trigger_id: "trg-daily" }])
    const llm = db.prepare("SELECT kind, trigger_id FROM llm_requests ORDER BY rowid ASC").all() as Array<Record<string, unknown>>
    assert.deepEqual(llm.map((entry) => ({ ...entry })), [{ kind: "focus_actor", trigger_id: "trg-daily" }])
    const plain = await service.openFocus({ title: "plain", goal: "no trigger", stages: ["计划", "验收"] })
    assert.equal(Object.hasOwn(plain, "triggerId"), false)
    runtime.emit(plain.id, "turn_start", "2026-05-04T10:01:00.000Z")
    runtime.emit(plain.id, "usage", "2026-05-04T10:01:00.500Z", { promptTokens: 1, completionTokens: 1 })
    const usageRows = db.prepare("SELECT trigger_id FROM usage WHERE kind = 'focus_actor' ORDER BY rowid ASC").all() as Array<Record<string, unknown>>
    assert.deepEqual(usageRows.map((entry) => entry.trigger_id), ["trg-daily", null])
  } finally {
    await h.close()
  }
})
