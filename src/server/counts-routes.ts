import type { ServerResponse } from "node:http"
import type { DatabaseSync } from "node:sqlite"
import { openFocusCount, unreadFocusCount } from "../memory/focus.ts"
import { liveMemoryCount } from "../memory/memories.ts"
import { countActiveFocusActors, countQueuedFocusActors } from "../memory/focus-actor-ledger.ts"
import { listJobs } from "../jobs/store.ts"
import { countOpenProposals, noteSwallowed, runningWorkersReading } from "./agent-routes.ts"
import { runningFocusActorCount } from "./job-routes.ts"
import { sendJson } from "./http.ts"
import { methodNotAllowed } from "./route-shared.ts"
import type { AppContext } from "./route-shared.ts"

export const COUNTS_PATH = "/api/counts"

export interface CountReading {
  count: number | null
  known: boolean
}

export interface CountsPayload {
  focus: CountReading
  workers: CountReading
  changes: CountReading
  memories: CountReading
  focusUnread: CountReading
  focusRunning: CountReading
  focusQueued: CountReading
  workerRunning: CountReading
  workerTotal: CountReading
}

const UNKNOWN: CountReading = { count: null, known: false }

export function readCounts(ctx: AppContext): CountsPayload {
  const db = memoryDb(ctx)
  const workerStats = workerStatsReadings(ctx)
  return {
    focus: measuredIn(db, openFocusCount, "the focus count"),
    workers: workersReading(ctx),
    changes: measuredIn(db, countOpenProposals, "the changes count"),
    memories: measuredIn(db, liveMemoryCount, "the memories count"),
    focusUnread: measuredIn(db, unreadFocusCount, "the unread focus count"),
    focusRunning: measuredIn(db, countActiveFocusActors, "the running focus count"),
    focusQueued: measuredIn(db, countQueuedFocusActors, "the queued focus count"),
    workerRunning: workerStats.running,
    workerTotal: workerStats.total,
  }
}

function workerStatsReadings(ctx: AppContext): { running: CountReading; total: CountReading } {
  const running = runningWorkersReading(ctx)
  if (!running.known || running.count === null) return { running, total: { ...UNKNOWN } }
  const queued = queuedWorkerReading(ctx)
  if (!queued.known || queued.count === null) return { running, total: { ...UNKNOWN } }
  const runners = running.count
  const waiting = queued.count
  return {
    running,
    total: measured(() => runners + waiting, "the total worker count"),
  }
}

function queuedWorkerReading(ctx: AppContext): CountReading {
  const agentHome = typeof ctx.agentHome === "string" ? ctx.agentHome : ""
  if (agentHome === "") return { ...UNKNOWN }
  return measured(
    () => listJobs(agentHome, { limit: 0 }).filter((job) => job.state === "queued").length,
    "the queued worker count",
  )
}

function workersReading(ctx: AppContext): CountReading {
  const jobs = runningWorkersReading(ctx)
  if (!jobs.known || jobs.count === null) return jobs
  const runningJobs = jobs.count
  return measured(() => runningJobs + runningFocusActorCount(ctx), "the worker count")
}

export function handleCountsRoute(response: ServerResponse, ctx: AppContext, method: string): void {
  if (method !== "GET") {
    methodNotAllowed(response, method)
    return
  }
  sendJson(response, 200, readCounts(ctx))
}

function memoryDb(ctx: AppContext): DatabaseSync | undefined {
  try {
    return ctx.memory.handle()
  } catch (error) {
    return noteSwallowed("the memory database", error, undefined)
  }
}

function measuredIn(db: DatabaseSync | undefined, read: (db: DatabaseSync) => number, what: string): CountReading {
  if (db === undefined) return { ...UNKNOWN }
  return measured(() => read(db), what)
}

function measured(read: () => number, what: string): CountReading {
  try {
    const value = read()
    if (!Number.isFinite(value)) return { ...UNKNOWN }
    return { count: Math.max(0, Math.trunc(value)), known: true }
  } catch (error) {
    return noteSwallowed(what, error, { ...UNKNOWN })
  }
}
