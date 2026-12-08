import type { DatabaseSync } from "node:sqlite"
import type { LlmClient, LlmCompleteRequest, LlmDelta, LlmResponse } from "../engine/durable.ts"
import { errorMessage, isRecord } from "./events.ts"

export const USAGE_DEFAULT_DAYS = 7

const cachedColumnDbs = new WeakSet<DatabaseSync>()

const jobColumnDbs = new WeakSet<DatabaseSync>()

export const USAGE_MAX_DAYS = 90

export type UsageKind = "turn" | "dream" | "wake" | "heartbeat" | "scheduler" | "worker" | "compaction"

export interface UsageEntry {
  kind: string
  model?: string | null
  promptTokens?: number
  completionTokens?: number
  cachedTokens?: number
  ms?: number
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
  db: DatabaseSync | undefined | (() => DatabaseSync | undefined)
  kind: UsageKind
}

export function recordUsage(db: DatabaseSync, entry: UsageEntry): void {
  try {
    const jobId = typeof entry.jobId === "string" && entry.jobId !== "" ? entry.jobId : undefined
    const hasJob = hasJobColumn(db)
    if (hasJob && jobId !== undefined && usageRecordedForJob(db, jobId, entry.kind)) return
    const columns = ["id", "ts", "kind", "model", "prompt_tokens", "completion_tokens", "ms", "ok"]
    const values: Array<string | number | null> = [
      usageId(),
      new Date().toISOString(),
      entry.kind,
      entry.model ?? null,
      count(entry.promptTokens),
      count(entry.completionTokens),
      count(entry.ms),
      entry.ok === false ? 0 : 1,
    ]
    if (hasCachedColumn(db)) {
      columns.push("cached_tokens")
      values.push(count(entry.cachedTokens))
    }
    if (hasJob) {
      columns.push("job_id")
      values.push(jobId ?? null)
    }
    const placeholders = columns.map(() => "?").join(", ")
    db.prepare(`INSERT INTO usage(${columns.join(", ")}) VALUES (${placeholders})`).run(...values)
  } catch (error) {
    process.stderr.write(`ctrl: usage record failed: ${errorMessage(error)}\n`)
  }
}

function usageRecordedForJob(db: DatabaseSync, jobId: string, kind: string): boolean {
  try {
    const row = db.prepare("SELECT 1 AS seen FROM usage WHERE job_id = ? AND kind = ? LIMIT 1").get(jobId, kind)
    return row !== undefined
  } catch {
    return false
  }
}

export function createRecordingLlm(client: LlmClient, opts: RecordingLlmOptions): LlmClient {
  const stream = client.completeStream
  const record = async (run: () => Promise<LlmResponse>): Promise<LlmResponse> => {
    const startedAt = Date.now()
    let response: LlmResponse
    try {
      response = await run()
    } catch (error) {
      writeUsage(opts, client.model, undefined, Date.now() - startedAt, false)
      throw error
    }
    writeUsage(opts, client.model, response, Date.now() - startedAt, true)
    return response
  }
  return {
    model: client.model,
    complete: (req: LlmCompleteRequest) => record(() => client.complete(req)),
    ...(stream === undefined
      ? {}
      : {
          completeStream: (req: LlmCompleteRequest, onDelta: LlmDelta) =>
            record(() => stream.call(client, req, onDelta)),
        }),
  }
}

export function todayTokensByKind(db: DatabaseSync, kinds: UsageKind[], now: Date = new Date()): number {
  if (kinds.length === 0) return 0
  const start = startOfLocalDay(now)
  const placeholders = kinds.map(() => "?").join(", ")
  const row = db
    .prepare(
      `SELECT sum(prompt_tokens + completion_tokens) AS n FROM usage WHERE ts >= ? AND kind IN (${placeholders})`,
    )
    .get(start.toISOString(), ...kinds)
  const value = row?.n
  return typeof value === "number" ? value : 0
}

export function todayBillableTokensByKind(
  db: DatabaseSync,
  kinds: UsageKind[],
  now: Date = new Date(),
): number {
  if (kinds.length === 0) return 0
  const start = startOfLocalDay(now)
  const billable = hasCachedColumn(db)
    ? sumUsage(db, kinds, start, "max(0, prompt_tokens - cached_tokens) + completion_tokens")
    : undefined
  const value = billable ?? sumUsage(db, kinds, start, "prompt_tokens + completion_tokens") ?? 0
  return Math.max(0, value)
}

function sumUsage(db: DatabaseSync, kinds: UsageKind[], start: Date, expression: string): number | undefined {
  const placeholders = kinds.map(() => "?").join(", ")
  try {
    const row = db
      .prepare(`SELECT sum(${expression}) AS n FROM usage WHERE ts >= ? AND kind IN (${placeholders})`)
      .get(start.toISOString(), ...kinds)
    const value = row?.n
    return typeof value === "number" ? value : 0
  } catch {
    return undefined
  }
}

function hasCachedColumn(db: DatabaseSync): boolean {
  if (cachedColumnDbs.has(db)) return true
  try {
    const columns = db.prepare("PRAGMA table_info(usage)").all()
    const found = columns.some((row) => isRecord(row) && row.name === "cached_tokens")
    if (found) cachedColumnDbs.add(db)
    return found
  } catch {
    return false
  }
}

export function hasJobColumn(db: DatabaseSync): boolean {
  if (jobColumnDbs.has(db)) return true
  try {
    const columns = db.prepare("PRAGMA table_info(usage)").all()
    const found = columns.some((row) => isRecord(row) && row.name === "job_id")
    if (found) jobColumnDbs.add(db)
    return found
  } catch {
    return false
  }
}

export interface UsageByKindSummary extends UsageSummary {
  byKind: Record<string, UsageTotals>
}

export function usageSummary(db: DatabaseSync, opts: { days?: number; now?: Date } = {}): UsageSummary {
  return summarizeUsage(db, opts, undefined)
}

export function usageSummaryByKind(
  db: DatabaseSync,
  opts: { days?: number; now?: Date } = {},
): UsageByKindSummary {
  const byKind: Record<string, UsageTotals> = { worker: emptyTotals() }
  return { ...summarizeUsage(db, opts, byKind), byKind }
}

function summarizeUsage(
  db: DatabaseSync,
  opts: { days?: number; now?: Date },
  byKind: Record<string, UsageTotals> | undefined,
): UsageSummary {
  const days = clampUsageDays(opts.days)
  const now = opts.now ?? new Date()
  const dates: string[] = []
  const buckets = new Map<string, UsageDay>()
  for (let offset = days - 1; offset >= 0; offset -= 1) {
    const date = localDate(addDays(now, -offset))
    dates.push(date)
    buckets.set(date, { date, calls: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0 })
  }
  const todayKey = localDate(now)
  const today = emptyTotals()
  const total = emptyTotals()
  const kindColumn = byKind === undefined ? "" : ", kind"
  const rows = db
    .prepare(
      `SELECT ts, prompt_tokens, completion_tokens, ${hasCachedColumn(db) ? "cached_tokens" : "0 AS cached_tokens"}, ms${kindColumn} FROM usage WHERE ts >= ? AND ts < ? ORDER BY ts ASC`,
    )
    .all(
      startOfLocalDay(addDays(now, -(days - 1))).toISOString(),
      startOfLocalDay(addDays(now, 1)).toISOString(),
    ) as unknown[]
  for (const raw of rows) {
    const row = isRecord(raw) ? raw : {}
    const at = typeof row.ts === "string" ? new Date(row.ts) : undefined
    if (at === undefined || Number.isNaN(at.getTime())) continue
    const date = localDate(at)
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

function usageDb(opts: RecordingLlmOptions): DatabaseSync | undefined {
  return typeof opts.db === "function" ? opts.db() : opts.db
}

function writeUsage(
  opts: RecordingLlmOptions,
  model: string | undefined,
  response: unknown,
  ms: number,
  ok: boolean,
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
    ok,
  })
}

function count(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) return Math.max(0, Math.trunc(value))
  if (typeof value === "bigint") return Math.max(0, Number(value))
  if (typeof value === "string" && /^\d+$/.test(value.trim())) return Number.parseInt(value.trim(), 10)
  return 0
}

function addDays(at: Date, offset: number): Date {
  const next = new Date(at.getTime())
  next.setHours(12, 0, 0, 0)
  next.setDate(next.getDate() + offset)
  return next
}

function startOfLocalDay(at: Date): Date {
  const start = new Date(at.getTime())
  start.setHours(0, 0, 0, 0)
  return start
}

function localDate(at: Date): string {
  const month = String(at.getMonth() + 1).padStart(2, "0")
  const day = String(at.getDate()).padStart(2, "0")
  return `${at.getFullYear()}-${month}-${day}`
}

function emptyTotals(): UsageTotals {
  return { calls: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, ms: 0 }
}

function usageId(): string {
  return `usage-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}
