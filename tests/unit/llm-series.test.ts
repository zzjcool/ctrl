import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { memoryDbPath, openMemoryDb } from "../../src/memory/db.ts"
import { recordLlmRequest } from "../../src/memory/llm-requests.ts"
import { buildMetricsSeries } from "../../src/server/metrics-series.ts"
import { buildCostSeries } from "../../src/server/observe-cost-series.ts"
import { metricsPlan } from "../../src/server/metrics-range.ts"
import { rmTreeSync } from "../support/scratch.ts"

const NOW = new Date("2026-05-04T16:30:00.000Z")
const RANGES = ["5m", "15m", "1h", "today", "7d", "30d"] as const

function tempDb() {
  const dir = mkdtempSync(path.join(tmpdir(), "ctrl-llm-series-"))
  const db = openMemoryDb(memoryDbPath(dir))
  return { dir, db }
}

function seedRequests(db: ReturnType<typeof openMemoryDb>): void {
  recordLlmRequest(db, {
    id: "m1",
    ts: "2026-05-04T16:29:59.000Z",
    kind: "turn",
    agentKind: "main",
    focusId: "f1",
    inputTokens: 1000,
    outputTokens: 200,
    cachedTokens: 400,
    thoughtTokens: 50,
    durationMs: 500,
    ttftMs: 120,
  })
  recordLlmRequest(db, {
    id: "f1",
    ts: "2026-05-04T16:29:59.500Z",
    kind: "focus_actor",
    agentKind: "focus",
    focusId: "f1",
    inputTokens: 600,
    outputTokens: 100,
    cachedTokens: 300,
    thoughtTokens: 10,
    durationMs: 300,
    ttftMs: 180,
    ok: false,
    error: "boom",
  })
  recordLlmRequest(db, {
    id: "w1",
    ts: "2026-05-04T16:28:10.000Z",
    kind: "worker",
    agentKind: "worker",
    focusId: "f2",
    inputTokens: 200,
    outputTokens: 50,
    cachedTokens: 100,
    durationMs: 200,
  })
  recordLlmRequest(db, {
    id: "c1",
    ts: "2026-05-04T16:20:00.000Z",
    kind: "compaction",
    agentKind: "compaction",
    inputTokens: 300,
    outputTokens: 100,
    cachedTokens: 150,
    thoughtTokens: 20,
    durationMs: 400,
    ttftMs: 90,
  })
  recordLlmRequest(db, {
    id: "wold",
    ts: "2026-05-03T10:00:00.000Z",
    kind: "worker",
    agentKind: "worker",
    focusId: "f2",
    inputTokens: 100,
    outputTokens: 20,
    cachedTokens: 10,
    durationMs: 50,
    ttftMs: 60,
  })
}

function valueAt(payload: ReturnType<typeof buildMetricsSeries>, key: string, iso: string): number | null | undefined {
  const series = payload.series.find((item) => item.key === key)
  const bucket = payload.buckets.find((item) => item.ts === Date.parse(iso))
  return series?.points.find((point) => point.ts === bucket?.ts)?.value
}

function totalOf(payload: ReturnType<typeof buildMetricsSeries>, key: string): number {
  const series = payload.series.find((item) => item.key === key)
  return series?.points.reduce((sum, point) => sum + (point.value ?? 0), 0) ?? 0
}

test("llm usage aggregates totals, byAgent and byFocus from llm_requests", () => {
  const { dir, db } = tempDb()
  try {
    seedRequests(db)
    const payload = buildMetricsSeries(db, { range: "5m", breakdown: "kind", now: NOW })
    assert.equal(payload.llmUsage.from, payload.from)
    assert.equal(payload.llmUsage.to, payload.to)
    assert.deepEqual(payload.llmUsage.totals, {
      requests: 3,
      inputTokens: 1800,
      outputTokens: 350,
      cachedTokens: 800,
      cacheRate: 0.4444,
      thoughtTokens: 60,
      totalTokens: 2150,
      durationMs: 1000,
      avgDurationMs: 333.3,
      ttftMs: 150,
      okCalls: 2,
      errorCalls: 1,
    })
    assert.deepEqual(payload.llmUsage.byAgent.map((entry) => entry.agentKind), ["main", "focus", "worker"])
    const main = payload.llmUsage.byAgent.find((entry) => entry.agentKind === "main")
    assert.equal(main?.requests, 1)
    assert.equal(main?.totalTokens, 1200)
    assert.equal(main?.cacheRate, 0.4)
    assert.equal(main?.ttftMs, 120)
    assert.equal(main?.costUsd, 0.00024)
    const focus = payload.llmUsage.byAgent.find((entry) => entry.agentKind === "focus")
    assert.equal(focus?.cacheRate, 0.5)
    assert.equal(focus?.okCalls, 0)
    assert.equal(focus?.errorCalls, 1)
    assert.equal(focus?.costUsd, 0.000128)
    const worker = payload.llmUsage.byAgent.find((entry) => entry.agentKind === "worker")
    assert.equal(worker?.ttftMs, null)
    assert.equal(worker?.totalTokens, 250)
    assert.deepEqual(payload.llmUsage.byFocus.map((entry) => entry.focusId), ["f1", "f2"])
    const f1 = payload.llmUsage.byFocus[0]
    assert.equal(f1?.totals.requests, 2)
    assert.equal(f1?.totals.inputTokens, 1600)
    assert.equal(f1?.totals.outputTokens, 300)
    assert.equal(f1?.totals.cachedTokens, 700)
    assert.equal(f1?.cacheRate, 0.4375)
    assert.equal(f1?.durationMs, 800)
    assert.equal(f1?.avgMs, 400)
    assert.equal(f1?.ttftMs, 150)
    assert.equal(f1?.totalTokens, 1900)
    assert.deepEqual(f1?.byAgent.map((entry) => entry.agentKind), ["main", "focus"])
    assert.equal(Math.abs((f1?.costUsd ?? 0) - 0.000368) < 1e-9, true)
    const f2 = payload.llmUsage.byFocus[1]
    assert.equal(f2?.focusId, "f2")
    assert.equal(f2?.totals.requests, 1)
    assert.equal(f2?.cacheRate, 0.5)
    assert.equal(f2?.durationMs, 200)
    assert.equal(f2?.avgMs, 200)
    assert.equal(f2?.ttftMs, null)
    assert.equal(f2?.totalTokens, 250)
    assert.deepEqual(f2?.byAgent.map((entry) => entry.agentKind), ["worker"])
  } finally {
    db.close()
    rmTreeSync(dir)
  }
})

test("agent and focus series carry bucket sums, averages and cache rates", () => {
  const { dir, db } = tempDb()
  try {
    seedRequests(db)
    const payload = buildMetricsSeries(db, { range: "5m", now: NOW })
    assert.equal(payload.series.find((item) => item.key === "usage.agent.main.requests")?.points.length, 300)
    assert.deepEqual(payload.series.find((item) => item.key === "usage.agent.main.tokens")?.dims, {
      source: "usage",
      metric: "tokens",
      agentKind: "main",
    })
    assert.deepEqual(payload.series.find((item) => item.key === "usage.focus.f1.cache_rate")?.dims, {
      source: "usage",
      metric: "cache_rate",
      focusId: "f1",
    })
    const at = "2026-05-04T16:29:59.000Z"
    assert.equal(valueAt(payload, "usage.agent.main.requests", at), 1)
    assert.equal(valueAt(payload, "usage.agent.main.input_tokens", at), 1000)
    assert.equal(valueAt(payload, "usage.agent.main.output_tokens", at), 200)
    assert.equal(valueAt(payload, "usage.agent.main.cached_tokens", at), 400)
    assert.equal(valueAt(payload, "usage.agent.main.tokens", at), 1200)
    assert.equal(valueAt(payload, "usage.agent.main.cache_rate", at), 0.4)
    assert.equal(valueAt(payload, "usage.agent.main.duration_ms", at), 500)
    assert.equal(valueAt(payload, "usage.agent.main.ttft_ms", at), 120)
    assert.equal(valueAt(payload, "usage.agent.main.thought_tokens", at), 50)
    assert.equal(valueAt(payload, "usage.agent.main.ok_requests", at), 1)
    assert.equal(valueAt(payload, "usage.agent.main.error_requests", at), 0)
    assert.equal(valueAt(payload, "usage.agent.focus.tokens", at), 700)
    assert.equal(valueAt(payload, "usage.agent.focus.cache_rate", at), 0.5)
    assert.equal(valueAt(payload, "usage.agent.focus.error_requests", at), 1)
    assert.equal(valueAt(payload, "usage.agent.main.tokens", "2026-05-04T16:29:58.000Z"), null)
    const workerAt = "2026-05-04T16:28:10.000Z"
    assert.equal(valueAt(payload, "usage.agent.worker.requests", workerAt), 1)
    assert.equal(valueAt(payload, "usage.agent.worker.tokens", workerAt), 250)
    assert.equal(valueAt(payload, "usage.agent.worker.cache_rate", workerAt), 0.5)
    assert.equal(valueAt(payload, "usage.agent.worker.ttft_ms", workerAt), null)
    assert.equal(valueAt(payload, "usage.focus.f1.requests", at), 2)
    assert.equal(valueAt(payload, "usage.focus.f1.input_tokens", at), 1600)
    assert.equal(valueAt(payload, "usage.focus.f1.output_tokens", at), 300)
    assert.equal(valueAt(payload, "usage.focus.f1.cached_tokens", at), 700)
    assert.equal(valueAt(payload, "usage.focus.f1.tokens", at), 1900)
    assert.equal(valueAt(payload, "usage.focus.f1.cache_rate", at), 0.4375)
    assert.equal(valueAt(payload, "usage.focus.f1.ttft_ms", at), 150)
    assert.equal(valueAt(payload, "usage.focus.f2.tokens", workerAt), 250)
    assert.equal(valueAt(payload, "usage.focus.f2.cache_rate", workerAt), 0.5)
    assert.equal(valueAt(payload, "usage.focus.f2.requests", at), null)
  } finally {
    db.close()
    rmTreeSync(dir)
  }
})

test("all six ranges keep llm series aligned with their bucket grids", () => {
  const { dir, db } = tempDb()
  try {
    seedRequests(db)
    const expectedTokens: Record<string, number> = {
      "5m": 2150,
      "15m": 2550,
      "1h": 2550,
      today: 2550,
      "7d": 2670,
      "30d": 2670,
    }
    for (const range of RANGES) {
      const payload = buildMetricsSeries(db, { range, now: NOW })
      const plan = metricsPlan(range, NOW)
      assert.equal(payload.llmUsage.from, payload.from)
      assert.equal(payload.llmUsage.to, payload.to)
      const usageSeries = payload.series.filter(
        (item) => item.key.startsWith("usage.agent.") || item.key.startsWith("usage.focus."),
      )
      assert.equal(usageSeries.length > 0, true)
      for (const item of usageSeries) {
        assert.equal(item.points.length, plan.buckets.length)
        assert.equal(item.points.every((point, index) => point.ts === plan.buckets[index]?.ts), true)
      }
      assert.equal(totalOf(payload, "usage.agent.main.tokens"), 1200)
      assert.equal(totalOf(payload, "usage.focus.f1.tokens"), 1900)
      assert.equal(totalOf(payload, "usage.agent.worker.requests"), range === "7d" || range === "30d" ? 2 : 1)
      const agentTokens = payload.series
        .filter((item) => item.key.startsWith("usage.agent.") && item.key.endsWith(".tokens"))
        .reduce((sum, item) => sum + item.points.reduce((total, point) => total + (point.value ?? 0), 0), 0)
      assert.equal(agentTokens, expectedTokens[range])
    }
  } finally {
    db.close()
    rmTreeSync(dir)
  }
})

test("today excludes older llm requests while seven day includes them", () => {
  const { dir, db } = tempDb()
  try {
    seedRequests(db)
    const five = buildMetricsSeries(db, { range: "5m", now: NOW })
    assert.deepEqual(five.llmUsage.byAgent.map((entry) => entry.agentKind), ["main", "focus", "worker"])
    const today = buildMetricsSeries(db, { range: "today", now: NOW })
    assert.deepEqual(today.llmUsage.byAgent.map((entry) => entry.agentKind), ["main", "focus", "worker", "compaction"])
    assert.equal(totalOf(today, "usage.agent.worker.requests"), 1)
    assert.equal(totalOf(today, "usage.focus.f2.requests"), 1)
    assert.equal(totalOf(today, "usage.focus.f2.tokens"), 250)
    assert.equal(valueAt(today, "usage.agent.compaction.tokens", "2026-05-04T16:20:00.000Z"), 400)
    const week = buildMetricsSeries(db, { range: "7d", now: NOW })
    assert.equal(totalOf(week, "usage.agent.worker.requests"), 2)
    assert.equal(totalOf(week, "usage.focus.f2.requests"), 2)
    assert.equal(totalOf(week, "usage.focus.f2.tokens"), 370)
    assert.equal(valueAt(week, "usage.focus.f2.tokens", "2026-05-03T10:00:00.000Z"), 120)
    assert.equal(week.llmUsage.byFocus[0]?.focusId, "f1")
    assert.equal(week.llmUsage.byFocus[1]?.focusId, "f2")
    assert.equal(week.llmUsage.byFocus[1]?.totalTokens, 370)
  } finally {
    db.close()
    rmTreeSync(dir)
  }
})

test("empty llm_requests keeps the old series key list and deterministic payload", () => {
  const { dir, db } = tempDb()
  try {
    const payload = buildMetricsSeries(db, { range: "5m", breakdown: "kind", now: NOW })
    const oldKeys = [
      "dispatch.focus",
      "dispatch.workers",
      "host.cpu.percent",
      "host.memory.percent",
      "host.memory.used_bytes",
      "host.memory.total_bytes",
      "host.network.rx_bytes_per_sec",
      "host.network.tx_bytes_per_sec",
      "host.process.rss_bytes",
      "usage.tokens",
      "usage.cost_usd",
      "usage.requests",
      "usage.speed_tps",
      "usage.ttft_ms",
      "usage.traffic_tokens",
    ]
    assert.deepEqual(payload.series.map((item) => item.key).sort(), [...oldKeys].sort())
    assert.equal(payload.llmUsage.totals.requests, 0)
    assert.equal(payload.llmUsage.totals.cacheRate, 0)
    assert.equal(payload.llmUsage.totals.avgDurationMs, null)
    assert.equal(payload.llmUsage.totals.ttftMs, null)
    assert.deepEqual(payload.llmUsage.byAgent, [])
    assert.deepEqual(payload.llmUsage.byFocus, [])
    const again = buildMetricsSeries(db, { range: "5m", breakdown: "kind", now: NOW })
    assert.deepEqual(again, payload)
    assert.equal(JSON.stringify(again), JSON.stringify(payload))
  } finally {
    db.close()
    rmTreeSync(dir)
  }
})

test("cache rates clamp at one and cost series exposes byAgentKind", () => {
  const { dir, db } = tempDb()
  try {
    recordLlmRequest(db, {
      id: "clamp",
      ts: "2026-05-04T16:29:30.000Z",
      kind: "worker",
      agentKind: "worker",
      focusId: "f9",
      inputTokens: 100,
      outputTokens: 20,
      cachedTokens: 150,
      durationMs: 40,
      ttftMs: 10,
    })
    const payload = buildMetricsSeries(db, { range: "5m", breakdown: "kind", now: NOW, env: {} })
    assert.equal(payload.llmUsage.totals.cacheRate, 1)
    assert.equal(payload.llmUsage.byAgent[0]?.cacheRate, 1)
    assert.equal(payload.llmUsage.byFocus[0]?.cacheRate, 1)
    assert.equal(valueAt(payload, "usage.agent.worker.cache_rate", "2026-05-04T16:29:30.000Z"), 1)
    assert.equal(valueAt(payload, "usage.focus.f9.cache_rate", "2026-05-04T16:29:30.000Z"), 1)
    assert.equal(valueAt(payload, "usage.agent.worker.tokens", "2026-05-04T16:29:30.000Z"), 120)
    const again = buildMetricsSeries(db, { range: "5m", breakdown: "kind", now: NOW, env: {} })
    assert.deepEqual(again, payload)
    const cost = buildCostSeries(db, { range: "today", breakdown: "kind", now: NOW, env: {} })
    assert.equal(cost.byKind.length, 0)
    assert.equal(cost.byAgentKind.length, 1)
    const worker = cost.byAgentKind[0]
    assert.equal(worker?.agentKind, "worker")
    assert.equal(worker?.calls, 1)
    assert.equal(worker?.promptTokens, 100)
    assert.equal(worker?.completionTokens, 20)
    assert.equal(worker?.cachedTokens, 150)
    assert.equal(worker?.ms, 40)
    assert.equal(worker?.cacheHitRate, 1)
    assert.equal(worker?.costUsd, 0.00002)
    assert.deepEqual(buildCostSeries(db, { range: "today", breakdown: "kind", now: NOW, env: {} }), cost)
  } finally {
    db.close()
    rmTreeSync(dir)
  }
})
