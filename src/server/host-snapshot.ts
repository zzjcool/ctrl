import type { DatabaseSync } from "node:sqlite"
import { hostWorkerActive, queryHostWorker } from "./host-worker.ts"
import { buildHostSeriesPayload } from "./metrics-series.ts"
import { readTodayStats, type TodayStats } from "./today-stats.ts"

interface TimedEntry<T> {
  second: number
  promise: Promise<T>
}

const seriesCache = new WeakMap<object, Map<string, TimedEntry<ReturnType<typeof buildHostSeriesPayload>>>>()
const todayCache = new WeakMap<object, TimedEntry<TodayStats>>()

function seriesMapOf(db: object): Map<string, TimedEntry<ReturnType<typeof buildHostSeriesPayload>>> {
  const existing = seriesCache.get(db)
  if (existing !== undefined) return existing
  const created = new Map<string, TimedEntry<ReturnType<typeof buildHostSeriesPayload>>>()
  seriesCache.set(db, created)
  return created
}

export function hostSeriesSnapshot(
  db: DatabaseSync,
  options: { range?: string | null; now?: Date } = {},
): Promise<ReturnType<typeof buildHostSeriesPayload>> {
  if (!hostWorkerActive()) return Promise.resolve(buildHostSeriesPayload(db, options))
  const now = options.now ?? new Date()
  const second = Math.floor(now.getTime() / 1_000)
  const range = String(options.range ?? "")
  const entries = seriesMapOf(db)
  const hit = entries.get(range)
  if (hit !== undefined && hit.second === second) return hit.promise
  const fallback = () => buildHostSeriesPayload(db, { range: options.range, now })
  const promise = queryHostWorker<ReturnType<typeof buildHostSeriesPayload>>("hostSeries", {
    range: options.range ?? "15m",
    now: now.toISOString(),
  })
    .catch(fallback)
    .catch((error: unknown) => {
      const current = entries.get(range)
      if (current?.promise === promise) entries.delete(range)
      throw error
    })
  entries.set(range, { second, promise })
  return promise
}

export function hostTodaySnapshot(db: DatabaseSync, now: Date): Promise<TodayStats> {
  if (!hostWorkerActive()) return Promise.resolve(readTodayStats(db, now))
  const second = Math.floor(now.getTime() / 1_000)
  const hit = todayCache.get(db)
  if (hit !== undefined && hit.second === second) return hit.promise
  const promise = queryHostWorker<TodayStats>("today", { now: now.toISOString() })
    .catch(() => readTodayStats(db, now))
    .catch((error: unknown) => {
      const current = todayCache.get(db)
      if (current?.promise === promise) todayCache.delete(db)
      throw error
    })
  todayCache.set(db, { second, promise })
  return promise
}
