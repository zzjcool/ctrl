import type { DatabaseSync } from "node:sqlite"
import { MEMORY_OPS_LIMIT, memoryOpsOldestStamp, memoryOpsTrimmed, opIdStamp } from "./compaction-ops.ts"
import { ROLLBACK_OP } from "./compaction-rollback.ts"
import { isRecord } from "./events.ts"
import { asString, parseStringList } from "./values.ts"

export const MEMORY_OP_HISTORY_LIMIT = 20

export const MEMORY_OP_HISTORY_MAX = 50

export interface MemoryOpView {
  id: string
  runId: string | null
  at: string
  op: string
  actor: string
  targets: string[]
  createdId: string | null
  accepted: boolean
  rejectReason: string | null
  rolledBackAt: string | null
  rollbackable: boolean
}

export interface MemoryOpRowView {
  id: string
  op: string
  actor: string
  accepted: boolean
  rolledBackAt: string | null
  isRollback: boolean
}

export interface OpRollbackState {
  found: boolean
  row?: MemoryOpRowView
  reason?: string
}

interface OpRecord {
  id: string
  runId: string | null
  at: string
  op: string
  actor: string
  targets: string[]
  createdId: string | null
  accepted: boolean
  rejectReason: string | null
}

export function listMemoryOpsForTarget(db: DatabaseSync, memoryId: string, limit: number = MEMORY_OP_HISTORY_LIMIT): MemoryOpView[] {
  const marks = rollbackMarks(db)
  const views: MemoryOpView[] = []
  for (const record of opRecords(db)) {
    if (!record.targets.includes(memoryId) && record.createdId !== memoryId) continue
    const rolledBackAt = marks.get(record.id) ?? null
    views.push({
      id: record.id,
      runId: record.runId,
      at: record.at,
      op: record.op,
      actor: record.actor,
      targets: record.targets,
      createdId: record.createdId,
      accepted: record.accepted,
      rejectReason: record.rejectReason,
      rolledBackAt,
      rollbackable: record.accepted && record.op !== ROLLBACK_OP && rolledBackAt === null,
    })
    if (views.length >= Math.max(1, limit)) break
  }
  return views
}

export function readOpRollbackState(db: DatabaseSync, opId: string): OpRollbackState {
  const record = opRecords(db).find((entry) => entry.id === opId)
  if (record === undefined) return { found: false, reason: missingOpReason(db, opId) }
  return {
    found: true,
    row: {
      id: record.id,
      op: record.op,
      actor: record.actor,
      accepted: record.accepted,
      rolledBackAt: rollbackMarks(db).get(record.id) ?? null,
      isRollback: record.op === ROLLBACK_OP,
    },
  }
}

function missingOpReason(db: DatabaseSync, opId: string): string {
  const trimmed = memoryOpsTrimmed(db)
  const oldest = memoryOpsOldestStamp(db)
  const stamp = opIdStamp(opId)
  const trimmedAway = trimmed > 0 && oldest !== undefined && stamp !== undefined && stamp < oldest
  if (!trimmedAway) return `no memory op ${opId}`
  return (
    `op ${opId} is older than the ${MEMORY_OPS_LIMIT} rows memory_ops keeps: ${trimmed} older op(s) were trimmed away, ` +
    "so it can no longer be replayed"
  )
}

export function rollbackMarks(db: DatabaseSync): Map<string, string> {
  const marks = new Map<string, string>()
  for (const record of opRecords(db)) {
    if (record.op !== ROLLBACK_OP || !record.accepted) continue
    for (const id of record.targets) if (!marks.has(id)) marks.set(id, record.at)
  }
  return marks
}

function opRecords(db: DatabaseSync): OpRecord[] {
  const rows = db
    .prepare("SELECT id, run_id, at, op, actor, targets, created_id, accepted, reject_reason FROM memory_ops ORDER BY rowid DESC")
    .all() as unknown[]
  const records: OpRecord[] = []
  for (const row of rows) {
    if (!isRecord(row)) continue
    const id = asString(row.id)
    if (id === undefined || id === "") continue
    records.push({
      id,
      runId: asString(row.run_id) ?? null,
      at: asString(row.at) ?? "",
      op: asString(row.op) ?? "",
      actor: asString(row.actor) ?? "",
      targets: parseStringList(asString(row.targets)),
      createdId: asString(row.created_id) ?? null,
      accepted: Number(row.accepted ?? 0) === 1,
      rejectReason: asString(row.reject_reason) ?? null,
    })
  }
  return records
}
