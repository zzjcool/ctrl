import type { DatabaseSync } from "node:sqlite"
import { readMeta, writeMeta } from "../memory/db.ts"
import { upsertFocus } from "../memory/focus.ts"
import type { FocusItem } from "../memory/focus.ts"
import { DIAGNOSTICS_DEFAULT_DAYS, collectDiagnostics } from "./diagnostics.ts"
import type { DiagnosticsSnapshot } from "./diagnostics.ts"
import { runScheduledWorktreeGc } from "./worktree-gc.ts"

export const DIAGNOSTICS_CHECKUP_META_KEY = "diagnostics_checkup_date"

export const DIAGNOSTICS_CHECKUP_SOURCE = "heartbeat"

export const DIAGNOSTICS_CHECKUP_PREFIX = "体检异常"

export function checkupFocusKey(metric: DiagnosticsMetric, day: string): string {
  return `checkup/${metric}/${day}`
}

export interface DiagnosticsThresholds {
  minPromptTokensForCache: number
  minCacheHitRate: number
  maxWorkerTimeoutRate: number
  maxDreamFailureRate: number
  minDreamRunsForRate: number
  maxDreamConsecutiveFailures: number
  maxRecentUnauditedMerges: number
  maxWorktrees: number
  maxLoopLagP99Ms: number
}

export const DEFAULT_DIAGNOSTICS_THRESHOLDS: DiagnosticsThresholds = {
  minPromptTokensForCache: 20_000,
  minCacheHitRate: 0.2,
  maxWorkerTimeoutRate: 0.25,
  maxDreamFailureRate: 0.5,
  minDreamRunsForRate: 3,
  maxDreamConsecutiveFailures: 3,
  maxRecentUnauditedMerges: 0,
  maxWorktrees: 6,
  maxLoopLagP99Ms: 500,
}

export type DiagnosticsMetric =
  | "promptCache.hitRate"
  | "workers.timeoutRate"
  | "dreams.failureRate"
  | "dreams.consecutiveFailures"
  | "mergeAudit.recentUnaudited"
  | "git.worktrees"
  | "loopLag.p99Ms"

export interface DiagnosticsBreach {
  metric: DiagnosticsMetric
  observed: number
  threshold: number
  detail: string
}

export interface DiagnosticsThresholdReport {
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
  thresholds: DiagnosticsThresholds = DEFAULT_DIAGNOSTICS_THRESHOLDS,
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
  const dreams = snapshot.dreams
  if (dreams.consecutiveFailures >= thresholds.maxDreamConsecutiveFailures) {
    breaches.push({
      metric: "dreams.consecutiveFailures",
      observed: dreams.consecutiveFailures,
      threshold: thresholds.maxDreamConsecutiveFailures,
      detail: `dream 连续失败 ${dreams.consecutiveFailures} 次，阈值 ${thresholds.maxDreamConsecutiveFailures} 次（批大小 ${dreams.batchScale}%，下次重试 ${dreams.retryAfter ?? "无"}）`,
    })
  }
  if (dreams.totalRuns >= thresholds.minDreamRunsForRate && dreams.failureRate > thresholds.maxDreamFailureRate) {
    breaches.push({
      metric: "dreams.failureRate",
      observed: dreams.failureRate,
      threshold: thresholds.maxDreamFailureRate,
      detail: `dream 失败率 ${pct(dreams.failureRate)}，阈值 ${pct(thresholds.maxDreamFailureRate)}（失败 ${dreams.failedRuns} / 共 ${dreams.totalRuns}）`,
    })
  }
  const audit = snapshot.mergeAudit
  if (audit.ok && audit.selfEditWindow.unaudited > thresholds.maxRecentUnauditedMerges) {
    breaches.push({
      metric: "mergeAudit.recentUnaudited",
      observed: audit.selfEditWindow.unaudited,
      threshold: thresholds.maxRecentUnauditedMerges,
      detail: `最近 ${audit.selfEditWindow.n} 次自编辑合并里未审计 ${audit.selfEditWindow.unaudited} 个，阈值 ${thresholds.maxRecentUnauditedMerges} 个（历史缺口 ${audit.unaudited} 个）`,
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

export interface DailyCheckupInput {
  db: DatabaseSync
  agentHome: string
  repoRoot: string
  baseBranch: string
  now?: Date
  days?: number
  thresholds?: DiagnosticsThresholds
  onFocus?: (item: FocusItem, breach: DiagnosticsBreach) => void
  warn?: (message: string) => void
}

export interface DailyCheckupResult {
  ran: boolean
  date: string
  snapshot?: DiagnosticsSnapshot
  breaches: DiagnosticsBreach[]
  createdFocusIds: string[]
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
    return { ran: false, date, breaches: [], createdFocusIds: [] }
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
  const createdFocusIds: string[] = []
  for (const breach of report.breaches) {
    const item = upsertFocus(input.db, {
      text: checkupFocusText(breach),
      title: checkupFocusTitle(breach),
      state: "open",
      accept: checkupAccept(breach),
      evidence: [checkupEvidence(date, breach)],
      key: checkupFocusKey(breach.metric, date),
      source: DIAGNOSTICS_CHECKUP_SOURCE,
      now,
    })
    createdFocusIds.push(item.id)
    input.onFocus?.(item, breach)
  }
  writeMeta(input.db, DIAGNOSTICS_CHECKUP_META_KEY, date)
  return { ran: true, date, snapshot, breaches: report.breaches, createdFocusIds }
}

export function checkupFocusText(breach: DiagnosticsBreach): string {
  return `${DIAGNOSTICS_CHECKUP_PREFIX}: ${breach.metric} 超出阈值`
}

export function checkupFocusTitle(breach: DiagnosticsBreach): string {
  return `${DIAGNOSTICS_CHECKUP_PREFIX}: ${breach.metric}`
}

function checkupAccept(breach: DiagnosticsBreach): string {
  return `把 ${breach.metric} 拉回阈值内（当前 ${breach.observed}，阈值 ${breach.threshold}）`
}

function checkupEvidence(date: string, breach: DiagnosticsBreach): string {
  return `self-check ${date} ${breach.metric} observed=${breach.observed} threshold=${breach.threshold}`
}
