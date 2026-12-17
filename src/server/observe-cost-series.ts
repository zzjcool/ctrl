import type { DatabaseSync } from "node:sqlite"
import { listUsageRowsBetween, usageHasColumn } from "../memory/store-usage.ts"
import { cacheRateOf, listLlmRequestsBetween, type LlmRequestRow } from "../memory/llm-requests.ts"
import { HttpError } from "./http.ts"
import { formatMetricsLabel, METRICS_RANGES, METRICS_TIME_ZONE, metricsPlan, type MetricsRange } from "./metrics-range.ts"
import type {
  ObserveCostAgentKind,
  ObserveCostBreakdown,
  ObserveCostBucket,
  ObserveCostEntry,
  ObserveCostPricing,
  ObserveCostRange,
  ObserveCostSeries,
} from "./observe-types.ts"

const HOUR_MS = 3_600_000
const COST_DEFAULT_RANGE: ObserveCostRange = "today"
const LEGACY_RANGES: readonly ObserveCostRange[] = ["6h", "24h"]
const COST_RANGES: readonly ObserveCostRange[] = [...METRICS_RANGES, ...LEGACY_RANGES]
const LEGACY_HOURS: Readonly<Record<string, number>> = { "6h": 6, "24h": 24 }
const DEFAULT_PRICING = { inputPerMillion: 0.15, outputPerMillion: 0.6, cachedPerMillion: 0.075 }
const PRICE_ENV = {
  inputPerMillion: "CTRL_COST_INPUT_PER_M",
  outputPerMillion: "CTRL_COST_OUTPUT_PER_M",
  cachedPerMillion: "CTRL_COST_CACHED_PER_M",
}

interface CostPlanItem {
  ts: number
  at: string
  label: string
}

interface CostPlan {
  bucket: string
  bucketMs: number
  anchorMs: number
  from: string
  to: string
  queryEnd: string
  timeZone: string
  items: CostPlanItem[]
}

interface CostAcc {
  calls: number
  promptTokens: number
  completionTokens: number
  cachedTokens: number
  ms: number
  costUsd: number
  ttftSum: number
  ttftSamples: number
}

interface BucketDraft {
  info: CostPlanItem
  total: CostAcc
  kinds: Map<string, CostAcc>
}

export interface CostSeriesOptions {
  range?: string | null
  breakdown?: string | null
  now?: Date
  timeZone?: string
  env?: NodeJS.ProcessEnv
}

export function parseCostRange(raw: string | null | undefined): ObserveCostRange {
  const value = String(raw ?? "").trim().toLowerCase()
  if (value === "") return COST_DEFAULT_RANGE
  if ((COST_RANGES as readonly string[]).includes(value)) return value as ObserveCostRange
  throw new HttpError(400, `range must be one of ${COST_RANGES.join(", ")}`)
}

export function parseCostBreakdown(raw: string | null | undefined): ObserveCostBreakdown {
  const value = String(raw ?? "").trim().toLowerCase()
  if (value === "" || value === "none") return "none"
  if (value === "kind") return "kind"
  throw new HttpError(400, "breakdown must be one of none, kind")
}

function priceNumber(value: string | undefined, fallback: number): number {
  if (value === undefined || value.trim() === "") return fallback
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback
}

export function readCostPricing(env: NodeJS.ProcessEnv = process.env): ObserveCostPricing {
  return {
    currency: "USD",
    unitTokens: 1_000_000,
    inputPerMillion: priceNumber(env[PRICE_ENV.inputPerMillion], DEFAULT_PRICING.inputPerMillion),
    outputPerMillion: priceNumber(env[PRICE_ENV.outputPerMillion], DEFAULT_PRICING.outputPerMillion),
    cachedPerMillion: priceNumber(env[PRICE_ENV.cachedPerMillion], DEFAULT_PRICING.cachedPerMillion),
    estimated: true,
  }
}

function legacyHourPlan(range: ObserveCostRange, count: number, now: Date, timeZone: string): CostPlan {
  const current = Math.floor(now.getTime() / HOUR_MS) * HOUR_MS
  const first = current - (count - 1) * HOUR_MS
  const items: CostPlanItem[] = []
  for (let index = 0; index < count; index += 1) {
    const ts = first + index * HOUR_MS
    const at = new Date(ts)
    const label = timeZone === METRICS_TIME_ZONE ? formatMetricsLabel(at, "minute") : `${twoDigit(at.getUTCHours())}:00`
    items.push({ ts, at: at.toISOString(), label })
  }
  return {
    bucket: "hour",
    bucketMs: HOUR_MS,
    anchorMs: first,
    from: new Date(first).toISOString(),
    to: new Date(current + HOUR_MS).toISOString(),
    queryEnd: new Date(current + HOUR_MS).toISOString(),
    timeZone,
    items,
  }
}

function twoDigit(value: number): string {
  return String(value).padStart(2, "0")
}

function unifiedPlan(range: MetricsRange, now: Date): CostPlan {
  const plan = metricsPlan(range, now)
  const items = plan.buckets.map((bucket) => ({ ts: bucket.ts, at: bucket.at, label: bucket.label }))
  return {
    bucket: plan.bucket,
    bucketMs: plan.bucketMs,
    anchorMs: plan.anchorMs,
    from: plan.from,
    to: plan.to,
    queryEnd: new Date(plan.queryEndMs).toISOString(),
    timeZone: METRICS_TIME_ZONE,
    items,
  }
}

function costPlan(range: ObserveCostRange, now: Date, requestedZone?: string): CostPlan {
  const hours = LEGACY_HOURS[range]
  if (hours !== undefined) {
    const zone = requestedZone?.trim() || METRICS_TIME_ZONE
    return legacyHourPlan(range, hours, now, zone)
  }
  return unifiedPlan(range as MetricsRange, now)
}

function emptyAcc(): CostAcc {
  return { calls: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, ms: 0, costUsd: 0, ttftSum: 0, ttftSamples: 0 }
}

export function estimateCost(prompt: number, completion: number, cached: number, pricing: ObserveCostPricing): number {
  const safeCached = Math.min(Math.max(0, prompt), Math.max(0, cached))
  const input = (Math.max(0, prompt - safeCached) * pricing.inputPerMillion) / pricing.unitTokens
  const cache = (safeCached * pricing.cachedPerMillion) / pricing.unitTokens
  const output = (Math.max(0, completion) * pricing.outputPerMillion) / pricing.unitTokens
  return input + cache + output
}

function countOf(value: unknown): number {
  const parsed = typeof value === "number" ? value : typeof value === "string" ? Number(value) : Number.NaN
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0
}

function ttftOf(value: unknown): number | null {
  const parsed = typeof value === "number" ? value : typeof value === "string" ? Number(value) : Number.NaN
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null
}

function addUsageRow(acc: CostAcc, row: Record<string, unknown>, pricing: ObserveCostPricing): void {
  const prompt = countOf(row.prompt_tokens)
  const completion = countOf(row.completion_tokens)
  const cached = countOf(row.cached_tokens)
  const ms = countOf(row.ms)
  acc.calls += 1
  acc.promptTokens += prompt
  acc.completionTokens += completion
  acc.cachedTokens += cached
  acc.ms += ms
  acc.costUsd += estimateCost(prompt, completion, cached, pricing)
  const ttft = ttftOf(row.ttft_ms)
  if (ttft !== null) {
    acc.ttftSum += ttft
    acc.ttftSamples += 1
  }
}

function round(value: number, digits: number): number {
  const scale = 10 ** digits
  return Math.round(value * scale) / scale
}

function finalizeEntry(acc: CostAcc, kind: string): ObserveCostEntry {
  const tokens = acc.promptTokens + acc.completionTokens
  return {
    kind,
    calls: acc.calls,
    promptTokens: acc.promptTokens,
    completionTokens: acc.completionTokens,
    cachedTokens: acc.cachedTokens,
    tokens,
    trafficTokens: tokens,
    costUsd: round(acc.costUsd, 6),
    ms: acc.ms,
    speedTps: acc.ms > 0 ? round((tokens * 1000) / acc.ms, 1) : null,
    ttftMs: acc.ttftSamples > 0 ? round(acc.ttftSum / acc.ttftSamples, 1) : null,
    ttftSamples: acc.ttftSamples,
  }
}

function kindEntries(map: Map<string, CostAcc>): ObserveCostEntry[] {
  return [...map.entries()]
    .map(([kind, acc]) => finalizeEntry(acc, kind))
    .sort((left, right) => right.calls - left.calls || left.kind.localeCompare(right.kind))
}

function buildDrafts(plan: CostPlan): Map<number, BucketDraft> {
  const drafts = new Map<number, BucketDraft>()
  for (const item of plan.items) drafts.set(item.ts, { info: item, total: emptyAcc(), kinds: new Map() })
  return drafts
}

function rowInstant(row: Record<string, unknown>): number | null {
  if (typeof row.ts !== "string") return null
  const parsed = Date.parse(row.ts)
  return Number.isFinite(parsed) ? parsed : null
}

function collectRows(
  rows: unknown[],
  drafts: Map<number, BucketDraft>,
  plan: CostPlan,
  pricing: ObserveCostPricing,
): { overall: CostAcc; byKind: Map<string, CostAcc> } {
  const overall = emptyAcc()
  const byKind = new Map<string, CostAcc>()
  for (const raw of rows) {
    const row = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {}
    const stamp = rowInstant(row)
    if (stamp === null) continue
    const bucketTs = plan.anchorMs + Math.floor((stamp - plan.anchorMs) / plan.bucketMs) * plan.bucketMs
    const draft = drafts.get(bucketTs)
    if (draft === undefined) continue
    const kind = typeof row.kind === "string" && row.kind !== "" ? row.kind : "unknown"
    const kindAcc = draft.kinds.get(kind) ?? emptyAcc()
    const totalKind = byKind.get(kind) ?? emptyAcc()
    addUsageRow(draft.total, row, pricing)
    addUsageRow(kindAcc, row, pricing)
    addUsageRow(totalKind, row, pricing)
    addUsageRow(overall, row, pricing)
    draft.kinds.set(kind, kindAcc)
    byKind.set(kind, totalKind)
  }
  return { overall, byKind }
}

function finalizeBuckets(drafts: Map<number, BucketDraft>, breakdown: ObserveCostBreakdown): ObserveCostBucket[] {
  return [...drafts.values()].map((draft) => ({
    ts: draft.info.ts,
    at: draft.info.at,
    label: draft.info.label,
    ...finalizeEntry(draft.total, ""),
    kinds: breakdown === "kind" ? kindEntries(draft.kinds) : [],
  }))
}

function costSeriesNotes(pricing: ObserveCostPricing): string[] {
  return [
    `费用按本地单价表折算，不是账单：输入 $${pricing.inputPerMillion}/百万 token，缓存读 $${pricing.cachedPerMillion}/百万 token，输出 $${pricing.outputPerMillion}/百万 token（可用 CTRL_COST_*_PER_M 覆盖）。`,
    "Token 与流量都按 prompt + completion 统计（与观测页既有 token 口径一致）；cached 是 prompt 的子集，不重复相加。",
    "速度 = tokens / ms * 1000；worker 的 ms 是任务运行耗时，focus_actor 的 ms 是该步耗时，并非单次 LLM 请求耗时。",
    "首字耗时只统计带流式首个文本片段采样的调用；没有采样的调用不参与平均。",
    `时间范围按 ${METRICS_TIME_ZONE} 固定时区分桶；5m/15m/1h 按 5 秒、15 秒、1 分钟，today 按 5 分钟，7d 按小时，30d 按 6 小时。`,
  ]
}

function llmRequestRow(row: LlmRequestRow): Record<string, unknown> {
  return {
    prompt_tokens: row.inputTokens,
    completion_tokens: row.outputTokens,
    cached_tokens: row.cachedTokens,
    ms: row.durationMs,
    ttft_ms: row.ttftMs,
  }
}

function agentKindEntries(db: DatabaseSync, plan: CostPlan, pricing: ObserveCostPricing): ObserveCostAgentKind[] {
  const rows = listLlmRequestsBetween(db, Date.parse(plan.from), Date.parse(plan.queryEnd))
  const byAgent = new Map<string, CostAcc>()
  for (const row of rows) {
    const acc = byAgent.get(row.agentKind) ?? emptyAcc()
    addUsageRow(acc, llmRequestRow(row), pricing)
    byAgent.set(row.agentKind, acc)
  }
  return [...byAgent.entries()]
    .map(([agentKind, acc]) => {
      const entry = finalizeEntry(acc, agentKind)
      return {
        agentKind,
        calls: entry.calls,
        promptTokens: entry.promptTokens,
        completionTokens: entry.completionTokens,
        cachedTokens: entry.cachedTokens,
        ms: entry.ms,
        cacheHitRate: acc.promptTokens > 0 ? cacheRateOf(acc.cachedTokens, acc.promptTokens) : null,
        costUsd: entry.costUsd,
      }
    })
    .sort((left, right) => right.calls - left.calls || left.agentKind.localeCompare(right.agentKind))
}

export function buildCostSeries(db: DatabaseSync, options: CostSeriesOptions = {}): ObserveCostSeries {
  const range = parseCostRange(options.range)
  const breakdown = parseCostBreakdown(options.breakdown)
  const pricing = readCostPricing(options.env)
  const now = options.now ?? new Date()
  const plan = costPlan(range, now, options.timeZone)
  const rows = listUsageRowsBetween(db, {
    since: plan.from,
    until: plan.queryEnd,
    cached: usageHasColumn(db, "cached_tokens"),
    ttft: usageHasColumn(db, "ttft_ms"),
    byKind: true,
  })
  const drafts = buildDrafts(plan)
  const collected = collectRows(rows, drafts, plan, pricing)
  return {
    generatedAt: now.toISOString(),
    range,
    bucket: plan.bucket,
    bucketMs: plan.bucketMs,
    from: plan.from,
    to: plan.to,
    timeZone: plan.timeZone,
    breakdown,
    pricing,
    totals: finalizeEntry(collected.overall, ""),
    byKind: kindEntries(collected.byKind),
    byAgentKind: agentKindEntries(db, plan, pricing),
    buckets: finalizeBuckets(drafts, breakdown),
    notes: costSeriesNotes(pricing),
  }
}
