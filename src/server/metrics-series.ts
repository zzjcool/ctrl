import type { DatabaseSync } from "node:sqlite"
import { queryHostBuckets } from "../memory/store-metrics.ts"
import { HttpError } from "./http.ts"
import { listDispatchEvents } from "../memory/store-dispatch.ts"
import type { HostBucketAverage } from "../memory/store-metrics.ts"
import { dateKey } from "../shared/dates.ts"
import { buildCostSeries, parseCostBreakdown } from "./observe-cost-series.ts"
import { buildLlmSeries, type LlmUsageAggregate } from "./llm-series.ts"
import type { ObserveCostBucket, ObserveCostEntry, ObserveCostSeries } from "./observe-types.ts"
import {
  countWindow,
  METRICS_TIME_ZONE,
  metricsPlan,
  parseMetricsRange,
  type MetricsPlan,
  type MetricsRange,
} from "./metrics-range.ts"
import { readRangeStats } from "./today-stats.ts"
import type { TodayFocusStats, TodayWorkerStats } from "./today-stats.ts"

export const METRICS_SERIES_PATH = "/api/metrics/series"

const HOST_SHORT_GAP_MAX_MISSING = 2

interface MetricPoint {
  ts: number
  value: number | null
}

interface MetricDims {
  source: "host" | "usage" | "dispatch"
  metric: string
  kind?: string
  agentKind?: string
  focusId?: string
}

interface MetricSeries {
  key: string
  label: string
  unit: string
  dims: MetricDims
  points: MetricPoint[]
}

interface MetricsCounts {
  date: string
  timezone: string
  from: string
  to: string
  focus: TodayFocusStats
  workers: TodayWorkerStats
  dispatch: { focus: number; workers: number }
}

interface MetricsSeriesPayload {
  generatedAt: string
  range: MetricsRange
  timeZone: string
  bucket: string
  bucketMs: number
  from: string
  to: string
  window: { from: string; to: string }
  buckets: Array<{ ts: number; at: string; label: string }>
  series: MetricSeries[]
  usage: ObserveCostSeries
  llmUsage: LlmUsageAggregate
  counts: MetricsCounts
}

interface MetricsHostSeriesPayload {
  generatedAt: string
  range: MetricsRange
  timeZone: string
  bucket: string
  bucketMs: number
  from: string
  to: string
  window: { from: string; to: string }
  buckets: Array<{ ts: number; at: string; label: string }>
  series: MetricSeries[]
  counts: MetricsCounts
}

interface MetricsSeriesOptions {
  range?: string | null
  breakdown?: string | null
  now?: Date
  env?: NodeJS.ProcessEnv
}

export type MetricsSeriesScope = "all" | "host"

export function parseMetricsSeriesScope(raw: string | null | undefined): MetricsSeriesScope {
  const value = String(raw ?? "").trim().toLowerCase()
  if (value === "" || value === "all") return "all"
  if (value === "host") return "host"
  throw new HttpError(400, "series must be one of all, host")
}

type HostField =
  | "cpuPercent"
  | "memoryPercent"
  | "memoryUsedBytes"
  | "memoryTotalBytes"
  | "rxBytesPerSec"
  | "txBytesPerSec"
  | "rssBytes"

interface HostSeriesDefinition {
  key: string
  label: string
  unit: string
  metric: string
  field: HostField
}

interface UsageSeriesDefinition {
  key: string
  label: string
  unit: string
  metric: string
}

const HOST_SERIES: readonly HostSeriesDefinition[] = [
  { key: "host.cpu.percent", label: "CPU", unit: "percent", metric: "cpu.percent", field: "cpuPercent" },
  { key: "host.memory.percent", label: "内存使用率", unit: "percent", metric: "memory.percent", field: "memoryPercent" },
  { key: "host.memory.used_bytes", label: "已用内存", unit: "bytes", metric: "memory.used_bytes", field: "memoryUsedBytes" },
  { key: "host.memory.total_bytes", label: "总内存", unit: "bytes", metric: "memory.total_bytes", field: "memoryTotalBytes" },
  { key: "host.network.rx_bytes_per_sec", label: "入站流量", unit: "bytes/s", metric: "network.rx_bytes_per_sec", field: "rxBytesPerSec" },
  { key: "host.network.tx_bytes_per_sec", label: "出站流量", unit: "bytes/s", metric: "network.tx_bytes_per_sec", field: "txBytesPerSec" },
  { key: "host.process.rss_bytes", label: "进程常驻内存", unit: "bytes", metric: "process.rss_bytes", field: "rssBytes" },
]

const HOST_BOOT_SERIES_KEYS = new Set([
  "host.cpu.percent",
  "host.memory.used_bytes",
  "host.memory.total_bytes",
  "host.network.rx_bytes_per_sec",
  "host.network.tx_bytes_per_sec",
])

const USAGE_SERIES: readonly UsageSeriesDefinition[] = [
  { key: "usage.tokens", label: "Token", unit: "tokens", metric: "tokens" },
  { key: "usage.cost_usd", label: "费用", unit: "usd", metric: "cost_usd" },
  { key: "usage.requests", label: "请求数", unit: "requests", metric: "requests" },
  { key: "usage.speed_tps", label: "生成速度", unit: "tokens/s", metric: "speed_tps" },
  { key: "usage.ttft_ms", label: "首字耗时", unit: "ms", metric: "ttft_ms" },
  { key: "usage.traffic_tokens", label: "流量 Token", unit: "tokens", metric: "traffic_tokens" },
]

const KIND_SERIES_METRICS: readonly ["tokens", "cost_usd", "requests"] = ["tokens", "cost_usd", "requests"]

function zeroHostBuckets(plan: MetricsPlan): Array<HostBucketAverage | undefined> {
  return plan.buckets.map(() => undefined)
}

function hostBucketsOf(db: DatabaseSync, plan: MetricsPlan): Array<HostBucketAverage | undefined> {
  if (plan.buckets.length === 0) return []
  const fromMs = plan.buckets[0]?.ts ?? plan.anchorMs
  try {
    return queryHostBuckets(db, {
      fromMs,
      toMs: plan.queryEndMs,
      anchorMs: plan.anchorMs,
      bucketMs: plan.bucketMs,
      bucketCount: plan.buckets.length,
    })
  } catch {
    return zeroHostBuckets(plan)
  }
}

function fillHostShortGaps(values: Array<number | null>, maxMissing: number): Array<number | null> {
  const out = values.slice()
  let previous = -1
  for (let index = 0; index < out.length; index += 1) {
    if (out[index] === null) continue
    const missing = index - previous - 1
    if (previous >= 0 && missing > 0 && missing <= maxMissing) {
      const left = out[previous] as number
      const right = out[index] as number
      const span = index - previous
      for (let step = 1; step < span; step += 1) {
        out[previous + step] = left + ((right - left) * step) / span
      }
    }
    previous = index
  }
  return out
}

function buildHostSeries(db: DatabaseSync, plan: MetricsPlan): MetricSeries[] {
  const buckets = hostBucketsOf(db, plan)
  const valuesOf = (field: HostField): Array<number | null> => {
    const values = plan.buckets.map((_bucket, index) => buckets[index]?.[field] ?? null)
    return plan.bucketMs === 1_000 ? fillHostShortGaps(values, HOST_SHORT_GAP_MAX_MISSING) : values
  }
  return HOST_SERIES.map((definition) => {
    const values = valuesOf(definition.field)
    return {
      key: definition.key,
      label: definition.label,
      unit: definition.unit,
      dims: { source: "host" as const, metric: definition.metric },
      points: plan.buckets.map((bucket, index) => ({
        ts: bucket.ts,
        value: values[index] ?? null,
      })),
    }
  })
}

function entryValue(entry: ObserveCostEntry | undefined, metric: string): number | null {
  if (entry === undefined || entry.calls === 0) return null
  if (metric === "cost_usd") return entry.costUsd
  if (metric === "requests") return entry.calls
  if (metric === "speed_tps") return entry.speedTps
  if (metric === "ttft_ms") return entry.ttftMs
  if (metric === "traffic_tokens") return entry.trafficTokens
  return entry.tokens
}

function usageSeriesPoints(
  plan: MetricsPlan,
  byTs: Map<number, ObserveCostBucket>,
  metric: string,
  kind?: string,
): MetricPoint[] {
  return plan.buckets.map((bucket) => {
    const found = byTs.get(bucket.ts)
    if (found === undefined) return { ts: bucket.ts, value: null }
    const entry = kind === undefined ? found : found.kinds.find((item) => item.kind === kind)
    return { ts: bucket.ts, value: entryValue(entry, metric) }
  })
}

function kindSeries(plan: MetricsPlan, cost: ObserveCostSeries, byTs: Map<number, ObserveCostBucket>): MetricSeries[] {
  const kinds = [...new Set(cost.byKind.map((entry) => entry.kind))].sort((left, right) => left.localeCompare(right))
  const series: MetricSeries[] = []
  for (const kind of kinds) {
    for (const metric of KIND_SERIES_METRICS) {
      const label = metric === "tokens" ? `Token (${kind})` : metric === "cost_usd" ? `费用 (${kind})` : `请求数 (${kind})`
      series.push({
        key: `usage.${metric}.${kind}`,
        label,
        unit: USAGE_SERIES.find((item) => item.metric === metric)?.unit ?? "count",
        dims: { source: "usage", metric, kind },
        points: usageSeriesPoints(plan, byTs, metric, kind),
      })
    }
  }
  return series
}

function buildUsageSeries(
  plan: MetricsPlan,
  cost: ObserveCostSeries,
): { series: MetricSeries[]; kinds: MetricSeries[] } {
  const byTs = new Map<number, ObserveCostBucket>()
  for (const bucket of cost.buckets) byTs.set(bucket.ts, bucket)
  const series = USAGE_SERIES.map((definition) => ({
    key: definition.key,
    label: definition.label,
    unit: definition.unit,
    dims: { source: "usage" as const, metric: definition.metric },
    points: usageSeriesPoints(plan, byTs, definition.metric),
  }))
  return { series, kinds: kindSeries(plan, cost, byTs) }
}

function usageResponse(cost: ObserveCostSeries, breakdown: "none" | "kind"): ObserveCostSeries {
  if (breakdown === "kind") return cost
  return {
    ...cost,
    breakdown: "none",
    buckets: cost.buckets.map((bucket) => ({ ...bucket, kinds: [] })),
  }
}

const DISPATCH_SERIES = [
  { key: "dispatch.focus", label: "派发 Focus", kind: "focus" as const, metric: "dispatch.focus" },
  { key: "dispatch.workers", label: "派发 Worker", kind: "worker" as const, metric: "dispatch.workers" },
]

function buildDispatchSeries(db: DatabaseSync, plan: MetricsPlan): MetricSeries[] {
  const first = plan.buckets[0]?.ts ?? plan.anchorMs
  const since = new Date(first).toISOString()
  const until = new Date(plan.queryEndMs).toISOString()
  return DISPATCH_SERIES.map((definition) => {
    let times: number[] = []
    try {
      times = listDispatchEvents(db, { kind: definition.kind, since, until }).map((event) => Date.parse(event.at))
    } catch {
      times = []
    }
    const points = plan.buckets.map((bucket) => {
      const end = bucket.ts + plan.bucketMs
      const value = times.filter((at) => Number.isFinite(at) && at >= bucket.ts && at < end).length
      return { ts: bucket.ts, value }
    })
    return {
      key: definition.key,
      label: definition.label,
      unit: "count",
      dims: { source: "dispatch", metric: definition.metric, kind: definition.kind },
      points,
    }
  })
}

function buildCounts(db: DatabaseSync, range: MetricsRange, now: Date): MetricsCounts {
  const window = countWindow(range, now)
  const untilExclusive = new Date(Date.parse(window.to) + 1).toISOString()
  const stats = readRangeStats(db, window.from, untilExclusive)
  return {
    date: dateKey(now, METRICS_TIME_ZONE),
    timezone: METRICS_TIME_ZONE,
    from: window.from,
    to: window.to,
    focus: stats.focus,
    workers: stats.workers,
    dispatch: { focus: stats.focus.dispatched, workers: stats.workers.dispatched },
  }
}

function payloadBase(plan: MetricsPlan, now: Date): Omit<MetricsHostSeriesPayload, "series" | "counts"> {
  return {
    generatedAt: now.toISOString(),
    range: plan.range,
    timeZone: METRICS_TIME_ZONE,
    bucket: plan.bucket,
    bucketMs: plan.bucketMs,
    from: plan.from,
    to: plan.to,
    window: { from: plan.from, to: new Date(plan.queryEndMs).toISOString() },
    buckets: plan.buckets,
  }
}

export function buildHostSeriesPayload(
  db: DatabaseSync,
  options: { range?: string | null; now?: Date } = {},
): MetricsHostSeriesPayload {
  const range = parseMetricsRange(options.range)
  const now = options.now ?? new Date()
  const plan = metricsPlan(range, now)
  const series = buildHostSeries(db, plan).filter((item) => HOST_BOOT_SERIES_KEYS.has(item.key))
  return { ...payloadBase(plan, now), series, counts: buildCounts(db, range, now) }
}

export function buildMetricsSeries(db: DatabaseSync, options: MetricsSeriesOptions = {}): MetricsSeriesPayload {
  const range = parseMetricsRange(options.range)
  const breakdown = parseCostBreakdown(options.breakdown)
  const now = options.now ?? new Date()
  const plan = metricsPlan(range, now)
  const cost = buildCostSeries(db, { range, breakdown: "kind", now, env: options.env })
  const usage = buildUsageSeries(plan, cost)
  const llm = buildLlmSeries(db, plan, options.env)
  const series = [...buildHostSeries(db, plan), ...usage.series, ...usage.kinds, ...buildDispatchSeries(db, plan), ...llm.series]
  return {
    ...payloadBase(plan, now),
    series,
    usage: usageResponse(cost, breakdown),
    llmUsage: llm.usage,
    counts: buildCounts(db, range, now),
  }
}
