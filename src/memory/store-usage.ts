import { openDatabaseSync, type MemoryDb, type MemoryRowData } from "./store-sqlite.ts"

export type { MemoryDb, MemoryRowData } from "./store-sqlite.ts"

export interface UsageInsert {
  id: string
  stamp: string
  kind: string
  model: string | null
  promptTokens: number
  completionTokens: number
  ms: number
  ok: number
  cachedTokens: number
  jobId: string | null
  ttftMs?: number | null
}

const USAGE_COLUMN_CACHE = new WeakMap<MemoryDb, Set<string>>()

export function usageColumns(db: MemoryDb): Set<string> {
  const cached = USAGE_COLUMN_CACHE.get(db)
  if (cached !== undefined) return cached
  const found = new Set<string>()
  try {
    for (const row of db.prepare("PRAGMA table_info(usage)").all()) found.add(String(row.name ?? ""))
  } catch {
    found.clear()
  }
  USAGE_COLUMN_CACHE.set(db, found)
  return found
}

export function usageHasColumn(db: MemoryDb, column: string): boolean {
  const cached = USAGE_COLUMN_CACHE.get(db)
  if (cached !== undefined) return cached.has(column)
  return usageColumns(db).has(column)
}

export function insertUsageRow(db: MemoryDb, row: UsageInsert): void {
  const columns = ["id", "ts", "kind", "model", "prompt_tokens", "completion_tokens", "ms", "ok"]
  const values: Array<string | number | null> = [
    row.id,
    row.stamp,
    row.kind,
    row.model,
    row.promptTokens,
    row.completionTokens,
    row.ms,
    row.ok,
  ]
  if (usageHasColumn(db, "cached_tokens")) {
    columns.push("cached_tokens")
    values.push(row.cachedTokens)
  }
  if (usageHasColumn(db, "job_id")) {
    columns.push("job_id")
    values.push(row.jobId)
  }
  if (usageHasColumn(db, "ttft_ms")) {
    columns.push("ttft_ms")
    values.push(row.ttftMs ?? null)
  }
  const placeholders = columns.map(() => "?").join(", ")
  db.prepare(`INSERT INTO usage(${columns.join(", ")}) VALUES (${placeholders})`).run(...values)
}

export function readUsageJobSeenRow(db: MemoryDb, jobId: string, kind: string): MemoryRowData | undefined {
  return db.prepare("SELECT 1 AS seen FROM usage WHERE job_id = ? AND kind = ? LIMIT 1").get(jobId, kind)
}

export interface UsageSumQuery {
  kinds: readonly string[]
  since: string
  billable: boolean
}

export function sumUsageTokens(db: MemoryDb, query: UsageSumQuery): number | undefined {
  const expression = query.billable
    ? "max(0, prompt_tokens - cached_tokens) + completion_tokens"
    : "prompt_tokens + completion_tokens"
  const placeholders = query.kinds.map(() => "?").join(", ")
  const value = db
    .prepare(`SELECT sum(${expression}) AS n FROM usage WHERE ts >= ? AND kind IN (${placeholders})`)
    .get(query.since, ...query.kinds)?.n
  return typeof value === "number" ? value : 0
}

export interface UsageBucketQuery {
  since: string
  until: string
  cached: boolean
  ttft: boolean
  byKind: boolean
}

export interface UsageBucketRow {
  hour: string
  kind: string
  calls: number
  promptTokens: number
  completionTokens: number
  cachedTokens: number
  ms: number
  ttftSum: number
  ttftCalls: number
}

export function listUsageBucketRows(db: MemoryDb, query: UsageBucketQuery): UsageBucketRow[] {
  const cached = query.cached ? "cached_tokens" : "0"
  const ttftSum = query.ttft ? "sum(CASE WHEN ttft_ms IS NOT NULL THEN ttft_ms ELSE 0 END)" : "0"
  const ttftCalls = query.ttft ? "sum(CASE WHEN ttft_ms IS NOT NULL THEN 1 ELSE 0 END)" : "0"
  const kind = query.byKind ? "kind" : "'' AS kind"
  const rows = db
    .prepare(
      `SELECT substr(ts, 1, 13) AS hour, ${kind}, count(*) AS calls, ` +
        `COALESCE(sum(prompt_tokens), 0) AS prompt_tokens, COALESCE(sum(completion_tokens), 0) AS completion_tokens, ` +
        `COALESCE(sum(${cached}), 0) AS cached_tokens, COALESCE(sum(ms), 0) AS ms, ` +
        `${ttftSum} AS ttft_sum, ${ttftCalls} AS ttft_calls ` +
        `FROM usage WHERE ts >= ? AND ts < ? GROUP BY substr(ts, 1, 13)${query.byKind ? ", kind" : ""} ` +
        `ORDER BY hour ASC${query.byKind ? ", kind ASC" : ""}`,
    )
    .all(query.since, query.until) as Array<Record<string, unknown>>
  return rows.map((row) => ({
    hour: typeof row.hour === "string" ? row.hour : "",
    kind: typeof row.kind === "string" ? row.kind : "",
    calls: countOf(row.calls),
    promptTokens: countOf(row.prompt_tokens),
    completionTokens: countOf(row.completion_tokens),
    cachedTokens: countOf(row.cached_tokens),
    ms: countOf(row.ms),
    ttftSum: countOf(row.ttft_sum),
    ttftCalls: countOf(row.ttft_calls),
  }))
}

function countOf(value: unknown): number {
  const amount = typeof value === "number" ? value : typeof value === "string" ? Number(value) : Number.NaN
  return Number.isFinite(amount) ? Math.max(0, Math.trunc(amount)) : 0
}

export interface UsageRangeQuery {
  since: string
  until: string
  byKind: boolean
  cached: boolean
  ttft?: boolean
}

export function listUsageRowsBetween(db: MemoryDb, query: UsageRangeQuery): MemoryRowData[] {
  const cached = query.cached ? "cached_tokens" : "0 AS cached_tokens"
  const ttft = query.ttft ? "ttft_ms" : "NULL AS ttft_ms"
  const kindColumn = query.byKind ? ", kind" : ""
  return db
    .prepare(
      `SELECT ts, prompt_tokens, completion_tokens, ${cached}, ms, ${ttft}${kindColumn} FROM usage WHERE ts >= ? AND ts < ? ORDER BY ts ASC`,
    )
    .all(query.since, query.until)
}


export const LLM_HTTP_EVENT_LIMIT = 2000

export const LLM_HTTP_STATS_MAX_AGE_DAYS = 400

export const LLM_HTTP_DDL = `
CREATE TABLE IF NOT EXISTS llm_http_events (
  id TEXT PRIMARY KEY,
  ts TEXT NOT NULL,
  kind TEXT,
  provider TEXT,
  model TEXT,
  status INTEGER NOT NULL,
  is_429 INTEGER NOT NULL DEFAULT 0,
  attempt INTEGER NOT NULL DEFAULT 1,
  retries INTEGER NOT NULL DEFAULT 0,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  error_code TEXT
);

CREATE INDEX IF NOT EXISTS llm_http_events_ts ON llm_http_events(ts);

CREATE TABLE IF NOT EXISTS llm_http_stats (
  hour TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT '',
  status INTEGER NOT NULL,
  is_429 INTEGER NOT NULL DEFAULT 0,
  error_code TEXT NOT NULL DEFAULT '',
  calls INTEGER NOT NULL DEFAULT 0,
  retries INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (hour, kind, status, is_429, error_code)
);

CREATE INDEX IF NOT EXISTS llm_http_stats_hour ON llm_http_stats(hour);
`

const LLM_HTTP_ENSURED = new WeakSet<MemoryDb>()

export function ensureLlmHttpTables(db: MemoryDb): void {
  if (LLM_HTTP_ENSURED.has(db)) return
  db.exec(LLM_HTTP_DDL)
  LLM_HTTP_ENSURED.add(db)
}

export interface LlmHttpEventRow {
  id: string
  ts: string
  hour: string
  kind: string
  provider: string
  model: string
  status: number
  is429: number
  attempt: number
  retries: number
  durationMs: number
  errorCode: string
}

export function insertLlmHttpEventRow(db: MemoryDb, row: LlmHttpEventRow): void {
  ensureLlmHttpTables(db)
  const errorCode = row.errorCode === "" ? null : row.errorCode
  db.prepare(
    "INSERT INTO llm_http_events(id, ts, kind, provider, model, status, is_429, attempt, retries, duration_ms, error_code) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(
    row.id,
    row.ts,
    row.kind || null,
    row.provider || null,
    row.model || null,
    row.status,
    row.is429,
    row.attempt,
    row.retries,
    row.durationMs,
    errorCode,
  )
  db.prepare(
    "DELETE FROM llm_http_events WHERE rowid <= (SELECT COALESCE(MAX(rowid), 0) FROM llm_http_events) - ?",
  ).run(LLM_HTTP_EVENT_LIMIT)
  db.prepare(
    `INSERT INTO llm_http_stats(hour, kind, status, is_429, error_code, calls, retries)
     VALUES (?, ?, ?, ?, ?, 1, ?)
     ON CONFLICT(hour, kind, status, is_429, error_code) DO UPDATE SET
       calls = calls + 1,
       retries = retries + excluded.retries`,
  ).run(row.hour, row.kind, row.status, row.is429, errorCode ?? "", row.attempt > 1 ? 1 : 0)
  const cutoff = new Date(Date.now() - LLM_HTTP_STATS_MAX_AGE_DAYS * 86_400_000).toISOString().slice(0, 13)
  db.prepare("DELETE FROM llm_http_stats WHERE hour < ?").run(cutoff)
}

export interface LlmHttpAggregateRow {
  status: number
  is429: number
  errorCode: string
  kind: string
  calls: number
  retries: number
}

export function listLlmHttpErrorAggregateRows(db: MemoryDb): LlmHttpAggregateRow[] {
  try {
    const rows = db
      .prepare(
        "SELECT status, is_429, error_code, kind, sum(calls) AS calls, sum(retries) AS retries FROM llm_http_stats GROUP BY status, is_429, error_code, kind ORDER BY status ASC, error_code ASC, kind ASC",
      )
      .all() as Array<Record<string, unknown>>
    return rows.map((row) => ({
      status: Math.trunc(numberOf(row.status, 0)),
      is429: Math.trunc(numberOf(row.is_429, 0)),
      errorCode: typeof row.error_code === "string" ? row.error_code : "",
      kind: typeof row.kind === "string" ? row.kind : "",
      calls: Math.max(0, Math.trunc(numberOf(row.calls, 0))),
      retries: Math.max(0, Math.trunc(numberOf(row.retries, 0))),
    }))
  } catch {
    return []
  }
}

export function readLlmHttpSummaryRow(
  db: MemoryDb,
  fromHour: string,
  toHour: string,
): { calls: number; errors: number; errors429: number; retries: number } | undefined {
  try {
    const row = db
      .prepare(
        `SELECT
           COALESCE(sum(calls), 0) AS calls,
           COALESCE(sum(CASE WHEN status >= 400 OR status = 0 THEN calls ELSE 0 END), 0) AS errors,
           COALESCE(sum(CASE WHEN is_429 = 1 THEN calls ELSE 0 END), 0) AS errors_429,
           COALESCE(sum(retries), 0) AS retries
         FROM llm_http_stats WHERE hour >= ? AND hour < ?`,
      )
      .get(fromHour, toHour) as Record<string, unknown> | undefined
    return {
      calls: Math.max(0, Math.trunc(numberOf(row?.calls, 0))),
      errors: Math.max(0, Math.trunc(numberOf(row?.errors, 0))),
      errors429: Math.max(0, Math.trunc(numberOf(row?.errors_429, 0))),
      retries: Math.max(0, Math.trunc(numberOf(row?.retries, 0))),
    }
  } catch {
    return undefined
  }
}

export function openLlmHttpLogDb(file: string): MemoryDb {
  const db = openDatabaseSync(file)
  db.exec("PRAGMA busy_timeout = 4000")
  ensureLlmHttpTables(db)
  return db
}

function numberOf(value: unknown, fallback: number): number {
  const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : Number.NaN
  return Number.isFinite(n) ? n : fallback
}
