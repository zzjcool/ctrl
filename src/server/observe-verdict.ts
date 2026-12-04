import type { DatabaseSync } from "node:sqlite"
import { listFocus } from "../memory/focus.ts"
import {
  DEFAULT_DIAGNOSTICS_THRESHOLDS,
  DIAGNOSTICS_CHECKUP_PREFIX,
  DIAGNOSTICS_CHECKUP_SOURCE,
  evaluateDiagnosticsThresholds,
} from "./diagnostics-checkup.ts"
import type { DiagnosticsBreach, DiagnosticsMetric } from "./diagnostics-checkup.ts"
import type { DiagnosticsSnapshot } from "./diagnostics.ts"
import { clampHitRate, compactCount, isoOrNull, msText } from "./observe-math.ts"
import type { ObserveDirection, ObserveVerdict, ObserveVerdictItem, ObserveVerdictLevel } from "./observe-types.ts"

export const OBSERVE_BLOCKER_METRICS: readonly DiagnosticsMetric[] = [
  "workers.timeoutRate",
  "dreams.consecutiveFailures",
  "mergeAudit.recentUnaudited",
  "loopLag.p99Ms",
  "git.worktrees",
]

interface MetricSpec {
  metric: DiagnosticsMetric
  label: string
  direction: ObserveDirection
  threshold: number
  read: (snapshot: DiagnosticsSnapshot) => number | null
  detail: (snapshot: DiagnosticsSnapshot, value: number | null) => string
  knownBad?: (snapshot: DiagnosticsSnapshot) => string | null
}

function percent(value: number): string {
  return `${(value * 100).toFixed(1)}%`
}

function tokens(value: number): string {
  return compactCount(value)
}

function cacheKnownBad(snapshot: DiagnosticsSnapshot): string | null {
  const cache = snapshot.promptCache
  if (cache.promptTokens === 0) return null
  if (cache.hitRate <= 1) return null
  return `命中率算出 ${percent(cache.hitRate)}：cached_tokens 是逐条累加的累计值（src/jobs/usage.ts），这里按 100% 封顶`
}

const METRIC_SPECS: readonly MetricSpec[] = [
  {
    metric: "promptCache.hitRate",
    label: "提示缓存命中率",
    direction: "below",
    threshold: DEFAULT_DIAGNOSTICS_THRESHOLDS.minCacheHitRate,
    read: (snapshot) => (snapshot.promptCache.promptTokens === 0 ? null : clampHitRate(snapshot.promptCache.hitRate)),
    detail: (snapshot, value) => {
      const cache = snapshot.promptCache
      const min = DEFAULT_DIAGNOSTICS_THRESHOLDS.minPromptTokensForCache
      if (value === null) return "窗口内没有 prompt 调用，命中率没有意义"
      if (cache.promptTokens < min) {
        return `命中率 ${percent(value)}，但窗口内 prompt 只有 ${cache.promptTokens} 个 token（判定下限 ${min}），不够判定`
      }
      return `命中率 ${percent(value)}，阈值 ${percent(DEFAULT_DIAGNOSTICS_THRESHOLDS.minCacheHitRate)}（prompt ${tokens(cache.promptTokens)} · cached ${tokens(cache.cachedTokens)}）`
    },
    knownBad: cacheKnownBad,
  },
  {
    metric: "workers.timeoutRate",
    label: "worker 超时率",
    direction: "above",
    threshold: DEFAULT_DIAGNOSTICS_THRESHOLDS.maxWorkerTimeoutRate,
    read: (snapshot) => (snapshot.workers.total === 0 ? null : snapshot.workers.timeoutRate),
    detail: (snapshot, value) => {
      const workers = snapshot.workers
      if (value === null) return "没有 worker 记录，超时率无从谈起"
      return `超时率 ${percent(value)}，阈值 ${percent(DEFAULT_DIAGNOSTICS_THRESHOLDS.maxWorkerTimeoutRate)}（超时 ${workers.timedOut} / 共 ${workers.total}）`
    },
  },
  {
    metric: "dreams.failureRate",
    label: "dream 失败率",
    direction: "above",
    threshold: DEFAULT_DIAGNOSTICS_THRESHOLDS.maxDreamFailureRate,
    read: (snapshot) =>
      snapshot.dreams.totalRuns < DEFAULT_DIAGNOSTICS_THRESHOLDS.minDreamRunsForRate
        ? null
        : snapshot.dreams.failureRate,
    detail: (snapshot, value) => {
      const dreams = snapshot.dreams
      if (value === null) {
        return `窗口内只有 ${dreams.totalRuns} 次 dream run，不足 ${DEFAULT_DIAGNOSTICS_THRESHOLDS.minDreamRunsForRate} 次不判失败率`
      }
      return `失败率 ${percent(value)}，阈值 ${percent(DEFAULT_DIAGNOSTICS_THRESHOLDS.maxDreamFailureRate)}（失败 ${dreams.failedRuns} / 共 ${dreams.totalRuns}）`
    },
  },
  {
    metric: "dreams.consecutiveFailures",
    label: "dream 连续失败",
    direction: "above",
    threshold: DEFAULT_DIAGNOSTICS_THRESHOLDS.maxDreamConsecutiveFailures,
    read: (snapshot) => snapshot.dreams.consecutiveFailures,
    detail: (snapshot, value) => {
      const dreams = snapshot.dreams
      return `连续失败 ${value} 次，阈值 ${DEFAULT_DIAGNOSTICS_THRESHOLDS.maxDreamConsecutiveFailures} 次（批大小 ${dreams.batchScale}%，下次重试 ${dreams.retryAfter ?? "无"}）`
    },
  },
  {
    metric: "mergeAudit.recentUnaudited",
    label: "未审计的自编辑合并",
    direction: "above",
    threshold: DEFAULT_DIAGNOSTICS_THRESHOLDS.maxRecentUnauditedMerges,
    read: (snapshot) => (snapshot.mergeAudit.ok ? snapshot.mergeAudit.selfEditWindow.unaudited : null),
    detail: (snapshot, value) => {
      const audit = snapshot.mergeAudit
      if (!audit.ok) return `合并审计算不出来：${audit.error}`
      if (value === null) return "合并审计没有可用的窗口数据"
      return `最近 ${audit.selfEditWindow.n} 次自编辑合并里未审计 ${value} 个，阈值 ${DEFAULT_DIAGNOSTICS_THRESHOLDS.maxRecentUnauditedMerges} 个`
    },
  },
  {
    metric: "git.worktrees",
    label: "滞留 worktree",
    direction: "above",
    threshold: DEFAULT_DIAGNOSTICS_THRESHOLDS.maxWorktrees,
    read: (snapshot) => snapshot.git.worktrees,
    detail: (snapshot, value) =>
      `滞留 worktree ${value} 个，阈值 ${DEFAULT_DIAGNOSTICS_THRESHOLDS.maxWorktrees} 个（self ${snapshot.git.selfBranches} · worker ${snapshot.git.workerBranches}）`,
  },
  {
    metric: "loopLag.p99Ms",
    label: "event loop P99 卡顿",
    direction: "above",
    threshold: DEFAULT_DIAGNOSTICS_THRESHOLDS.maxLoopLagP99Ms,
    read: (snapshot) => (snapshot.loopLag.samples === 0 ? null : snapshot.loopLag.p99Ms),
    detail: (snapshot, value) => {
      const lag = snapshot.loopLag
      if (value === null) return "loop-lag 没有采样，P99 无从谈起"
      return `P99 ${msText(value)}，阈值 ${msText(DEFAULT_DIAGNOSTICS_THRESHOLDS.maxLoopLagP99Ms)}（${lag.samples} 个采样 · 最大 ${msText(lag.maxMs)} · 超 200ms ${lag.over200} 次）`
    },
  },
]

export interface VerdictInput {
  snapshot: DiagnosticsSnapshot
  sinceByMetric: Record<string, string>
  unavailable: Record<string, string>
}

function itemOf(spec: MetricSpec, input: VerdictInput, breach: DiagnosticsBreach | undefined): ObserveVerdictItem {
  const missing = input.unavailable[spec.metric]
  if (missing !== undefined) {
    return {
      metric: spec.metric,
      label: spec.label,
      value: null,
      threshold: spec.threshold,
      direction: spec.direction,
      breached: false,
      detail: missing,
      since: null,
      knownBad: null,
    }
  }
  const value = spec.read(input.snapshot)
  return {
    metric: spec.metric,
    label: spec.label,
    value,
    threshold: spec.threshold,
    direction: spec.direction,
    breached: breach !== undefined,
    detail: breach === undefined ? spec.detail(input.snapshot, value) : breach.detail,
    since: breach === undefined ? null : (isoOrNull(input.sinceByMetric[spec.metric]) ?? null),
    knownBad: spec.knownBad?.(input.snapshot) ?? null,
  }
}

export function verdictLevel(items: ObserveVerdictItem[]): ObserveVerdictLevel {
  const blockers = new Set<string>(OBSERVE_BLOCKER_METRICS)
  for (const item of items) if (item.breached && blockers.has(item.metric)) return "fail"
  for (const item of items) if (item.breached || item.knownBad !== null) return "warn"
  return "ok"
}

export function buildVerdict(input: VerdictInput): ObserveVerdict {
  const report = evaluateDiagnosticsThresholds(input.snapshot, DEFAULT_DIAGNOSTICS_THRESHOLDS)
  const breaches = new Map<string, DiagnosticsBreach>()
  for (const breach of report.breaches) breaches.set(breach.metric, breach)
  const items = METRIC_SPECS.map((spec) => itemOf(spec, input, breaches.get(spec.metric)))
  return { level: verdictLevel(items), items }
}

const CHECKUP_DAY = /(\d{4})-(\d{2})-(\d{2})$/u

export function checkupDayOf(key: string | undefined): string | null {
  if (key === undefined || key === "") return null
  const found = CHECKUP_DAY.exec(key)
  if (found === null) return null
  const at = new Date(Number(found[1]), Number(found[2]) - 1, Number(found[3]))
  return Number.isNaN(at.getTime()) ? null : at.toISOString()
}

export function checkupMetricOf(text: string): string | undefined {
  const prefix = `${DIAGNOSTICS_CHECKUP_PREFIX}: `
  if (!text.startsWith(prefix)) return undefined
  const rest = text.slice(prefix.length).trim()
  const metric = rest.split(/\s+/u)[0] ?? ""
  return metric === "" ? undefined : metric
}

export function checkupSinceByMetric(db: DatabaseSync): Record<string, string> {
  const found: Record<string, string> = {}
  let items: ReturnType<typeof listFocus> = []
  try {
    items = listFocus(db, { includeDone: true, limit: "all" })
  } catch {
    return found
  }
  for (const item of items) {
    if (item.source !== DIAGNOSTICS_CHECKUP_SOURCE) continue
    const metric = checkupMetricOf(item.text)
    if (metric === undefined) continue
    const at = checkupDayOf(item.key)
    if (at === null) continue
    const current = found[metric]
    if (current === undefined || at < current) found[metric] = at
  }
  return found
}
