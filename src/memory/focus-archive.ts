import type { DatabaseSync } from "node:sqlite"
import { readMeta, writeMeta } from "./db.ts"
import { focusFromRow } from "./focus.ts"
import type { FocusItem } from "./focus.ts"
import { errorMessage } from "../shared/strings.ts"

export const FOCUS_ARCHIVE_TABLE = "focus_archive"

export const FOCUS_ARCHIVE_AFTER_DAYS = 30

export const FOCUS_ARCHIVE_LAST_AT = "focus_archive_last_at"

export const FOCUS_ARCHIVE_MIN_INTERVAL_MS = 24 * 60 * 60_000

export interface FocusArchiveResult {
  archived: string[]
  held: number
}

export function ensureFocusArchiveTable(db: DatabaseSync): void {
  const columns = db.prepare("PRAGMA table_info(focus)").all() as Array<Record<string, unknown>>
  if (columns.length === 0) return
  const names = columns.map((row) => String(row.name ?? "")).filter((name) => name !== "")
  db.exec(`CREATE TABLE IF NOT EXISTS ${FOCUS_ARCHIVE_TABLE} (archived_at TEXT NOT NULL)`)
  const existing = new Set(
    (db.prepare(`PRAGMA table_info(${FOCUS_ARCHIVE_TABLE})`).all() as Array<Record<string, unknown>>).map((row) =>
      String(row.name ?? ""),
    ),
  )
  for (const name of names) {
    if (!existing.has(name)) db.exec(`ALTER TABLE ${FOCUS_ARCHIVE_TABLE} ADD COLUMN ${name} TEXT`)
  }
  db.exec(`CREATE INDEX IF NOT EXISTS focus_archive_at ON ${FOCUS_ARCHIVE_TABLE}(archived_at)`)
}

function toSqlValue(value: unknown): string | number | null {
  if (value === null || value === undefined) return null
  if (typeof value === "string" || typeof value === "number") return value
  if (typeof value === "bigint") return Number(value)
  if (typeof value === "boolean") return value ? 1 : 0
  return String(value)
}

function focusColumns(db: DatabaseSync): string[] {
  return (db.prepare("PRAGMA table_info(focus)").all() as Array<Record<string, unknown>>)
    .map((row) => String(row.name ?? ""))
    .filter((name) => name !== "")
}

function heldFocusIds(db: DatabaseSync): Set<string> {
  const held = new Set<string>()
  const rows = db
    .prepare("SELECT id, parent, blocked_by, schedule FROM focus WHERE state IS NULL OR (state <> 'done' AND state <> 'dropped')")
    .all() as Array<Record<string, unknown>>
  for (const row of rows) {
    const parent = row.parent
    if (typeof parent === "string" && parent !== "") held.add(parent)
    const refs = typeof row.blocked_by === "string" ? row.blocked_by : ""
    if (refs === "") continue
    let parsed: unknown
    try {
      parsed = JSON.parse(refs)
    } catch {
      continue
    }
    if (!Array.isArray(parsed)) continue
    for (const ref of parsed) {
      if (typeof ref !== "object" || ref === null) continue
      const entry = ref as { kind?: unknown; id?: unknown }
      if (entry.kind === "focus" && typeof entry.id === "string" && entry.id !== "") held.add(entry.id)
    }
  }
  const scheduled = db
    .prepare("SELECT id FROM focus WHERE schedule IS NOT NULL AND trim(schedule) <> ''")
    .all() as Array<Record<string, unknown>>
  for (const row of scheduled) {
    const id = row.id
    if (typeof id === "string" && id !== "") held.add(id)
  }
  return held
}

export function archiveSettledFocus(
  db: DatabaseSync,
  opts: { now?: Date; olderThanDays?: number } = {},
): FocusArchiveResult {
  const now = opts.now ?? new Date()
  const days = opts.olderThanDays ?? FOCUS_ARCHIVE_AFTER_DAYS
  const cutoff = new Date(now.getTime() - days * 24 * 60 * 60_000).toISOString()
  ensureFocusArchiveTable(db)
  const columns = focusColumns(db)
  const held = heldFocusIds(db)
  const candidates = db
    .prepare(
      "SELECT * FROM focus WHERE (state = 'done' OR state = 'dropped') AND updated_at IS NOT NULL AND updated_at <> '' AND updated_at < ?",
    )
    .all(cutoff) as Array<Record<string, unknown>>
  const archived: string[] = []
  let heldCount = 0
  const insert = db.prepare(
    `INSERT INTO ${FOCUS_ARCHIVE_TABLE}(${["archived_at", ...columns].join(", ")}) VALUES (${["?", ...columns.map(() => "?")].join(", ")})`,
  )
  const remove = db.prepare("DELETE FROM focus WHERE id = ?")
  db.exec("BEGIN")
  try {
    for (const row of candidates) {
      const id = typeof row.id === "string" ? row.id : ""
      if (id === "") continue
      if (held.has(id)) {
        heldCount += 1
        continue
      }
      insert.run(now.toISOString(), ...columns.map((name) => toSqlValue(row[name])))
      remove.run(id)
      archived.push(id)
    }
    db.exec("COMMIT")
  } catch (error) {
    db.exec("ROLLBACK")
    throw error
  }
  return { archived, held: heldCount }
}

export function archiveSettledFocusIfDue(
  db: DatabaseSync,
  opts: { now?: Date; minIntervalMs?: number } = {},
): FocusArchiveResult | undefined {
  const now = opts.now ?? new Date()
  const gap = opts.minIntervalMs ?? FOCUS_ARCHIVE_MIN_INTERVAL_MS
  const last = readMeta(db, FOCUS_ARCHIVE_LAST_AT)
  const lastAt = last === undefined ? undefined : Date.parse(last)
  if (lastAt !== undefined && Number.isFinite(lastAt) && now.getTime() - lastAt < gap) return undefined
  const result = archiveSettledFocus(db, { now })
  writeMeta(db, FOCUS_ARCHIVE_LAST_AT, now.toISOString())
  return result
}

export function sweepFocusArchive(db: DatabaseSync | undefined): number {
  if (db === undefined) return 0
  try {
    const result = archiveSettledFocusIfDue(db)
    const moved = result === undefined ? 0 : result.archived.length
    if (moved > 0) process.stderr.write(`ctrl: archived ${moved} settled focus item(s)\n`)
    return moved
  } catch (error) {
    const reason = errorMessage(error)
    process.stderr.write(`ctrl: could not archive the settled focus items: ${reason}\n`)
    return 0
  }
}

export function listArchivedFocus(db: DatabaseSync, limit = 50): FocusItem[] {
  ensureFocusArchiveTable(db)
  const rows = db
    .prepare(`SELECT * FROM ${FOCUS_ARCHIVE_TABLE} ORDER BY archived_at DESC, rowid DESC LIMIT ?`)
    .all(Math.max(1, Math.trunc(limit))) as unknown[]
  return rows.map((row) => focusFromRow(row))
}
