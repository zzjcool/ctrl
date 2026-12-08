import type { DatabaseSync } from "node:sqlite"
import { readMeta, writeMeta, deleteMeta } from "./db.ts"

export const META_COMPACTION_FAILURES = "compaction_failures"
export const META_COMPACTION_RETRY_AFTER = "compaction_retry_after"
export const META_COMPACTION_NEEDS_ATTENTION = "compaction_needs_attention"

export const COMPACTION_BACKOFF_MS = [300_000, 1_800_000, 7_200_000] as const

export const COMPACTION_FAILURE_LIMIT = 5

export interface CompactionFailureRecord {
  failures: number
  retryAfter: string
  needsAttention: boolean
}

export function compactionBackoffMs(failures: number): number {
  if (!Number.isFinite(failures) || failures <= 0) return 0
  const index = Math.min(Math.trunc(failures), COMPACTION_BACKOFF_MS.length) - 1
  return COMPACTION_BACKOFF_MS[index] ?? COMPACTION_BACKOFF_MS[COMPACTION_BACKOFF_MS.length - 1] ?? 0
}

export function recordCompactionFailure(db: DatabaseSync, now: Date = new Date()): CompactionFailureRecord {
  const failures = compactionFailureCount(db) + 1
  const retryAfter = new Date(now.getTime() + compactionBackoffMs(failures)).toISOString()
  const needsAttention = failures >= COMPACTION_FAILURE_LIMIT
  writeMeta(db, META_COMPACTION_FAILURES, String(failures))
  writeMeta(db, META_COMPACTION_RETRY_AFTER, retryAfter)
  if (needsAttention) writeMeta(db, META_COMPACTION_NEEDS_ATTENTION, "1")
  return { failures, retryAfter, needsAttention }
}

export function clearCompactionFailure(db: DatabaseSync): void {
  deleteMeta(db, META_COMPACTION_FAILURES)
  deleteMeta(db, META_COMPACTION_RETRY_AFTER)
  deleteMeta(db, META_COMPACTION_NEEDS_ATTENTION)
}

export function compactionFailureCount(db: DatabaseSync): number {
  const raw = readMeta(db, META_COMPACTION_FAILURES)
  const parsed = raw === undefined ? Number.NaN : Number.parseInt(raw, 10)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0
}

export function compactionRetryAfter(db: DatabaseSync): Date | undefined {
  const raw = readMeta(db, META_COMPACTION_RETRY_AFTER)
  if (raw === undefined) return undefined
  const at = new Date(raw)
  return Number.isNaN(at.getTime()) ? undefined : at
}

export function compactionNeedsAttention(db: DatabaseSync): boolean {
  return readMeta(db, META_COMPACTION_NEEDS_ATTENTION) === "1"
}
