import type { DatabaseSync } from "node:sqlite"
import { argCheckStats } from "../engine/arg-check-stats.ts"
import { eventsReadStats } from "../engine/log.ts"
import { DIAGNOSTICS_DAY_MS, readFlakes, readPromptCache } from "./diagnostics.ts"
import type { DiagnosticsSnapshot } from "./diagnostics.ts"
import { HttpError } from "./http.ts"
import type { StreamStats } from "./event-bus.ts"
import { loopLagSnapshot } from "./loop-lag.ts"
import { readAnomalies, resolveObserveLogPath } from "./observe-anomalies.ts"
import { buildCost } from "./observe-cost.ts"
import { getObserveExpensive, observeQueueSection, unavailableMetrics } from "./observe-queue.ts"
import type { ObserveExpensive } from "./observe-queue.ts"
import { buildFocusRuntimeSection, buildLatencySection, buildMemorySection, buildSchedulerSection } from "./observe-runtime.ts"
import { buildLoopsSection } from "./observe-loops.ts"
import type { ObserveReport, ObserveSectionKey, ObserveSectionsReport } from "./observe-types.ts"
import { OBSERVE_DEFAULT_DAYS, OBSERVE_MAX_DAYS, OBSERVE_SECTION_KEYS } from "./observe-types.ts"

import { buildVerdict, checkupSinceByMetric } from "./observe-verdict.ts"
import type { AppContext } from "./route-shared.ts"
import { slowOpSnapshot } from "../shared/slow-op.ts"
import { usageTimeZone } from "./usage-zone.ts"

export interface CollectObserveInput {
  ctx: AppContext
  days: number
  fresh: boolean
  now: Date
}

const ZERO_WORKERS = {
  total: 0,
  succeeded: 0,
  failed: 0,
  timedOut: 0,
  killed: 0,
  running: 0,
  queued: 0,
  successRate: 0,
  timeoutRate: 0,
}

const ZERO_GIT = { pendingEdits: 0, worktrees: 0, selfBranches: 0, workerBranches: 0 }

interface CheapParts {
  promptCache: DiagnosticsSnapshot["promptCache"]
  flakes: DiagnosticsSnapshot["flakes"]
}

function cheapParts(db: DatabaseSync, windowStart: string): CheapParts {
  return {
    promptCache: readPromptCache(db, windowStart),
    flakes: readFlakes(db, windowStart),
  }
}

function verdictSnapshot(
  parts: CheapParts,
  expensive: ObserveExpensive | undefined,
  days: number,
  now: Date,
  streams: StreamStats | null,
): DiagnosticsSnapshot {
  return {
    generatedAt: now.toISOString(),
    days,
    streams,
    loopLag: loopLagSnapshot(),
    slowOps: slowOpSnapshot(),
    eventReads: eventsReadStats(),
    argChecks: argCheckStats(),
    promptCache: parts.promptCache,
    flakes: parts.flakes,
    workers: expensive?.workers ?? ZERO_WORKERS,
    git: expensive?.git ?? ZERO_GIT,
  }
}

export function observeDays(raw: string | null): number {
  const text = (raw ?? "").trim()
  if (text === "") return OBSERVE_DEFAULT_DAYS
  if (!/^\d+$/u.test(text)) throw new HttpError(400, `days must be an integer between 1 and ${OBSERVE_MAX_DAYS}`)
  const parsed = Number.parseInt(text, 10)
  if (parsed < 1 || parsed > OBSERVE_MAX_DAYS) {
    throw new HttpError(400, `days must be an integer between 1 and ${OBSERVE_MAX_DAYS}`)
  }
  return parsed
}

export function observeSections(raw: string | null): readonly ObserveSectionKey[] | undefined {
  if (raw === null) return undefined
  const selected: ObserveSectionKey[] = []
  const seen = new Set<string>()
  for (const part of raw.split(",")) {
    const key = part.trim()
    if (!(OBSERVE_SECTION_KEYS as readonly string[]).includes(key)) {
      throw new HttpError(
        400,
        `sections must be a comma-separated list of ${OBSERVE_SECTION_KEYS.join(", ")}`,
      )
    }
    if (!seen.has(key)) {
      seen.add(key)
      selected.push(key as ObserveSectionKey)
    }
  }
  return selected
}

export async function collectObserveSections(
  input: CollectObserveInput,
  sections: readonly ObserveSectionKey[],
): Promise<ObserveSectionsReport> {
  const db = input.ctx.memory.handle()
  if (db === undefined) throw new HttpError(503, "memory database unavailable")
  const now = input.now
  const windowStart = new Date(now.getTime() - input.days * DIAGNOSTICS_DAY_MS).toISOString()
  const selected = new Set<ObserveSectionKey>(sections)
  const report: ObserveSectionsReport = {
    generatedAt: now.toISOString(),
    days: input.days,
  }
  const needsExpensive = selected.has("verdict") || selected.has("queue")
  const expensive = needsExpensive
    ? await getObserveExpensive(
        {
          db,
          agentHome: input.ctx.agentHome,
          repoRoot: input.ctx.repoRoot ?? process.cwd(),
          baseBranch: input.ctx.baseBranch ?? "main",
        },
        { fresh: input.fresh, now: now.getTime() },
      )
    : undefined
  if (selected.has("verdict")) {
    const parts = cheapParts(db, windowStart)
    report.verdict = buildVerdict({
      snapshot: verdictSnapshot(parts, expensive, input.days, now, input.ctx.streams?.stats() ?? null),
      sinceByMetric: checkupSinceByMetric(db),
      unavailable: unavailableMetrics(expensive),
    })
  }
  if (selected.has("cost")) report.cost = buildCost(db, input.days, now, usageTimeZone())
  if (selected.has("scheduler")) report.scheduler = buildSchedulerSection(input.ctx.scheduler, input.ctx.heartbeat)
  if (selected.has("latency")) report.latency = buildLatencySection()
  if (selected.has("memory")) report.memory = buildMemorySection(db, now)
  if (selected.has("queue")) report.queue = observeQueueSection(expensive, now.getTime())
  if (selected.has("loops")) report.loops = buildLoopsSection(input.ctx, db)
  if (selected.has("focusRuntime")) report.focusRuntime = buildFocusRuntimeSection(db, input.ctx.agentHome)
  if (selected.has("anomalies")) report.anomalies = readAnomalies(resolveObserveLogPath(input.ctx.env), now)
  return report
}

export async function collectObserve(input: CollectObserveInput): Promise<ObserveReport> {
  return (await collectObserveSections(input, OBSERVE_SECTION_KEYS)) as ObserveReport
}
