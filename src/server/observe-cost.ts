import type { DatabaseSync } from "node:sqlite"
import { todayBillableTokens as sumTodayBillableTokens, usageSummaryByKind } from "../memory/usage.ts"
import type { UsageDay, UsageTotals } from "../memory/usage.ts"
import { clampHitRate, count, localDate } from "./observe-math.ts"
import { dateKey, dayStartInstant, shiftDateKey } from "../shared/dates.ts"
import type { ObserveCost, ObserveCostDay, ObserveCostKind, ObserveUsageBucket } from "./observe-types.ts"
import { readLlmHttpSummary } from "../memory/llm-http.ts"

export const COST_AVG_DAYS = 7

export function bucketOf(totals: UsageTotals | UsageDay): ObserveUsageBucket {
  return {
    calls: count(totals.calls),
    promptTokens: count(totals.promptTokens),
    completionTokens: count(totals.completionTokens),
    cachedTokens: count(totals.cachedTokens),
    ms: "ms" in totals ? count(totals.ms) : null,
  }
}

function dayOf(day: UsageDay): ObserveCostDay {
  return {
    date: day.date,
    calls: count(day.calls),
    promptTokens: count(day.promptTokens),
    completionTokens: count(day.completionTokens),
    cachedTokens: count(day.cachedTokens),
  }
}

export function yesterdayOf(days: UsageDay[], now: Date, timeZone?: string): UsageDay | undefined {
  const wanted = shiftDateKey(localDate(now, timeZone), -1)
  return days.find((day) => day.date === wanted)
}

export function averageOf(days: UsageDay[]): ObserveUsageBucket | null {
  if (days.length === 0) return null
  const summed = days.reduce(
    (totals, day) => ({
      calls: totals.calls + count(day.calls),
      promptTokens: totals.promptTokens + count(day.promptTokens),
      completionTokens: totals.completionTokens + count(day.completionTokens),
      cachedTokens: totals.cachedTokens + count(day.cachedTokens),
    }),
    { calls: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0 },
  )
  const divisor = days.length
  return {
    calls: Math.round(summed.calls / divisor),
    promptTokens: Math.round(summed.promptTokens / divisor),
    completionTokens: Math.round(summed.completionTokens / divisor),
    cachedTokens: Math.round(summed.cachedTokens / divisor),
    ms: null,
  }
}

export function kindRates(byKind: Record<string, UsageTotals>): ObserveCostKind[] {
  const found: ObserveCostKind[] = []
  for (const [kind, totals] of Object.entries(byKind)) {
    const bucket = bucketOf(totals)
    if (bucket.calls === 0) continue
    found.push({
      kind,
      ...bucket,
      cacheHitRate: bucket.promptTokens > 0 ? clampHitRate(bucket.cachedTokens / bucket.promptTokens) : null,
    })
  }
  return found.sort((a, b) => b.calls - a.calls || a.kind.localeCompare(b.kind))
}

export function costNotes(): string[] {
  return [
    "total 与 days[] 只覆盖窗口内的 usage 行，不是全时累计。",
    "byKind 里 worker 的 ms 是 worker 运行耗时（startedAt 到 settledAt），focus_actor 每步一行记录该步耗时；不是单次 LLM 调用耗时。",
    "scheduler.todayTokens 与 usage 不同源：前者只统计 kind='scheduler' 的行。",
    "todayBillableTokens 是全部计费种类的全口径累计（prompt 减去缓存再加 completion），不等同于 scheduler.todayBillableTokens。",
    "缓存命中率 = cached_tokens / prompt_tokens，prompt_tokens 含未命中输入与 cacheRead/cacheWrite；历史行若把缓存算在 prompt_tokens 之外会得出 >100%，这里一律按 100% 封顶。",
    `avg7d 是最近 ${COST_AVG_DAYS} 个自然日的简单日均（按天平均，不按 calls 加权）；日均窗口没有耗时列，yesterday 与 avg7d 的 ms 是 — 而不是 0。`,
    "slowOps 只有 avg/max，没有分位；要看分位数用 latency.loopLag。",
  ]
}

function sumTodayBillable(db: DatabaseSync, now: Date, timeZone?: string): number {
  try {
    return sumTodayBillableTokens(db, { now, timeZone })
  } catch {
    return 0
  }
}

function llmHttpNote(db: DatabaseSync, now: Date, timeZone?: string): string {
  const today = dateKey(now, timeZone)
  const start = dayStartInstant(today, timeZone).toISOString().slice(0, 13)
  const end = dayStartInstant(shiftDateKey(today, 1), timeZone).toISOString().slice(0, 13)
  const summary = readLlmHttpSummary(db, start, end)
  return `今日 LLM 上游 HTTP 响应 ${summary.calls} 次、错误 ${summary.errors} 次（其中 429 ${summary.errors429} 次）、重试响应 ${summary.retries} 次；明细见 llm_http_events（最近 2000 条），聚合见 llm_http_stats。`
}

export function buildCost(db: DatabaseSync, days: number, now: Date, timeZone?: string): ObserveCost {
  const summary = usageSummaryByKind(db, { days, now, timeZone })
  const yesterday = yesterdayOf(summary.days, now, timeZone)
  return {
    today: bucketOf(summary.today),
    yesterday: yesterday === undefined ? null : bucketOf(yesterday),
    avg7d: averageOf(summary.days.slice(-COST_AVG_DAYS)),
    todayBillableTokens: sumTodayBillable(db, now, timeZone),
    days: summary.days.map(dayOf),
    byKind: kindRates(summary.byKind),
    notes: [...costNotes(), llmHttpNote(db, now, timeZone)],
  }
}
