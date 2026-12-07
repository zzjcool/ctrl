import type { DatabaseSync } from "node:sqlite"
import type { MemoryOpRejectCode } from "./compaction-reject.ts"
import { readMeta, writeMeta } from "./db.ts"
import { errorMessage, isRecord } from "./events.ts"
import { getMemory, type MemoryRow } from "./memories.ts"
import type { ProfileOpSnapshot } from "./profile-promote.ts"
import { newPrefixedId } from "./values.ts"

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
      "INSERT INTO memory_ops(id, run_id, at, op, actor, targets, created_id, before, after, accepted, reject_reason, reject_code, proposal_id) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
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
      record.rejectCode ?? null,
      record.proposalId ?? null,
    )
    trimMemoryOps(db)
    return true
  } catch (error) {
    process.stderr.write(`ctrl: memory_ops write failed (${record.op}): ${errorMessage(error)}\n`)
    return false
  }
}

export function memoryOpsTrimmed(db: DatabaseSync): number {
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

export function memoryOpsOldestStamp(db: DatabaseSync): number | undefined {
  const row = db.prepare("SELECT id FROM memory_ops ORDER BY rowid ASC LIMIT 1").get()
  const id = isRecord(row) ? row.id : undefined
  return typeof id === "string" ? opIdStamp(id) : undefined
}

function trimMemoryOps(db: DatabaseSync): void {
  const row = db.prepare("SELECT count(*) AS n FROM memory_ops").get()
  const total = isRecord(row) ? Number(row.n ?? 0) : 0
  if (!Number.isFinite(total) || total <= MEMORY_OPS_LIMIT) return
  const removed = db
    .prepare("DELETE FROM memory_ops WHERE rowid NOT IN (SELECT rowid FROM memory_ops ORDER BY rowid DESC LIMIT ?)")
    .run(MEMORY_OPS_LIMIT)
  const gone = Number(removed.changes ?? 0)
  if (gone <= 0) return
  writeMeta(db, META_MEMORY_OPS_TRIMMED, String(memoryOpsTrimmed(db) + gone))
}

export function auditRejectedOp(
  db: DatabaseSync,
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

export function rollbackSavepoint(db: DatabaseSync, name: string): void {
  try {
    db.exec(`ROLLBACK TO ${name}`)
    db.exec(`RELEASE ${name}`)
  } catch (error) {
    process.stderr.write(`ctrl: savepoint ${name} rollback failed: ${errorMessage(error)}\n`)
  }
}
