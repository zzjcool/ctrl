import { MEMORY_OPS_LIMIT, memoryOpsOldestStamp, memoryOpsTrimmed, opIdStamp } from "./compaction-ops.ts"
import { ROLLBACK_OP } from "./compaction-rollback.ts"
import { PURGE_OP, isAgentsMdSnapshot, isMemorySnapshot, isProfileSnapshot } from "./domain-rollback.ts"
import { isRecord } from "./events.ts"
import { asString, parseStringList } from "./values.ts"
import {
  listMemoryOpHistoryRows,
  listRecentMemoryOpRows,
  type MemoryDb,
} from "./store-compaction.ts"
import { readMemoryRow } from "./store-sqlite.ts"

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

export function listMemoryOpsForTarget(db: MemoryDb, memoryId: string, limit: number = MEMORY_OP_HISTORY_LIMIT): MemoryOpView[] {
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
      rollbackable: record.accepted && record.op !== ROLLBACK_OP && record.op !== PURGE_OP && rolledBackAt === null,
    })
    if (views.length >= Math.max(1, limit)) break
  }
  return views
}

export function readOpRollbackState(db: MemoryDb, opId: string): OpRollbackState {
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

function missingOpReason(db: MemoryDb, opId: string): string {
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

export function rollbackMarks(db: MemoryDb): Map<string, string> {
  const marks = new Map<string, string>()
  for (const record of opRecords(db)) {
    if (record.op !== ROLLBACK_OP || !record.accepted) continue
    for (const id of record.targets) if (!marks.has(id)) marks.set(id, record.at)
  }
  return marks
}

function opRecords(db: MemoryDb): OpRecord[] {
  const rows = listMemoryOpHistoryRows(db) as unknown[]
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

export interface MemoryWriteView {
  id: string
  runId: string | null
  at: string
  op: string
  actor: string
  targets: string[]
  createdId: string | null
  accepted: boolean
  rolledBackAt: string | null
  rollbackable: boolean
  isRollback: boolean
  file: string | null
  diff: { added: string[]; removed: string[] } | null
  states: Array<{ id: string; from: string; to: string }>
}

export const MEMORY_WRITE_VIEW_LIMIT = 20

export function listRecentMemoryWrites(db: MemoryDb, limit: number = MEMORY_WRITE_VIEW_LIMIT): MemoryWriteView[] {
  const marks = rollbackMarks(db)
  const rows = listRecentMemoryOpRows(db, Math.max(1, limit)) as unknown[]
  const views: MemoryWriteView[] = []
  for (const row of rows) {
    if (!isRecord(row)) continue
    const id = asString(row.id)
    if (id === undefined || id === "") continue
    const op = asString(row.op) ?? ""
    const before = parseEntries(asString(row.before))
    const after = parseEntries(asString(row.after))
    const file = before.find(isFileSnapshot) ?? after.find(isFileSnapshot)
    const diff = fileDiff(after) ?? fileDiff(before)
    const rolledBackAt = marks.get(id) ?? null
    const targets = parseStringList(asString(row.targets))
    const rowsStillThere = targets.length === 0 || targets.some((target) => readMemoryRow(db, target) !== undefined)
    views.push({
      id,
      runId: asString(row.run_id) ?? null,
      at: asString(row.at) ?? "",
      op,
      actor: asString(row.actor) ?? "",
      targets,
      createdId: asString(row.created_id) ?? null,
      accepted: true,
      rolledBackAt,
      rollbackable: op !== ROLLBACK_OP && op !== PURGE_OP && rolledBackAt === null && rowsStillThere,
      isRollback: op === ROLLBACK_OP,
      file: file === undefined ? null : (file as { path?: string }).path ?? null,
      diff: diff ?? null,
      states: stateMoves(before, after),
    })
  }
  return views
}

function parseEntries(raw: string | undefined): unknown[] {
  if (raw === undefined || raw.trim() === "") return []
  try {
    const parsed: unknown = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

function isFileSnapshot(entry: unknown): boolean {
  return isProfileSnapshot(entry) || isAgentsMdSnapshot(entry)
}

function fileDiff(entries: readonly unknown[]): { added: string[]; removed: string[] } | undefined {
  for (const entry of entries) {
    if (!isRecord(entry)) continue
    const diff = entry.diff
    if (!isRecord(diff)) continue
    const added = Array.isArray(diff.added) ? diff.added.filter((line): line is string => typeof line === "string") : []
    const removed = Array.isArray(diff.removed)
      ? diff.removed.filter((line): line is string => typeof line === "string")
      : []
    return { added, removed }
  }
  return undefined
}

function stateMoves(before: readonly unknown[], after: readonly unknown[]): Array<{ id: string; from: string; to: string }> {
  const moves: Array<{ id: string; from: string; to: string }> = []
  for (const entry of before) {
    if (!isMemorySnapshot(entry)) continue
    const next = after.find((candidate) => isMemorySnapshot(candidate) && candidate.id === entry.id)
    if (!isMemorySnapshot(next)) continue
    if (next.state === entry.state) continue
    moves.push({ id: entry.id, from: entry.state, to: next.state })
  }
  return moves
}
