import type { DatabaseSync } from "node:sqlite"
import { errorMessage } from "./events.ts"
import { getMemory, type MemoryRow } from "./memories.ts"
import type { ProfileOpSnapshot } from "./profile-promote.ts"
import { newPrefixedId } from "./values.ts"

export const COMPACTION_OP_SAVEPOINT = "compaction_op"

export interface MemorySnapshot {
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

export type MemoryOpEntry = MemorySnapshot | ProfileOpSnapshot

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
}

export function newCompactionOpId(now: Date): string {
  return newPrefixedId("mop", now)
}

function toSnapshot(row: MemoryRow): MemorySnapshot {
  return {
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

export function snapshotMemories(db: DatabaseSync, ids: readonly string[]): MemorySnapshot[] {
  const out: MemorySnapshot[] = []
  for (const id of ids) {
    const row = getMemory(db, id)
    if (row !== undefined) out.push(toSnapshot(row))
  }
  return out
}

export function auditMemoryOp(db: DatabaseSync, record: MemoryOpRecord): boolean {
  try {
    db.prepare(
      "INSERT INTO memory_ops(id, run_id, at, op, actor, targets, created_id, before, after, accepted, reject_reason, proposal_id) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(
      record.id,
      record.runId ?? null,
      record.at,
      record.op,
      record.actor,
      JSON.stringify(record.targets),
      record.createdId ?? null,
      JSON.stringify(record.before),
      JSON.stringify(record.after),
      record.accepted ? 1 : 0,
      record.rejectReason ?? null,
      record.proposalId ?? null,
    )
    return true
  } catch (error) {
    process.stderr.write(`ctrl: memory_ops write failed (${record.op}): ${errorMessage(error)}\n`)
    return false
  }
}

export function auditRejectedOp(
  db: DatabaseSync,
  input: { runId?: string; actor: string; now: Date; op: string; targets: readonly string[]; reason: string; proposalId?: string },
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
  })
}

export function rollbackSavepoint(db: DatabaseSync, name: string): void {
  try {
    db.exec(`ROLLBACK TO ${name}`)
    db.exec(`RELEASE ${name}`)
  } catch (error) {
    process.stderr.write(`ctrl: savepoint ${name} rollback failed: ${errorMessage(error)}\n`)
  }
}
