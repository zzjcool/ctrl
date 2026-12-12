import type { DatabaseSync } from "node:sqlite"
import { countFocusStateEvents, unsettledFocusCount } from "../memory/store-focus.ts"
import { dateKey, dayStartInstant, shiftDateKey } from "../shared/dates.ts"
import { usageTimeZone } from "./usage-zone.ts"

export interface TodayFocusStats {
  done: number
  dropped: number
  active: number
}

export interface TodayWorkerStats {
  total: number
  running: number
  succeeded: number
  failed: number
  timeout: number
  killed: number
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

export function readTodayStats(db: DatabaseSync, now: Date = new Date()): TodayStats {
  const timezone = usageTimeZone()
  const date = dateKey(now, timezone)
  const start = dayStartInstant(date, timezone)
  const end = dayStartInstant(shiftDateKey(date, 1), timezone)
  const since = start.toISOString()
  const until = end.toISOString()

  const focusCounts = countFocusStateEvents(db, ["done", "dropped"], since, until)
  const focus: TodayFocusStats = {
    done: focusCounts.get("done") ?? 0,
    dropped: focusCounts.get("dropped") ?? 0,
    active: unsettledFocusCount(db),
  }

  const workers = readWorkerStats(db, since, until)
  return {
    date,
    timezone: timezone === "" ? null : timezone,
    dayStart: since,
    dayEnd: until,
    focus,
    workers,
  }
}

function readWorkerStats(db: DatabaseSync, since: string, until: string): TodayWorkerStats {
  const rows = db
    .prepare(
      "SELECT state, signal, code, count(*) AS n FROM jobs WHERE started_at >= ? AND started_at < ? GROUP BY state, signal, code",
    )
    .all(since, until) as unknown[]
  const stats: TodayWorkerStats = { total: 0, running: 0, succeeded: 0, failed: 0, timeout: 0, killed: 0 }
  for (const raw of rows) {
    const row = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {}
    const parsed = readJobCount(row)
    if (parsed === undefined) continue
    stats.total += parsed.n
    switch (parsed.state) {
      case "running":
      case "queued":
        stats.running += parsed.n
        break
      case "killed":
        if (parsed.signal === "SIGKILL") stats.timeout += parsed.n
        else stats.killed += parsed.n
        break
      case "failed":
        stats.failed += parsed.n
        break
      case "exited":
        if (parsed.code === null || parsed.code === 0) stats.succeeded += parsed.n
        else stats.failed += parsed.n
        break
      case "lost":
        stats.failed += parsed.n
        break
      default:
        break
    }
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
