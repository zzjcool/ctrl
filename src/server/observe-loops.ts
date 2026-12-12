import type { DatabaseSync } from "node:sqlite"
import { focusLoopTotals } from "../memory/focus-ledger.ts"
import { readLoopMetrics } from "../memory/metrics.ts"
import type { LoopMetrics } from "../memory/metrics.ts"
import { readInboxState } from "./inbox.ts"
import type { InboxState } from "./inbox.ts"
import { count } from "./observe-math.ts"
import { emptyLoops } from "./observe-types.ts"
import type { ObserveLoops } from "./observe-types.ts"
import type { AppContext } from "./route-shared.ts"
import type { SchedulerReadinessView } from "./scheduler-readiness.ts"

export interface LoopSources {
  inbox: InboxState | null
  totals: { relays: number; steered: number; fallback: number } | null
  metrics: LoopMetrics | null
  readiness: SchedulerReadinessView | null
}

export function buildLoopsSection(ctx: AppContext, db: DatabaseSync | undefined): ObserveLoops {
  return loopsFrom(sources(ctx, db))
}

export function loopsFrom(sources: LoopSources): ObserveLoops {
  const loops = emptyLoops()
  if (sources.inbox !== null) {
    loops.inbox.pending = count(sources.inbox.pending)
    loops.inbox.limit = count(sources.inbox.limit)
    loops.inbox.consumedSeq = count(sources.inbox.consumedSeq)
  }
  if (sources.metrics !== null) {
    loops.inbox.rejected429 = sources.metrics.inboxRejected429
    loops.inbox.coalescedBatches = sources.metrics.inboxCoalescedBatches
    loops.steer.failed = sources.metrics.steerFailed
    loops.focusEngine.leaseReclaimed = sources.metrics.leaseReclaimed
    loops.focusEngine.guardrailTrips = sources.metrics.guardrailTrips
  }
  if (sources.totals !== null) {
    loops.steer.steered = sources.totals.steered
    loops.steer.fallback = sources.totals.fallback
    loops.focusEngine.relays = sources.totals.relays
  }
  if (sources.readiness !== null) {
    loops.focusEngine.ready = sources.readiness.ready
    loops.focusEngine.oldestReadyWaitMs = sources.readiness.oldestReadyWaitMs
  }
  return loops
}

function sources(ctx: AppContext, db: DatabaseSync | undefined): LoopSources {
  return {
    inbox: readInbox(ctx),
    totals: readTotals(db),
    metrics: readMetrics(db),
    readiness: readReadiness(ctx),
  }
}

function readInbox(ctx: AppContext): InboxState | null {
  try {
    return readInboxState(ctx)
  } catch {
    return null
  }
}

function readTotals(db: DatabaseSync | undefined): LoopSources["totals"] {
  if (db === undefined) return null
  try {
    return focusLoopTotals(db)
  } catch {
    return null
  }
}

function readMetrics(db: DatabaseSync | undefined): LoopMetrics | null {
  if (db === undefined) return null
  try {
    return readLoopMetrics(db)
  } catch {
    return null
  }
}

function readReadiness(ctx: AppContext): SchedulerReadinessView | null {
  const scheduler = ctx.scheduler
  if (scheduler === undefined) return null
  try {
    return scheduler.readiness()
  } catch {
    return null
  }
}
