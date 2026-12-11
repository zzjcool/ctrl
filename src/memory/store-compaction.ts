import type { MemoryDb, MemoryRowData } from "./store-sqlite.ts"

export type { MemoryDb, MemoryRowData } from "./store-sqlite.ts"

export function beginImmediateTransaction(db: MemoryDb): string | undefined {
  try {
    db.exec("BEGIN IMMEDIATE")
    return undefined
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}

export function commitTransaction(db: MemoryDb): void {
  db.exec("COMMIT")
}

export function rollbackTransactionQuietly(db: MemoryDb): void {
  try {
    db.exec("ROLLBACK")
  } catch {
    return
  }
}

export function beginSavepoint(db: MemoryDb, name: string): void {
  db.exec(`SAVEPOINT ${name}`)
}

export function releaseSavepoint(db: MemoryDb, name: string): void {
  db.exec(`RELEASE ${name}`)
}

export function rollbackSavepointTo(db: MemoryDb, name: string): void {
  db.exec(`ROLLBACK TO ${name}`)
  db.exec(`RELEASE ${name}`)
}

export function countMemoryCharsByState(db: MemoryDb, state: string): MemoryRowData | undefined {
  return db
    .prepare("SELECT count(*) AS n, COALESCE(sum(length(text)), 0) AS chars FROM memories WHERE state = ?")
    .get(state)
}

export function listRawMemoryCreatedRows(db: MemoryDb): MemoryRowData[] {
  return db.prepare("SELECT created_at FROM memories WHERE state = 'raw'").all()
}

export function countRawMemoryRows(db: MemoryDb): unknown {
  return db.prepare("SELECT count(*) AS n FROM memories WHERE state = 'raw'").get()?.n
}

export function readOldestRawMemoryRow(db: MemoryDb): MemoryRowData | undefined {
  return db.prepare("SELECT min(created_at) AS at FROM memories WHERE state = 'raw'").get()
}

export function listRawMemoryIdRows(db: MemoryDb, exclude: readonly string[], limit: number): MemoryRowData[] {
  const where = exclude.length === 0 ? "" : ` AND id NOT IN (${exclude.map(() => "?").join(", ")})`
  return db
    .prepare(`SELECT id FROM memories WHERE state = 'raw'${where} ORDER BY created_at ASC, id ASC LIMIT ?`)
    .all(...exclude, limit)
}

export function listActiveMemoryTextRows(db: MemoryDb, ids: readonly string[]): MemoryRowData[] {
  if (ids.length === 0) return []
  return db
    .prepare(`SELECT text FROM memories WHERE state IN ('raw', 'live') AND id IN (${ids.map(() => "?").join(", ")})`)
    .all(...ids)
}

export function readMemoryKeeperIdRow(db: MemoryDb, intoId: string): MemoryRowData | undefined {
  return db.prepare("SELECT id FROM memories WHERE into_id = ? ORDER BY created_at ASC LIMIT 1").get(intoId)
}

export function readActiveMemoryIdByHashExcept(db: MemoryDb, hash: string, id: string): MemoryRowData | undefined {
  return db
    .prepare("SELECT id FROM memories WHERE normalized_hash = ? AND state IN ('raw', 'live') AND id <> ? LIMIT 1")
    .get(hash, id)
}

export function deleteMemoryEdgeRowsBetween(db: MemoryDb, from: string, to: string): number {
  const result = db
    .prepare("DELETE FROM memory_edges WHERE (from_id = ? AND to_id = ?) OR (from_id = ? AND to_id = ?)")
    .run(from, to, to, from)
  return Number(result.changes ?? 0)
}

export interface MemoryTransitionWrite {
  id: string
  fromState: string
  fromStamp: string
  state: string
  intoId: string | null
  reason: string | null
  stamp: string
}

export function transitionMemoryRow(db: MemoryDb, write: MemoryTransitionWrite): number {
  const result = db
    .prepare(
      "UPDATE memories SET state = ?, into_id = ?, reason = ?, updated_at = ? " +
        "WHERE id = ? AND state = ? AND updated_at = ?",
    )
    .run(write.state, write.intoId, write.reason, write.stamp, write.id, write.fromState, write.fromStamp)
  return Number(result.changes ?? 0)
}

export interface MemoryKeeperWrite {
  id: string
  fromState: string
  fromStamp: string
  kind: string
  text: string
  tags: string
  importance: number
  pinned: boolean
  hash: string
}

export function rewriteMemoryKeeperRow(db: MemoryDb, write: MemoryKeeperWrite): number {
  const result = db
    .prepare(
      "UPDATE memories SET kind = ?, text = ?, tags = ?, importance = ?, pinned = ?, normalized_hash = ? " +
        "WHERE id = ? AND state = ? AND updated_at = ?",
    )
    .run(
      write.kind,
      write.text,
      write.tags,
      write.importance,
      write.pinned ? 1 : 0,
      write.hash,
      write.id,
      write.fromState,
      write.fromStamp,
    )
  return Number(result.changes ?? 0)
}

export interface LiveMemoryInsert {
  id: string
  kind: string
  text: string
  tags: string
  importance: number
  hash: string
  pinned: boolean
  stamp: string
}

export function insertLiveMemoryRow(db: MemoryDb, row: LiveMemoryInsert): void {
  db.prepare(
    "INSERT INTO memories(id, kind, text, tags, importance, state, into_id, reason, source_from, source_to, " +
      "normalized_hash, pinned, created_at, updated_at, access_count, last_recalled_at) " +
      "VALUES (?, ?, ?, ?, ?, 'live', NULL, NULL, NULL, NULL, ?, ?, ?, ?, 0, NULL)",
  ).run(row.id, row.kind, row.text, row.tags, row.importance, row.hash, row.pinned ? 1 : 0, row.stamp, row.stamp)
}

export interface MemorySnapshotRestore {
  id: string
  fromState: string
  fromStamp: string
  state: string
  intoId: string | null
  reason: string | null
  text: string
  tags: string
  importance: number
  kind: string
  pinned: boolean
  accessCount: number
  lastRecalledAt: string | null
  sourceFrom: number | null
  sourceTo: number | null
  hash: string
  stamp: string
}

export function restoreMemorySnapshotRow(db: MemoryDb, write: MemorySnapshotRestore): number {
  const result = db
    .prepare(
      "UPDATE memories SET state = ?, into_id = ?, reason = ?, text = ?, tags = ?, importance = ?, kind = ?, pinned = ?, " +
        "access_count = ?, last_recalled_at = ?, source_from = ?, source_to = ?, normalized_hash = ?, updated_at = ? " +
        "WHERE id = ? AND state = ? AND updated_at = ?",
    )
    .run(
      write.state,
      write.intoId,
      write.reason,
      write.text,
      write.tags,
      write.importance,
      write.kind,
      write.pinned ? 1 : 0,
      write.accessCount,
      write.lastRecalledAt,
      write.sourceFrom,
      write.sourceTo,
      write.hash,
      write.stamp,
      write.id,
      write.fromState,
      write.fromStamp,
    )
  return Number(result.changes ?? 0)
}

export interface MemoryOpRecordWrite {
  id: string
  runId: string | null
  at: string
  op: string
  actor: string
  targets: string
  createdId: string | null
  before: string
  after: string
  accepted: number
  rejectReason: string | null
  rejectCode: string | null
  proposalId: string | null
}

export function insertMemoryOpRecord(db: MemoryDb, record: MemoryOpRecordWrite): void {
  db.prepare(
    "INSERT INTO memory_ops(id, run_id, at, op, actor, targets, created_id, before, after, accepted, reject_reason, reject_code, proposal_id) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(
    record.id,
    record.runId,
    record.at,
    record.op,
    record.actor,
    record.targets,
    record.createdId,
    record.before,
    record.after,
    record.accepted,
    record.rejectReason,
    record.rejectCode,
    record.proposalId,
  )
}

export function readOldestMemoryOpIdRow(db: MemoryDb): MemoryRowData | undefined {
  return db.prepare("SELECT id FROM memory_ops ORDER BY rowid ASC LIMIT 1").get()
}

export function countMemoryOpRows(db: MemoryDb): unknown {
  return db.prepare("SELECT count(*) AS n FROM memory_ops").get()?.n
}

export function deleteMemoryOpRowsBeyond(db: MemoryDb, keep: number): number {
  const removed = db
    .prepare("DELETE FROM memory_ops WHERE rowid NOT IN (SELECT rowid FROM memory_ops ORDER BY rowid DESC LIMIT ?)")
    .run(keep)
  return Number(removed.changes ?? 0)
}

export interface MemoryOpListQuery {
  excludeOp: string
  opId?: string
  runId?: string
}

export function listAcceptedMemoryOpRows(db: MemoryDb, query: MemoryOpListQuery): MemoryRowData[] {
  const where: string[] = ["accepted = 1", "op <> ?"]
  const values: Array<string | number> = [query.excludeOp]
  if (query.opId !== undefined) {
    where.push("id = ?")
    values.push(query.opId)
  }
  if (query.runId !== undefined) {
    where.push("run_id = ?")
    values.push(query.runId)
  }
  return db.prepare(`SELECT * FROM memory_ops WHERE ${where.join(" AND ")} ORDER BY rowid DESC`).all(...values)
}

export function listMemoryOpTargetRowsByOp(db: MemoryDb, op: string): MemoryRowData[] {
  return db.prepare("SELECT targets FROM memory_ops WHERE op = ? AND accepted = 1").all(op)
}

export function listRejectedMemoryOpRows(db: MemoryDb): MemoryRowData[] {
  return db.prepare("SELECT reject_code, targets, before FROM memory_ops WHERE accepted = 0").all()
}

export function countMemoryOpRowsByActor(db: MemoryDb, op: string): MemoryRowData[] {
  return db.prepare("SELECT actor, count(*) AS n FROM memory_ops WHERE op = ? AND accepted = 1 GROUP BY actor").all(op)
}

export interface MemoryProposalInsert {
  id: string
  runId: string | null
  at: string
  op: string
  actor: string
  targets: string
  evidence: string
  payload: string
  note: string | null
}

export function insertMemoryProposalRow(db: MemoryDb, row: MemoryProposalInsert): void {
  db.prepare(
    "INSERT INTO memory_proposals(id, run_id, at, op, actor, targets, evidence, payload, status, decided_at, note) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, ?)",
  ).run(row.id, row.runId, row.at, row.op, row.actor, row.targets, row.evidence, row.payload, row.note)
}

export function listPendingMemoryProposalRows(
  db: MemoryDb,
  runId: string | null,
  op: string,
): MemoryRowData[] {
  if (runId === null) {
    return db
      .prepare("SELECT * FROM memory_proposals WHERE run_id IS NULL AND op = ? AND status = 'pending' ORDER BY at ASC")
      .all(op)
  }
  return db
    .prepare("SELECT * FROM memory_proposals WHERE run_id = ? AND op = ? AND status = 'pending' ORDER BY at ASC")
    .all(runId, op)
}

export function listMemoryProposalRows(db: MemoryDb, status?: string): MemoryRowData[] {
  if (status === undefined) return db.prepare("SELECT * FROM memory_proposals ORDER BY at DESC, rowid DESC").all()
  return db
    .prepare("SELECT * FROM memory_proposals WHERE status = ? ORDER BY at DESC, rowid DESC")
    .all(status)
}

export function readMemoryProposalRow(db: MemoryDb, id: string): MemoryRowData | undefined {
  return db.prepare("SELECT * FROM memory_proposals WHERE id = ?").get(id)
}

export function updateMemoryProposalDecisionRow(
  db: MemoryDb,
  row: { id: string; status: string; decidedAt: string; note: string | null },
): void {
  db.prepare("UPDATE memory_proposals SET status = ?, decided_at = ?, note = ? WHERE id = ?").run(
    row.status,
    row.decidedAt,
    row.note,
    row.id,
  )
}

export function resetMemoryProposalRow(db: MemoryDb, id: string, note: string): void {
  db.prepare("UPDATE memory_proposals SET status = 'pending', decided_at = NULL, note = ? WHERE id = ?").run(note, id)
}

export function countPendingMemoryProposalRows(db: MemoryDb): unknown {
  return db.prepare("SELECT count(*) AS n FROM memory_proposals WHERE status = 'pending'").get()?.n
}

export function listPendingProposalTargetRows(db: MemoryDb): MemoryRowData[] {
  return db.prepare("SELECT targets FROM memory_proposals WHERE status = 'pending'").all()
}

export function insertCompactionRunRow(
  db: MemoryDb,
  row: { id: string; startedAt: string; batch: string; pendingAtStart: number; running: string },
): void {
  db.prepare(
    "INSERT INTO compaction_runs(id, started_at, ended_at, batch, rounds, ops_accepted, ops_rejected, digested, " +
      "hallucinated, chars_in, chars_out, tokens_in, tokens_out, pending_at_start, stopped, error) " +
      "VALUES (?, ?, NULL, ?, 0, 0, 0, 0, 0, 0, 0, 0, 0, ?, ?, NULL)",
  ).run(row.id, row.startedAt, row.batch, row.pendingAtStart, row.running)
}

export interface CompactionRunUpdate {
  id: string
  endedAt: string
  rounds: number
  opsAccepted: number
  opsRejected: number
  digested: number
  hallucinated: number
  charsIn: number
  charsOut: number
  tokensIn: number
  tokensOut: number
  pendingAtStart: number
  stopped: string
  error: string | null
}

export function updateCompactionRunRow(db: MemoryDb, row: CompactionRunUpdate): void {
  db.prepare(
    "UPDATE compaction_runs SET ended_at = ?, rounds = ?, ops_accepted = ?, ops_rejected = ?, digested = ?, " +
      "hallucinated = ?, chars_in = ?, chars_out = ?, tokens_in = ?, tokens_out = ?, pending_at_start = ?, stopped = ?, error = ? WHERE id = ?",
  ).run(
    row.endedAt,
    row.rounds,
    row.opsAccepted,
    row.opsRejected,
    row.digested,
    row.hallucinated,
    row.charsIn,
    row.charsOut,
    row.tokensIn,
    row.tokensOut,
    row.pendingAtStart,
    row.stopped,
    row.error,
    row.id,
  )
}

export function markStaleCompactionRuns(
  db: MemoryDb,
  row: { now: string; error: string; running: string; cutoff: string },
): number {
  const result = db
    .prepare(
      "UPDATE compaction_runs SET stopped = 'failed', ended_at = COALESCE(ended_at, ?), error = COALESCE(error, ?) " +
        "WHERE stopped = ? AND ended_at IS NULL AND started_at < ?",
    )
    .run(row.now, row.error, row.running, row.cutoff)
  return Number(result.changes ?? 0)
}

export function pruneCompactionRunRows(db: MemoryDb, keep: number): void {
  db.prepare(
    "DELETE FROM compaction_runs WHERE rowid NOT IN (" +
      "SELECT rowid FROM compaction_runs ORDER BY started_at DESC, rowid DESC LIMIT ?)",
  ).run(Math.max(1, keep))
}

export function readLatestCompactionRunRow(db: MemoryDb): MemoryRowData | undefined {
  return db
    .prepare("SELECT * FROM compaction_runs ORDER BY COALESCE(ended_at, started_at) DESC, rowid DESC LIMIT 1")
    .get()
}

export const COMPACTION_RUN_METRIC_COLUMNS =
  "id, started_at, ended_at, stopped, rounds, ops_accepted, ops_rejected, digested, hallucinated, " +
  "chars_in, chars_out, tokens_in, tokens_out"

export function listCompactionRunMetricRows(db: MemoryDb, limit: number): MemoryRowData[] {
  return db
    .prepare(
      `SELECT ${COMPACTION_RUN_METRIC_COLUMNS} FROM compaction_runs ORDER BY COALESCE(ended_at, started_at) DESC, rowid DESC LIMIT ?`,
    )
    .all(limit)
}

export function sumCompactionRunTotals(db: MemoryDb): MemoryRowData | undefined {
  return db
    .prepare(
      "SELECT count(*) AS runs, COALESCE(sum(rounds), 0) AS rounds, COALESCE(sum(ops_accepted), 0) AS ops_accepted, " +
        "COALESCE(sum(ops_rejected), 0) AS ops_rejected, COALESCE(sum(digested), 0) AS digested, " +
        "COALESCE(sum(hallucinated), 0) AS hallucinated, COALESCE(sum(chars_in), 0) AS chars_in, " +
        "COALESCE(sum(chars_out), 0) AS chars_out, COALESCE(sum(tokens_in), 0) AS tokens_in, " +
        "COALESCE(sum(tokens_out), 0) AS tokens_out FROM compaction_runs",
    )
    .get()
}

export function listMemoryOpHistoryRows(db: MemoryDb): MemoryRowData[] {
  return db
    .prepare("SELECT id, run_id, at, op, actor, targets, created_id, accepted, reject_reason FROM memory_ops ORDER BY rowid DESC")
    .all()
}

export function listRollbackMemoryOpRows(db: MemoryDb, op: string): MemoryRowData[] {
  return db.prepare("SELECT run_id, targets, at FROM memory_ops WHERE op = ? AND accepted = 1 ORDER BY rowid DESC").all(op)
}
