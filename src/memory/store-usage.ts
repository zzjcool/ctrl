import type { MemoryDb, MemoryRowData } from "./store-sqlite.ts"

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

export interface UsageRangeQuery {
  since: string
  until: string
  byKind: boolean
  cached: boolean
}

export function listUsageRowsBetween(db: MemoryDb, query: UsageRangeQuery): MemoryRowData[] {
  const cached = query.cached ? "cached_tokens" : "0 AS cached_tokens"
  const kindColumn = query.byKind ? ", kind" : ""
  return db
    .prepare(
      `SELECT ts, prompt_tokens, completion_tokens, ${cached}, ms${kindColumn} FROM usage WHERE ts >= ? AND ts < ? ORDER BY ts ASC`,
    )
    .all(query.since, query.until)
}
