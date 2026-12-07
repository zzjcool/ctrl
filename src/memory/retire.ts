import type { DatabaseSync } from "node:sqlite"
import { readMeta, writeMeta } from "./db.ts"
import { deleteEmbedding } from "./embeddings.ts"
import { errorMessage } from "./events.ts"
import { MEMORY_KINDS, mapRow, unindexMemory, type MemoryRow } from "./memories.ts"

export const RETIRE_PREFIX = "retired:quota"

export const RETIRE_PROTECTED_IMPORTANCE = 0.95

export const RETIRE_MAX_PER_RUN = 500

export const RETIRE_DREAMS_BETWEEN = 10

export const RETIRE_MAX_INTERVAL_MS = 24 * 60 * 60_000

export const RETIRE_LAST_AT = "retire_last_at"

export const RETIRE_LAST_RESULT = "retire_last_result"

export interface RetireKindQuota {
  limit: number
  minImportance?: number
}

export const RETIRE_KIND_QUOTAS: Readonly<Record<string, RetireKindQuota>> = {
  fact: { limit: 400, minImportance: 0.85 },
  event: { limit: 60 },
}

export interface RetireOptions {
  dryRun?: boolean
  now?: Date
  limit?: number
  quotas?: Readonly<Record<string, RetireKindQuota>>
  reason?: string
  warn?: (message: string) => void
}

export interface RetireKindResult {
  kind: string
  before: number
  quota: number | null
  retired: number
  kept: number
}

export interface RetireResult {
  ran: boolean
  reason: string
  dryRun: boolean
  perKind: RetireKindResult[]
  total: number
}

export type RetireGateReason = "dreams" | "interval" | "none" | "first"

export interface RetireGate {
  reason: RetireGateReason
  dreams: number
  lastAt?: string
}

const PROTECTED_SQL =
  "SELECT DISTINCT m.id FROM memories m WHERE m.superseded_by IS NULL AND (" +
  "COALESCE(m.pinned, 0) = 1 OR m.importance >= ? OR COALESCE(m.tags, '') LIKE ? " +
  "OR m.id IN (SELECT DISTINCT superseded_by FROM memories WHERE superseded_by IS NOT NULL " +
  "AND superseded_by IN (SELECT id FROM memories WHERE superseded_by IS NULL)) " +
  "OR m.id IN (SELECT id FROM (SELECT from_id AS id FROM memory_edges UNION ALL " +
  "SELECT to_id FROM memory_edges) GROUP BY id HAVING count(*) >= 3))"

export function protectedMemoryIds(db: DatabaseSync): Set<string> {
  const found = new Set<string>()
  const rows = db.prepare(PROTECTED_SQL).all(RETIRE_PROTECTED_IMPORTANCE, '%"merged"%') as unknown[]
  for (const row of rows) {
    const id = mapRow(row).id
    if (id !== "") found.add(id)
  }
  return found
}

function liveByKind(db: DatabaseSync): Map<string, MemoryRow[]> {
  const grouped = new Map<string, MemoryRow[]>()
  const rows = db.prepare("SELECT * FROM memories WHERE superseded_by IS NULL").all() as unknown[]
  for (const raw of rows) {
    const row = mapRow(raw)
    const bucket = grouped.get(row.kind)
    if (bucket === undefined) grouped.set(row.kind, [row])
    else bucket.push(row)
  }
  return grouped
}

function newestFirst(rows: MemoryRow[]): MemoryRow[] {
  return [...rows].sort(
    (left, right) => right.createdAt.localeCompare(left.createdAt) || right.id.localeCompare(left.id),
  )
}

export function overQuotaRows(
  rows: MemoryRow[],
  quota: RetireKindQuota | undefined,
  protectedIds: ReadonlySet<string>,
): MemoryRow[] {
  if (quota === undefined) return []
  let remaining = Math.max(0, Math.floor(quota.limit))
  const floor = quota.minImportance
  const retire: MemoryRow[] = []
  for (const row of newestFirst(rows)) {
    if (protectedIds.has(row.id)) continue
    if (floor !== undefined && row.importance >= floor) continue
    if (remaining > 0) {
      remaining -= 1
      continue
    }
    retire.push(row)
  }
  return retire
}

function retireRows(db: DatabaseSync, rows: MemoryRow[], now: Date): void {
  const stamp = now.toISOString()
  const update = db.prepare(
    "UPDATE memories SET superseded_by = ?, updated_at = ? WHERE id = ? AND superseded_by IS NULL",
  )
  db.exec("SAVEPOINT retire_quota")
  try {
    for (const row of rows) {
      const result = update.run(RETIRE_PREFIX, stamp, row.id)
      if (Number(result.changes ?? 0) === 0) continue
      unindexMemory(db, row.id)
      deleteEmbedding(db, row.id)
    }
    db.exec("RELEASE retire_quota")
  } catch (error) {
    try {
      db.exec("ROLLBACK TO retire_quota")
      db.exec("RELEASE retire_quota")
    } catch {

    }
    throw error
  }
}

function kindOrder(grouped: Map<string, MemoryRow[]>): string[] {
  const known = MEMORY_KINDS.filter((kind) => grouped.has(kind))
  const extra = [...grouped.keys()].filter((kind) => !MEMORY_KINDS.includes(kind as (typeof MEMORY_KINDS)[number]))
  return [...known, ...extra.sort()]
}

function emptyResult(ran: boolean, reason: string, dryRun: boolean): RetireResult {
  return { ran, reason, dryRun, perKind: [], total: 0 }
}

export function allocateBudget(counts: number[], budget: number): number[] {
  const total = counts.reduce((sum, count) => sum + count, 0)
  if (total <= 0) return counts.map(() => 0)
  const capped = Math.min(Math.max(0, Math.floor(budget)), total)
  const shares = counts.map((count) => Math.floor((capped * count) / total))
  let assigned = shares.reduce((sum, share) => sum + share, 0)
  const order = counts
    .map((count, index) => ({ index, rest: (capped * count) % total }))
    .sort((left, right) => right.rest - left.rest || left.index - right.index)
  for (const entry of order) {
    if (assigned >= capped) break
    shares[entry.index] = (shares[entry.index] ?? 0) + 1
    assigned += 1
  }
  return shares
}

export function retireOverQuota(db: DatabaseSync, opts: RetireOptions = {}): RetireResult {
  const now = opts.now ?? new Date()
  const dryRun = opts.dryRun === true
  const quotas = opts.quotas ?? RETIRE_KIND_QUOTAS
  const budget = Math.max(0, Math.floor(opts.limit ?? RETIRE_MAX_PER_RUN))
  const grouped = liveByKind(db)
  const protectedIds = protectedMemoryIds(db)
  const kinds = kindOrder(grouped)
  const over = kinds.map((kind) => overQuotaRows(grouped.get(kind) ?? [], quotas[kind], protectedIds))
  const shares = allocateBudget(
    over.map((rows) => rows.length),
    budget,
  )
  const perKind = kinds.map((kind, index) => {
    const rows = grouped.get(kind) ?? []
    const retire = (over[index] ?? []).slice(0, shares[index] ?? 0)
    if (!dryRun && retire.length > 0) retireRows(db, retire, now)
    const quota = quotas[kind]
    return {
      kind,
      before: rows.length,
      quota: quota === undefined ? null : Math.max(0, Math.floor(quota.limit)),
      retired: retire.length,
      kept: rows.length - retire.length,
    }
  })
  const total = perKind.reduce((sum, entry) => sum + entry.retired, 0)
  return { ran: true, reason: opts.reason ?? "forced", dryRun, perKind, total }
}

export function dreamsSince(db: DatabaseSync, since: string): number {
  try {
    const row = db.prepare("SELECT count(*) AS n FROM dream_runs WHERE error IS NULL AND started_at > ?").get(since)
    const count = Number(row?.n ?? 0)
    return Number.isFinite(count) ? count : 0
  } catch {
    return 0
  }
}

export function retireGate(db: DatabaseSync, now: Date = new Date()): RetireGate {
  let lastAt: string | undefined
  try {
    lastAt = readMeta(db, RETIRE_LAST_AT)
  } catch {
    return { reason: "none", dreams: 0 }
  }
  if (lastAt === undefined || lastAt.trim() === "") return { reason: "first", dreams: 0 }
  const dreams = dreamsSince(db, lastAt)
  const at = Date.parse(lastAt)
  if (!Number.isFinite(at)) return { reason: "first", dreams, lastAt }
  if (now.getTime() - at >= RETIRE_MAX_INTERVAL_MS) return { reason: "interval", dreams, lastAt }
  return { reason: dreams >= RETIRE_DREAMS_BETWEEN ? "dreams" : "none", dreams, lastAt }
}

function recordRetire(db: DatabaseSync, result: RetireResult, now: Date, warn?: (message: string) => void): void {
  const summary = {
    at: now.toISOString(),
    reason: result.reason,
    total: result.total,
    perKind: result.perKind.filter((entry) => entry.quota !== null).map((entry) => ({
      kind: entry.kind,
      retired: entry.retired,
      kept: entry.kept,
    })),
  }
  try {
    writeMeta(db, RETIRE_LAST_AT, now.toISOString())
    writeMeta(db, RETIRE_LAST_RESULT, JSON.stringify(summary))
  } catch (error) {
    warn?.(`memory retire: watermark not recorded: ${errorMessage(error)}`)
  }
}

export function maybeRetire(db: DatabaseSync, opts: RetireOptions = {}): RetireResult {
  const now = opts.now ?? new Date()
  const dryRun = opts.dryRun === true
  try {
    const gate = retireGate(db, now)
    if (gate.reason === "none") return emptyResult(false, "not-due", dryRun)
    const result = retireOverQuota(db, { ...opts, now, reason: gate.reason })
    if (!dryRun) recordRetire(db, result, now, opts.warn)
    return result
  } catch (error) {
    opts.warn?.(`memory retire skipped: ${errorMessage(error)}`)
    return emptyResult(false, "failed", dryRun)
  }
}
