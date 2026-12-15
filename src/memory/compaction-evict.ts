import { auditMemoryOp, newCompactionOpId, snapshotMemories } from "./compaction-ops.ts"
import { COMPACTION_ACTOR } from "./compaction-tools.ts"
import { isActiveState } from "./domain.ts"
import {
  evictionBaseDays,
  selectEvictionCandidates,
  type EvictionCandidate,
  type EvictionRow,
} from "./eviction.ts"
import { unindexMemory } from "./memory-fts.ts"
import { getMemory, mapRow } from "./memories.ts"
import {
  beginSavepoint,
  listActiveMemoryRows,
  releaseSavepoint,
  rollbackSavepointTo,
  transitionMemoryRow,
  type MemoryDb,
} from "./store-compaction.ts"
import { countActiveMemoryRows } from "./store-sqlite.ts"

export const EVICTION_SAVEPOINT = "memory_eviction"

export const EVICTION_OP = "retire"

export interface EvictionPlan {
  scanned: number
  baseDays: number
  candidates: EvictionCandidate[]
}

export interface RetireIdleOptions {
  now: Date
  runId?: string
  baseDays?: number
  actor?: string
  dryRun?: boolean
}

export interface RetireIdleResult extends EvictionPlan {
  retired: string[]
  ops: string[]
  dryRun: boolean
}

function effectiveBaseDays(value: number): number {
  return Number.isFinite(value) && value > 0 ? value : 0
}

export function evictionPlan(
  db: MemoryDb,
  opts: { now: Date; baseDays?: number },
): EvictionPlan {
  const baseDays = effectiveBaseDays(opts.baseDays ?? evictionBaseDays())
  if (baseDays === 0) return { scanned: countActiveMemoryRows(db), baseDays, candidates: [] }
  const rows: EvictionRow[] = listActiveMemoryRows(db).map((row) => mapRow(row))
  return { scanned: rows.length, baseDays, candidates: selectEvictionCandidates(rows, opts.now, baseDays) }
}

export function evictionNote(candidate: EvictionCandidate): string {
  return (
    `idle ${candidate.idleDays.toFixed(1)}d > ${candidate.thresholdDays.toFixed(1)}d ` +
    `(base x (0.5 + importance ${candidate.importance.toFixed(2)}))`
  )
}

export function retireIdleMemories(db: MemoryDb, opts: RetireIdleOptions): RetireIdleResult {
  const plan = evictionPlan(db, { now: opts.now, ...(opts.baseDays === undefined ? {} : { baseDays: opts.baseDays }) })
  const result: RetireIdleResult = { ...plan, retired: [], ops: [], dryRun: opts.dryRun === true }
  if (result.dryRun || plan.candidates.length === 0) return result
  const actor = opts.actor ?? COMPACTION_ACTOR
  const stamp = opts.now.toISOString()
  beginSavepoint(db, EVICTION_SAVEPOINT)
  try {
    for (const candidate of plan.candidates) retireCandidate(db, candidate, opts, actor, stamp, result)
    releaseSavepoint(db, EVICTION_SAVEPOINT)
    return result
  } catch (error) {
    rollbackSavepointTo(db, EVICTION_SAVEPOINT)
    throw error
  }
}

function retireCandidate(
  db: MemoryDb,
  candidate: EvictionCandidate,
  opts: RetireIdleOptions,
  actor: string,
  stamp: string,
  result: RetireIdleResult,
): void {
  const row = getMemory(db, candidate.id)
  if (row === undefined || !isActiveState(row.state)) return
  const before = snapshotMemories(db, [row.id])
  const reason = {
    op: EVICTION_OP,
    evidence: [] as string[],
    note: evictionNote(candidate),
    ...(opts.runId === undefined ? {} : { runId: opts.runId }),
  }
  const changed = transitionMemoryRow(db, {
    id: row.id,
    fromState: row.state,
    fromStamp: row.updatedAt,
    state: "retired",
    intoId: row.intoId ?? null,
    reason: JSON.stringify(reason),
    stamp,
  })
  if (Number(changed) !== 1) return
  unindexMemory(db, row.id)
  const opId = newCompactionOpId(opts.now)
  const audited = auditMemoryOp(db, {
    id: opId,
    ...(opts.runId === undefined ? {} : { runId: opts.runId }),
    at: stamp,
    op: EVICTION_OP,
    actor,
    targets: [row.id],
    before,
    after: snapshotMemories(db, [row.id]),
    accepted: true,
  })
  if (!audited) throw new Error(`memory_ops could not record the retire of ${row.id}`)
  result.retired.push(row.id)
  result.ops.push(opId)
}
