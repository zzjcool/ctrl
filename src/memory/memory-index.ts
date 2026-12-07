import type { DatabaseSync } from "node:sqlite"
import { errorMessage, isRecord } from "./events.ts"
import { memoryBody, parseTags } from "./memory-text.ts"

export const META_MEMORIES_FTS_DIRTY = "memories_fts_dirty"

export function ensureMemoryIndex(db: DatabaseSync): boolean {
  try {
    const columns = memoryIndexColumns(db)
    const indexed = memoryIndexCount(db)
    const rows = asInteger(db.prepare("SELECT count(*) AS n FROM memories").get()?.n) ?? 0
    if (columns === "body" && indexed === rows && !memoryIndexDirty(db)) return true
    return rebuildMemoryIndex(db)
  } catch {
    return false
  }
}

function memoryIndexColumns(db: DatabaseSync): string | undefined {
  try {
    const rows = db.prepare("PRAGMA table_info(memories_fts)").all() as Array<Record<string, unknown>>
    if (rows.length !== 1) return undefined
    return asString(rows[0]?.name)
  } catch {
    return undefined
  }
}

function memoryIndexCount(db: DatabaseSync): number | undefined {
  try {
    return asInteger(db.prepare("SELECT count(*) AS n FROM memories_fts").get()?.n)
  } catch {
    return undefined
  }
}

function memoryIndexDirty(db: DatabaseSync): boolean {
  try {
    return asString(db.prepare("SELECT value FROM meta WHERE key = ?").get(META_MEMORIES_FTS_DIRTY)?.value) === "1"
  } catch {
    return false
  }
}

export function rebuildMemoryIndex(db: DatabaseSync): boolean {
  try {
    db.exec("SAVEPOINT memories_fts_rebuild")
  } catch {
    return false
  }
  try {
    db.exec("DROP TABLE IF EXISTS memories_fts")
    db.exec("CREATE VIRTUAL TABLE memories_fts USING fts5(body, tokenize='trigram', content='')")
    const all = db.prepare("SELECT rowid AS rid, text, tags FROM memories").all() as unknown[]
    const insert = db.prepare("INSERT INTO memories_fts(rowid, body) VALUES (?, ?)")
    for (const raw of all) {
      const row = isRecord(raw) ? raw : {}
      const rid = asInteger(row.rid)
      if (rid === undefined) continue
      insert.run(rid, memoryBody(asString(row.text) ?? "", parseTags(asString(row.tags))))
    }
    db.prepare("DELETE FROM meta WHERE key = ?").run(META_MEMORIES_FTS_DIRTY)
    db.exec("RELEASE memories_fts_rebuild")
    return true
  } catch {
    try {
      db.exec("ROLLBACK TO memories_fts_rebuild")
      db.exec("RELEASE memories_fts_rebuild")
    } catch {

    }
    return false
  }
}

function markMemoryIndexDirty(db: DatabaseSync): void {
  try {
    db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)").run(META_MEMORIES_FTS_DIRTY, "1")
  } catch {

  }
}

export function reindexMemory(db: DatabaseSync, id: string, previous?: { text: string; tags: string[] }): void {
  try {
    const row = db.prepare("SELECT rowid AS rid, text, tags FROM memories WHERE id = ?").get(id)
    if (row === undefined) return
    const rid = asInteger(row.rid)
    if (rid === undefined) return
    if (previous !== undefined) {
      db.prepare("INSERT INTO memories_fts(memories_fts, rowid, body) VALUES ('delete', ?, ?)").run(
        rid,
        memoryBody(previous.text, previous.tags),
      )
    }
    db.prepare("INSERT INTO memories_fts(rowid, body) VALUES (?, ?)").run(
      rid,
      memoryBody(asString(row.text) ?? "", parseTags(asString(row.tags))),
    )
  } catch (error) {
    markMemoryIndexDirty(db)
    process.stderr.write(
      `ctrl: memories_fts update failed for ${id} — marked dirty for rebuild (${errorMessage(error)})\n`,
    )
  }
}

export function unindexMemory(db: DatabaseSync, id: string): void {
  try {
    const row = db.prepare("SELECT rowid AS rid, text, tags FROM memories WHERE id = ?").get(id)
    const rid = asInteger(row?.rid)
    if (row === undefined || rid === undefined) return
    const indexed = db.prepare("SELECT 1 AS n FROM memories_fts WHERE rowid = ?").get(rid)
    if (indexed === undefined) return
    db.prepare("INSERT INTO memories_fts(memories_fts, rowid, body) VALUES ('delete', ?, ?)").run(
      rid,
      memoryBody(asString(row.text) ?? "", parseTags(asString(row.tags))),
    )
  } catch {
    markMemoryIndexDirty(db)
  }
}

function asInteger(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return Math.trunc(value)
  if (typeof value === "bigint") return Number(value)
  if (typeof value === "string" && /^-?\d+$/.test(value)) return Number(value)
  return undefined
}

function asString(value: unknown): string | undefined {
  if (typeof value === "string") return value
  if (value === null || value === undefined) return undefined
  if (typeof value === "number" || typeof value === "bigint") return String(value)
  return undefined
}
