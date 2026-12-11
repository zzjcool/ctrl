import { deleteMeta, readMeta, writeMeta } from "./db.ts"
import {
  beginImmediateTransaction,
  commitTransaction,
  rollbackTransactionQuietly,
  type MemoryDb,
} from "./store-compaction.ts"
import { isRecord } from "./events.ts"
import { asInteger, asString, newPrefixedId } from "./values.ts"
import { errorMessage } from "../shared/strings.ts"

export const META_COMPACTION_CLAIM = "compaction_claim"

export const COMPACTION_CLAIM_STALE_MS = 60 * 60_000

export interface CompactionClaim {
  token: string
  pid: number
  startedAt: string
}

type ClaimCompactionOptions = {
  now?: Date
  pid?: number
  staleMs?: number
}

type ClaimCompactionResult =
  | { ok: true; claim: CompactionClaim }
  | { ok: false; kind: "held"; reason: string; held: CompactionClaim }
  | { ok: false; kind: "busy-db"; reason: string }
  | { ok: false; kind: "failed"; reason: string }

export function readCompactionClaim(db: MemoryDb): CompactionClaim | undefined {
  const raw = readMeta(db, META_COMPACTION_CLAIM)
  if (raw === undefined || raw.trim() === "") return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return undefined
  }
  if (!isRecord(parsed)) return undefined
  const token = asString(parsed.token)
  const startedAt = asString(parsed.startedAt)
  const pid = asInteger(parsed.pid)
  if (token === undefined || token === "" || startedAt === undefined || pid === undefined) return undefined
  return { token, pid, startedAt }
}

export function compactionClaimStale(
  claim: CompactionClaim,
  now: Date = new Date(),
  staleMs: number = COMPACTION_CLAIM_STALE_MS,
): boolean {
  const startedAt = Date.parse(claim.startedAt)
  if (!Number.isFinite(startedAt)) return true
  return now.getTime() - startedAt >= Math.max(0, staleMs)
}

export function describeCompactionClaim(claim: CompactionClaim, now: Date = new Date()): string {
  const startedAt = Date.parse(claim.startedAt)
  const age = Number.isFinite(startedAt) ? `${Math.max(0, Math.round((now.getTime() - startedAt) / 60_000))}m` : "an unknown time"
  return `pid ${claim.pid} started a compaction ${age} ago`
}

export function claimCompaction(db: MemoryDb, opts: ClaimCompactionOptions = {}): ClaimCompactionResult {
  const now = opts.now ?? new Date()
  const staleMs = opts.staleMs ?? COMPACTION_CLAIM_STALE_MS
  const begun = beginImmediate(db)
  if (begun !== undefined) return { ok: false, kind: "busy-db", reason: begun }
  try {
    const held = readCompactionClaim(db)
    if (held !== undefined && !compactionClaimStale(held, now, staleMs)) {
      rollbackQuietly(db)
      return { ok: false, kind: "held", held, reason: `another compaction is running: ${describeCompactionClaim(held, now)}` }
    }
    const claim: CompactionClaim = {
      token: newPrefixedId("claim", now),
      pid: opts.pid ?? process.pid,
      startedAt: now.toISOString(),
    }
    writeMeta(db, META_COMPACTION_CLAIM, JSON.stringify(claim))
    commitTransaction(db)
    return { ok: true, claim }
  } catch (error) {
    rollbackQuietly(db)
    return { ok: false, kind: "failed", reason: `could not claim a compaction run: ${errorMessage(error)}` }
  }
}

export function releaseCompactionClaim(db: MemoryDb, token: string): boolean {
  const begun = beginImmediate(db)
  if (begun !== undefined) return false
  try {
    const held = readCompactionClaim(db)
    if (held === undefined || held.token !== token) {
      rollbackQuietly(db)
      return false
    }
    deleteMeta(db, META_COMPACTION_CLAIM)
    commitTransaction(db)
    return true
  } catch {
    rollbackQuietly(db)
    return false
  }
}

function beginImmediate(db: MemoryDb): string | undefined {
  const busy = beginImmediateTransaction(db)
  return busy === undefined ? undefined : `the memory database is busy: ${busy}`
}

function rollbackQuietly(db: MemoryDb): void {
  rollbackTransactionQuietly(db)
}
