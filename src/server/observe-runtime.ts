import { existsSync, readFileSync } from "node:fs"
import type { DatabaseSync } from "node:sqlite"
import { eventsReadStats } from "../engine/log.ts"
import { isActorFocusState, mapLegacyFocusState } from "../kernel/focus/actor-state.ts"
import type { ActorFocusState } from "../kernel/focus/actor-state.ts"
import { actorHasHumanWait } from "../memory/focus-actor-ledger.ts"
import { focusRuntimePidPath, focusRuntimeSocketPath } from "../runtime/focus-protocol.ts"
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
  ObserveFocusRuntime,
  ObserveFocusRuntimeDaemon,
  ObserveFocusRuntimeStates,
  ObserveHeartbeat,
  ObserveLatency,
  ObserveLoopLag,
  ObserveMemorySection,
  ObserveReadBucket,
  ObserveSchedulerSection,
  ObserveSlowOp,
  ObserveSlowOps,
} from "./observe-types.ts"
import { isProcessAlive } from "./agent-lock.ts"
import type { TriggerScheduler, TriggerSchedulerStats } from "../triggers/scheduler.ts"
import { slowOpSnapshot } from "../shared/slow-op.ts"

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

function emptyTriggerStats(): TriggerSchedulerStats {
  return {
    ticks: 0,
    processed: 0,
    created: 0,
    skipped: 0,
    failed: 0,
    missed: 0,
    lastTickAt: null,
    lastDispatchAt: null,
    lastSkipReason: null,
    lastError: null,
  }
}

function triggerStats(scheduler: TriggerScheduler | undefined): TriggerSchedulerStats {
  if (scheduler === undefined) return emptyTriggerStats()
  try {
    return scheduler.stats()
  } catch {
    return emptyTriggerStats()
  }
}

export function buildSchedulerSection(
  scheduler: TriggerScheduler | undefined,
  heartbeat: Heartbeat | undefined,
): ObserveSchedulerSection {
  const stats = triggerStats(scheduler)
  return {
    ticks: count(stats.ticks),
    processed: count(stats.processed),
    created: count(stats.created),
    skipped: count(stats.skipped),
    failed: count(stats.failed),
    missed: count(stats.missed),
    lastTickAt: typeof stats.lastTickAt === "number" ? stats.lastTickAt : null,
    lastDispatchAt: typeof stats.lastDispatchAt === "number" ? stats.lastDispatchAt : null,
    lastSkipReason: stats.lastSkipReason ?? null,
    lastError: stats.lastError ?? null,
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

function emptyFocusStates(): ObserveFocusRuntimeStates {
  return { active: 0, waitingHuman: 0, done: 0, dropped: 0 }
}

function stateKeyOf(state: ActorFocusState): keyof ObserveFocusRuntimeStates {
  if (state === "waiting_human") return "waitingHuman"
  if (state === "queued") return "active"
  if (state === "stopped") return "dropped"
  return state
}

function rowState(row: Record<string, unknown>): ActorFocusState {
  if (isActorFocusState(row.actor_state)) return row.actor_state
  return mapLegacyFocusState(typeof row.state === "string" ? row.state : undefined)
}

export function readFocusRuntimeStates(db: DatabaseSync): ObserveFocusRuntimeStates {
  const states = emptyFocusStates()
  try {
    const rows = db.prepare("SELECT id, state, actor_state FROM focus").all() as Array<Record<string, unknown>>
    for (const row of rows) {
      let state = rowState(row)
      const id = typeof row.id === "string" ? row.id : ""
      if (state === "waiting_human" && (id === "" || !actorHasHumanWait(db, id))) state = "stopped"
      states[stateKeyOf(state)] += 1
    }
  } catch {
    return emptyFocusStates()
  }
  return states
}

function positivePid(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : null
}

function readPidFile(file: string): number | null {
  let raw: string
  try {
    raw = readFileSync(file, "utf8").trim()
  } catch {
    return null
  }
  if (raw === "") return null
  if (/^\d+$/u.test(raw)) return positivePid(Number.parseInt(raw, 10))
  try {
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed === "object" && parsed !== null) {
      return positivePid((parsed as { pid?: unknown }).pid)
    }
  } catch {
    return null
  }
  return null
}

export function probeFocusDaemon(agentHome: string): ObserveFocusRuntimeDaemon {
  const socketPath = focusRuntimeSocketPath(agentHome)
  const pidPath = focusRuntimePidPath(agentHome)
  const pidFilePresent = existsSync(pidPath)
  const socketPresent = existsSync(socketPath)
  const pid = pidFilePresent ? readPidFile(pidPath) : null
  const alive = pid !== null ? isProcessAlive(pid) : socketPresent
  return { alive, pid, socketPath, socketPresent, pidFilePresent }
}

export function buildFocusRuntimeSection(db: DatabaseSync, agentHome: string): ObserveFocusRuntime {
  const states = readFocusRuntimeStates(db)
  return { ...states, daemon: probeFocusDaemon(agentHome) }
}
