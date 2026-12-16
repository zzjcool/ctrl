import type { DatabaseSync } from "node:sqlite"
import { listUsageBucketRows, usageHasColumn, type UsageBucketRow } from "../memory/store-usage.ts"
import { dateKeyRange, dayStartInstant, shiftDateKey } from "../shared/dates.ts"
import { HttpError } from "./http.ts"
import type {
  ObserveCostBreakdown,
  ObserveCostBucket,
  ObserveCostEntry,
  ObserveCostPricing,
  ObserveCostRange,
  ObserveCostSeries,
} from "./observe-types.ts"

const HOUR_MS = 3_600_000
const COST_RANGES: readonly ObserveCostRange[] = ["1h", "6h", "24h", "7d", "30d"]
const COST_HOUR_RANGES: Readonly<Record<string, number>> = { "1h": 1, "6h": 6, "24h": 24 }
const COST_DAY_RANGES: Readonly<Record<string, number>> = { "7d": 7, "30d": 30 }
const COST_DEFAULT_RANGE: ObserveCostRange = "24h"
const DEFAULT_PRICING = { inputPerMillion: 0.15, outputPerMillion: 0.6, cachedPerMillion: 0.075 }
const PRICE_ENV = {
  inputPerMillion: "CTRL_COST_INPUT_PER_M",
  outputPerMillion: "CTRL_COST_OUTPUT_PER_M",
  cachedPerMillion: "CTRL_COST_CACHED_PER_M",
}

interface ZoneClock {
  date: string
  hour: string
}

interface BucketPlanItem {
  key: string
  at: string
  label: string
}

interface CostPlan {
  unit: "hour" | "day"
  from: string
  to: string
  items: BucketPlanItem[]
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
  info: BucketPlanItem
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

function zoneClock(at: Date, timeZone: string): ZoneClock {
  const zone = timeZone.trim()
  if (zone !== "") {
    try {
      const formatter = new Intl.DateTimeFormat("en-CA", {
        timeZone: zone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        hourCycle: "h23",
      })
      const parts = formatter.formatToParts(at)
      const pick = (type: string): string => parts.find((part) => part.type === type)?.value ?? ""
      const year = pick("year")
      const month = pick("month")
      const day = pick("day")
      const hour = pick("hour")
      if (year !== "" && month !== "" && day !== "" && hour !== "") return { date: `${year}-${month}-${day}`, hour }
    } catch {
      return machineClock(at)
    }
  }
  return machineClock(at)
}

function machineClock(at: Date): ZoneClock {
  const month = String(at.getMonth() + 1).padStart(2, "0")
  const day = String(at.getDate()).padStart(2, "0")
  return { date: `${at.getFullYear()}-${month}-${day}`, hour: String(at.getHours()).padStart(2, "0") }
}

function hourBucketKey(at: Date, timeZone: string): string {
  const clock = zoneClock(at, timeZone)
  return `${clock.date}T${clock.hour}`
}

function hourPlan(range: ObserveCostRange, count: number, now: Date, timeZone: string): CostPlan {
  const current = Math.floor(now.getTime() / HOUR_MS) * HOUR_MS
  const items: BucketPlanItem[] = []
  for (let index = count - 1; index >= 0; index -= 1) {
    const at = new Date(current - index * HOUR_MS)
    const clock = zoneClock(at, timeZone)
    items.push({ key: hourBucketKey(at, timeZone), at: at.toISOString(), label: `${clock.hour}:00` })
  }
  const first = new Date(current - (count - 1) * HOUR_MS)
  return { unit: "hour", from: first.toISOString(), to: new Date(current + HOUR_MS).toISOString(), items }
}

function dayPlan(count: number, now: Date, timeZone: string): CostPlan {
  const keys = dateKeyRange(now, count, timeZone)
  const items = keys.map((key) => ({
    key,
    at: dayStartInstant(key, timeZone).toISOString(),
    label: key.length >= 10 ? key.slice(5) : key,
  }))
  const from = dayStartInstant(keys[0] as string, timeZone).toISOString()
  const to = dayStartInstant(shiftDateKey(keys[keys.length - 1] as string, 1), timeZone).toISOString()
  return { unit: "day", from, to, items }
}

function costPlan(range: ObserveCostRange, now: Date, timeZone: string): CostPlan {
  if (range in COST_HOUR_RANGES) return hourPlan(range, COST_HOUR_RANGES[range] as number, now, timeZone)
  return dayPlan(COST_DAY_RANGES[range] as number, now, timeZone)
}

function emptyAcc(): CostAcc {
  return { calls: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, ms: 0, costUsd: 0, ttftSum: 0, ttftSamples: 0 }
}

function estimateCost(prompt: number, completion: number, cached: number, pricing: ObserveCostPricing): number {
  const safeCached = Math.min(Math.max(0, prompt), Math.max(0, cached))
  const input = (Math.max(0, prompt - safeCached) * pricing.inputPerMillion) / pricing.unitTokens
  const cache = (safeCached * pricing.cachedPerMillion) / pricing.unitTokens
  const output = (Math.max(0, completion) * pricing.outputPerMillion) / pricing.unitTokens
  return input + cache + output
}

function addRow(acc: CostAcc, row: UsageBucketRow, pricing: ObserveCostPricing): void {
  acc.calls += row.calls
  acc.promptTokens += row.promptTokens
  acc.completionTokens += row.completionTokens
  acc.cachedTokens += row.cachedTokens
  acc.ms += row.ms
  acc.costUsd += estimateCost(row.promptTokens, row.completionTokens, row.cachedTokens, pricing)
  acc.ttftSum += row.ttftSum
  acc.ttftSamples += row.ttftCalls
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

function bucketKeyOf(at: Date, unit: "hour" | "day", timeZone: string): string {
  return unit === "day" ? zoneClock(at, timeZone).date : hourBucketKey(at, timeZone)
}

function rowInstant(row: UsageBucketRow): Date | null {
  if (row.hour.length < 13) return null
  const parsed = Date.parse(`${row.hour}:00:00.000Z`)
  return Number.isFinite(parsed) ? new Date(parsed) : null
}

function buildDrafts(plan: CostPlan): Map<string, BucketDraft> {
  const drafts = new Map<string, BucketDraft>()
  for (const item of plan.items) drafts.set(item.key, { info: item, total: emptyAcc(), kinds: new Map() })
  return drafts
}

function collectRows(
  rows: UsageBucketRow[],
  drafts: Map<string, BucketDraft>,
  plan: CostPlan,
  pricing: ObserveCostPricing,
  timeZone: string,
): { overall: CostAcc; byKind: Map<string, CostAcc> } {
  const overall = emptyAcc()
  const byKind = new Map<string, CostAcc>()
  for (const row of rows) {
    const at = rowInstant(row)
    if (at === null) continue
    const draft = drafts.get(bucketKeyOf(at, plan.unit, timeZone))
    if (draft === undefined) continue
    const kind = row.kind === "" ? "unknown" : row.kind
    const kindAcc = draft.kinds.get(kind) ?? emptyAcc()
    const totalKind = byKind.get(kind) ?? emptyAcc()
    addRow(draft.total, row, pricing)
    addRow(kindAcc, row, pricing)
    addRow(totalKind, row, pricing)
    addRow(overall, row, pricing)
    draft.kinds.set(kind, kindAcc)
    byKind.set(kind, totalKind)
  }
  return { overall, byKind }
}

function finalizeBuckets(drafts: Map<string, BucketDraft>, breakdown: ObserveCostBreakdown): ObserveCostBucket[] {
  return [...drafts.values()].map((draft) => ({
    ...draft.info,
    ...finalizeEntry(draft.total, ""),
    kinds: breakdown === "kind" ? kindEntries(draft.kinds) : [],
  }))
}

function costSeriesNotes(pricing: ObserveCostPricing): string[] {
  return [
    `费用为本地估算，不是账单：输入 $${pricing.inputPerMillion}/百万 token，缓存读 $${pricing.cachedPerMillion}/百万 token，输出 $${pricing.outputPerMillion}/百万 token（可用 CTRL_COST_*_PER_M 覆盖）。`,
    "Token 与流量都按 prompt + completion 统计（与观测页既有 token 口径一致）；cached 是 prompt 的子集，不重复相加。",
    "速度 = tokens / ms * 1000；worker 的 ms 是任务运行耗时，focus_actor 的 ms 是该步耗时，并非单次 LLM 请求耗时。",
    "首字耗时只统计带流式首个文本片段采样的调用；没有采样的调用不参与平均。",
    "usage 行保留在 memory.db 的 usage 表，长期不清理；时间范围按本地时区分桶，小范围按小时、7d/30d 按天。",
  ]
}

export function buildCostSeries(db: DatabaseSync, options: CostSeriesOptions = {}): ObserveCostSeries {
  const range = parseCostRange(options.range)
  const breakdown = parseCostBreakdown(options.breakdown)
  const pricing = readCostPricing(options.env)
  const now = options.now ?? new Date()
  const timeZone = options.timeZone ?? ""
  const plan = costPlan(range, now, timeZone)
  const rows = listUsageBucketRows(db, {
    since: plan.from,
    until: plan.to,
    cached: usageHasColumn(db, "cached_tokens"),
    ttft: usageHasColumn(db, "ttft_ms"),
    byKind: true,
  })
  const drafts = buildDrafts(plan)
  const collected = collectRows(rows, drafts, plan, pricing, timeZone)
  return {
    generatedAt: now.toISOString(),
    range,
    bucket: plan.unit,
    from: plan.from,
    to: plan.to,
    timeZone,
    breakdown,
    pricing,
    totals: finalizeEntry(collected.overall, ""),
    byKind: kindEntries(collected.byKind),
    buckets: finalizeBuckets(drafts, breakdown),
    notes: costSeriesNotes(pricing),
  }
}
