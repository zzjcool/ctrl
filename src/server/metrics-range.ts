import { dateKey, dayStartInstant, shiftDateKey } from "../shared/dates.ts"
import { HttpError } from "./http.ts"

export const METRICS_TIME_ZONE = "Asia/Shanghai"

export const METRICS_RANGES = ["5m", "15m", "1h", "today", "7d", "30d"] as const

export type MetricsRange = (typeof METRICS_RANGES)[number]

export interface MetricsBucket {
  ts: number
  at: string
  label: string
}

export interface MetricsPlan {
  range: MetricsRange
  bucket: string
  bucketMs: number
  anchorMs: number
  from: string
  to: string
  queryEndMs: number
  buckets: MetricsBucket[]
}

export interface MetricsCountWindow {
  from: string
  to: string
}

type LabelStyle = "second" | "minute" | "dateMinute"

interface RollingSpec {
  bucket: string
  bucketMs: number
  count: number
  label: LabelStyle
}

const ROLLING: Readonly<Record<string, RollingSpec>> = {
  "5m": { bucket: "1s", bucketMs: 1_000, count: 300, label: "second" },
  "15m": { bucket: "15s", bucketMs: 15_000, count: 60, label: "second" },
  "1h": { bucket: "1m", bucketMs: 60_000, count: 60, label: "minute" },
}

const WINDOW_MS: Readonly<Record<string, number>> = {
  "5m": 300_000,
  "15m": 900_000,
  "1h": 3_600_000,
}

const HOUR_MS = 3_600_000
const SIX_HOURS_MS = 21_600_000
const FIVE_MINUTES_MS = 300_000

const FORMATTER = new Intl.DateTimeFormat("en-CA", {
  timeZone: METRICS_TIME_ZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
})

function partsOf(at: Date): Record<string, string> {
  const result: Record<string, string> = {}
  for (const part of FORMATTER.formatToParts(at)) {
    if (part.type !== "literal") result[part.type] = part.value
  }
  return result
}

export function formatMetricsLabel(at: Date, style: LabelStyle): string {
  const parts = partsOf(at)
  const hour = parts.hour ?? "00"
  const minute = parts.minute ?? "00"
  const second = parts.second ?? "00"
  if (style === "second") return `${hour}:${minute}:${second}`
  if (style === "minute") return `${hour}:${minute}`
  return `${parts.month ?? "01"}-${parts.day ?? "01"} ${hour}:${minute}`
}

function makeBuckets(startMs: number, count: number, bucketMs: number, style: LabelStyle): MetricsBucket[] {
  const buckets: MetricsBucket[] = []
  for (let index = 0; index < count; index += 1) {
    const ts = startMs + index * bucketMs
    const at = new Date(ts)
    buckets.push({ ts, at: at.toISOString(), label: formatMetricsLabel(at, style) })
  }
  return buckets
}

function rollingPlan(range: MetricsRange, spec: RollingSpec, nowMs: number): MetricsPlan {
  const lastTs = Math.floor(nowMs / spec.bucketMs) * spec.bucketMs
  const firstTs = lastTs - (spec.count - 1) * spec.bucketMs
  return {
    range,
    bucket: spec.bucket,
    bucketMs: spec.bucketMs,
    anchorMs: firstTs,
    from: new Date(firstTs).toISOString(),
    to: new Date(nowMs).toISOString(),
    queryEndMs: lastTs + spec.bucketMs,
    buckets: makeBuckets(firstTs, spec.count, spec.bucketMs, spec.label),
  }
}

function todayPlan(now: Date, nowMs: number): MetricsPlan {
  const key = dateKey(now, METRICS_TIME_ZONE)
  const startMs = dayStartInstant(key, METRICS_TIME_ZONE).getTime()
  const lastTs = Math.floor(nowMs / FIVE_MINUTES_MS) * FIVE_MINUTES_MS
  const count = Math.max(1, Math.floor((lastTs - startMs) / FIVE_MINUTES_MS) + 1)
  return {
    range: "today",
    bucket: "5m",
    bucketMs: FIVE_MINUTES_MS,
    anchorMs: startMs,
    from: new Date(startMs).toISOString(),
    to: new Date(nowMs).toISOString(),
    queryEndMs: lastTs + FIVE_MINUTES_MS,
    buckets: makeBuckets(startMs, count, FIVE_MINUTES_MS, "minute"),
  }
}

function lookbackPlan(range: MetricsRange, days: number, now: Date, nowMs: number): MetricsPlan {
  const today = dateKey(now, METRICS_TIME_ZONE)
  const startMs = dayStartInstant(shiftDateKey(today, -(days - 1)), METRICS_TIME_ZONE).getTime()
  const bucketMs = range === "7d" ? HOUR_MS : SIX_HOURS_MS
  const bucket = range === "7d" ? "1h" : "6h"
  const steps = Math.floor((nowMs - startMs) / bucketMs)
  const lastTs = startMs + steps * bucketMs
  const count = Math.max(1, steps + 1)
  return {
    range,
    bucket,
    bucketMs,
    anchorMs: startMs,
    from: new Date(startMs).toISOString(),
    to: new Date(nowMs).toISOString(),
    queryEndMs: lastTs + bucketMs,
    buckets: makeBuckets(startMs, count, bucketMs, "dateMinute"),
  }
}

export function metricsPlan(range: MetricsRange, now: Date = new Date()): MetricsPlan {
  const nowMs = now.getTime()
  const spec = ROLLING[range]
  if (spec !== undefined) return rollingPlan(range, spec, nowMs)
  if (range === "today") return todayPlan(now, nowMs)
  if (range === "7d") return lookbackPlan(range, 7, now, nowMs)
  return lookbackPlan(range, 30, now, nowMs)
}

export function countWindow(range: MetricsRange, now: Date = new Date()): MetricsCountWindow {
  const nowMs = now.getTime()
  const span = WINDOW_MS[range]
  if (span !== undefined) {
    return { from: new Date(nowMs - span).toISOString(), to: new Date(nowMs).toISOString() }
  }
  const back = range === "today" ? 0 : range === "7d" ? 6 : 29
  const today = dateKey(now, METRICS_TIME_ZONE)
  const start = dayStartInstant(shiftDateKey(today, -back), METRICS_TIME_ZONE)
  return { from: start.toISOString(), to: new Date(nowMs).toISOString() }
}

export function parseMetricsRange(raw: string | null | undefined, fallback: MetricsRange = "today"): MetricsRange {
  const value = String(raw ?? "").trim().toLowerCase()
  const chosen = value === "" ? fallback : value
  if ((METRICS_RANGES as readonly string[]).includes(chosen)) return chosen as MetricsRange
  throw new HttpError(400, `range must be one of ${METRICS_RANGES.join(", ")}`)
}
