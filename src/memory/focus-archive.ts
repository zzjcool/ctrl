import { readMeta, writeMeta } from "./db.ts"
import { isFocusUnread } from "../kernel/focus/state.ts"
import { focusFromRow } from "./focus.ts"
import type { FocusItem } from "./focus.ts"
import {
  deleteFocusRow,
  ensureFocusArchiveShape,
  focusTableColumnNames,
  insertFocusArchiveRow,
  listArchiveCandidateRows,
  listPendingFocusSourceRows,
  listQuestionFocusIdRows,
  listScheduledFocusIdRows,
  readFocusArchiveRows,
  transaction,
  type MemoryDb,
} from "./store-focus.ts"
import { errorMessage } from "../shared/strings.ts"

export const FOCUS_ARCHIVE_TABLE = "focus_archive"

export const FOCUS_ARCHIVE_AFTER_DAYS = 30

export const FOCUS_ARCHIVE_LAST_AT = "focus_archive_last_at"

export const FOCUS_ARCHIVE_MIN_INTERVAL_MS = 24 * 60 * 60_000

export interface FocusArchiveResult {
  archived: string[]
  held: number
}

export function ensureFocusArchiveTable(db: MemoryDb): void {
  const names = focusTableColumnNames(db)
  if (names.length === 0) return
  ensureFocusArchiveShape(db, FOCUS_ARCHIVE_TABLE, names)
}

function toSqlValue(value: unknown): string | number | null {
  if (value === null || value === undefined) return null
  if (typeof value === "string" || typeof value === "number") return value
  if (typeof value === "bigint") return Number(value)
  if (typeof value === "boolean") return value ? 1 : 0
  return String(value)
}

function heldFocusIds(db: MemoryDb): Set<string> {
  const held = new Set<string>()
  const rows = listPendingFocusSourceRows(db)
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
  for (const row of listScheduledFocusIdRows(db)) {
    const id = row.id
    if (typeof id === "string" && id !== "") held.add(id)
  }
  for (const row of listQuestionFocusIdRows(db)) {
    const id = row.focus_id
    if (typeof id === "string" && id !== "") held.add(id)
  }
  return held
}

export function archiveSettledFocus(
  db: MemoryDb,
  opts: { now?: Date; olderThanDays?: number } = {},
): FocusArchiveResult {
  const now = opts.now ?? new Date()
  const days = opts.olderThanDays ?? FOCUS_ARCHIVE_AFTER_DAYS
  const cutoff = new Date(now.getTime() - days * 24 * 60 * 60_000).toISOString()
  ensureFocusArchiveTable(db)
  const columns = focusTableColumnNames(db)
  const held = heldFocusIds(db)
  const candidates = listArchiveCandidateRows(db, cutoff)
  const archived: string[] = []
  let heldCount = 0
  const archiveColumns = ["archived_at", ...columns]
  transaction(db, () => {
    for (const row of candidates) {
      const id = typeof row.id === "string" ? row.id : ""
      if (id === "") continue
      if (isFocusUnread(focusFromRow(row))) {
        heldCount += 1
        continue
      }
      if (held.has(id)) {
        heldCount += 1
        continue
      }
      insertFocusArchiveRow(db, FOCUS_ARCHIVE_TABLE, archiveColumns, [
        now.toISOString(),
        ...columns.map((name) => toSqlValue(row[name])),
      ])
      deleteFocusRow(db, id)
      archived.push(id)
    }
  })
  return { archived, held: heldCount }
}

export function archiveSettledFocusIfDue(
  db: MemoryDb,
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

export function sweepFocusArchive(db: MemoryDb | undefined): number {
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

export function listArchivedFocus(db: MemoryDb, limit = 50): FocusItem[] {
  ensureFocusArchiveTable(db)
  const rows = readFocusArchiveRows(db, FOCUS_ARCHIVE_TABLE, Math.max(1, Math.trunc(limit))) as unknown[]
  return rows.map((row) => focusFromRow(row))
}
