import type { MemoryDb, MemoryRowData } from "./store-sqlite.ts"

export type { MemoryDb, MemoryRowData } from "./store-sqlite.ts"

export function readMemoryProbeRow(db: MemoryDb): MemoryRowData | undefined {
  return db.prepare("SELECT 1 AS n").get()
}

export function countMemoryStatesByName(db: MemoryDb, kind?: string): MemoryRowData[] {
  if (kind === undefined) return db.prepare("SELECT state, count(*) AS n FROM memories GROUP BY state").all()
  return db.prepare("SELECT state, count(*) AS n FROM memories WHERE kind = ? GROUP BY state").all(kind)
}

export function countMemoryKindsByName(db: MemoryDb, states: readonly string[], kind?: string): MemoryRowData[] {
  const where: string[] = []
  const args: string[] = []
  if (states.length > 0) {
    where.push(`state IN (${states.map(() => "?").join(", ")})`)
    for (const state of states) args.push(state)
  }
  if (kind !== undefined) {
    where.push("kind = ?")
    args.push(kind)
  }
  const clause = where.length === 0 ? "" : ` WHERE ${where.join(" AND ")}`
  return db.prepare(`SELECT kind, count(*) AS n FROM memories${clause} GROUP BY kind`).all(...args)
}

export interface MemoryFtsSearch {
  match: string
  states: readonly string[]
  kind?: string
  limit: number
}

export function searchMemoryRowsFts(db: MemoryDb, query: MemoryFtsSearch): MemoryRowData[] {
  const args: Array<string | number> = [query.match]
  const where: string[] = []
  if (query.states.length > 0) {
    where.push(`m.state IN (${query.states.map(() => "?").join(", ")})`)
    for (const state of query.states) args.push(state)
  }
  if (query.kind !== undefined) {
    where.push("m.kind = ?")
    args.push(query.kind)
  }
  const filtered = where.length === 0 ? "" : ` AND ${where.join(" AND ")}`
  args.push(query.limit)
  return db
    .prepare(
      "SELECT m.* FROM memories_fts JOIN memories m ON m.rowid = memories_fts.rowid" +
        ` WHERE memories_fts MATCH ?${filtered} ORDER BY bm25(memories_fts), m.created_at DESC, m.rowid DESC LIMIT ?`,
    )
    .all(...args)
}

export interface MemoryLikeSearch {
  patterns: readonly string[]
  states: readonly string[]
  kind?: string
  limit: number
}

export function searchMemoryRowsLike(db: MemoryDb, query: MemoryLikeSearch): MemoryRowData[] {
  const where: string[] = []
  const values: Array<string | number> = []
  if (query.states.length > 0) {
    where.push(`state IN (${query.states.map(() => "?").join(", ")})`)
    for (const state of query.states) values.push(state)
  }
  if (query.kind !== undefined) {
    where.push("kind = ?")
    values.push(query.kind)
  }
  if (query.states.length === 0) {
    where.push(
      "NOT (state = 'merged' AND EXISTS (SELECT 1 FROM memories keeper " +
        "WHERE keeper.id = memories.into_id AND keeper.state IN ('raw', 'live')))",
    )
  }
  for (const pattern of query.patterns) {
    where.push("(text LIKE ? ESCAPE '\\' OR tags LIKE ? ESCAPE '\\')")
    values.push(pattern, pattern)
  }
  values.push(query.limit)
  const sql = `SELECT * FROM memories WHERE ${where.join(" AND ")} ORDER BY created_at DESC, rowid DESC LIMIT ?`
  return db.prepare(sql).all(...values)
}

export function touchRecalledMemoryRows(db: MemoryDb, ids: readonly string[], stamp: string): void {
  if (ids.length === 0) return
  const placeholders = ids.map(() => "?").join(", ")
  db.prepare(`UPDATE memories SET access_count = access_count + 1, last_recalled_at = ? WHERE id IN (${placeholders})`).run(
    stamp,
    ...ids,
  )
}

export function listMemoryOpRowsFor(db: MemoryDb, id: string, limit: number): MemoryRowData[] {
  return db
    .prepare(
      "SELECT op, actor, at, accepted FROM memory_ops WHERE created_id = ? OR instr(COALESCE(targets, ''), ?) > 0 " +
        "ORDER BY at DESC, rowid DESC LIMIT ?",
    )
    .all(id, `"${id}"`, limit)
}

export function listMemoryIdStateRows(db: MemoryDb, ids: readonly string[]): MemoryRowData[] {
  if (ids.length === 0) return []
  return db
    .prepare(`SELECT id, state FROM memories WHERE id IN (${ids.map(() => "?").join(", ")})`)
    .all(...ids)
}
