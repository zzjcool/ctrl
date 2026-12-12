import { readMeta, writeMeta } from "./db.ts"
import type { MemoryDb } from "./store-sqlite.ts"

export const LOOP_METRICS = [
  "inboxRejected429",
  "inboxCoalescedBatches",
  "watchdogChecks",
  "steerFailed",
  "leaseReclaimed",
  "guardrailTrips",
] as const

export type LoopMetric = (typeof LOOP_METRICS)[number]

export type LoopMetrics = Record<LoopMetric, number>

const METRIC_PREFIX = "loop_metric:"

export function emptyLoopMetrics(): LoopMetrics {
  return {
    inboxRejected429: 0,
    inboxCoalescedBatches: 0,
    watchdogChecks: 0,
    steerFailed: 0,
    leaseReclaimed: 0,
    guardrailTrips: 0,
  }
}

export function readLoopMetrics(db: MemoryDb | undefined): LoopMetrics {
  const metrics = emptyLoopMetrics()
  if (db === undefined) return metrics
  for (const key of LOOP_METRICS) {
    const value = metricValue(db, key)
    if (value !== undefined) metrics[key] = value
  }
  return metrics
}

export function readLoopMetric(db: MemoryDb | undefined, key: LoopMetric): number {
  if (db === undefined) return 0
  return metricValue(db, key) ?? 0
}

export function bumpLoopMetric(db: MemoryDb | undefined, key: LoopMetric, by = 1): void {
  if (db === undefined) return
  if (!Number.isFinite(by) || by <= 0) return
  try {
    writeMeta(db, METRIC_PREFIX + key, String(readLoopMetric(db, key) + Math.trunc(by)))
  } catch {}
}

function metricValue(db: MemoryDb, key: LoopMetric): number | undefined {
  let raw: string | undefined
  try {
    raw = readMeta(db, METRIC_PREFIX + key)
  } catch {
    return undefined
  }
  if (raw === undefined) return undefined
  const parsed = Number.parseInt(raw, 10)
  if (!Number.isFinite(parsed) || parsed < 0) return undefined
  return parsed
}
