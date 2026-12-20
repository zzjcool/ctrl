import type { DatabaseSync } from "node:sqlite"
import { readMeta, writeMeta } from "../memory/db.ts"
import {
  DEFAULT_OBSERVE_MAX_LOOP_LAG_P99_MS,
  DEFAULT_OBSERVE_MAX_WORKER_TIMEOUT_RATE_PCT,
  DEFAULT_OBSERVE_MAX_WORKTREES,
  DEFAULT_OBSERVE_MIN_CACHE_HIT_RATE_PCT,
  DEFAULT_OBSERVE_MIN_PROMPT_TOKENS,
} from "../settings/defaults.ts"
import { getIntSetting } from "../settings/settings.ts"
import { DIAGNOSTICS_DEFAULT_DAYS, collectDiagnostics } from "./diagnostics.ts"
import type { DiagnosticsSnapshot } from "./diagnostics.ts"
import { runScheduledWorktreeGc } from "./worktree-gc.ts"

export const DIAGNOSTICS_CHECKUP_META_KEY = "diagnostics_checkup_date"

export const DIAGNOSTICS_CHECKUP_SINCE_KEY = "diagnostics_checkup_since"

export const DIAGNOSTICS_CHECKUP_LAST_KEY = "diagnostics_checkup_last"

export const DIAGNOSTICS_CHECKUP_SOURCE = "heartbeat"

export const DIAGNOSTICS_CHECKUP_PREFIX = "体检异常"

export function checkupFocusKey(metric: DiagnosticsMetric, day: string): string {
  return `checkup/${metric}/${day}`
}

export interface DiagnosticsThresholds {
  minPromptTokensForCache: number
  minCacheHitRate: number
  maxWorkerTimeoutRate: number
  maxWorktrees: number
  maxLoopLagP99Ms: number
}

export const DEFAULT_DIAGNOSTICS_THRESHOLDS: DiagnosticsThresholds = {
  minPromptTokensForCache: DEFAULT_OBSERVE_MIN_PROMPT_TOKENS,
  minCacheHitRate: DEFAULT_OBSERVE_MIN_CACHE_HIT_RATE_PCT / 100,
  maxWorkerTimeoutRate: DEFAULT_OBSERVE_MAX_WORKER_TIMEOUT_RATE_PCT / 100,
  maxWorktrees: DEFAULT_OBSERVE_MAX_WORKTREES,
  maxLoopLagP99Ms: DEFAULT_OBSERVE_MAX_LOOP_LAG_P99_MS,
}

export function currentDiagnosticsThresholds(): DiagnosticsThresholds {
  return {
    minPromptTokensForCache: getIntSetting("observeMinPromptTokens"),
    minCacheHitRate: getIntSetting("observeMinCacheHitRatePct") / 100,
    maxWorkerTimeoutRate: getIntSetting("observeMaxWorkerTimeoutRatePct") / 100,
    maxWorktrees: getIntSetting("observeMaxWorktrees"),
    maxLoopLagP99Ms: getIntSetting("observeMaxLoopLagP99Ms"),
  }
}

export type DiagnosticsMetric =
  | "promptCache.hitRate"
  | "workers.timeoutRate"
  | "git.worktrees"
  | "loopLag.p99Ms"

export interface DiagnosticsBreach {
  metric: DiagnosticsMetric
  observed: number
  threshold: number
  detail: string
}

interface DiagnosticsThresholdReport {
  ok: boolean
  breaches: DiagnosticsBreach[]
}

function pct(value: number): string {
  return `${(value * 100).toFixed(1)}%`
}

function compact(value: number): string {
  if (!Number.isFinite(value)) return "—"
  const abs = Math.abs(value)
  if (abs >= 1e9) return `${Math.round(value / 1e8) / 10}B`
  if (abs >= 1e6) return `${Math.round(value / 1e5) / 10}M`
  if (abs >= 1e3) return `${Math.round(value / 1e2) / 10}k`
  return String(Math.round(value))
}

function ms(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return "—"
  const abs = Math.abs(value)
  if (abs >= 60_000) return `${Math.round(value / 6000) / 10}m`
  if (abs >= 1_000) return `${Math.round(value / 100) / 10}s`
  return `${Math.round(value)}ms`
}

export function evaluateDiagnosticsThresholds(
  snapshot: DiagnosticsSnapshot,
  thresholds: DiagnosticsThresholds = currentDiagnosticsThresholds(),
): DiagnosticsThresholdReport {
  const breaches: DiagnosticsBreach[] = []
  const cache = snapshot.promptCache
  if (cache.promptTokens >= thresholds.minPromptTokensForCache && cache.hitRate < thresholds.minCacheHitRate) {
    breaches.push({
      metric: "promptCache.hitRate",
      observed: cache.hitRate,
      threshold: thresholds.minCacheHitRate,
      detail: `缓存命中率 ${pct(cache.hitRate)}，阈值 ${pct(thresholds.minCacheHitRate)}（prompt ${compact(cache.promptTokens)} · cached ${compact(cache.cachedTokens)}）`,
    })
  }
  const workers = snapshot.workers
  if (workers.total > 0 && workers.timeoutRate > thresholds.maxWorkerTimeoutRate) {
    breaches.push({
      metric: "workers.timeoutRate",
      observed: workers.timeoutRate,
      threshold: thresholds.maxWorkerTimeoutRate,
      detail: `worker 超时率 ${pct(workers.timeoutRate)}，阈值 ${pct(thresholds.maxWorkerTimeoutRate)}（超时 ${workers.timedOut} / 共 ${workers.total}）`,
    })
  }
  if (snapshot.git.worktrees > thresholds.maxWorktrees) {
    breaches.push({
      metric: "git.worktrees",
      observed: snapshot.git.worktrees,
      threshold: thresholds.maxWorktrees,
      detail: `滞留 worktree ${snapshot.git.worktrees} 个，阈值 ${thresholds.maxWorktrees} 个（self ${snapshot.git.selfBranches} · worker ${snapshot.git.workerBranches}）`,
    })
  }
  if (snapshot.loopLag.p99Ms > thresholds.maxLoopLagP99Ms) {
    breaches.push({
      metric: "loopLag.p99Ms",
      observed: snapshot.loopLag.p99Ms,
      threshold: thresholds.maxLoopLagP99Ms,
      detail: `loop-lag P99 ${ms(snapshot.loopLag.p99Ms)}，阈值 ${ms(thresholds.maxLoopLagP99Ms)}（最大 ${ms(snapshot.loopLag.maxMs)}）`,
    })
  }
  return { ok: breaches.length === 0, breaches }
}

interface DailyCheckupInput {
  db: DatabaseSync
  agentHome: string
  repoRoot: string
  baseBranch: string
  now?: Date
  days?: number
  thresholds?: DiagnosticsThresholds
  warn?: (message: string) => void
}

interface DailyCheckupResult {
  ran: boolean
  date: string
  snapshot?: DiagnosticsSnapshot
  breaches: DiagnosticsBreach[]
}

export function checkupDate(now: Date): string {
  const month = String(now.getMonth() + 1).padStart(2, "0")
  const day = String(now.getDate()).padStart(2, "0")
  return `${now.getFullYear()}-${month}-${day}`
}

export async function runDailyCheckup(input: DailyCheckupInput): Promise<DailyCheckupResult> {
  const now = input.now ?? new Date()
  await runScheduledWorktreeGc({
    db: input.db,
    agentHome: input.agentHome,
    repoRoot: input.repoRoot,
    baseBranch: input.baseBranch,
    now,
    ...(input.warn === undefined ? {} : { warn: input.warn }),
  })
  const date = checkupDate(now)
  if (readMeta(input.db, DIAGNOSTICS_CHECKUP_META_KEY) === date) {
    return { ran: false, date, breaches: [] }
  }
  const snapshot = await collectDiagnostics({
    db: input.db,
    agentHome: input.agentHome,
    repoRoot: input.repoRoot,
    baseBranch: input.baseBranch,
    days: input.days ?? DIAGNOSTICS_DEFAULT_DAYS,
    now,
  })
  const report = evaluateDiagnosticsThresholds(snapshot, input.thresholds)
  const since = readCheckupSince(input.db)
  for (const breach of report.breaches) {
    const current = since[breach.metric]
    if (current === undefined || date < current) since[breach.metric] = date
  }
  writeMeta(input.db, DIAGNOSTICS_CHECKUP_SINCE_KEY, JSON.stringify(since))
  writeMeta(
    input.db,
    DIAGNOSTICS_CHECKUP_LAST_KEY,
    JSON.stringify({
      date,
      breaches: report.breaches.map((breach) => ({
        metric: breach.metric,
        observed: breach.observed,
        threshold: breach.threshold,
        detail: breach.detail,
      })),
    }),
  )
  writeMeta(input.db, DIAGNOSTICS_CHECKUP_META_KEY, date)
  return { ran: true, date, snapshot, breaches: report.breaches }
}

function readCheckupSince(db: DatabaseSync): Record<string, string> {
  const raw = readMeta(db, DIAGNOSTICS_CHECKUP_SINCE_KEY)
  if (raw === undefined) return {}
  try {
    const parsed = JSON.parse(raw) as unknown
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {}
    const map: Record<string, string> = {}
    for (const [metric, day] of Object.entries(parsed)) {
      if (metric !== "" && typeof day === "string" && day !== "") map[metric] = day
    }
    return map
  } catch {
    return {}
  }
}
