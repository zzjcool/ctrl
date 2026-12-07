import type { DatabaseSync } from "node:sqlite"
import { compactionFailureCount, compactionNeedsAttention, compactionRetryAfter } from "./compaction-backoff.ts"
import { compactionClaimStale, readCompactionClaim } from "./compaction-claim.ts"
import { isRecord } from "./events.ts"
import { asInteger, asString } from "./values.ts"

export interface CompactionRunView {
  runId: string
  startedAt: string
  endedAt: string | null
  stopped: string
  error: string | null
  rounds: number
  opsAccepted: number
  opsRejected: number
  digested: number
  pendingAtStart: number
  tokensIn: number
  tokensOut: number
}

export interface CompactionStatusView {
  raw: number
  running: boolean
  claim: { pid: number; startedAt: string } | null
  failures: number
  needsAttention: boolean
  retryAfter: string | null
  last: CompactionRunView | null
}

export function rawMemoryCount(db: DatabaseSync): number {
  const row = db.prepare("SELECT count(*) AS n FROM memories WHERE state = 'raw'").get()
  return isRecord(row) ? Math.max(0, asInteger(row.n) ?? 0) : 0
}

export function compactionBacklogSince(db: DatabaseSync): Date | undefined {
  const row = db.prepare("SELECT min(created_at) AS at FROM memories WHERE state = 'raw'").get()
  const raw = isRecord(row) ? asString(row.at) : undefined
  return dateOf(raw)
}

export function latestCompactionRun(db: DatabaseSync): CompactionRunView | undefined {
  const row = db.prepare("SELECT * FROM compaction_runs ORDER BY started_at DESC, rowid DESC LIMIT 1").get()
  if (!isRecord(row)) return undefined
  const runId = asString(row.id)
  if (runId === undefined || runId === "") return undefined
  return {
    runId,
    startedAt: asString(row.started_at) ?? "",
    endedAt: asString(row.ended_at) ?? null,
    stopped: asString(row.stopped) ?? "",
    error: asString(row.error) ?? null,
    rounds: asInteger(row.rounds) ?? 0,
    opsAccepted: asInteger(row.ops_accepted) ?? 0,
    opsRejected: asInteger(row.ops_rejected) ?? 0,
    digested: asInteger(row.digested) ?? 0,
    pendingAtStart: asInteger(row.pending_at_start) ?? 0,
    tokensIn: asInteger(row.tokens_in) ?? 0,
    tokensOut: asInteger(row.tokens_out) ?? 0,
  }
}

export function compactionDispatchAt(db: DatabaseSync): Date | undefined {
  const lastAttempt = dateOf(latestCompactionRun(db)?.startedAt)
  const backlog = compactionBacklogSince(db)
  if (lastAttempt === undefined) return backlog
  if (backlog === undefined) return lastAttempt
  return backlog.getTime() > lastAttempt.getTime() ? backlog : lastAttempt
}

export function readCompactionStatus(db: DatabaseSync, now: Date = new Date()): CompactionStatusView {
  const claim = readCompactionClaim(db)
  const live = claim !== undefined && !compactionClaimStale(claim, now)
  const retryAfter = compactionRetryAfter(db)
  return {
    raw: rawMemoryCount(db),
    running: live,
    claim: live && claim !== undefined ? { pid: claim.pid, startedAt: claim.startedAt } : null,
    failures: compactionFailureCount(db),
    needsAttention: compactionNeedsAttention(db),
    retryAfter: retryAfter === undefined ? null : retryAfter.toISOString(),
    last: latestCompactionRun(db) ?? null,
  }
}

export function emptyCompactionStatus(): CompactionStatusView {
  return {
    raw: 0,
    running: false,
    claim: null,
    failures: 0,
    needsAttention: false,
    retryAfter: null,
    last: null,
  }
}

function dateOf(raw: string | undefined): Date | undefined {
  if (raw === undefined || raw === "") return undefined
  const millis = Date.parse(raw)
  return Number.isFinite(millis) ? new Date(millis) : undefined
}
