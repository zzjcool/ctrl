import type { MemoryDb, MemoryRowData } from "./store-sqlite.ts"

export type { MemoryDb, MemoryRowData } from "./store-sqlite.ts"

export interface SummaryInsert {
  id: string
  level: string
  fromSeq: number
  toSeq: number
  text: string
  createdAt: string
  supersedes: string | null
  firstKeptSeq: number | null
}

export function insertSummaryRow(db: MemoryDb, row: SummaryInsert): void {
  db.prepare(
    "INSERT OR REPLACE INTO summaries(id, level, from_seq, to_seq, text, created_at, supersedes, first_kept_seq) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(row.id, row.level, row.fromSeq, row.toSeq, row.text, row.createdAt, row.supersedes, row.firstKeptSeq)
}

export function listMergedWindowSummaryRows(db: MemoryDb, level: string, mergedInto: string): MemoryRowData[] {
  return db
    .prepare(
      "SELECT * FROM summaries WHERE level = ? AND rowid > " +
        "COALESCE((SELECT MAX(rowid) FROM summaries WHERE level = ?), 0) " +
        "ORDER BY rowid ASC",
    )
    .all(level, mergedInto)
}

export function listSummaryRows(db: MemoryDb, level?: string): MemoryRowData[] {
  if (level === undefined) return db.prepare("SELECT * FROM summaries ORDER BY created_at DESC, rowid DESC").all()
  return db.prepare("SELECT * FROM summaries WHERE level = ? ORDER BY created_at DESC, rowid DESC").all(level)
}

export function readLatestSummaryRow(db: MemoryDb, level?: string): MemoryRowData | undefined {
  if (level === undefined) {
    return db.prepare("SELECT * FROM summaries ORDER BY created_at DESC, rowid DESC LIMIT 1").get()
  }
  return db.prepare("SELECT * FROM summaries WHERE level = ? ORDER BY created_at DESC, rowid DESC LIMIT 1").get(level)
}

export function readActiveSummaryHeadRow(db: MemoryDb): MemoryRowData | undefined {
  return db
    .prepare(
      "SELECT s.id AS id, s.level AS level FROM summaries s " +
        "WHERE NOT EXISTS (SELECT 1 FROM summaries n WHERE n.supersedes = s.id) " +
        "ORDER BY s.created_at DESC, s.rowid DESC LIMIT 1",
    )
    .get()
}
