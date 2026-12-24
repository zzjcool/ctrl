import type { MemoryDb } from "./store-sqlite.ts"
import { withMemorySavepoint } from "./store-sqlite.ts"
import { asInteger, asString } from "./values.ts"

export const READING_POSITION_RETENTION_MS = 90 * 24 * 60 * 60 * 1000

export const READING_POSITION_ORIGIN_MAX_LENGTH = 64

export const SESSION_READ_POSITION_DDL = `
CREATE TABLE IF NOT EXISTS session_read_position (
  session_id TEXT PRIMARY KEY,
  anchor_seq INTEGER,
  offset_ratio REAL NOT NULL DEFAULT 0,
  scroll_ratio REAL,
  at_bottom INTEGER NOT NULL DEFAULT 0,
  revision INTEGER NOT NULL,
  origin_device TEXT NOT NULL DEFAULT '',
  origin_tab TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS session_read_position_updated ON session_read_position(updated_at);
`

export interface ReadingPositionAnchor {
  seq: number
  offsetRatio: number
}

export interface ReadingPositionOrigin {
  deviceId: string
  tabId: string
}

export interface ReadingPosition {
  sessionId: string
  revision: number
  anchor: { seq: number; offsetRatio: number } | null
  atBottom: boolean
  scrollRatio: number | null
  updatedAt: string | null
  origin: { deviceId: string; tabId: string }
}

export interface WriteReadingPositionInput {
  sessionId: string
  expectedRevision?: number
  anchor: { seq: number; offsetRatio: number } | null
  atBottom: boolean
  scrollRatio: number | null
  origin: { deviceId: string; tabId: string }
  now?: Date
}

export type WriteReadingPositionResult =
  | { kind: "saved"; position: ReadingPosition }
  | { kind: "unchanged"; position: ReadingPosition }
  | { kind: "conflict"; position: ReadingPosition }

export function ensureSessionReadPositionTable(db: MemoryDb): void {
  db.exec(SESSION_READ_POSITION_DDL)
}

export function emptyReadingPosition(sessionId: string): ReadingPosition {
  return {
    sessionId,
    revision: 0,
    anchor: null,
    atBottom: true,
    scrollRatio: null,
    updatedAt: null,
    origin: { deviceId: "", tabId: "" },
  }
}

function anchorFromRow(row: Record<string, unknown>): { seq: number; offsetRatio: number } | null {
  if (row.anchor_seq === null || row.anchor_seq === undefined) return null
  const seq = asInteger(row.anchor_seq)
  if (seq === undefined) return null
  const raw = row.offset_ratio
  const offsetRatio = typeof raw === "number" && Number.isFinite(raw) ? raw : 0
  return { seq, offsetRatio }
}

function readingPositionFromRow(row: Record<string, unknown>, sessionId: string): ReadingPosition {
  const rawScroll = row.scroll_ratio
  const scrollRatio = typeof rawScroll === "number" && Number.isFinite(rawScroll) ? rawScroll : null
  const rawRevision = asInteger(row.revision)
  return {
    sessionId: asString(row.session_id) ?? sessionId,
    revision: rawRevision === undefined ? 0 : rawRevision,
    anchor: anchorFromRow(row),
    atBottom: Number(row.at_bottom) !== 0,
    scrollRatio,
    updatedAt: typeof row.updated_at === "string" ? row.updated_at : null,
    origin: {
      deviceId: asString(row.origin_device) ?? "",
      tabId: asString(row.origin_tab) ?? "",
    },
  }
}

export function readReadingPosition(db: MemoryDb, sessionId: string): ReadingPosition | null {
  ensureSessionReadPositionTable(db)
  const row = db
    .prepare(
      "SELECT session_id, anchor_seq, offset_ratio, scroll_ratio, at_bottom, revision, " +
        "origin_device, origin_tab, updated_at FROM session_read_position WHERE session_id = ?",
    )
    .get(sessionId) as Record<string, unknown> | undefined
  if (row === undefined) return null
  return readingPositionFromRow(row, sessionId)
}

function invalid(message: string): never {
  throw new Error(message)
}

function validRatio(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) {
    invalid(`${field} must be a number between 0 and 1`)
  }
  return value
}

function validateOriginId(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim() === "" || value.length > READING_POSITION_ORIGIN_MAX_LENGTH) {
    invalid(`${field} must be a non-empty string of at most ${READING_POSITION_ORIGIN_MAX_LENGTH} characters`)
  }
  return value
}

function validateWriteInput(input: WriteReadingPositionInput): void {
  if (typeof input !== "object" || input === null) invalid("reading position input must be an object")
  if (typeof input.sessionId !== "string" || input.sessionId === "") invalid("sessionId must be a non-empty string")
  if (input.anchor !== null) {
    if (typeof input.anchor !== "object" || Array.isArray(input.anchor)) invalid("anchor must be null or an object")
    if (!Number.isInteger(input.anchor.seq) || input.anchor.seq < 0) invalid("anchor.seq must be a non-negative integer")
    validRatio(input.anchor.offsetRatio, "anchor.offsetRatio")
  }
  if (typeof input.atBottom !== "boolean") invalid("atBottom must be a boolean")
  if (input.scrollRatio !== null) validRatio(input.scrollRatio, "scrollRatio")
  if (typeof input.origin !== "object" || input.origin === null || Array.isArray(input.origin)) {
    invalid("origin must be an object")
  }
  validateOriginId(input.origin.deviceId, "origin.deviceId")
  validateOriginId(input.origin.tabId, "origin.tabId")
  if (input.expectedRevision !== undefined && (!Number.isInteger(input.expectedRevision) || input.expectedRevision < 0)) {
    invalid("expectedRevision must be a non-negative integer")
  }
  if (input.now !== undefined && (!(input.now instanceof Date) || !Number.isFinite(input.now.getTime()))) {
    invalid("now must be a valid Date")
  }
}

export function sameReadingPosition(
  position: ReadingPosition,
  input: Pick<WriteReadingPositionInput, "anchor" | "atBottom" | "scrollRatio">,
): boolean {
  if (position.atBottom !== input.atBottom) return false
  if (position.scrollRatio !== input.scrollRatio) return false
  if (position.anchor === null || input.anchor === null) return position.anchor === null && input.anchor === null
  return position.anchor.seq === input.anchor.seq && position.anchor.offsetRatio === input.anchor.offsetRatio
}

export function pruneReadingPositions(
  db: MemoryDb,
  maxAgeMs: number = READING_POSITION_RETENTION_MS,
  now: number = Date.now(),
): number {
  ensureSessionReadPositionTable(db)
  const cutoff = new Date(now - maxAgeMs).toISOString()
  const result = db.prepare("DELETE FROM session_read_position WHERE updated_at < ?").run(cutoff)
  return Number(result.changes)
}

export function writeReadingPosition(db: MemoryDb, input: WriteReadingPositionInput): WriteReadingPositionResult
export function writeReadingPosition(input: WriteReadingPositionInput & { db: MemoryDb }): WriteReadingPositionResult
export function writeReadingPosition(
  first: MemoryDb | (WriteReadingPositionInput & { db: MemoryDb }),
  second?: WriteReadingPositionInput,
): WriteReadingPositionResult {
  const db = second === undefined ? (first as WriteReadingPositionInput & { db: MemoryDb }).db : (first as MemoryDb)
  const input = second === undefined ? (first as WriteReadingPositionInput) : second
  validateWriteInput(input)
  if (db === undefined || db === null) invalid("db is required")
  ensureSessionReadPositionTable(db)
  const now = input.now ?? new Date()
  const updatedAt = now.toISOString()
  const normalizedAnchor = input.anchor === null ? null : { seq: input.anchor.seq, offsetRatio: input.anchor.offsetRatio }
  const result = withMemorySavepoint(db, "reading_position_write", () => {
    const existing = readReadingPosition(db, input.sessionId)
    if (existing !== null && sameReadingPosition(existing, input)) {
      return { kind: "unchanged" as const, position: existing }
    }
    const currentRevision = existing?.revision ?? 0
    if (input.expectedRevision !== undefined && input.expectedRevision !== currentRevision) {
      return { kind: "conflict" as const, position: existing ?? emptyReadingPosition(input.sessionId) }
    }
    const revision = currentRevision + 1
    db.prepare(
      "INSERT INTO session_read_position(session_id, anchor_seq, offset_ratio, scroll_ratio, at_bottom, " +
        "revision, origin_device, origin_tab, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) " +
        "ON CONFLICT(session_id) DO UPDATE SET anchor_seq = excluded.anchor_seq, offset_ratio = excluded.offset_ratio, " +
        "scroll_ratio = excluded.scroll_ratio, at_bottom = excluded.at_bottom, revision = excluded.revision, " +
        "origin_device = excluded.origin_device, origin_tab = excluded.origin_tab, updated_at = excluded.updated_at",
    ).run(
      input.sessionId,
      normalizedAnchor === null ? null : normalizedAnchor.seq,
      normalizedAnchor === null ? 0 : normalizedAnchor.offsetRatio,
      input.scrollRatio,
      input.atBottom ? 1 : 0,
      revision,
      input.origin.deviceId,
      input.origin.tabId,
      updatedAt,
    )
    const position: ReadingPosition = {
      sessionId: input.sessionId,
      revision,
      anchor: normalizedAnchor,
      atBottom: input.atBottom,
      scrollRatio: input.scrollRatio,
      updatedAt,
      origin: { deviceId: input.origin.deviceId, tabId: input.origin.tabId },
    }
    return { kind: "saved" as const, position }
  })
  if (result.kind === "saved") {
    try {
      pruneReadingPositions(db, READING_POSITION_RETENTION_MS, now.getTime())
    } catch {}
  }
  return result
}
