import { existsSync } from "node:fs"
import type { MemoryDb } from "./store-sqlite.ts"
import {
  LLM_HTTP_EVENT_LIMIT,
  LLM_HTTP_STATS_MAX_AGE_DAYS,
  ensureLlmHttpTables,
  insertLlmHttpEventRow,
  listLlmHttpErrorAggregateRows,
  openLlmHttpLogDb,
  readLlmHttpSummaryRow,
} from "./store-usage.ts"

export { LLM_HTTP_EVENT_LIMIT, LLM_HTTP_STATS_MAX_AGE_DAYS, ensureLlmHttpTables }

export interface LlmHttpEventRecord {
  ts?: string
  kind?: string
  provider?: string
  model?: string
  status: number
  attempt?: number
  retries?: number
  durationMs?: number
  errorCode?: string
}

export interface LlmHttpStatAggregate {
  status: number
  is429: number
  errorCode: string
  kind: string
  calls: number
  retries: number
}

export interface LlmHttpSummary {
  calls: number
  errors: number
  errors429: number
  retries: number
}

export function recordLlmHttpEvent(db: MemoryDb, event: LlmHttpEventRecord): void {
  const ts = stampOf(event.ts)
  const status = Math.max(0, Math.trunc(finite(event.status, 0)))
  const attempt = Math.max(1, Math.trunc(finite(event.attempt, 1)))
  insertLlmHttpEventRow(db, {
    id: `llm-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
    ts,
    hour: ts.slice(0, 13),
    kind: textOf(event.kind, 40),
    provider: textOf(event.provider, 80),
    model: textOf(event.model, 160),
    status,
    is429: status === 429 ? 1 : 0,
    attempt,
    retries: Math.max(0, Math.trunc(finite(event.retries, attempt - 1))),
    durationMs: Math.max(0, Math.trunc(finite(event.durationMs, 0))),
    errorCode: status >= 400 || status === 0 ? textOf(event.errorCode, 64) : "",
  })
}

export function readLlmHttpErrorAggregates(db: MemoryDb): LlmHttpStatAggregate[] {
  return listLlmHttpErrorAggregateRows(db).map((row) => ({
    status: row.status,
    is429: row.is429,
    errorCode: row.errorCode,
    kind: row.kind,
    calls: row.calls,
    retries: row.retries,
  }))
}

export function readLlmHttpSummary(db: MemoryDb, fromHour: string, toHour: string): LlmHttpSummary {
  const row = readLlmHttpSummaryRow(db, fromHour, toHour)
  if (row === undefined) return { calls: 0, errors: 0, errors429: 0, retries: 0 }
  return row
}

const logDbCache = new Map<string, MemoryDb | null>()

export function logLlmHttpEvent(dbPath: string | undefined, event: LlmHttpEventRecord): void {
  const file = typeof dbPath === "string" ? dbPath.trim() : ""
  if (file === "") return
  try {
    let db = logDbCache.get(file)
    if (db === undefined) {
      db = existsSync(file) ? openLlmHttpLogDb(file) : null
      logDbCache.set(file, db)
    }
    if (db === null) return
    recordLlmHttpEvent(db, event)
  } catch {

  }
}

export function closeLlmHttpLogCache(): void {
  for (const db of logDbCache.values()) {
    if (db === null) continue
    try {
      db.close()
    } catch {

    }
  }
  logDbCache.clear()
}

function stampOf(value: string | undefined): string {
  const parsed = typeof value === "string" && value !== "" ? new Date(value) : new Date()
  return Number.isFinite(parsed.getTime()) ? parsed.toISOString() : new Date().toISOString()
}

function textOf(value: unknown, maxLength: number): string {
  if (typeof value !== "string") return ""
  return value.trim().slice(0, maxLength)
}

function finite(value: unknown, fallback: number): number {
  const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : Number.NaN
  return Number.isFinite(n) ? n : fallback
}
