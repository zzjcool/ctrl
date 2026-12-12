import type { DatabaseSync } from "node:sqlite"
import { eventsReadStats } from "../engine/log.ts"
import type { EventsReadStats } from "../engine/log.ts"
import { emptyCompactionStatus, readCompactionStatus } from "../memory/compaction-status.ts"
import type { CompactionStatusView } from "../memory/compaction-status.ts"
import { readCompactionMetrics } from "../memory/compaction-metrics.ts"
import { readHeartbeatStatus } from "./heartbeat.ts"
import type { Heartbeat, HeartbeatStatus } from "./heartbeat.ts"
import { loopLagSnapshot } from "./loop-lag.ts"
import { count } from "./observe-math.ts"
import type {
  ObserveEventReads,
  ObserveHeartbeat,
  ObserveLatency,
  ObserveLoopLag,
  ObserveMemorySection,
  ObserveReadBucket,
  ObserveSchedulerSection,
  ObserveSlowOp,
  ObserveSlowOps,
} from "./observe-types.ts"
import type { Scheduler, SchedulerActivity, SchedulerBudgetState, SchedulerPumpState } from "./scheduler.ts"
import { slowOpSnapshot } from "../shared/slow-op.ts"

function idlePump(): ObserveSchedulerSection["pump"] {
  return {
    enabled: false,
    ready: 0,
    pumpable: 0,
    pumped: 0,
    workersStarted: 0,
    backoffFailures: 0,
    wakesToday: 0,
    wakeCap: 0,
    lastReason: null,
    lastReasonAt: null,
  }
}

function heartbeatView(status: HeartbeatStatus): ObserveHeartbeat {
  return {
    blocked: status.blocked === true,
    lastError: status.lastError ?? null,
    lastCheckAt: status.lastCheckAt ?? null,
    lastDispatchAt: status.lastDispatchAt ?? null,
    lastTickAt: status.lastTickAt ?? null,
    lastSettleAt: status.lastSettleAt ?? null,
    lastSkipReason: status.lastSkipReason ?? null,
  }
}

function pumpView(pump: SchedulerPumpState | undefined): ObserveSchedulerSection["pump"] {
  if (pump === undefined) return idlePump()
  return {
    enabled: pump.enabled === true,
    ready: count(pump.ready),
    pumpable: count(pump.pumpable),
    pumped: count(pump.pumped),
    workersStarted: count(pump.workersStarted),
    backoffFailures: count(pump.backoffFailures),
    wakesToday: count(pump.wakesToday),
    wakeCap: count(pump.wakeCap),
    lastReason: pump.lastReason ?? null,
    lastReasonAt: typeof pump.lastReasonAt === "number" ? pump.lastReasonAt : null,
  }
}

function numberMap(source: object | undefined): Record<string, number> {
  const found: Record<string, number> = {}
  if (source === undefined) return found
  for (const [key, value] of Object.entries(source)) found[key] = count(value)
  return found
}

function idleSchedulerSection(heartbeat: Heartbeat | undefined): ObserveSchedulerSection {
  return {
    paused: false,
    reason: null,
    budget: null,
    todayTokens: 0,
    todayBillableTokens: 0,
    ticksBySource: {},
    skipped: {},
    countersSince: 0,
    lastTickAt: null,
    lastSkipReason: null,
    suppressed: 0,
    pump: idlePump(),
    heartbeat: heartbeatView(readHeartbeatStatus(heartbeat)),
  }
}

function readBudget(scheduler: Scheduler): SchedulerBudgetState | undefined {
  try {
    return scheduler.budget()
  } catch {
    return undefined
  }
}

function readActivity(scheduler: Scheduler): SchedulerActivity | undefined {
  try {
    return scheduler.activity()
  } catch {
    return undefined
  }
}

export function buildSchedulerSection(
  scheduler: Scheduler | undefined,
  heartbeat: Heartbeat | undefined,
): ObserveSchedulerSection {
  const idle = idleSchedulerSection(heartbeat)
  if (scheduler === undefined) return idle
  const budget = readBudget(scheduler)
  const activity = readActivity(scheduler)
  return {
    paused: budget?.paused === true,
    reason: budget?.reason ?? null,
    budget: budget === undefined ? null : count(budget.budget),
    todayTokens: count(budget?.todayTokens),
    todayBillableTokens: count(budget?.todayBillableTokens),
    ticksBySource: numberMap(activity?.ticksBySource),
    skipped: numberMap(activity?.skipped),
    countersSince: count(activity?.countersSince),
    lastTickAt: typeof activity?.lastTickAt === "number" ? activity.lastTickAt : null,
    lastSkipReason: activity?.lastSkipReason ?? null,
    suppressed: count(activity?.suppressed),
    pump: pumpView(activity?.pump),
    heartbeat: heartbeatView(readHeartbeatStatus(heartbeat)),
  }
}

function loopLagView(): ObserveLoopLag {
  const lag = loopLagSnapshot()
  const sampled = count(lag.samples) > 0
  return {
    enabled: lag.enabled === true,
    samples: count(lag.samples),
    p50Ms: sampled && Number.isFinite(lag.p50Ms) ? lag.p50Ms : null,
    p95Ms: sampled && Number.isFinite(lag.p95Ms) ? lag.p95Ms : null,
    p99Ms: sampled && Number.isFinite(lag.p99Ms) ? lag.p99Ms : null,
    maxMs: sampled && Number.isFinite(lag.maxMs) ? lag.maxMs : null,
    over200: count(lag.over200),
    blockedCount: count(lag.blockedCount),
    lastBlockedAt: lag.lastBlockedAt ?? null,
  }
}

function slowOpsView(): ObserveSlowOps {
  const snapshot = slowOpSnapshot()
  const ops: ObserveSlowOp[] = snapshot.ops.map((entry) => ({
    op: entry.op,
    count: count(entry.count),
    totalMs: entry.totalMs,
    avgMs: entry.avgMs,
    maxMs: entry.maxMs,
    lastMs: entry.lastMs,
    lastAt: entry.lastAt ?? null,
  }))
  return { enabled: snapshot.enabled === true, thresholdMs: snapshot.thresholdMs, total: count(snapshot.total), ops }
}

function readBucket(bucket: EventsReadStats["hit"]): ObserveReadBucket {
  return { reads: count(bucket.reads), rows: count(bucket.rows), ms: bucket.ms, sqlMs: bucket.sqlMs }
}

export function buildLatencySection(): ObserveLatency {
  const reads = eventsReadStats()
  const eventReads: ObserveEventReads = {
    uptimeMs: count(reads.uptimeMs),
    incremental: reads.incremental === true,
    hit: readBucket(reads.hit),
    full: readBucket(reads.full),
    incr: readBucket(reads.incr),
    window: readBucket(reads.window),
  }
  return { loopLag: loopLagView(), slowOps: slowOpsView(), eventReads }
}

function tableCount(db: DatabaseSync, sql: string): number {
  try {
    const row = db.prepare(sql).get() as Record<string, unknown> | undefined
    return count(row?.n)
  } catch {
    return 0
  }
}

export function buildMemorySection(db: DatabaseSync, now: Date = new Date()): ObserveMemorySection {
  const metrics = compactionMetrics(db, now)
  return {
    memories: metrics === null ? null : metrics.raw.count + metrics.live.count,
    raw: metrics === null ? null : metrics.raw.count,
    edges: tableCount(
      db,
      "SELECT count(*) AS n FROM memory_edges e JOIN memories a ON a.id = e.from_id JOIN memories b ON b.id = e.to_id " +
        "WHERE a.state IN ('raw', 'live') AND b.state IN ('raw', 'live')",
    ),
    summaries: tableCount(db, "SELECT count(*) AS n FROM summaries"),
    compaction: compactionStatus(db),
    metrics,
  }
}

function compactionMetrics(db: DatabaseSync, now: Date): ObserveMemorySection["metrics"] {
  try {
    return readCompactionMetrics(db, now)
  } catch {
    return null
  }
}

function compactionStatus(db: DatabaseSync): CompactionStatusView {
  try {
    return readCompactionStatus(db)
  } catch {
    return emptyCompactionStatus()
  }
}
