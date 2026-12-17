import type { DatabaseSync } from "node:sqlite"
import { countFocusStateEvents, unsettledFocusCount } from "../memory/store-focus.ts"
import { countDispatchEvents } from "../memory/store-dispatch.ts"
import { dateKey, dayStartInstant, shiftDateKey } from "../shared/dates.ts"
import { usageTimeZone } from "./usage-zone.ts"

export interface TodayFocusStats {
  done: number
  dropped: number
  active: number
  dispatched: number
}

export interface TodayWorkerStats {
  total: number
  running: number
  succeeded: number
  failed: number
  timeout: number
  killed: number
  dispatched: number
}

export interface TodayStats {
  date: string
  timezone: string | null
  dayStart: string
  dayEnd: string
  focus: TodayFocusStats
  workers: TodayWorkerStats
}

interface JobCountRow {
  state: string
  signal: string | null
  code: number | null
  n: number
}

export interface RangeStats {
  focus: TodayFocusStats
  workers: TodayWorkerStats
}

export function readRangeStats(db: DatabaseSync, since: string, until: string): RangeStats {
  const focusCounts = countFocusStateEvents(db, ["done", "dropped"], since, until)
  const focus: TodayFocusStats = {
    done: focusCounts.get("done") ?? 0,
    dropped: focusCounts.get("dropped") ?? 0,
    active: unsettledFocusCount(db),
    dispatched: countDispatchEvents(db, "focus", since, until),
  }
  return { focus, workers: readWorkerStats(db, since, until) }
}

export function readTodayStats(db: DatabaseSync, now: Date = new Date()): TodayStats {
  const timezone = usageTimeZone()
  const date = dateKey(now, timezone)
  const start = dayStartInstant(date, timezone)
  const end = dayStartInstant(shiftDateKey(date, 1), timezone)
  const since = start.toISOString()
  const until = end.toISOString()
  const stats = readRangeStats(db, since, until)
  return {
    date,
    timezone: timezone === "" ? null : timezone,
    dayStart: since,
    dayEnd: until,
    focus: stats.focus,
    workers: stats.workers,
  }
}

export type JobOutcomeKind = "running" | "succeeded" | "failed" | "timeout" | "killed"

export function classifyJobOutcome(state: string, signal: string | null, code: number | null): JobOutcomeKind | null {
  switch (state) {
    case "running":
    case "queued":
      return "running"
    case "killed":
      return signal === "SIGKILL" ? "timeout" : "killed"
    case "failed":
      return "failed"
    case "exited":
      return code === null || code === 0 ? "succeeded" : "failed"
    case "lost":
      return "failed"
    default:
      return null
  }
}

export function readWorkerStats(db: DatabaseSync, since: string, until: string): TodayWorkerStats {
  const rows = db
    .prepare(
      "SELECT state, signal, code, count(*) AS n FROM jobs WHERE started_at >= ? AND started_at < ? GROUP BY state, signal, code",
    )
    .all(since, until) as unknown[]
  const stats: TodayWorkerStats = {
    total: 0,
    running: 0,
    succeeded: 0,
    failed: 0,
    timeout: 0,
    killed: 0,
    dispatched: countDispatchEvents(db, "worker", since, until),
  }
  for (const raw of rows) {
    const row = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {}
    const parsed = readJobCount(row)
    if (parsed === undefined) continue
    stats.total += parsed.n
    const outcome = classifyJobOutcome(parsed.state, parsed.signal, parsed.code)
    if (outcome === null) continue
    stats[outcome] += parsed.n
  }
  return stats
}

function readJobCount(row: Record<string, unknown>): JobCountRow | undefined {
  const state = typeof row.state === "string" ? row.state : ""
  if (state === "") return undefined
  const n = typeof row.n === "number" ? row.n : Number.parseInt(String(row.n ?? ""), 10)
  if (!Number.isFinite(n) || n <= 0) return undefined
  const signal = typeof row.signal === "string" && row.signal !== "" ? row.signal : null
  const code = typeof row.code === "number" && Number.isFinite(row.code) ? row.code : null
  return { state, signal, code, n }
}
