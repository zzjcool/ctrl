import type { DatabaseSync } from "node:sqlite"
import {
  LLM_AGENT_KINDS,
  cacheRateOf,
  listLlmRequestsBetween,
  type LlmAgentKind,
  type LlmRequestRow,
} from "../memory/llm-requests.ts"
import type { MetricsPlan } from "./metrics-range.ts"
import { estimateCost, readCostPricing } from "./observe-cost-series.ts"
import type { ObserveCostPricing } from "./observe-types.ts"

export interface LlmUsageTotals {
  requests: number
  inputTokens: number
  outputTokens: number
  cachedTokens: number
  cacheRate: number
  thoughtTokens: number
  totalTokens: number
  durationMs: number
  avgDurationMs: number | null
  ttftMs: number | null
  okCalls: number
  errorCalls: number
}

export interface LlmUsageAgentEntry extends LlmUsageTotals {
  agentKind: LlmAgentKind
  costUsd: number
}

export interface LlmUsageFocusEntry {
  focusId: string
  totals: LlmUsageTotals
  byAgent: LlmUsageAgentEntry[]
  cacheRate: number
  durationMs: number
  avgMs: number | null
  ttftMs: number | null
  totalTokens: number
  costUsd: number
}

export interface LlmUsageAggregate {
  from: string
  to: string
  totals: LlmUsageTotals
  byAgent: LlmUsageAgentEntry[]
  byFocus: LlmUsageFocusEntry[]
}

export interface LlmSeriesPoint {
  ts: number
  value: number | null
}

export interface LlmSeries {
  key: string
  label: string
  unit: string
  dims: { source: "usage"; metric: string; agentKind?: string; focusId?: string }
  points: LlmSeriesPoint[]
}

export interface LlmSeriesBundle {
  usage: LlmUsageAggregate
  series: LlmSeries[]
}

interface UsageAcc {
  requests: number
  inputTokens: number
  outputTokens: number
  cachedTokens: number
  thoughtTokens: number
  totalTokens: number
  durationMs: number
  ttftSum: number
  ttftCalls: number
  okCalls: number
  errorCalls: number
  costUsd: number
}

interface SeriesAcc {
  requests: number
  inputTokens: number
  outputTokens: number
  cachedTokens: number
  thoughtTokens: number
  durationMs: number
  ttftSum: number
  ttftCalls: number
  okCalls: number
  errorCalls: number
}

interface SeriesEntity {
  id: string
  labelTag: string
  dimsExtra: { agentKind?: string; focusId?: string }
  buckets: Array<SeriesAcc | undefined>
}

interface MetricDefinition {
  metric: string
  label: string
  unit: string
}

const SERIES_METRICS: readonly MetricDefinition[] = [
  { metric: "requests", label: "请求数", unit: "requests" },
  { metric: "input_tokens", label: "输入 Token", unit: "tokens" },
  { metric: "output_tokens", label: "输出 Token", unit: "tokens" },
  { metric: "cached_tokens", label: "缓存 Token", unit: "tokens" },
  { metric: "tokens", label: "Token", unit: "tokens" },
  { metric: "cache_rate", label: "缓存命中率", unit: "ratio" },
  { metric: "duration_ms", label: "耗时", unit: "ms" },
  { metric: "ttft_ms", label: "首字耗时", unit: "ms" },
  { metric: "thought_tokens", label: "思考 Token", unit: "tokens" },
  { metric: "ok_requests", label: "成功请求", unit: "requests" },
  { metric: "error_requests", label: "失败请求", unit: "requests" },
]

function emptyUsageAcc(): UsageAcc {
  return {
    requests: 0,
    inputTokens: 0,
    outputTokens: 0,
    cachedTokens: 0,
    thoughtTokens: 0,
    totalTokens: 0,
    durationMs: 0,
    ttftSum: 0,
    ttftCalls: 0,
    okCalls: 0,
    errorCalls: 0,
    costUsd: 0,
  }
}

function emptySeriesAcc(): SeriesAcc {
  return {
    requests: 0,
    inputTokens: 0,
    outputTokens: 0,
    cachedTokens: 0,
    thoughtTokens: 0,
    durationMs: 0,
    ttftSum: 0,
    ttftCalls: 0,
    okCalls: 0,
    errorCalls: 0,
  }
}

function round(value: number, digits: number): number {
  const scale = 10 ** digits
  return Math.round(value * scale) / scale
}

function addUsageRow(acc: UsageAcc, row: LlmRequestRow, pricing: ObserveCostPricing): void {
  acc.requests += 1
  acc.inputTokens += row.inputTokens
  acc.outputTokens += row.outputTokens
  acc.cachedTokens += row.cachedTokens
  acc.thoughtTokens += row.thoughtTokens
  acc.totalTokens += row.totalTokens > 0 ? row.totalTokens : row.inputTokens + row.outputTokens
  acc.durationMs += row.durationMs
  if (row.ttftMs !== null) {
    acc.ttftSum += row.ttftMs
    acc.ttftCalls += 1
  }
  if (row.ok) acc.okCalls += 1
  else acc.errorCalls += 1
  acc.costUsd += estimateCost(row.inputTokens, row.outputTokens, row.cachedTokens, pricing)
}

function totalsOf(acc: UsageAcc): LlmUsageTotals {
  return {
    requests: acc.requests,
    inputTokens: acc.inputTokens,
    outputTokens: acc.outputTokens,
    cachedTokens: acc.cachedTokens,
    cacheRate: cacheRateOf(acc.cachedTokens, acc.inputTokens),
    thoughtTokens: acc.thoughtTokens,
    totalTokens: acc.totalTokens,
    durationMs: acc.durationMs,
    avgDurationMs: acc.requests > 0 ? round(acc.durationMs / acc.requests, 1) : null,
    ttftMs: acc.ttftCalls > 0 ? round(acc.ttftSum / acc.ttftCalls, 1) : null,
    okCalls: acc.okCalls,
    errorCalls: acc.errorCalls,
  }
}

function agentOrder(kind: LlmAgentKind): number {
  return LLM_AGENT_KINDS.indexOf(kind)
}

function agentEntryOf(kind: LlmAgentKind, acc: UsageAcc): LlmUsageAgentEntry {
  return {
    agentKind: kind,
    ...totalsOf(acc),
    costUsd: round(acc.costUsd, 6),
  }
}

function sortAgentEntries(entries: LlmUsageAgentEntry[]): LlmUsageAgentEntry[] {
  return entries.sort(
    (left, right) => agentOrder(left.agentKind) - agentOrder(right.agentKind) || left.agentKind.localeCompare(right.agentKind),
  )
}

function focusEntryOf(focusId: string, overall: UsageAcc, agents: Map<LlmAgentKind, UsageAcc>): LlmUsageFocusEntry {
  const totals = totalsOf(overall)
  return {
    focusId,
    totals,
    byAgent: sortAgentEntries([...agents.entries()].map(([kind, acc]) => agentEntryOf(kind, acc))),
    cacheRate: totals.cacheRate,
    durationMs: totals.durationMs,
    avgMs: totals.avgDurationMs,
    ttftMs: totals.ttftMs,
    totalTokens: totals.totalTokens,
    costUsd: round(overall.costUsd, 6),
  }
}

export function aggregateLlmUsage(
  rows: readonly LlmRequestRow[],
  from: string,
  to: string,
  pricing: ObserveCostPricing,
): LlmUsageAggregate {
  const overall = emptyUsageAcc()
  const byAgent = new Map<LlmAgentKind, UsageAcc>()
  const byFocus = new Map<string, { overall: UsageAcc; agents: Map<LlmAgentKind, UsageAcc> }>()
  for (const row of rows) {
    addUsageRow(overall, row, pricing)
    const agentAcc = byAgent.get(row.agentKind) ?? emptyUsageAcc()
    addUsageRow(agentAcc, row, pricing)
    byAgent.set(row.agentKind, agentAcc)
    if (row.focusId === null) continue
    const focus = byFocus.get(row.focusId) ?? { overall: emptyUsageAcc(), agents: new Map<LlmAgentKind, UsageAcc>() }
    addUsageRow(focus.overall, row, pricing)
    const focusAgent = focus.agents.get(row.agentKind) ?? emptyUsageAcc()
    addUsageRow(focusAgent, row, pricing)
    focus.agents.set(row.agentKind, focusAgent)
    byFocus.set(row.focusId, focus)
  }
  return {
    from,
    to,
    totals: totalsOf(overall),
    byAgent: sortAgentEntries([...byAgent.entries()].map(([kind, acc]) => agentEntryOf(kind, acc))),
    byFocus: [...byFocus.entries()]
      .map(([focusId, focus]) => focusEntryOf(focusId, focus.overall, focus.agents))
      .sort((left, right) => right.totalTokens - left.totalTokens || left.focusId.localeCompare(right.focusId)),
  }
}

function addSeriesRow(acc: SeriesAcc, row: LlmRequestRow): void {
  acc.requests += 1
  acc.inputTokens += row.inputTokens
  acc.outputTokens += row.outputTokens
  acc.cachedTokens += row.cachedTokens
  acc.thoughtTokens += row.thoughtTokens
  acc.durationMs += row.durationMs
  if (row.ttftMs !== null) {
    acc.ttftSum += row.ttftMs
    acc.ttftCalls += 1
  }
  if (row.ok) acc.okCalls += 1
  else acc.errorCalls += 1
}

function addBucketRow(
  buckets: Map<string, Array<SeriesAcc | undefined>>,
  key: string,
  index: number,
  count: number,
  row: LlmRequestRow,
): void {
  let list = buckets.get(key)
  if (list === undefined) {
    list = new Array<SeriesAcc | undefined>(count)
    buckets.set(key, list)
  }
  const acc = list[index] ?? emptySeriesAcc()
  addSeriesRow(acc, row)
  list[index] = acc
}

function metricValue(acc: SeriesAcc | undefined, metric: string): number | null {
  if (acc === undefined) return null
  if (metric === "requests") return acc.requests
  if (metric === "input_tokens") return acc.inputTokens
  if (metric === "output_tokens") return acc.outputTokens
  if (metric === "cached_tokens") return acc.cachedTokens
  if (metric === "tokens") return acc.inputTokens + acc.outputTokens
  if (metric === "cache_rate") return cacheRateOf(acc.cachedTokens, acc.inputTokens)
  if (metric === "duration_ms") return acc.durationMs
  if (metric === "ttft_ms") return acc.ttftCalls > 0 ? round(acc.ttftSum / acc.ttftCalls, 1) : null
  if (metric === "thought_tokens") return acc.thoughtTokens
  if (metric === "ok_requests") return acc.okCalls
  if (metric === "error_requests") return acc.errorCalls
  return null
}

function renderUsageSeries(plan: MetricsPlan, keyPrefix: string, entities: readonly SeriesEntity[]): LlmSeries[] {
  const series: LlmSeries[] = []
  for (const entity of entities) {
    for (const definition of SERIES_METRICS) {
      const points: LlmSeriesPoint[] = plan.buckets.map((bucket, index) => ({
        ts: bucket.ts,
        value: metricValue(entity.buckets[index], definition.metric),
      }))
      series.push({
        key: `${keyPrefix}.${entity.id}.${definition.metric}`,
        label: `${definition.label} (${entity.labelTag})`,
        unit: definition.unit,
        dims: { source: "usage", metric: definition.metric, ...entity.dimsExtra },
        points,
      })
    }
  }
  return series
}

function collectLlmBuckets(plan: MetricsPlan, rows: readonly LlmRequestRow[]): {
  agents: Map<string, Array<SeriesAcc | undefined>>
  focuses: Map<string, Array<SeriesAcc | undefined>>
} {
  const agents = new Map<string, Array<SeriesAcc | undefined>>()
  const focuses = new Map<string, Array<SeriesAcc | undefined>>()
  const count = plan.buckets.length
  for (const row of rows) {
    const stamp = Date.parse(row.ts)
    if (!Number.isFinite(stamp)) continue
    const index = Math.floor((stamp - plan.anchorMs) / plan.bucketMs)
    if (index < 0 || index >= count) continue
    addBucketRow(agents, row.agentKind, index, count, row)
    if (row.focusId !== null) addBucketRow(focuses, row.focusId, index, count, row)
  }
  return { agents, focuses }
}

function buildUsageSeries(plan: MetricsPlan, rows: readonly LlmRequestRow[], usage: LlmUsageAggregate): LlmSeries[] {
  const buckets = collectLlmBuckets(plan, rows)
  const agents: SeriesEntity[] = usage.byAgent.map((entry) => ({
    id: entry.agentKind,
    labelTag: entry.agentKind,
    dimsExtra: { agentKind: entry.agentKind },
    buckets: buckets.agents.get(entry.agentKind) ?? [],
  }))
  const focuses: SeriesEntity[] = usage.byFocus.map((entry) => ({
    id: entry.focusId,
    labelTag: entry.focusId,
    dimsExtra: { focusId: entry.focusId },
    buckets: buckets.focuses.get(entry.focusId) ?? [],
  }))
  return [...renderUsageSeries(plan, "usage.agent", agents), ...renderUsageSeries(plan, "usage.focus", focuses)]
}

export function buildLlmSeries(db: DatabaseSync, plan: MetricsPlan, env: NodeJS.ProcessEnv = process.env): LlmSeriesBundle {
  const pricing = readCostPricing(env)
  const rows = listLlmRequestsBetween(db, Date.parse(plan.from), plan.queryEndMs)
  const usage = aggregateLlmUsage(rows, plan.from, plan.to, pricing)
  const series = rows.length === 0 ? [] : buildUsageSeries(plan, rows, usage)
  return { usage, series }
}
