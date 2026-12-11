import { errorMessage } from "../shared/strings.ts"
import { memoryBody, parseTags } from "./memory-text.ts"
import {
  countActiveMemoryRows,
  countMemoryFtsRows,
  createMemoryIndex,
  deleteMemoryFtsRow,
  deleteMemoryMeta,
  dropMemoryIndex,
  insertMemoryFtsRow,
  readIndexableMemoryRows,
  readMemoryFtsColumns,
  readMemoryFtsRow,
  readMemoryFtsSource,
  readMemoryMeta,
  withMemorySavepoint,
  writeMemoryMeta,
  type MemoryDb,
} from "./store-sqlite.ts"
import { asInteger, asString } from "./values.ts"

export const META_MEMORIES_FTS_DIRTY = "memories_fts_dirty"

export function ensureMemoryIndex(db: MemoryDb): boolean {
  try {
    const columns = memoryIndexColumns(db)
    const indexed = memoryIndexCount(db)
    const rows = countActiveMemoryRows(db)
    if (columns === "body" && indexed === rows && !memoryIndexDirty(db)) return true
    return rebuildMemoryIndex(db)
  } catch {
    return false
  }
}

function memoryIndexColumns(db: MemoryDb): string | undefined {
  try {
    const rows = readMemoryFtsColumns(db)
    if (rows.length !== 1) return undefined
    return asString(rows[0]?.name)
  } catch {
    return undefined
  }
}

function memoryIndexCount(db: MemoryDb): number | undefined {
  try {
    return countMemoryFtsRows(db)
  } catch {
    return undefined
  }
}

function memoryIndexDirty(db: MemoryDb): boolean {
  try {
    return readMemoryMeta(db, META_MEMORIES_FTS_DIRTY) === "1"
  } catch {
    return false
  }
}

function rebuildMemoryIndex(db: MemoryDb): boolean {
  try {
    return withMemorySavepoint(db, "memories_fts_rebuild", () => fillMemoryIndex(db))
  } catch {
    return false
  }
}

function fillMemoryIndex(db: MemoryDb): boolean {
  dropMemoryIndex(db)
  createMemoryIndex(db)
  for (const row of readIndexableMemoryRows(db)) {
    const rid = asInteger(row.rid)
    if (rid === undefined) continue
    insertMemoryFtsRow(db, rid, memoryBody(asString(row.text) ?? "", parseTags(asString(row.tags))))
  }
  deleteMemoryMeta(db, META_MEMORIES_FTS_DIRTY)
  return true
}

function markMemoryIndexDirty(db: MemoryDb): void {
  try {
    writeMemoryMeta(db, META_MEMORIES_FTS_DIRTY, "1")
  } catch {

  }
}

export function reindexMemory(db: MemoryDb, id: string, previous?: { text: string; tags: string[] }): void {
  try {
    const row = readMemoryFtsSource(db, id)
    if (row === undefined) return
    const rid = asInteger(row.rid)
    if (rid === undefined) return
    if (previous !== undefined) deleteMemoryFtsRow(db, rid, memoryBody(previous.text, previous.tags))
    insertMemoryFtsRow(db, rid, memoryBody(asString(row.text) ?? "", parseTags(asString(row.tags))))
  } catch (error) {
    markMemoryIndexDirty(db)
    process.stderr.write(
      `ctrl: memories_fts update failed for ${id} — marked dirty for rebuild (${errorMessage(error)})\n`,
    )
  }
}

export function unindexMemory(db: MemoryDb, id: string): void {
  try {
    const row = readMemoryFtsSource(db, id)
    const rid = asInteger(row?.rid)
    if (row === undefined || rid === undefined) return
    if (readMemoryFtsRow(db, rid) === undefined) return
    deleteMemoryFtsRow(db, rid, memoryBody(asString(row.text) ?? "", parseTags(asString(row.tags))))
  } catch {
    markMemoryIndexDirty(db)
  }
}
