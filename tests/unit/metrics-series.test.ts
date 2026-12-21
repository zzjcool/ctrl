import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import type { IncomingMessage, ServerResponse } from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { syncJobRecord } from "../../src/jobs/records.ts"
import type { JobRecord } from "../../src/jobs/records.ts"
import { memoryDbPath, openMemoryDb } from "../../src/memory/db.ts"
import { completeFocus, transitionFocus, upsertFocus } from "../../src/memory/focus.ts"
import {
  cleanupHostMetrics,
  insertHostSample,
  listHostSamples,
  queryHostBuckets,
} from "../../src/memory/store-metrics.ts"
import { HttpError } from "../../src/server/http.ts"
import { buildHostSeriesPayload, buildMetricsSeries, parseMetricsSeriesScope } from "../../src/server/metrics-series.ts"
import {
  countWindow,
  METRICS_RANGES,
  METRICS_TIME_ZONE,
  metricsPlan,
  parseMetricsRange,
} from "../../src/server/metrics-range.ts"
import type { HostSample } from "../../src/server/host-metrics.ts"
import type { AppContext } from "../../src/server/route-shared.ts"
import { handleApiRequest } from "../../src/server/routes.ts"
import { clearSettingsCache, setSettings } from "../../src/settings/settings.ts"
import { rmTreeSync } from "../support/scratch.ts"

const NOW = new Date("2026-05-04T16:30:00.000Z")
const DAY = 86_400_000
const ZONE = "Asia/Shanghai"

function tempDb() {
  const dir = mkdtempSync(path.join(tmpdir(), "ctrl-metrics-series-"))
  const db = openMemoryDb(memoryDbPath(dir))
  return { dir, db }
}

function hostSample(at: string, cpu: number, memoryUsed: number): HostSample {
  return {
    at,
    cpu: { percent: cpu, cores: 4 },
    memory: { usedBytes: memoryUsed, totalBytes: 1_000, percent: memoryUsed / 10 },
    network: { rxBytesPerSec: 1_200, txBytesPerSec: 300 },
    process: { rssBytes: 50_000, heapUsedBytes: 20_000, externalBytes: 3_000 },
  }
}

function insertUsage(db: ReturnType<typeof openMemoryDb>, id: string, ts: string, kind: string, prompt: number): void {
  db.prepare(
    "INSERT INTO usage(id, ts, kind, model, prompt_tokens, completion_tokens, cached_tokens, ms, ok, ttft_ms) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?)",
  ).run(id, ts, kind, "m", prompt, 50, 10, 1_000, 100)
}

function job(id: string, state: JobRecord["state"], startedAt: string, code: number): JobRecord {
  return {
    id,
    state,
    task: "work",
    cwd: "/tmp",
    model: "",
    startedAt,
    code,
    elapsedMs: 10,
    updatedAt: startedAt,
  }
}

function fakeRequest(method: string, url: string): IncomingMessage {
  return { method, url, headers: {} } as unknown as IncomingMessage
}

async function callMetrics(
  db: ReturnType<typeof openMemoryDb> | undefined,
  method: string,
  url: string,
): Promise<{ status: number; json: Record<string, any> }> {
  let status = 0
  let payload = ""
  const response = {
    writableEnded: false,
    writeHead(code: number) {
      status = code
      return response
    },
    end(chunk?: string) {
      payload = typeof chunk === "string" ? chunk : ""
      response.writableEnded = true
      return response
    },
  }
  const ctx = {
    memory: { handle: () => db } as unknown as AppContext["memory"],
    agentHome: "/tmp",
    env: {},
  } as unknown as AppContext
  await handleApiRequest(fakeRequest(method, url), response as unknown as ServerResponse, ctx)
  return { status, json: payload === "" ? {} : (JSON.parse(payload) as Record<string, any>) }
}

test("rolling plans align to fixed grids and repeated calls are identical", () => {
  for (const [range, bucket, bucketMs, count] of [
    ["5m", "1s", 1_000, 300],
    ["15m", "15s", 15_000, 60],
    ["1h", "1m", 60_000, 60],
  ] as const) {
    const plan = metricsPlan(range, NOW)
    const repeated = metricsPlan(range, NOW)
    assert.deepEqual(repeated, plan)
    assert.equal(plan.bucket, bucket)
    assert.equal(plan.bucketMs, bucketMs)
    assert.equal(plan.buckets.length, count)
    const last = plan.buckets[plan.buckets.length - 1]
    assert.equal(last?.ts, Math.floor(NOW.getTime() / bucketMs) * bucketMs)
    assert.equal(new Set(plan.buckets.map((item) => item.ts)).size, count)
    assert.equal(plan.buckets.every((item, index) => index === 0 || item.ts - (plan.buckets[index - 1]?.ts ?? 0) === bucketMs), true)
  }
  assert.equal(metricsPlan("5m", NOW).buckets.at(-1)?.label, "00:30:00")
  assert.equal(metricsPlan("15m", NOW).buckets.at(-1)?.label, "00:30:00")
  assert.equal(metricsPlan("1h", NOW).buckets.at(-1)?.label, "00:30")
})

test("repeated 5m builds at the same now are completely identical", () => {
  const { dir, db } = tempDb()
  try {
    insertHostSample(db, hostSample("2026-05-04T16:27:00.000Z", 25, 500))
    insertUsage(db, "u1", "2026-05-04T16:27:00.000Z", "turn", 100)
    const first = buildMetricsSeries(db, { range: "5m", breakdown: "kind", now: NOW })
    const again = buildMetricsSeries(db, { range: "5m", breakdown: "kind", now: NOW })
    assert.deepEqual(again, first)
    assert.equal(JSON.stringify(again), JSON.stringify(first))
    assert.equal(first.bucket, "1s")
    assert.equal(first.bucketMs, 1_000)
    assert.equal(first.buckets.length, 300)
  } finally {
    db.close()
    rmTreeSync(dir)
  }
})

test("today starts at Shanghai midnight even when UTC is still on the previous date", () => {
  const plan = metricsPlan("today", NOW)
  assert.equal(plan.bucket, "5m")
  assert.equal(plan.bucketMs, 300_000)
  assert.equal(plan.from, "2026-05-04T16:00:00.000Z")
  assert.equal(plan.to, "2026-05-05T16:00:00.000Z")
  assert.equal(plan.queryEndMs, Date.parse("2026-05-05T16:00:00.000Z"))
  assert.equal(plan.buckets.length, 288)
  assert.equal(plan.buckets[0]?.ts, Date.parse("2026-05-04T16:00:00.000Z"))
  assert.equal(plan.buckets[0]?.label, "00:00")
  assert.equal(plan.buckets.at(-1)?.label, "23:55")
  assert.deepEqual(metricsPlan("today", new Date("2026-05-04T16:00:01.000Z")), plan, "today's plan does not move in the first second")
  assert.deepEqual(metricsPlan("today", new Date("2026-05-05T15:59:59.000Z")), plan, "today's plan is the whole fixed day, not a slice up to now")
  const window = countWindow("today", NOW)
  assert.deepEqual(window, { from: "2026-05-04T16:00:00.000Z", to: NOW.toISOString() })
  assert.deepEqual(countWindow("5m", NOW), {
    from: new Date(NOW.getTime() - 300_000).toISOString(),
    to: NOW.toISOString(),
  })
})

test("today uses local midnight for the current Shanghai date rather than the UTC date", () => {
  const plan = metricsPlan("today", NOW)
  assert.equal(plan.from, "2026-05-04T16:00:00.000Z", "May 5 00:00 in Shanghai is May 4 16:00 UTC")
  const shifted = countWindow("today", new Date("2026-05-04T15:59:59.000Z"))
  assert.deepEqual(shifted, {
    from: "2026-05-03T16:00:00.000Z",
    to: "2026-05-04T15:59:59.000Z",
  })
})

test("weekly and monthly plans cover local calendar windows with hourly and six hour buckets", () => {
  const week = metricsPlan("7d", NOW)
  assert.equal(week.bucket, "1h")
  assert.equal(week.bucketMs, 3_600_000)
  assert.equal(week.from, "2026-04-28T16:00:00.000Z")
  assert.equal(week.to, "2026-05-05T16:00:00.000Z")
  assert.equal(week.buckets.length, 168)
  assert.equal(week.buckets[0]?.label, "04-29 00:00")
  assert.equal(week.buckets.at(-1)?.label, "05-05 23:00")
  assert.deepEqual(metricsPlan("7d", new Date("2026-05-05T15:59:59.000Z")), week, "the weekly plan keeps the whole calendar range fixed")
  assert.deepEqual(countWindow("7d", NOW), { from: week.from, to: NOW.toISOString() })
  const month = metricsPlan("30d", NOW)
  assert.equal(month.bucket, "6h")
  assert.equal(month.bucketMs, 21_600_000)
  assert.equal(month.from, "2026-04-05T16:00:00.000Z")
  assert.equal(month.to, "2026-05-05T16:00:00.000Z")
  assert.equal(month.buckets.length, 120)
  assert.equal(month.buckets[0]?.label, "04-06 00:00")
  assert.equal(month.buckets.at(-1)?.label, "05-05 18:00")
  assert.deepEqual(metricsPlan("30d", new Date("2026-05-05T15:59:59.000Z")), month, "the monthly plan keeps the whole calendar range fixed")
  assert.deepEqual(countWindow("30d", NOW), { from: month.from, to: NOW.toISOString() })
})

test("parseMetricsRange defaults to today and rejects values outside the unified list", () => {
  assert.equal(parseMetricsRange(""), "today")
  assert.equal(parseMetricsRange(null), "today")
  assert.equal(parseMetricsRange("1H"), "1h")
  assert.equal(parseMetricsRange("30d"), "30d")
  assert.throws(
    () => parseMetricsRange("6h"),
    (error: unknown) =>
      error instanceof HttpError &&
      error.status === 400 &&
      error.message.includes("5m, 15m, 1h, today, 7d, 30d"),
  )
})

test("today's closed five minute buckets stay identical while the clock advances and only the open bucket moves", () => {
  const { dir, db } = tempDb()
  try {
    insertHostSample(db, hostSample("2026-05-04T16:27:00.000Z", 25, 500))
    const first = buildMetricsSeries(db, { range: "today", now: new Date("2026-05-04T16:30:01.000Z") })
    const later = buildMetricsSeries(db, { range: "today", now: new Date("2026-05-04T16:34:58.000Z") })
    assert.equal(first.buckets.length, 288)
    assert.deepEqual(later.buckets, first.buckets, "today buckets keep fixed midnight-anchored boundaries")
    assert.deepEqual(later.window, { from: first.from, to: first.to }, "today's chart window is the whole day and never expands with now")
    assert.deepEqual(later.buckets[0], first.buckets[0])
    const cpuOf = (payload: ReturnType<typeof buildMetricsSeries>) => payload.series.find((item) => item.key === "host.cpu.percent")?.points
    const closedTs = Date.parse("2026-05-04T16:25:00.000Z")
    assert.equal(cpuOf(first)?.find((point) => point.ts === closedTs)?.value, 25)
    assert.equal(cpuOf(later)?.find((point) => point.ts === closedTs)?.value, 25, "a closed today bucket keeps its value as now advances")
  } finally {
    db.close()
    rmTreeSync(dir)
  }
})

test("closed bucket values stay identical when the clock moves inside the same range", () => {
  const { dir, db } = tempDb()
  try {
    insertUsage(db, "u1", "2026-05-04T16:27:00.000Z", "turn", 100)
    const first = buildMetricsSeries(db, { range: "5m", now: new Date("2026-05-04T16:30:01.000Z") })
    const again = buildMetricsSeries(db, { range: "5m", now: new Date("2026-05-04T16:30:01.000Z") })
    assert.deepEqual(again, first)
    const later = buildMetricsSeries(db, { range: "5m", now: new Date("2026-05-04T16:30:58.000Z") })
    const bucketTs = Date.parse("2026-05-04T16:27:00.000Z")
    const tokensFirst = first.series.find((item) => item.key === "usage.tokens")
    const tokensLater = later.series.find((item) => item.key === "usage.tokens")
    assert.equal(tokensFirst?.points.find((point) => point.ts === bucketTs)?.value, 150)
    assert.equal(tokensLater?.points.find((point) => point.ts === bucketTs)?.value, 150)
  } finally {
    db.close()
    rmTreeSync(dir)
  }
})

test("a closed one second bucket keeps its value within the same second and into the next second", () => {
  const { dir, db } = tempDb()
  try {
    insertHostSample(db, hostSample("2026-05-04T16:30:00.000Z", 25, 500))
    insertUsage(db, "u1", "2026-05-04T16:30:00.000Z", "turn", 100)
    const bucketTs = Date.parse("2026-05-04T16:30:00.000Z")
    const values = [
      "2026-05-04T16:30:01.000Z",
      "2026-05-04T16:30:01.900Z",
      "2026-05-04T16:30:02.000Z",
    ].map((stamp) => {
      const payload = buildMetricsSeries(db, { range: "5m", breakdown: "kind", now: new Date(stamp) })
      assert.equal(payload.bucketMs, 1_000)
      const cpu = payload.series.find((item) => item.key === "host.cpu.percent")?.points.find((point) => point.ts === bucketTs)?.value
      const tokens = payload.series.find((item) => item.key === "usage.tokens")?.points.find((point) => point.ts === bucketTs)?.value
      return { cpu, tokens }
    })
    assert.deepEqual(values, [
      { cpu: 25, tokens: 150 },
      { cpu: 25, tokens: 150 },
      { cpu: 25, tokens: 150 },
    ])
  } finally {
    db.close()
    rmTreeSync(dir)
  }
})

test("five minute one second series bridges short holes but keeps real outages and coarse buckets unfilled", () => {
  const { dir, db } = tempDb()
  try {
    insertHostSample(db, hostSample("2026-05-04T16:29:40.000Z", 10, 100))
    insertHostSample(db, hostSample("2026-05-04T16:29:44.000Z", 50, 500))
    insertHostSample(db, hostSample("2026-05-04T16:29:50.000Z", 10, 500))
    insertHostSample(db, hostSample("2026-05-04T16:29:53.000Z", 40, 800))
    insertHostSample(db, hostSample("2026-05-04T16:29:58.000Z", 10, 500))
    const valueAt = (payload: ReturnType<typeof buildMetricsSeries>, key: string, iso: string) =>
      payload.series.find((item) => item.key === key)?.points.find((point) => point.ts === Date.parse(iso))?.value
    const payload = buildMetricsSeries(db, { range: "5m", now: NOW })
    assert.equal(valueAt(payload, "host.cpu.percent", "2026-05-04T16:29:51.000Z"), 20, "the first missing second interpolates between its neighbours")
    assert.equal(valueAt(payload, "host.cpu.percent", "2026-05-04T16:29:52.000Z"), 30, "the second missing second interpolates too")
    assert.equal(valueAt(payload, "host.cpu.percent", "2026-05-04T16:29:53.000Z"), 40, "a measured bucket keeps its real value")
    assert.equal(valueAt(payload, "host.memory.percent", "2026-05-04T16:29:51.000Z"), 60)
    assert.equal(valueAt(payload, "host.memory.percent", "2026-05-04T16:29:52.000Z"), 70)
    assert.equal(valueAt(payload, "host.memory.used_bytes", "2026-05-04T16:29:51.000Z"), 600)
    assert.equal(valueAt(payload, "host.network.rx_bytes_per_sec", "2026-05-04T16:29:51.000Z"), 1_200)
    for (const iso of ["2026-05-04T16:29:41.000Z", "2026-05-04T16:29:42.000Z", "2026-05-04T16:29:43.000Z"]) {
      assert.equal(valueAt(payload, "host.cpu.percent", iso), null, `a three second outage at ${iso} stays empty`)
    }
    for (const iso of ["2026-05-04T16:29:54.000Z", "2026-05-04T16:29:55.000Z", "2026-05-04T16:29:56.000Z", "2026-05-04T16:29:57.000Z"]) {
      assert.equal(valueAt(payload, "host.cpu.percent", iso), null, `a four second outage at ${iso} stays empty`)
    }
    assert.equal(valueAt(payload, "host.cpu.percent", "2026-05-04T16:29:59.000Z"), null, "a trailing hole has no right neighbour and stays empty")
    const again = buildMetricsSeries(db, { range: "5m", now: NOW })
    assert.deepEqual(again, payload, "the filled series is deterministic for the same clock")
    const later = buildMetricsSeries(db, { range: "5m", now: new Date("2026-05-04T16:30:01.000Z") })
    assert.equal(valueAt(later, "host.cpu.percent", "2026-05-04T16:29:51.000Z"), 20, "a closed filled bucket keeps its value on the next second")
    assert.equal(valueAt(later, "host.cpu.percent", "2026-05-04T16:29:53.000Z"), 40, "a closed measured bucket keeps its value on the next second")
    const quarter = buildMetricsSeries(db, { range: "15m", now: NOW })
    assert.equal(quarter.bucketMs, 15_000)
    assert.equal(valueAt(quarter, "host.cpu.percent", "2026-05-04T16:29:30.000Z"), 30, "coarse buckets average only real samples and never interpolate")
  } finally {
    db.close()
    rmTreeSync(dir)
  }
})

test("old five second samples and new one second samples land in their own buckets while coarse buckets still average", () => {
  const { dir, db } = tempDb()
  try {
    insertHostSample(db, hostSample("2026-05-04T16:27:00.000Z", 10, 100))
    insertHostSample(db, hostSample("2026-05-04T16:27:05.000Z", 20, 200))
    insertHostSample(db, hostSample("2026-05-04T16:27:06.000Z", 30, 300))
    insertHostSample(db, hostSample("2026-05-04T16:27:07.000Z", 40, 400))
    insertUsage(db, "u-old", "2026-05-04T16:27:00.000Z", "turn", 100)
    insertUsage(db, "u-five", "2026-05-04T16:27:05.000Z", "turn", 200)
    insertUsage(db, "u-one", "2026-05-04T16:27:06.000Z", "turn", 300)
    const fine = buildMetricsSeries(db, { range: "5m", breakdown: "kind", now: NOW })
    assert.equal(fine.bucket, "1s")
    assert.equal(fine.bucketMs, 1_000)
    assert.equal(fine.buckets.length, 300)
    const cpuPoints = fine.series.find((item) => item.key === "host.cpu.percent")?.points
    const expectedCpu = new Map([
      [Date.parse("2026-05-04T16:27:00.000Z"), 10],
      [Date.parse("2026-05-04T16:27:05.000Z"), 20],
      [Date.parse("2026-05-04T16:27:06.000Z"), 30],
      [Date.parse("2026-05-04T16:27:07.000Z"), 40],
    ])
    for (const [ts, value] of expectedCpu) {
      assert.equal(cpuPoints?.find((point) => point.ts === ts)?.value, value, `the sample at ${ts} lands in its own one second bucket`)
    }
    assert.equal(cpuPoints?.find((point) => point.ts === Date.parse("2026-05-04T16:27:01.000Z"))?.value, null)
    const usagePoints = fine.series.find((item) => item.key === "usage.tokens.turn")?.points
    assert.equal(usagePoints?.find((point) => point.ts === Date.parse("2026-05-04T16:27:00.000Z"))?.value, 150)
    assert.equal(usagePoints?.find((point) => point.ts === Date.parse("2026-05-04T16:27:05.000Z"))?.value, 250)
    assert.equal(usagePoints?.find((point) => point.ts === Date.parse("2026-05-04T16:27:06.000Z"))?.value, 350)
    const coarseTs = Date.parse("2026-05-04T16:27:00.000Z")
    const quarter = buildMetricsSeries(db, { range: "15m", now: NOW })
    assert.equal(quarter.bucket, "15s")
    assert.equal(quarter.bucketMs, 15_000)
    const quarterCpu = quarter.series.find((item) => item.key === "host.cpu.percent")?.points
    assert.equal(quarterCpu?.find((point) => point.ts === coarseTs)?.value, 25)
    const quarterUsage = quarter.series.find((item) => item.key === "usage.tokens")?.points
    assert.equal(quarterUsage?.find((point) => point.ts === coarseTs)?.value, 750)
    const hour = buildMetricsSeries(db, { range: "1h", now: NOW })
    assert.equal(hour.bucket, "1m")
    assert.equal(hour.bucketMs, 60_000)
    const hourCpu = hour.series.find((item) => item.key === "host.cpu.percent")?.points
    assert.equal(hourCpu?.find((point) => point.ts === coarseTs)?.value, 25)
  } finally {
    db.close()
    rmTreeSync(dir)
  }
})

test("host samples survive a close and reopen with nested null fields intact", () => {
  const { dir, db } = tempDb()
  const file = memoryDbPath(dir)
  const full = hostSample("2026-05-04T16:10:00.000Z", 12.5, 400)
  const sparse: HostSample = {
    at: "2026-05-04T16:10:05.000Z",
    cpu: null,
    memory: null,
    network: null,
    process: null,
  }
  try {
    insertHostSample(db, full)
    insertHostSample(db, sparse)
  } finally {
    db.close()
  }
  const reopened = openMemoryDb(file)
  try {
    assert.deepEqual(listHostSamples(reopened), [full, sparse])
  } finally {
    reopened.close()
    rmTreeSync(dir)
  }
})

test("cleanup rolls old raw samples into weighted minute rollups and expires after ninety days", () => {
  const { dir, db } = tempDb()
  const nowMs = Date.parse("2026-05-04T16:30:00.000Z")
  const oldA = nowMs - 10 * DAY + 10_000
  const oldB = nowMs - 10 * DAY + 40_000
  try {
    insertHostSample(db, hostSample(new Date(oldA).toISOString(), 10, 200))
    insertHostSample(db, hostSample(new Date(oldB).toISOString(), 30, 600))
    const cleaned = cleanupHostMetrics(db, nowMs)
    assert.equal(cleaned.rolledSamples, 2)
    assert.equal(cleaned.rollupBuckets, 1)
    assert.equal(cleaned.deletedRaw, 2)
    const bucketTs = Math.floor(oldA / 60_000) * 60_000
    const rollup = db.prepare("SELECT * FROM host_metric_rollups WHERE bucket_ts = ?").get(bucketTs) as Record<string, any>
    assert.equal(rollup.sample_count, 2)
    assert.equal(rollup.cpu_percent, 20)
    assert.equal(rollup.memory_used_bytes, 400)
    const plan = metricsPlan("30d", new Date(nowMs))
    const buckets = queryHostBuckets(db, {
      fromMs: plan.buckets[0]?.ts ?? plan.anchorMs,
      toMs: plan.queryEndMs,
      anchorMs: plan.anchorMs,
      bucketMs: plan.bucketMs,
      bucketCount: plan.buckets.length,
    })
    const index = Math.floor((bucketTs - plan.anchorMs) / plan.bucketMs)
    assert.equal(buckets[index]?.cpuPercent, 20)
    assert.equal(buckets[index]?.sampleCount, 2)
    const expired = cleanupHostMetrics(db, nowMs + 91 * DAY)
    assert.equal(expired.deletedRollups, 1)
    assert.equal(Number(db.prepare("SELECT count(*) AS n FROM host_metric_rollups").get()?.n), 0)
  } finally {
    db.close()
    rmTreeSync(dir)
  }
})

function seedCounts(db: ReturnType<typeof openMemoryDb>): void {
  setSettings(db, { timezone: "UTC" })
  const recentDone = upsertFocus(db, { text: "done within five minutes", now: new Date("2026-05-04T16:27:00.000Z") })
  completeFocus(db, recentDone.id, new Date("2026-05-04T16:27:00.000Z"))
  const olderDone = upsertFocus(db, { text: "done earlier today", now: new Date("2026-05-04T16:10:00.000Z") })
  completeFocus(db, olderDone.id, new Date("2026-05-04T16:10:00.000Z"))
  const dropped = upsertFocus(db, { text: "dropped earlier today", now: new Date("2026-05-04T16:12:00.000Z") })
  transitionFocus(db, { id: dropped.id, state: "dropped", reason: "no", now: new Date("2026-05-04T16:12:00.000Z") })
  upsertFocus(db, { text: "still active", now: new Date("2026-05-04T16:15:00.000Z") })
  syncJobRecord(db, job("recent-ok", "exited", "2026-05-04T16:27:00.000Z", 0))
  syncJobRecord(db, job("older-fail", "failed", "2026-05-04T16:10:00.000Z", 1))
}

test("counts use the exact range window and today keeps the full Shanghai day", () => {
  const { dir, db } = tempDb()
  try {
    seedCounts(db)
    const five = buildMetricsSeries(db, { range: "5m", now: NOW })
    assert.equal(five.timeZone, ZONE)
    assert.equal(five.counts.date, "2026-05-05")
    assert.equal(five.counts.timezone, ZONE)
    assert.equal(five.counts.from, "2026-05-04T16:25:00.000Z")
    assert.equal(five.counts.focus.done, 1)
    assert.equal(five.counts.focus.dropped, 0)
    assert.equal(five.counts.focus.active, 1)
    assert.equal(five.counts.workers.total, 1)
    assert.equal(five.counts.workers.succeeded, 1)
    const today = buildMetricsSeries(db, { range: "today", now: NOW })
    assert.equal(today.counts.from, "2026-05-04T16:00:00.000Z")
    assert.equal(today.counts.focus.done, 2)
    assert.equal(today.counts.focus.dropped, 1)
    assert.equal(today.counts.workers.total, 2)
    assert.equal(today.counts.workers.succeeded, 1)
    assert.equal(today.counts.workers.failed, 1)
  } finally {
    clearSettingsCache()
    db.close()
    rmTreeSync(dir)
  }
})

test("metrics series shares one ts grid across host, usage and kind dimensions", () => {
  const { dir, db } = tempDb()
  try {
    insertHostSample(db, hostSample("2026-05-04T16:27:00.000Z", 25, 500))
    insertUsage(db, "u-turn", "2026-05-04T16:27:00.000Z", "turn", 100)
    insertUsage(db, "u-worker", "2026-05-04T16:27:00.000Z", "worker", 40)
    const payload = buildMetricsSeries(db, { range: "5m", breakdown: "kind", now: NOW })
    assert.equal(payload.timeZone, METRICS_TIME_ZONE)
    assert.equal(payload.bucket, "1s")
    assert.equal(payload.bucketMs, 1_000)
    assert.equal(payload.buckets.length, 300)
    assert.equal(payload.usage.buckets.length, 300)
    assert.deepEqual(payload.usage.buckets.map((bucket) => bucket.ts), payload.buckets.map((bucket) => bucket.ts))
    const expectedKeys = [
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
      "usage.tokens.turn",
      "usage.cost_usd.turn",
      "usage.requests.turn",
      "usage.tokens.worker",
      "usage.cost_usd.worker",
      "usage.requests.worker",
    ]
    assert.deepEqual(payload.series.map((item) => item.key).sort(), expectedKeys.sort())
    for (const item of payload.series) {
      assert.equal(item.points.length, payload.buckets.length)
      assert.equal(item.points.every((point, index) => point.ts === payload.buckets[index]?.ts), true)
      assert.equal(typeof item.dims.source, "string")
      assert.equal(typeof item.dims.metric, "string")
    }
    const turnTokens = payload.series.find((item) => item.key === "usage.tokens.turn")
    const turnBucket = payload.buckets.find((bucket) => bucket.ts === Date.parse("2026-05-04T16:27:00.000Z"))
    assert.equal(turnTokens?.dims.kind, "turn")
    assert.equal(turnTokens?.points.find((point) => point.ts === turnBucket?.ts)?.value, 150)
    const hostValue = (key: string) =>
      payload.series.find((item) => item.key === key)?.points.find((point) => point.ts === turnBucket?.ts)?.value
    assert.equal(hostValue("host.cpu.percent"), 25)
    assert.equal(hostValue("host.memory.percent"), 50)
    assert.equal(hostValue("host.memory.used_bytes"), 500)
    assert.equal(hostValue("host.memory.total_bytes"), 1_000)
    assert.equal(hostValue("host.network.rx_bytes_per_sec"), 1_200)
    assert.equal(hostValue("host.network.tx_bytes_per_sec"), 300)
    assert.equal(hostValue("host.process.rss_bytes"), 50_000)
    const serialized = JSON.parse(JSON.stringify(payload)) as typeof payload
    const serializedRx = serialized.series.find((item) => item.key === "host.network.rx_bytes_per_sec")?.points.find((point) => point.ts === turnBucket?.ts)?.value
    const serializedTx = serialized.series.find((item) => item.key === "host.network.tx_bytes_per_sec")?.points.find((point) => point.ts === turnBucket?.ts)?.value
    assert.equal(serializedRx, 1_200)
    assert.equal(serializedTx, 300)
    assert.equal(JSON.stringify(payload.usage.notes).includes("估算"), false)
    assert.equal(JSON.stringify(payload).includes("估算"), false)
  } finally {
    db.close()
    rmTreeSync(dir)
  }
})

const HOST_SERIES_KEYS = [
  "host.cpu.percent",
  "host.memory.percent",
  "host.memory.used_bytes",
  "host.memory.total_bytes",
  "host.network.rx_bytes_per_sec",
  "host.network.tx_bytes_per_sec",
  "host.process.rss_bytes",
]

function assertHostSeriesShape(db: ReturnType<typeof openMemoryDb>): void {
  for (const range of ["5m", "15m", "1h", "today"] as const) {
    const plan = metricsPlan(range, NOW)
    const payload = buildMetricsSeries(db, { range, now: NOW })
    const host = payload.series.filter((item) => item.dims.source === "host")
    assert.deepEqual(host.map((item) => item.key).sort(), [...HOST_SERIES_KEYS].sort(), `${range} keeps every host series definition`)
    for (const item of host) {
      assert.equal(item.points.length, plan.buckets.length, `${range} ${item.key} has one point per bucket`)
      assert.equal(item.points.every((point, index) => point.ts === plan.buckets[index]?.ts), true, `${range} ${item.key} shares the bucket grid`)
    }
  }
}

test("host series definitions and bucket counts survive empty, dropped and legacy tables", () => {
  const { dir, db } = tempDb()
  try {
    assertHostSeriesShape(db)
    db.exec("DROP TABLE host_samples;\nDROP TABLE host_metric_rollups;")
    assertHostSeriesShape(db)
    db.exec("DROP TABLE host_samples;\nDROP TABLE host_metric_rollups;")
    db.exec(`
CREATE TABLE host_samples (
  ts INTEGER PRIMARY KEY,
  cpu_percent REAL,
  cpu_cores INTEGER,
  memory_used_bytes INTEGER,
  memory_total_bytes INTEGER,
  memory_percent REAL,
  rss_bytes INTEGER,
  heap_used_bytes INTEGER,
  external_bytes INTEGER
);
CREATE TABLE host_metric_rollups (
  bucket_ts INTEGER PRIMARY KEY,
  sample_count INTEGER NOT NULL,
  cpu_percent REAL,
  memory_used_bytes REAL,
  memory_total_bytes REAL,
  memory_percent REAL,
  rss_bytes REAL
);
`)
    db.prepare(
      "INSERT INTO host_samples(ts, cpu_percent, cpu_cores, memory_used_bytes, memory_total_bytes, memory_percent, rss_bytes) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).run(Date.parse("2026-05-04T16:27:00.000Z"), 25, 8, 500, 1_000, 50, 50_000)
    assertHostSeriesShape(db)
  } finally {
    db.close()
    rmTreeSync(dir)
  }
})

test("the host boot scope keeps only the five first-screen host series, the 15m grid and the 15m counts", () => {
  const { dir, db } = tempDb()
  try {
    insertHostSample(db, hostSample("2026-05-04T16:27:00.000Z", 25, 500))
    insertHostSample(db, hostSample("2026-05-04T16:29:00.000Z", 35, 600))
    insertUsage(db, "u1", "2026-05-04T16:28:00.000Z", "turn", 100)
    const payload = buildHostSeriesPayload(db, { range: "15m", now: NOW })
    assert.equal(payload.range, "15m")
    assert.equal(payload.bucket, "15s")
    assert.equal(payload.bucketMs, 15_000)
    assert.equal(payload.buckets.length, 60)
    assert.equal(payload.window.from, payload.buckets[0]?.at)
    assert.equal(Date.parse(payload.window.to), (payload.buckets[59]?.ts ?? 0) + 15_000)
    assert.deepEqual(payload.series.map((item) => item.key), [
      "host.cpu.percent",
      "host.memory.used_bytes",
      "host.memory.total_bytes",
      "host.network.rx_bytes_per_sec",
      "host.network.tx_bytes_per_sec",
    ])
    assert.equal("usage" in payload, false)
    assert.equal("llmUsage" in payload, false)
    assert.equal(payload.counts.timezone, "Asia/Shanghai")
    const cpu = payload.series[0]
    assert.ok(cpu !== undefined)
    assert.equal(cpu.points.length, 60)
    const withValue = cpu.points.filter((point) => point.value !== null)
    assert.ok(withValue.length >= 1, "the samples inside the window are painted")
    assert.ok(withValue.length < 60, "the missing buckets stay null instead of inventing zeros")
    assert.equal(cpu.points.some((point) => point.value === 25 || point.value === 35), true, "the short sample history is kept")
    assert.equal(parseMetricsSeriesScope(null), "all")
    assert.equal(parseMetricsSeriesScope("HOST"), "host")
    assert.throws(() => parseMetricsSeriesScope("focus"), /series must be one of all, host/u)
  } finally {
    db.close()
    rmTreeSync(dir)
  }
})

test("the host-only 15m series keeps each bucket's own average instead of filling every bucket with one reading", () => {
  const { dir, db } = tempDb()
  try {
    const samples = [
      ["2026-05-04T16:28:00.000Z", 10, 100, 1_000, 100],
      ["2026-05-04T16:28:15.000Z", 30, 200, 2_000, 200],
      ["2026-05-04T16:28:30.000Z", 60, 300, 4_000, 400],
    ] as const
    for (const [at, cpu, used, rx, tx] of samples) {
      insertHostSample(db, { ...hostSample(at, cpu, used), network: { rxBytesPerSec: rx, txBytesPerSec: tx } })
    }
    const payload = buildHostSeriesPayload(db, { range: "15m", now: NOW })
    assert.equal(payload.bucketMs, 15_000)
    const valuesOf = (key: string) => payload.series.find((item) => item.key === key)?.points ?? []
    const expected = samples.map(([at]) => Date.parse(at))
    const cpu = valuesOf("host.cpu.percent")
    const used = valuesOf("host.memory.used_bytes")
    const rx = valuesOf("host.network.rx_bytes_per_sec")
    const tx = valuesOf("host.network.tx_bytes_per_sec")
    assert.deepEqual(expected.map((ts) => cpu.find((point) => point.ts === ts)?.value), [10, 30, 60], "each 15s bucket keeps its own cpu average")
    assert.deepEqual(expected.map((ts) => used.find((point) => point.ts === ts)?.value), [100, 200, 300], "memory keeps its own bucket values")
    assert.deepEqual(expected.map((ts) => rx.find((point) => point.ts === ts)?.value), [1_000, 2_000, 4_000], "receive rate keeps its own bucket values")
    assert.deepEqual(expected.map((ts) => tx.find((point) => point.ts === ts)?.value), [100, 200, 400], "send rate keeps its own bucket values")
    assert.equal(cpu.filter((point) => point.value !== null).length, 3, "only the sampled buckets carry a value, not a last value repeated across all sixty")
    assert.equal(new Set(cpu.map((point) => point.value).filter((value) => value !== null)).size, 3, "the three sampled buckets stay distinct")
  } finally {
    db.close()
    rmTreeSync(dir)
  }
})

test("the metrics series route enforces GET, valid ranges and an available database", async () => {
  const { dir, db } = tempDb()
  try {
    insertUsage(db, "u1", new Date().toISOString(), "turn", 100)
    const ok = await callMetrics(db, "GET", "/api/metrics/series?range=5m&breakdown=kind")
    assert.equal(ok.status, 200)
    assert.equal(ok.json.range, "5m")
    assert.equal(ok.json.bucket, "1s")
    assert.equal(ok.json.bucketMs, 1_000)
    assert.equal(ok.json.buckets.length, 300)
    assert.equal(Array.isArray(ok.json.series), true)
    assert.equal(ok.json.usage.breakdown, "kind")
    const versioned = await callMetrics(db, "GET", "/api/v1/metrics/series?range=today")
    assert.equal(versioned.status, 200)
    assert.equal(versioned.json.range, "today")
    assert.equal((await callMetrics(db, "POST", "/api/metrics/series")).status, 405)
    const bad = await callMetrics(db, "GET", "/api/metrics/series?range=6h")
    assert.equal(bad.status, 400)
    assert.match(String(bad.json.error), /range must be one of 5m, 15m, 1h, today, 7d, 30d/u)
    const hostOnly = await callMetrics(db, "GET", "/api/v1/metrics/series?range=15m&series=host")
    assert.equal(hostOnly.status, 200)
    assert.equal(hostOnly.json.range, "15m")
    assert.equal(hostOnly.json.buckets.length, 60)
    assert.deepEqual(hostOnly.json.series.map((item: any) => item.key), [
      "host.cpu.percent",
      "host.memory.used_bytes",
      "host.memory.total_bytes",
      "host.network.rx_bytes_per_sec",
      "host.network.tx_bytes_per_sec",
    ])
    assert.equal(hostOnly.json.usage, undefined)
    assert.equal(hostOnly.json.llmUsage, undefined)
    assert.equal(typeof hostOnly.json.counts, "object")
    const badScope = await callMetrics(db, "GET", "/api/metrics/series?series=focus")
    assert.equal(badScope.status, 400)
    assert.match(String(badScope.json.error), /series must be one of all, host/u)
    const unavailable = await callMetrics(undefined, "GET", "/api/metrics/series")
    assert.equal(unavailable.status, 503)
  } finally {
    db.close()
    rmTreeSync(dir)
  }
})

test("all six ranges publish bucket aligned windows and keep every surviving timestamp's label and value stable", () => {
  const { dir, db } = tempDb()
  try {
    insertHostSample(db, hostSample("2026-05-04T16:27:00.000Z", 25, 500))
    insertUsage(db, "u1", "2026-05-04T16:27:00.000Z", "turn", 100)
    const firstNow = new Date("2026-05-04T16:30:01.200Z")
    const laterNow = new Date("2026-05-04T16:30:02.900Z")
    for (const range of METRICS_RANGES) {
      const first = buildMetricsSeries(db, { range, breakdown: "kind", now: firstNow })
      const later = buildMetricsSeries(db, { range, breakdown: "kind", now: laterNow })
      const firstBucket = first.buckets[0]
      const firstLast = first.buckets[first.buckets.length - 1]
      assert.ok(firstBucket !== undefined && firstLast !== undefined)
      assert.equal(Date.parse(first.window.from), firstBucket.ts, `${range} window starts on its first bucket`)
      assert.equal(Date.parse(first.window.to), firstLast.ts + first.bucketMs, `${range} window ends on its last bucket boundary`)
      assert.equal(first.window.to, new Date(firstLast.ts + first.bucketMs).toISOString(), `${range} window carries no request latency milliseconds`)
      assert.equal(first.generatedAt, firstNow.toISOString())
      const laterBuckets = new Map(later.buckets.map((bucket) => [bucket.ts, bucket]))
      const laterCpu = new Map((later.series.find((item) => item.key === "host.cpu.percent")?.points ?? []).map((point) => [point.ts, point.value]))
      const earlierCpu = new Map((first.series.find((item) => item.key === "host.cpu.percent")?.points ?? []).map((point) => [point.ts, point.value]))
      let shared = 0
      for (const bucket of first.buckets) {
        const other = laterBuckets.get(bucket.ts)
        if (other === undefined) continue
        shared += 1
        assert.equal(other.label, bucket.label, `${range} timestamp ${bucket.ts} keeps the same label after refresh`)
        assert.equal(other.at, bucket.at, `${range} timestamp ${bucket.ts} keeps the same ISO instant after refresh`)
        if (earlierCpu.get(bucket.ts) !== null && earlierCpu.get(bucket.ts) !== undefined) {
          assert.equal(laterCpu.get(bucket.ts), earlierCpu.get(bucket.ts), `${range} closed bucket ${bucket.ts} keeps the same value after refresh`)
        }
      }
      assert.ok(shared >= (range === "today" || range === "7d" || range === "30d" ? first.buckets.length : first.buckets.length - 2), `${range} shares almost the whole bucket set across a refresh`)
    }
  } finally {
    db.close()
    rmTreeSync(dir)
  }
})

