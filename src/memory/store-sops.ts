import type { MemoryDb, MemoryRowData } from "./store-sqlite.ts"

export type { MemoryDb, MemoryRowData } from "./store-sqlite.ts"

export interface SopInsert {
  id: string
  scope: string
  pathGlobs: string
  title: string
  body: string
  sourceLessonIds: string
  importance: number
  stamp: string
}

export function listSopRows(db: MemoryDb, scope: string, limit: number): MemoryRowData[] {
  if (scope === "") return db.prepare("SELECT * FROM sops ORDER BY importance DESC, id ASC LIMIT ?").all(limit)
  return db.prepare("SELECT * FROM sops WHERE scope = ? ORDER BY importance DESC, id ASC LIMIT ?").all(scope, limit)
}

export function readSopRow(db: MemoryDb, id: string): MemoryRowData | undefined {
  return db.prepare("SELECT * FROM sops WHERE id = ?").get(id)
}

export function insertSopRow(db: MemoryDb, row: SopInsert): void {
  db.prepare(
    "INSERT INTO sops(id, scope, path_globs, title, body, source_lesson_ids, importance, updated_at) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(
    row.id,
    row.scope,
    row.pathGlobs,
    row.title,
    row.body,
    row.sourceLessonIds,
    row.importance,
    row.stamp,
  )
}

export function updateSopRow(db: MemoryDb, row: SopInsert): void {
  db.prepare(
    "UPDATE sops SET scope = ?, path_globs = ?, title = ?, body = ?, source_lesson_ids = ?, importance = ?, " +
      "updated_at = ? WHERE id = ?",
  ).run(
    row.scope,
    row.pathGlobs,
    row.title,
    row.body,
    row.sourceLessonIds,
    row.importance,
    row.stamp,
    row.id,
  )
}

export function deleteSopRow(db: MemoryDb, id: string): void {
  db.prepare("DELETE FROM sops WHERE id = ?").run(id)
}

export function listLiveLessonRows(db: MemoryDb, kind: string, minImportance: number, limit: number): MemoryRowData[] {
  return db
    .prepare(
      "SELECT * FROM memories WHERE kind = ? AND state = 'live' AND importance >= ? " +
        "ORDER BY importance DESC, updated_at DESC, id ASC LIMIT ?",
    )
    .all(kind, minImportance, limit)
}
