import type { MemoryOpRejectCode } from "./compaction-reject.ts"
import { readMeta, writeMeta } from "./db.ts"
import { errorMessage, isRecord } from "./events.ts"
import { getMemory, type MemoryRow } from "./memories.ts"
import type { AgentsMdOpSnapshot } from "./agents-md-promote.ts"
import type { ProfileOpSnapshot } from "./profile-promote.ts"
import { newPrefixedId } from "./values.ts"
import {
  countMemoryOpRows,
  deleteMemoryOpRowsBeyond,
  insertMemoryOpRecord,
  readOldestMemoryOpIdRow,
  rollbackSavepointTo,
  type MemoryDb,
} from "./store-compaction.ts"

export const COMPACTION_OP_SAVEPOINT = "compaction_op"

export const MEMORY_OPS_LIMIT = 500

export const META_MEMORY_OPS_TRIMMED = "memory_ops_trimmed"

export interface MemorySnapshot {
  snapshot: "memory"
  id: string
  kind: string
  state: string
  into_id: string | null
  text: string
  tags: string[]
  importance: number
  pinned: boolean
  access_count: number
  last_recalled_at: string | null
  source_from: number | null
  source_to: number | null
}

export type MemoryOpEntry = MemorySnapshot | ProfileOpSnapshot | AgentsMdOpSnapshot

export interface OpContext {
  actor: string
  runId?: string
  proposalId?: string
  now: Date
}

export interface OpSuccess {
  ok: true
  targets: string[]
  createdId?: string
}

export interface OpFailure {
  ok: false
  targets: string[]
  reason: string
  code: MemoryOpRejectCode
}

export type OpOutcome = OpSuccess | OpFailure

export interface MemoryOpRecord {
  id: string
  runId?: string
  at: string
  op: string
  actor: string
  targets: string[]
  createdId?: string
  proposalId?: string
  before: MemoryOpEntry[]
  after: MemoryOpEntry[]
  accepted: boolean
  rejectReason?: string
  rejectCode?: MemoryOpRejectCode
}

export function newCompactionOpId(now: Date): string {
  return newPrefixedId("mop", now)
}

function toSnapshot(row: MemoryRow): MemorySnapshot {
  return {
    snapshot: "memory",
    id: row.id,
    kind: row.kind,
    state: row.state,
    into_id: row.intoId ?? null,
    text: row.text,
    tags: [...row.tags],
    importance: row.importance,
    pinned: row.pinned,
    access_count: row.accessCount,
    last_recalled_at: row.lastRecalledAt ?? null,
    source_from: row.sourceFrom ?? null,
    source_to: row.sourceTo ?? null,
  }
}

export function snapshotMemories(db: MemoryDb, ids: readonly string[]): MemorySnapshot[] {
  const out: MemorySnapshot[] = []
  for (const id of ids) {
    const row = getMemory(db, id)
    if (row !== undefined) out.push(toSnapshot(row))
  }
  return out
}

export function auditMemoryOp(db: MemoryDb, record: MemoryOpRecord): boolean {
  try {
    insertMemoryOpRecord(db, {
      id: record.id,
      runId: record.runId ?? null,
      at: record.at,
      op: record.op,
      actor: record.actor,
      targets: JSON.stringify(record.targets),
      createdId: record.createdId ?? null,
      before: JSON.stringify(record.before),
      after: JSON.stringify(record.after),
      accepted: record.accepted ? 1 : 0,
      rejectReason: record.rejectReason ?? null,
      rejectCode: record.rejectCode ?? null,
      proposalId: record.proposalId ?? null,
    })
    trimMemoryOps(db)
    return true
  } catch (error) {
    process.stderr.write(`ctrl: memory_ops write failed (${record.op}): ${errorMessage(error)}\n`)
    return false
  }
}

export function memoryOpsTrimmed(db: MemoryDb): number {
  try {
    const raw = readMeta(db, META_MEMORY_OPS_TRIMMED)
    const count = raw === undefined ? 0 : Number(raw)
    return Number.isFinite(count) && count > 0 ? Math.floor(count) : 0
  } catch {
    return 0
  }
}

export const MIN_OP_STAMP_MS = 1_600_000_000_000

export const MAX_OP_STAMP_MS = 4_100_000_000_000

export function opIdStamp(id: string): number | undefined {
  const parts = id.split("-")
  const stamp = parts.at(-2)
  if (parts.length < 3 || stamp === undefined || !/^[0-9a-z]{7,10}$/u.test(stamp)) return undefined
  const millis = Number.parseInt(stamp, 36)
  if (!Number.isFinite(millis) || millis < MIN_OP_STAMP_MS || millis > MAX_OP_STAMP_MS) return undefined
  return millis
}

export function memoryOpsOldestStamp(db: MemoryDb): number | undefined {
  const row = readOldestMemoryOpIdRow(db)
  const id = isRecord(row) ? row.id : undefined
  return typeof id === "string" ? opIdStamp(id) : undefined
}

function trimMemoryOps(db: MemoryDb): void {
  const total = Number(countMemoryOpRows(db) ?? 0)
  if (!Number.isFinite(total) || total <= MEMORY_OPS_LIMIT) return
  const gone = deleteMemoryOpRowsBeyond(db, MEMORY_OPS_LIMIT)
  if (gone <= 0) return
  writeMeta(db, META_MEMORY_OPS_TRIMMED, String(memoryOpsTrimmed(db) + gone))
}

export function auditRejectedOp(
  db: MemoryDb,
  input: {
    runId?: string
    actor: string
    now: Date
    op: string
    targets: readonly string[]
    reason: string
    code: MemoryOpRejectCode
    proposalId?: string
  },
): void {
  auditMemoryOp(db, {
    id: newCompactionOpId(input.now),
    ...(input.runId === undefined ? {} : { runId: input.runId }),
    at: input.now.toISOString(),
    op: input.op,
    actor: input.actor,
    targets: [...input.targets],
    ...(input.proposalId === undefined ? {} : { proposalId: input.proposalId }),
    before: snapshotMemories(db, input.targets),
    after: [],
    accepted: false,
    rejectReason: input.reason,
    rejectCode: input.code,
  })
}

export function rollbackSavepoint(db: MemoryDb, name: string): void {
  try {
    rollbackSavepointTo(db, name)
  } catch (error) {
    process.stderr.write(`ctrl: savepoint ${name} rollback failed: ${errorMessage(error)}\n`)
  }
}
