import type { LlmClient, LlmCompleteRequest, LlmDelta, LlmResponse } from "../engine/durable.ts"
import { dateKey, dateKeyRange, dayStartInstant, shiftDateKey } from "../shared/dates.ts"
import { errorMessage, isRecord } from "./events.ts"
import {
  type MemoryDb,
} from "./store-sqlite.ts"
import {
  insertUsageRow,
  listUsageRowsBetween,
  readUsageJobSeenRow,
  sumUsageTokens,
  usageHasColumn,
} from "./store-usage.ts"

export const USAGE_DEFAULT_DAYS = 7

export const USAGE_MAX_DAYS = 90

export type UsageKind =
  | "turn"
  | "focus_actor"
  | "subagent"
  | "dream"
  | "wake"
  | "heartbeat"
  | "scheduler"
  | "worker"
  | "compaction"

export const ALL_BILLABLE_USAGE_KINDS = [
  "turn",
  "focus_actor",
  "subagent",
  "worker",
  "wake",
  "heartbeat",
  "compaction",
  "scheduler",
] as const satisfies readonly UsageKind[]

export type BillableUsageKind = (typeof ALL_BILLABLE_USAGE_KINDS)[number]

export interface UsageEntry {
  kind: string
  model?: string | null
  promptTokens?: number
  completionTokens?: number
  cachedTokens?: number
  ms?: number
  ttftMs?: number | null
  ok?: boolean
  jobId?: string
}

export interface UsageTotals {
  calls: number
  promptTokens: number
  completionTokens: number
  cachedTokens: number
  ms: number
}

export interface UsageDay {
  date: string
  calls: number
  promptTokens: number
  completionTokens: number
  cachedTokens: number
}

export interface UsageSummary {
  today: UsageTotals
  days: UsageDay[]
  total: UsageTotals
}

export interface RecordingLlmOptions {
  db: MemoryDb | undefined | (() => MemoryDb | undefined)
  kind: UsageKind
}

export function recordUsage(db: MemoryDb, entry: UsageEntry): void {
  try {
    const jobId = typeof entry.jobId === "string" && entry.jobId !== "" ? entry.jobId : undefined
    const hasJob = hasJobColumn(db)
    if (hasJob && jobId !== undefined && usageRecordedForJob(db, jobId, entry.kind)) return
    insertUsageRow(db, {
      id: usageId(),
      stamp: new Date().toISOString(),
      kind: entry.kind,
      model: entry.model ?? null,
      promptTokens: count(entry.promptTokens),
      completionTokens: count(entry.completionTokens),
      ms: count(entry.ms),
      ok: entry.ok === false ? 0 : 1,
      cachedTokens: count(entry.cachedTokens),
      jobId: jobId ?? null,
      ttftMs: entry.ttftMs === undefined || entry.ttftMs === null ? null : count(entry.ttftMs),
    })
  } catch (error) {
    process.stderr.write(`ctrl: usage record failed: ${errorMessage(error)}\n`)
  }
}

function usageRecordedForJob(db: MemoryDb, jobId: string, kind: string): boolean {
  try {
    return readUsageJobSeenRow(db, jobId, kind) !== undefined
  } catch {
    return false
  }
}

export function createRecordingLlm(client: LlmClient, opts: RecordingLlmOptions): LlmClient {
  const stream = client.completeStream
  const record = async (run: (mark: () => void) => Promise<LlmResponse>): Promise<LlmResponse> => {
    const startedAt = Date.now()
    let ttftMs: number | null = null
    const mark = (): void => {
      if (ttftMs === null) ttftMs = Math.max(0, Date.now() - startedAt)
    }
    let response: LlmResponse
    try {
      response = await run(mark)
    } catch (error) {
      writeUsage(opts, client.model, undefined, Date.now() - startedAt, false, ttftMs)
      throw error
    }
    writeUsage(opts, client.model, response, Date.now() - startedAt, true, ttftMs)
    return response
  }
  return {
    model: client.model,
    complete: (req: LlmCompleteRequest) => record(() => client.complete(req)),
    ...(stream === undefined
      ? {}
      : {
          completeStream: (req: LlmCompleteRequest, onDelta: LlmDelta) =>
            record((mark) =>
              stream.call(client, req, (text, info) => {
                if (info?.reset !== true && typeof text === "string" && text !== "") mark()
                onDelta(text, info)
              }),
            ),
        }),
  }
}

export interface UsageMoment {
  now?: Date
  timeZone?: string
}

export function todayTokensByKind(db: MemoryDb, kinds: readonly UsageKind[], moment: UsageMoment = {}): number {
  if (kinds.length === 0) return 0
  const now = moment.now ?? new Date()
  const start = dayStartInstant(dateKey(now, moment.timeZone), moment.timeZone)
  return sumUsageTokens(db, { kinds, since: start.toISOString(), billable: false }) ?? 0
}

export function todayTokens(db: MemoryDb, moment: UsageMoment = {}): number {
  return todayTokensByKind(db, [...ALL_BILLABLE_USAGE_KINDS], moment)
}

export function todayBillableTokens(db: MemoryDb, moment: UsageMoment = {}): number {
  return todayBillableTokensByKind(db, [...ALL_BILLABLE_USAGE_KINDS], moment)
}

export function todayBillableTokensByKind(
  db: MemoryDb,
  kinds: readonly UsageKind[],
  moment: UsageMoment = {},
): number {
  if (kinds.length === 0) return 0
  const now = moment.now ?? new Date()
  const start = dayStartInstant(dateKey(now, moment.timeZone), moment.timeZone)
  const billable = hasCachedColumn(db)
    ? sumUsage(db, kinds, start, true)
    : undefined
  const value = billable ?? sumUsage(db, kinds, start, false) ?? 0
  return Math.max(0, value)
}

function sumUsage(db: MemoryDb, kinds: readonly UsageKind[], start: Date, billable: boolean): number | undefined {
  try {
    return sumUsageTokens(db, { kinds, since: start.toISOString(), billable })
  } catch {
    return undefined
  }
}

function hasCachedColumn(db: MemoryDb): boolean {
  return usageHasColumn(db, "cached_tokens")
}

export function hasJobColumn(db: MemoryDb): boolean {
  return usageHasColumn(db, "job_id")
}

export interface UsageByKindSummary extends UsageSummary {
  byKind: Record<string, UsageTotals>
}

export interface UsageSummaryOptions {
  days?: number
  now?: Date
  timeZone?: string
}

export function usageSummary(db: MemoryDb, opts: UsageSummaryOptions = {}): UsageSummary {
  return summarizeUsage(db, opts, undefined)
}

export function usageSummaryByKind(db: MemoryDb, opts: UsageSummaryOptions = {}): UsageByKindSummary {
  const byKind: Record<string, UsageTotals> = { worker: emptyTotals() }
  return { ...summarizeUsage(db, opts, byKind), byKind }
}

function summarizeUsage(
  db: MemoryDb,
  opts: UsageSummaryOptions,
  byKind: Record<string, UsageTotals> | undefined,
): UsageSummary {
  const days = clampUsageDays(opts.days)
  const now = opts.now ?? new Date()
  const timeZone = opts.timeZone
  const dates = dateKeyRange(now, days, timeZone)
  const buckets = new Map<string, UsageDay>()
  for (const date of dates) {
    buckets.set(date, { date, calls: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0 })
  }
  const todayKey = dateKey(now, timeZone)
  const today = emptyTotals()
  const total = emptyTotals()
  const rows = listUsageRowsBetween(db, {
    since: dayStartInstant(dates[0], timeZone).toISOString(),
    until: dayStartInstant(shiftDateKey(dates[dates.length - 1], 1), timeZone).toISOString(),
    byKind: byKind !== undefined,
    cached: hasCachedColumn(db),
  }) as unknown[]
  for (const raw of rows) {
    const row = isRecord(raw) ? raw : {}
    const at = typeof row.ts === "string" ? new Date(row.ts) : undefined
    if (at === undefined || Number.isNaN(at.getTime())) continue
    const date = dateKey(at, timeZone)
    const promptTokens = count(row.prompt_tokens)
    const completionTokens = count(row.completion_tokens)
    const cachedTokens = count(row.cached_tokens)
    const ms = count(row.ms)
    const bucket = buckets.get(date)
    if (bucket !== undefined) {
      bucket.calls += 1
      bucket.promptTokens += promptTokens
      bucket.completionTokens += completionTokens
      bucket.cachedTokens += cachedTokens
    }
    total.calls += 1
    total.promptTokens += promptTokens
    total.completionTokens += completionTokens
    total.cachedTokens += cachedTokens
    total.ms += ms
    if (date === todayKey) {
      today.calls += 1
      today.promptTokens += promptTokens
      today.completionTokens += completionTokens
      today.cachedTokens += cachedTokens
      today.ms += ms
    }
    if (byKind !== undefined) {
      const kind = typeof row.kind === "string" && row.kind !== "" ? row.kind : "unknown"
      const kindTotals = byKind[kind] ?? emptyTotals()
      kindTotals.calls += 1
      kindTotals.promptTokens += promptTokens
      kindTotals.completionTokens += completionTokens
      kindTotals.cachedTokens += cachedTokens
      kindTotals.ms += ms
      byKind[kind] = kindTotals
    }
  }
  return { today, days: dates.map((date) => buckets.get(date) as UsageDay), total }
}

export function clampUsageDays(value: unknown): number {
  const parsed = typeof value === "number" && Number.isFinite(value) ? Math.trunc(value) : USAGE_DEFAULT_DAYS
  return Math.max(1, Math.min(parsed, USAGE_MAX_DAYS))
}

function usageDb(opts: RecordingLlmOptions): MemoryDb | undefined {
  return typeof opts.db === "function" ? opts.db() : opts.db
}

function writeUsage(
  opts: RecordingLlmOptions,
  model: string | undefined,
  response: unknown,
  ms: number,
  ok: boolean,
  ttftMs: number | null = null,
): void {
  const db = usageDb(opts)
  if (db === undefined) return
  const usage = isRecord(response) && isRecord(response.usage) ? response.usage : undefined
  recordUsage(db, {
    kind: opts.kind,
    model: model ?? null,
    promptTokens: count(usage?.promptTokens),
    completionTokens: count(usage?.completionTokens),
    cachedTokens: count(usage?.cacheReadTokens),
    ms,
    ttftMs,
    ok,
  })
}

function count(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) return Math.max(0, Math.trunc(value))
  if (typeof value === "bigint") return Math.max(0, Number(value))
  if (typeof value === "string" && /^\d+$/.test(value.trim())) return Number.parseInt(value.trim(), 10)
  return 0
}

function emptyTotals(): UsageTotals {
  return { calls: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, ms: 0 }
}

function usageId(): string {
  return `usage-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}
