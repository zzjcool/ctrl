import type { MemoryDb, MemoryRowData } from "./store-sqlite.ts"

export type { MemoryDb, MemoryRowData } from "./store-sqlite.ts"

export function upsertCheckpointRow(
  db: MemoryDb,
  row: { sha: string; recordedAt: string; source: string; subject: string | null; proposalId: string | null },
): void {
  db.prepare(
    "INSERT INTO known_good_checkpoints(sha, recorded_at, source, subject, proposal_id) VALUES (?, ?, ?, ?, ?) " +
      "ON CONFLICT(sha) DO UPDATE SET " +
      "subject = COALESCE(known_good_checkpoints.subject, excluded.subject), " +
      "proposal_id = COALESCE(known_good_checkpoints.proposal_id, excluded.proposal_id)",
  ).run(row.sha, row.recordedAt, row.source, row.subject, row.proposalId)
}

export function listCheckpointRows(db: MemoryDb, limit: number): MemoryRowData[] {
  return db
    .prepare(
      "SELECT sha, recorded_at, source, subject, proposal_id FROM known_good_checkpoints " +
        "ORDER BY recorded_at DESC, sha DESC LIMIT ?",
    )
    .all(limit)
}

export function listCheckpointShaRows(db: MemoryDb): MemoryRowData[] {
  return db.prepare("SELECT sha FROM known_good_checkpoints").all()
}

export function listCheckpointRowsBySha(db: MemoryDb, sha: string): MemoryRowData[] {
  return db
    .prepare(
      "SELECT sha, recorded_at, source, subject, proposal_id FROM known_good_checkpoints " +
        "WHERE sha = ? OR (length(sha) >= 7 AND sha LIKE ? || '%') ORDER BY recorded_at DESC LIMIT 2",
    )
    .all(sha, sha)
}

export function insertPendingEditRow(db: MemoryDb, columns: readonly string[], values: readonly string[]): void {
  const placeholders = columns.map(() => "?").join(", ")
  db.prepare(`INSERT OR REPLACE INTO self_edit_pending(${columns.join(", ")}) VALUES (${placeholders})`).run(...values)
}

export function updatePendingEditPhaseRow(db: MemoryDb, jobId: string, phase: string): void {
  db.prepare("UPDATE self_edit_pending SET phase = ? WHERE job_id = ?").run(phase, jobId)
}

export function renamePendingEditRow(db: MemoryDb, from: string, to: string, phase?: string): number {
  const result =
    phase === undefined
      ? db.prepare("UPDATE self_edit_pending SET job_id = ? WHERE job_id = ?").run(to, from)
      : db.prepare("UPDATE self_edit_pending SET job_id = ?, phase = ? WHERE job_id = ?").run(to, phase, from)
  return Number(result.changes ?? 0)
}

export function readPendingEditRow(db: MemoryDb, jobId: string): MemoryRowData | undefined {
  return db.prepare("SELECT * FROM self_edit_pending WHERE job_id = ?").get(jobId)
}

export function deletePendingEditRow(db: MemoryDb, jobId: string): void {
  db.prepare("DELETE FROM self_edit_pending WHERE job_id = ?").run(jobId)
}

export function listPendingEditRows(db: MemoryDb): MemoryRowData[] {
  return db.prepare("SELECT * FROM self_edit_pending ORDER BY created_at ASC, job_id ASC").all()
}
