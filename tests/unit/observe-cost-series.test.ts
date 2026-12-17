import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { memoryDbPath, openMemoryDb } from "../../src/memory/db.ts"
import { createRecordingLlm, recordUsage } from "../../src/memory/usage.ts"
import { buildCostSeries, parseCostBreakdown, parseCostRange, readCostPricing } from "../../src/server/observe-cost-series.ts"
import type { LlmClient, LlmCompleteRequest, LlmResponse } from "../../src/engine/durable.ts"
import { rmTreeSync } from "../support/scratch.ts"

const NOW = new Date("2026-05-04T12:34:00.000Z")
const ZONE = "Asia/Shanghai"

function openTemp() {
  const dir = mkdtempSync(path.join(tmpdir(), "ctrl-cost-series-"))
  const db = openMemoryDb(memoryDbPath(dir))
  return { dir, db }
}

function insertUsage(db: ReturnType<typeof openMemoryDb>, row: {
  id: string
  ts: string
  kind: string
  prompt: number
  completion: number
  cached?: number
  ms?: number
  ttft?: number | null
}) {
  db.prepare(
    "INSERT INTO usage(id, ts, kind, model, prompt_tokens, completion_tokens, cached_tokens, ms, ok, ttft_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?)",
  ).run(row.id, row.ts, row.kind, "m", row.prompt, row.completion, row.cached ?? 0, row.ms ?? 0, row.ttft ?? null)
}

test("hourly buckets aggregate tokens, estimated cost, speed and first token latency", () => {
  const { dir, db } = openTemp()
  try {
    insertUsage(db, { id: "a", ts: "2026-05-04T12:10:00.000Z", kind: "turn", prompt: 1_000_000, completion: 500_000, cached: 200_000, ms: 2_000, ttft: 300 })
    insertUsage(db, { id: "b", ts: "2026-05-04T12:20:00.000Z", kind: "worker", prompt: 200_000, completion: 100_000, ms: 1_000 })
    insertUsage(db, { id: "c", ts: "2026-05-04T06:00:00.000Z", kind: "scheduler", prompt: 50_000, completion: 10_000, ms: 500, ttft: 100 })
    const series = buildCostSeries(db, { range: "24h", breakdown: "kind", now: NOW, timeZone: ZONE, env: {} })
    assert.equal(series.range, "24h")
    assert.equal(series.bucket, "hour")
    assert.equal(series.breakdown, "kind")
    assert.equal(series.buckets.length, 24)
    const last = series.buckets[series.buckets.length - 1]
    assert.equal(last?.label, "20:00")
    assert.equal(last?.calls, 2)
    assert.equal(last?.promptTokens, 1_200_000)
    assert.equal(last?.completionTokens, 600_000)
    assert.equal(last?.tokens, 1_800_000)
    assert.equal(last?.trafficTokens, 1_800_000)
    assert.equal(last?.cachedTokens, 200_000)
    assert.equal(last?.ms, 3_000)
    assert.equal(last?.speedTps, 600_000)
    assert.equal(last?.ttftMs, 300)
    assert.equal(last?.ttftSamples, 1)
    assert.equal(last?.costUsd, 0.525)
    assert.deepEqual(last?.kinds.map((entry) => entry.kind), ["turn", "worker"])
    assert.equal(series.totals.calls, 3)
    assert.equal(series.totals.tokens, 1_860_000)
    assert.equal(series.totals.ttftSamples, 2)
    assert.equal(series.totals.ttftMs, 200)
    assert.equal(series.byKind.find((entry) => entry.kind === "scheduler")?.calls, 1)
    assert.equal(series.pricing.estimated, true)
    assert.equal(series.buckets[0]?.calls, 0)
    assert.equal(series.buckets[0]?.speedTps, null)
    assert.equal(series.buckets[0]?.ttftMs, null)
    assert.equal(series.notes.join("\n").includes("估算"), false)
    assert.equal(typeof series.buckets[0]?.ts, "number")
  } finally {
    db.close()
    rmTreeSync(dir)
  }
})

test("ranges map to unified buckets, keep legacy hour ranges and reject unknown values", () => {
  const { dir, db } = openTemp()
  try {
    assert.equal(parseCostRange(null), "today")
    assert.equal(parseCostRange("7D"), "7d")
    assert.equal(parseCostBreakdown(null), "none")
    assert.equal(parseCostBreakdown("kind"), "kind")
    assert.throws(() => parseCostRange("2d"), /range must be one of 5m, 15m, 1h, today, 7d, 30d, 6h, 24h/u)
    assert.throws(() => parseCostBreakdown("model"), /breakdown must be one of none, kind/u)
    const minute = buildCostSeries(db, { range: "1h", now: NOW, timeZone: ZONE, env: {} })
    assert.equal(minute.bucket, "1m")
    assert.equal(minute.bucketMs, 60_000)
    assert.equal(minute.buckets.length, 60)
    const five = buildCostSeries(db, { range: "5m", now: NOW, env: {} })
    assert.equal(five.bucket, "1s")
    assert.equal(five.bucketMs, 1_000)
    assert.equal(five.buckets.length, 300)
    assert.equal(buildCostSeries(db, { range: "15m", now: NOW, env: {} }).bucket, "15s")
    assert.equal(buildCostSeries(db, { range: "6h", now: NOW, timeZone: ZONE, env: {} }).buckets.length, 6)
    assert.equal(buildCostSeries(db, { range: "24h", now: NOW, timeZone: ZONE, env: {} }).buckets.length, 24)
    const today = buildCostSeries(db, { range: "today", now: NOW, env: {} })
    assert.equal(today.bucket, "5m")
    assert.equal(today.buckets.length, 288)
    assert.equal(today.buckets.at(-1)?.label, "23:55")
    assert.deepEqual(buildCostSeries(db, { range: "today", now: new Date("2026-05-04T12:59:59.000Z"), env: {} }).buckets, today.buckets, "today's cost buckets stay fixed across the day")
    const week = buildCostSeries(db, { range: "7d", now: NOW, timeZone: ZONE, env: {} })
    assert.equal(week.bucket, "1h")
    assert.equal(week.bucketMs, 3_600_000)
    assert.equal(week.buckets.length, 168)
    assert.equal(week.buckets.at(-1)?.label, "05-04 23:00")
    const month = buildCostSeries(db, { range: "30d", now: NOW, timeZone: ZONE, env: {} })
    assert.equal(month.bucket, "6h")
    assert.equal(month.bucketMs, 21_600_000)
    assert.equal(month.buckets.length, 120)
    assert.equal(month.buckets.at(-1)?.label, "05-04 18:00")
  } finally {
    db.close()
    rmTreeSync(dir)
  }
})

test("pricing can be overridden per million tokens and defaults to an estimate", () => {
  const defaults = readCostPricing({})
  assert.deepEqual(defaults, {
    currency: "USD",
    unitTokens: 1_000_000,
    inputPerMillion: 0.15,
    outputPerMillion: 0.6,
    cachedPerMillion: 0.075,
    estimated: true,
  })
  const custom = readCostPricing({ CTRL_COST_INPUT_PER_M: "2", CTRL_COST_OUTPUT_PER_M: "3", CTRL_COST_CACHED_PER_M: "1" })
  assert.equal(custom.inputPerMillion, 2)
  assert.equal(custom.outputPerMillion, 3)
  assert.equal(custom.cachedPerMillion, 1)
  assert.equal(readCostPricing({ CTRL_COST_INPUT_PER_M: "bad" }).inputPerMillion, 0.15)
})

test("first token latency and ttft_ms survive a restart in memory.db", async () => {
  const { dir, db } = openTemp()
  let closed = false
  try {
    recordUsage(db, { kind: "turn", promptTokens: 10, completionTokens: 5, ms: 50, ttftMs: 42 })
    const row = db.prepare("SELECT ttft_ms FROM usage ORDER BY rowid DESC LIMIT 1").get() as { ttft_ms: number }
    assert.equal(row.ttft_ms, 42)
    let response: LlmResponse = { text: "ok", toolCalls: [], finishReason: "stop", usage: { promptTokens: 2, completionTokens: 1, totalTokens: 3 } }
    const fake: LlmClient = {
      model: "m",
      async complete(_req: LlmCompleteRequest) {
        return response
      },
      async completeStream(_req: LlmCompleteRequest, onDelta) {
        await new Promise((resolve) => setTimeout(resolve, 12))
        onDelta("hel")
        await new Promise((resolve) => setTimeout(resolve, 6))
        onDelta("lo")
        return response
      },
    }
    const wrapped = createRecordingLlm(fake, { db, kind: "turn" })
    response = await wrapped.completeStream!({ messages: [] }, () => undefined)
    const streamed = db.prepare("SELECT ttft_ms, ms FROM usage ORDER BY rowid DESC LIMIT 1").get() as { ttft_ms: number | null; ms: number }
    assert.equal(streamed.ttft_ms !== null, true)
    assert.equal(streamed.ttft_ms! >= 8, true)
    assert.equal(streamed.ms >= streamed.ttft_ms!, true)
    db.close()
    closed = true
    const reopened = openMemoryDb(memoryDbPath(dir))
    try {
      const persisted = reopened.prepare("SELECT ttft_ms FROM usage WHERE ttft_ms = 42 LIMIT 1").get() as { ttft_ms: number } | undefined
      assert.equal(persisted?.ttft_ms, 42)
    } finally {
      reopened.close()
    }
  } finally {
    if (!closed) db.close()
    rmTreeSync(dir)
  }
})
