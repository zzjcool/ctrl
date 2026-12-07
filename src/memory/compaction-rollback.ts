import type { DatabaseSync } from "node:sqlite"
import { auditMemoryOp, snapshotMemories, type MemorySnapshot } from "./compaction-ops.ts"
import { errorMessage, isRecord } from "./events.ts"
import { reindexMemory, unindexMemory } from "./memory-fts.ts"
import { memoryHash } from "./memory-text.ts"
import { asString } from "./values.ts"

export const ROLLBACK_OP = "rollback"

export const ROLLBACK_SAVEPOINT = "compaction_rollback"

const ACTIVE_STATES: readonly string[] = ["raw", "live"]

export interface CompactionOpRow {
  id: string
  runId?: string
  at: string
  op: string
  actor: string
  targets: string[]
  createdId?: string
  before: MemorySnapshot[]
  after: MemorySnapshot[]
}

export interface RollbackConflict {
  id: string
  activeId: string
  reason: string
}

export interface RollbackSummary {
  ok: boolean
  replayed: number
  restored: string[]
  deleted: string[]
  edgesRemoved: number
  conflicts: RollbackConflict[]
  missing: string[]
  reason?: string
}

export interface RollbackRef {
  runId?: string
  opId?: string
  now?: Date
}

export function listCompactionOps(db: DatabaseSync, ref: RollbackRef): CompactionOpRow[] {
  const where: string[] = ["accepted = 1", "op <> ?"]
  const values: string[] = [ROLLBACK_OP]
  if (ref.opId !== undefined) {
    where.push("id = ?")
    values.push(ref.opId)
  }
  if (ref.runId !== undefined) {
    where.push("run_id = ?")
    values.push(ref.runId)
  }
  const rows = db
    .prepare(`SELECT * FROM memory_ops WHERE ${where.join(" AND ")} ORDER BY rowid DESC`)
    .all(...values) as unknown[]
  return rows.map((row) => mapOpRow(row))
}

export function rollbackCompactionOps(db: DatabaseSync, ref: RollbackRef): RollbackSummary {
  const now = ref.now ?? new Date()
  if (ref.opId === undefined && ref.runId === undefined) return emptySummary("rollback needs a runId or an opId")
  const ops = listCompactionOps(db, ref)
  if (ops.length === 0) return emptySummary("no accepted op matches that runId or opId")
  const summary = emptySummary()
  const touched = [...new Set(ops.flatMap((op) => op.before.map((entry) => entry.id)))]
  const before = snapshotMemories(db, touched)
  db.exec(`SAVEPOINT ${ROLLBACK_SAVEPOINT}`)
  try {
    for (const op of ops) {
      summary.replayed += 1
      summary.deleted.push(...removeCreatedRow(db, op))
      summary.edgesRemoved += removeOpEdges(db, op)
      restoreSnapshots(db, op, summary, now)
    }
    db.exec(`RELEASE ${ROLLBACK_SAVEPOINT}`)
  } catch (error) {
    rollbackSavepoint(db)
    return emptySummary(`rollback failed: ${errorMessage(error)}`)
  }
  summary.ok = true
  auditMemoryOp(db, {
    id: rollbackAuditId(now),
    ...(ref.runId === undefined ? {} : { runId: ref.runId }),
    at: now.toISOString(),
    op: ROLLBACK_OP,
    actor: "human",
    targets: [...new Set([...touched, ...summary.deleted])],
    before,
    after: snapshotMemories(db, [...new Set([...touched, ...summary.deleted])]),
    accepted: true,
  })
  return summary
}

function rollbackAuditId(now: Date): string {
  return `mop-rollback-${Math.max(0, now.getTime()).toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

function restoreSnapshots(db: DatabaseSync, op: CompactionOpRow, summary: RollbackSummary, now: Date): void {
  for (const snapshot of op.before) {
    const current = db.prepare("SELECT * FROM memories WHERE id = ?").get(snapshot.id)
    if (current === undefined) {
      if (!summary.missing.includes(snapshot.id)) summary.missing.push(snapshot.id)
      continue
    }
    const conflict = ACTIVE_STATES.includes(snapshot.state) ? activeHashHolder(db, snapshot) : undefined
    applySnapshot(db, {
      snapshot,
      state: conflict === undefined ? snapshot.state : "merged",
      intoId: conflict === undefined ? snapshot.into_id : conflict,
      current,
      conflict,
      now,
    })
    if (!summary.restored.includes(snapshot.id)) summary.restored.push(snapshot.id)
    if (conflict !== undefined) {
      summary.conflicts.push({
        id: snapshot.id,
        activeId: conflict,
        reason: `${snapshot.id} was restored as merged into ${conflict}: that row already holds the same hash`,
      })
    }
  }
}

interface ApplySnapshotInput {
  snapshot: MemorySnapshot
  state: string
  intoId: string | null
  current: unknown
  conflict: string | undefined
  now: Date
}

function applySnapshot(db: DatabaseSync, input: ApplySnapshotInput): void {
  const { snapshot, current, conflict } = input
  const previousText = asString(isRecord(current) ? current.text : undefined) ?? ""
  const previousTags = parseStringList(asString(isRecord(current) ? current.tags : undefined))
  const wasActive = ACTIVE_STATES.includes(asString(isRecord(current) ? current.state : undefined) ?? "")
  const reason =
    conflict === undefined
      ? { op: ROLLBACK_OP, evidence: [snapshot.id], note: "restored from a memory_ops before snapshot" }
      : { op: ROLLBACK_OP, evidence: [conflict], note: `hash held by ${conflict}` }
  db.prepare(
    "UPDATE memories SET state = ?, into_id = ?, reason = ?, text = ?, tags = ?, importance = ?, " +
      "normalized_hash = ?, updated_at = ? WHERE id = ?",
  ).run(
    input.state,
    input.intoId,
    JSON.stringify(reason),
    snapshot.text,
    JSON.stringify(snapshot.tags),
    snapshot.importance,
    memoryHash(snapshot.text),
    input.now.toISOString(),
    snapshot.id,
  )
  if (!ACTIVE_STATES.includes(input.state)) {
    unindexMemory(db, snapshot.id)
    return
  }
  reindexMemory(db, snapshot.id, wasActive ? { text: previousText, tags: previousTags } : undefined)
}

function activeHashHolder(db: DatabaseSync, snapshot: MemorySnapshot): string | undefined {
  const hash = memoryHash(snapshot.text)
  if (hash === "") return undefined
  const row = db
    .prepare("SELECT id FROM memories WHERE normalized_hash = ? AND state IN ('raw', 'live') AND id <> ? LIMIT 1")
    .get(hash, snapshot.id)
  const id = asString(isRecord(row) ? row.id : undefined)
  return id === undefined || id === "" ? undefined : id
}

function removeCreatedRow(db: DatabaseSync, op: CompactionOpRow): string[] {
  const createdId = op.createdId
  if (createdId === undefined || createdId === "") return []
  if (op.before.some((entry) => entry.id === createdId)) return []
  const existing = db.prepare("SELECT 1 AS n FROM memories WHERE id = ?").get(createdId)
  if (existing === undefined) return []
  unindexMemory(db, createdId)
  db.prepare("DELETE FROM memories WHERE id = ?").run(createdId)
  return [createdId]
}

function removeOpEdges(db: DatabaseSync, op: CompactionOpRow): number {
  if (op.op !== "edge") return 0
  const from = op.targets[0] ?? ""
  const to = op.targets[1] ?? ""
  if (from === "" || to === "") return 0
  const result = db
    .prepare("DELETE FROM memory_edges WHERE (from_id = ? AND to_id = ?) OR (from_id = ? AND to_id = ?)")
    .run(from, to, to, from)
  return Number(result.changes ?? 0)
}

function rollbackSavepoint(db: DatabaseSync): void {
  try {
    db.exec(`ROLLBACK TO ${ROLLBACK_SAVEPOINT}`)
    db.exec(`RELEASE ${ROLLBACK_SAVEPOINT}`)
  } catch (error) {
    process.stderr.write(`ctrl: compaction rollback savepoint failed: ${errorMessage(error)}\n`)
  }
}

function emptySummary(reason?: string): RollbackSummary {
  return {
    ok: false,
    replayed: 0,
    restored: [],
    deleted: [],
    edgesRemoved: 0,
    conflicts: [],
    missing: [],
    ...(reason === undefined ? {} : { reason }),
  }
}

function mapOpRow(raw: unknown): CompactionOpRow {
  const row = isRecord(raw) ? raw : {}
  const runId = asString(row.run_id)
  const createdId = asString(row.created_id)
  return {
    id: asString(row.id) ?? "",
    ...(runId === undefined ? {} : { runId }),
    at: asString(row.at) ?? "",
    op: asString(row.op) ?? "",
    actor: asString(row.actor) ?? "",
    targets: parseStringList(asString(row.targets)),
    ...(createdId === undefined ? {} : { createdId }),
    before: parseSnapshots(asString(row.before)),
    after: parseSnapshots(asString(row.after)),
  }
}

function parseStringList(raw: string | undefined): string[] {
  if (raw === undefined || raw.trim() === "") return []
  try {
    const parsed: unknown = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed.filter((entry): entry is string => typeof entry === "string") : []
  } catch {
    return []
  }
}

function parseSnapshots(raw: string | undefined): MemorySnapshot[] {
  if (raw === undefined || raw.trim() === "") return []
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    const out: MemorySnapshot[] = []
    for (const entry of parsed) {
      if (!isRecord(entry)) continue
      const id = asString(entry.id) ?? ""
      if (id === "") continue
      out.push({
        id,
        state: asString(entry.state) ?? "raw",
        into_id: asString(entry.into_id) ?? null,
        text: asString(entry.text) ?? "",
        tags: Array.isArray(entry.tags) ? entry.tags.filter((tag): tag is string => typeof tag === "string") : [],
        importance: typeof entry.importance === "number" ? entry.importance : 0.5,
      })
    }
    return out
  } catch {
    return []
  }
}
