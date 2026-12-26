import type { MemoryDb } from "./store-sqlite.ts"
import { withMemorySavepoint } from "./store-sqlite.ts"
import {
  emptyReadingPosition,
  invalid,
  isOwnerActive,
  normalizeFields,
  nowMsOf,
  readingPositionFromRow,
  sameReadingPosition,
  validateClaimInput,
  validateOwnedWriteInput,
  validateReleaseInput,
  validateRenewInput,
  validateWriteInput,
} from "./read-position-fields.ts"
import type {
  AcquireReadingPositionInput,
  ClaimReadingPositionInput,
  NormalizedReadingPositionFields,
  ReadingPosition,
  ReleaseReadingPositionInput,
  RenewReadingPositionInput,
  WriteOwnedReadingPositionInput,
  WriteReadingPositionInput,
} from "./read-position-fields.ts"

export { READING_POSITION_ORIGIN_MAX_LENGTH, READING_POSITION_OWNER_MAX_LENGTH } from "./read-position-fields.ts"
export { emptyReadingPosition, sameReadingPosition } from "./read-position-fields.ts"
export type {
  AcquireReadingPositionInput,
  ClaimReadingPositionInput,
  ReadingPosition,
  ReadingPositionAnchor,
  ReadingPositionFields,
  ReadingPositionOrigin,
  ReleaseReadingPositionInput,
  RenewReadingPositionInput,
  WriteOwnedReadingPositionInput,
  WriteReadingPositionInput,
} from "./read-position-fields.ts"

export const READING_POSITION_RETENTION_MS = 90 * 24 * 60 * 60 * 1000

export const READING_POSITION_LEASE_MS = 12_000

export const SESSION_READ_POSITION_DDL = `
CREATE TABLE IF NOT EXISTS session_read_position (
  session_id TEXT PRIMARY KEY,
  anchor_seq INTEGER,
  seen_through_seq INTEGER,
  offset_ratio REAL NOT NULL DEFAULT 0,
  scroll_ratio REAL,
  at_bottom INTEGER NOT NULL DEFAULT 0,
  revision INTEGER NOT NULL,
  origin_device TEXT NOT NULL DEFAULT '',
  origin_tab TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL,
  owner_id TEXT NOT NULL DEFAULT '',
  owner_epoch INTEGER NOT NULL DEFAULT 0,
  owner_since TEXT,
  owner_heartbeat_at TEXT,
  owner_lease_expires_at TEXT
);

CREATE INDEX IF NOT EXISTS session_read_position_updated ON session_read_position(updated_at);
`

const OWNER_COLUMN_DEFS: ReadonlyArray<readonly [string, string]> = [
  ["owner_id", "TEXT NOT NULL DEFAULT ''"],
  ["owner_epoch", "INTEGER NOT NULL DEFAULT 0"],
  ["owner_since", "TEXT"],
  ["owner_heartbeat_at", "TEXT"],
  ["owner_lease_expires_at", "TEXT"],
]

const EXTRA_COLUMN_DEFS: ReadonlyArray<readonly [string, string]> = [["seen_through_seq", "INTEGER"]]

export type ReadingPositionDenialReason = "owner-active" | "stale-owner" | "expired"

export type WriteReadingPositionResult =
  | { kind: "saved"; position: ReadingPosition }
  | { kind: "unchanged"; position: ReadingPosition }
  | { kind: "conflict"; position: ReadingPosition; reason: "revision" }

export type ReadingPositionResult =
  | { kind: "saved"; position: ReadingPosition }
  | { kind: "ownership"; position: ReadingPosition }
  | { kind: "unchanged"; position: ReadingPosition }
  | { kind: "conflict"; position: ReadingPosition; reason: "revision" }
  | { kind: "denied"; position: ReadingPosition; reason: ReadingPositionDenialReason }

interface OwnerFields {
  ownerId: string
  ownerEpoch: number
  ownerSince: string | null
  ownerHeartbeatAt: string | null
  ownerLeaseExpiresAt: string | null
}

interface LoadedReadingPosition {
  position: ReadingPosition
  rawUpdatedAt: string
}

export function ensureSessionReadPositionTable(db: MemoryDb): void {
  db.exec(SESSION_READ_POSITION_DDL)
  const columns = db.prepare("PRAGMA table_info(session_read_position)").all() as Array<Record<string, unknown>>
  const existing = new Set(columns.map((row) => String(row.name ?? "")))
  for (const [name, definition] of [...OWNER_COLUMN_DEFS, ...EXTRA_COLUMN_DEFS]) {
    if (!existing.has(name)) db.exec(`ALTER TABLE session_read_position ADD COLUMN ${name} ${definition}`)
  }
}

export function migrateReadingPositionSeenAnchor(db: MemoryDb): void {
  ensureSessionReadPositionTable(db)
  db.prepare(
    "UPDATE session_read_position SET seen_through_seq = anchor_seq " +
      "WHERE seen_through_seq IS NULL AND anchor_seq IS NOT NULL",
  ).run()
}

function loadReadingPosition(db: MemoryDb, sessionId: string, nowMs: number): LoadedReadingPosition | null {
  const row = db
    .prepare(
      "SELECT session_id, anchor_seq, seen_through_seq, offset_ratio, scroll_ratio, at_bottom, revision, " +
        "origin_device, origin_tab, updated_at, owner_id, owner_epoch, owner_since, " +
        "owner_heartbeat_at, owner_lease_expires_at FROM session_read_position WHERE session_id = ?",
    )
    .get(sessionId) as Record<string, unknown> | undefined
  if (row === undefined) return null
  const rawUpdatedAt = typeof row.updated_at === "string" ? row.updated_at : ""
  return { position: readingPositionFromRow(row, sessionId, nowMs), rawUpdatedAt }
}

export function readReadingPosition(
  db: MemoryDb,
  sessionId: string,
  now: Date | number = new Date(),
): ReadingPosition | null {
  ensureSessionReadPositionTable(db)
  const loaded = loadReadingPosition(db, sessionId, nowMsOf(now))
  return loaded === null ? null : loaded.position
}

function ownerFieldsOf(position: ReadingPosition): OwnerFields {
  return {
    ownerId: position.ownerId,
    ownerEpoch: position.ownerEpoch,
    ownerSince: position.ownerSince,
    ownerHeartbeatAt: position.ownerHeartbeatAt,
    ownerLeaseExpiresAt: position.ownerLeaseExpiresAt,
  }
}

function withOwner(base: ReadingPosition, owner: OwnerFields, nowMs: number): ReadingPosition {
  return {
    ...base,
    anchor: base.anchor === null ? null : { seq: base.anchor.seq, offsetRatio: base.anchor.offsetRatio },
    origin: { deviceId: base.origin.deviceId, tabId: base.origin.tabId },
    ...owner,
    ownerActive: isOwnerActive(owner.ownerId, owner.ownerLeaseExpiresAt, nowMs),
  }
}

function savedPosition(
  sessionId: string,
  revision: number,
  updatedAt: string,
  fields: NormalizedReadingPositionFields,
  owner: OwnerFields,
  nowMs: number,
): ReadingPosition {
  return withOwner(
    {
      sessionId,
      revision,
      anchor: fields.anchor === null ? null : { seq: fields.anchor.seq, offsetRatio: fields.anchor.offsetRatio },
      atBottom: fields.atBottom,
      scrollRatio: fields.scrollRatio,
      updatedAt,
      origin: { deviceId: fields.origin.deviceId, tabId: fields.origin.tabId },
      seenThroughSeq: fields.seenThroughSeq,
      ownerId: "",
      ownerEpoch: 0,
      ownerSince: null,
      ownerHeartbeatAt: null,
      ownerLeaseExpiresAt: null,
      ownerActive: false,
    },
    owner,
    nowMs,
  )
}

function insertOwnershipRow(db: MemoryDb, sessionId: string, owner: OwnerFields, updatedAt: string): void {
  db.prepare(
    "INSERT INTO session_read_position(session_id, anchor_seq, seen_through_seq, offset_ratio, scroll_ratio, " +
      "at_bottom, revision, origin_device, origin_tab, updated_at, owner_id, owner_epoch, owner_since, " +
      "owner_heartbeat_at, owner_lease_expires_at) VALUES (?, NULL, NULL, 0, NULL, 1, 0, '', '', ?, ?, ?, ?, ?, ?)",
  ).run(
    sessionId,
    updatedAt,
    owner.ownerId,
    owner.ownerEpoch,
    owner.ownerSince,
    owner.ownerHeartbeatAt,
    owner.ownerLeaseExpiresAt,
  )
}

function updateOwnershipRow(db: MemoryDb, sessionId: string, owner: OwnerFields): void {
  db.prepare(
    "UPDATE session_read_position SET owner_id = ?, owner_epoch = ?, owner_since = ?, " +
      "owner_heartbeat_at = ?, owner_lease_expires_at = ? WHERE session_id = ?",
  ).run(
    owner.ownerId,
    owner.ownerEpoch,
    owner.ownerSince,
    owner.ownerHeartbeatAt,
    owner.ownerLeaseExpiresAt,
    sessionId,
  )
}

function clearOwnershipRow(db: MemoryDb, sessionId: string, ownerEpoch: number): void {
  db.prepare(
    "UPDATE session_read_position SET owner_id = '', owner_epoch = ?, owner_since = NULL, " +
      "owner_heartbeat_at = NULL, owner_lease_expires_at = NULL WHERE session_id = ?",
  ).run(ownerEpoch, sessionId)
}

function upsertSavedRow(db: MemoryDb, position: ReadingPosition): void {
  const anchor = position.anchor
  db.prepare(
    "INSERT INTO session_read_position(session_id, anchor_seq, seen_through_seq, offset_ratio, scroll_ratio, " +
      "at_bottom, revision, origin_device, origin_tab, updated_at, owner_id, owner_epoch, owner_since, " +
      "owner_heartbeat_at, owner_lease_expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
      "ON CONFLICT(session_id) DO UPDATE SET anchor_seq = excluded.anchor_seq, " +
      "seen_through_seq = excluded.seen_through_seq, offset_ratio = excluded.offset_ratio, " +
      "scroll_ratio = excluded.scroll_ratio, at_bottom = excluded.at_bottom, revision = excluded.revision, " +
      "origin_device = excluded.origin_device, origin_tab = excluded.origin_tab, " +
      "updated_at = excluded.updated_at, owner_id = excluded.owner_id, " +
      "owner_epoch = excluded.owner_epoch, owner_since = excluded.owner_since, " +
      "owner_heartbeat_at = excluded.owner_heartbeat_at, owner_lease_expires_at = excluded.owner_lease_expires_at",
  ).run(
    position.sessionId,
    anchor === null ? null : anchor.seq,
    position.seenThroughSeq,
    anchor === null ? 0 : anchor.offsetRatio,
    position.scrollRatio,
    position.atBottom ? 1 : 0,
    position.revision,
    position.origin.deviceId,
    position.origin.tabId,
    position.updatedAt ?? "",
    position.ownerId,
    position.ownerEpoch,
    position.ownerSince,
    position.ownerHeartbeatAt,
    position.ownerLeaseExpiresAt,
  )
}

function stampOf(now: Date): { nowIso: string; leaseIso: string; nowMs: number } {
  const nowMs = now.getTime()
  return {
    nowIso: now.toISOString(),
    leaseIso: new Date(nowMs + READING_POSITION_LEASE_MS).toISOString(),
    nowMs,
  }
}

function persistedOwnership(
  db: MemoryDb,
  sessionId: string,
  loaded: LoadedReadingPosition | null,
  owner: OwnerFields,
  updatedAt: string,
): void {
  if (loaded === null) insertOwnershipRow(db, sessionId, owner, updatedAt)
  else updateOwnershipRow(db, sessionId, owner)
}

function saveOwnedChange(
  db: MemoryDb,
  sessionId: string,
  current: ReadingPosition | undefined,
  normalized: NormalizedReadingPositionFields,
  owner: OwnerFields,
  nowIso: string,
  nowMs: number,
): { kind: "saved"; position: ReadingPosition } {
  const revision = (current?.revision ?? 0) + 1
  const saved = savedPosition(sessionId, revision, nowIso, normalized, owner, nowMs)
  upsertSavedRow(db, saved)
  return { kind: "saved", position: saved }
}

function pruneAfterSave(db: MemoryDb, nowMs: number): void {
  try {
    pruneReadingPositions(db, READING_POSITION_RETENTION_MS, nowMs)
  } catch {}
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

export function claimReadingPosition(db: MemoryDb, input: ClaimReadingPositionInput): ReadingPositionResult {
  validateClaimInput(input)
  if (db === undefined || db === null) invalid("db is required")
  ensureSessionReadPositionTable(db)
  const now = input.now ?? new Date()
  const { nowIso, leaseIso, nowMs } = stampOf(now)
  const normalized = input.position === undefined ? undefined : normalizeFields(input.position)
  const outcome = withMemorySavepoint(db, "reading_position_claim", () => {
    const loaded = loadReadingPosition(db, input.sessionId, nowMs)
    const current = loaded?.position
    const sameActive =
      current !== undefined &&
      current.ownerId === input.ownerId &&
      isOwnerActive(current.ownerId, current.ownerLeaseExpiresAt, nowMs)
    const owner: OwnerFields = sameActive
      ? {
          ownerId: input.ownerId,
          ownerEpoch: current.ownerEpoch,
          ownerSince: current.ownerSince,
          ownerHeartbeatAt: nowIso,
          ownerLeaseExpiresAt: leaseIso,
        }
      : {
          ownerId: input.ownerId,
          ownerEpoch: (current?.ownerEpoch ?? 0) + 1,
          ownerSince: nowIso,
          ownerHeartbeatAt: nowIso,
          ownerLeaseExpiresAt: leaseIso,
        }
    const baseline = current ?? emptyReadingPosition(input.sessionId)
    if (normalized !== undefined && (current === undefined || !sameReadingPosition(current, normalized))) {
      return saveOwnedChange(db, input.sessionId, current, normalized, owner, nowIso, nowMs)
    }
    persistedOwnership(db, input.sessionId, loaded, owner, loaded?.rawUpdatedAt ?? nowIso)
    return { kind: "ownership" as const, position: withOwner(baseline, owner, nowMs) }
  })
  if (outcome.kind === "saved") pruneAfterSave(db, nowMs)
  return outcome
}

export function acquireReadingPosition(db: MemoryDb, input: AcquireReadingPositionInput): ReadingPositionResult {
  validateClaimInput(input)
  if (db === undefined || db === null) invalid("db is required")
  ensureSessionReadPositionTable(db)
  const now = input.now ?? new Date()
  const { nowIso, leaseIso, nowMs } = stampOf(now)
  const normalized = input.position === undefined ? undefined : normalizeFields(input.position)
  const outcome = withMemorySavepoint(db, "reading_position_acquire", () => {
    const loaded = loadReadingPosition(db, input.sessionId, nowMs)
    const current = loaded?.position
    const active = current !== undefined && current.ownerActive
    if (active && current.ownerId !== input.ownerId) {
      return { kind: "denied" as const, position: current, reason: "owner-active" as const }
    }
    const owner: OwnerFields = active
      ? {
          ownerId: input.ownerId,
          ownerEpoch: current.ownerEpoch,
          ownerSince: current.ownerSince,
          ownerHeartbeatAt: nowIso,
          ownerLeaseExpiresAt: leaseIso,
        }
      : {
          ownerId: input.ownerId,
          ownerEpoch: (current?.ownerEpoch ?? 0) + 1,
          ownerSince: nowIso,
          ownerHeartbeatAt: nowIso,
          ownerLeaseExpiresAt: leaseIso,
        }
    const baseline = current ?? emptyReadingPosition(input.sessionId)
    if (normalized !== undefined && (current === undefined || !sameReadingPosition(current, normalized))) {
      return saveOwnedChange(db, input.sessionId, current, normalized, owner, nowIso, nowMs)
    }
    persistedOwnership(db, input.sessionId, loaded, owner, loaded?.rawUpdatedAt ?? nowIso)
    return { kind: "ownership" as const, position: withOwner(baseline, owner, nowMs) }
  })
  if (outcome.kind === "saved") pruneAfterSave(db, nowMs)
  return outcome
}

export function renewReadingPosition(db: MemoryDb, input: RenewReadingPositionInput): ReadingPositionResult {
  validateRenewInput(input)
  if (db === undefined || db === null) invalid("db is required")
  ensureSessionReadPositionTable(db)
  const now = input.now ?? new Date()
  const { nowIso, leaseIso, nowMs } = stampOf(now)
  const normalized = input.position === undefined ? undefined : normalizeFields(input.position)
  const outcome = withMemorySavepoint(db, "reading_position_renew", () => {
    const loaded = loadReadingPosition(db, input.sessionId, nowMs)
    const current = loaded?.position
    const empty = current ?? emptyReadingPosition(input.sessionId)
    if (
      current === undefined ||
      current.ownerId === "" ||
      current.ownerId !== input.ownerId ||
      current.ownerEpoch !== input.ownerEpoch
    ) {
      return { kind: "denied" as const, position: empty, reason: "stale-owner" as const }
    }
    if (!isOwnerActive(current.ownerId, current.ownerLeaseExpiresAt, nowMs)) {
      return { kind: "denied" as const, position: current, reason: "expired" as const }
    }
    const owner: OwnerFields = {
      ...ownerFieldsOf(current),
      ownerHeartbeatAt: nowIso,
      ownerLeaseExpiresAt: leaseIso,
    }
    if (normalized !== undefined && !sameReadingPosition(current, normalized)) {
      if (input.expectedRevision !== undefined && input.expectedRevision !== current.revision) {
        return { kind: "conflict" as const, position: current, reason: "revision" as const }
      }
      return saveOwnedChange(db, input.sessionId, current, normalized, owner, nowIso, nowMs)
    }
    updateOwnershipRow(db, input.sessionId, owner)
    return { kind: "unchanged" as const, position: withOwner(current, owner, nowMs) }
  })
  if (outcome.kind === "saved") pruneAfterSave(db, nowMs)
  return outcome
}

export function releaseReadingPosition(db: MemoryDb, input: ReleaseReadingPositionInput): ReadingPositionResult {
  validateReleaseInput(input)
  if (db === undefined || db === null) invalid("db is required")
  ensureSessionReadPositionTable(db)
  const now = input.now ?? new Date()
  const nowMs = now.getTime()
  return withMemorySavepoint(db, "reading_position_release", () => {
    const loaded = loadReadingPosition(db, input.sessionId, nowMs)
    const current = loaded?.position
    const empty = current ?? emptyReadingPosition(input.sessionId)
    if (
      current === undefined ||
      current.ownerId === "" ||
      current.ownerId !== input.ownerId ||
      current.ownerEpoch !== input.ownerEpoch
    ) {
      return { kind: "denied" as const, position: empty, reason: "stale-owner" as const }
    }
    clearOwnershipRow(db, input.sessionId, current.ownerEpoch)
    return {
      kind: "ownership" as const,
      position: {
        ...current,
        ownerId: "",
        ownerEpoch: current.ownerEpoch,
        ownerSince: null,
        ownerHeartbeatAt: null,
        ownerLeaseExpiresAt: null,
        ownerActive: false,
      },
    }
  })
}

export function writeOwnedReadingPosition(
  db: MemoryDb,
  input: WriteOwnedReadingPositionInput,
): ReadingPositionResult {
  validateOwnedWriteInput(input)
  if (db === undefined || db === null) invalid("db is required")
  ensureSessionReadPositionTable(db)
  const now = input.now ?? new Date()
  const { nowIso, leaseIso, nowMs } = stampOf(now)
  const normalized = normalizeFields(input)
  const outcome = withMemorySavepoint(db, "reading_position_owned_write", () => {
    const loaded = loadReadingPosition(db, input.sessionId, nowMs)
    const current = loaded?.position
    const empty = current ?? emptyReadingPosition(input.sessionId)
    if (
      current === undefined ||
      current.ownerId === "" ||
      current.ownerId !== input.ownerId ||
      current.ownerEpoch !== input.ownerEpoch
    ) {
      return { kind: "denied" as const, position: empty, reason: "stale-owner" as const }
    }
    if (!isOwnerActive(current.ownerId, current.ownerLeaseExpiresAt, nowMs)) {
      return { kind: "denied" as const, position: current, reason: "expired" as const }
    }
    const owner: OwnerFields = {
      ...ownerFieldsOf(current),
      ownerHeartbeatAt: nowIso,
      ownerLeaseExpiresAt: leaseIso,
    }
    if (sameReadingPosition(current, normalized)) {
      updateOwnershipRow(db, input.sessionId, owner)
      return { kind: "unchanged" as const, position: withOwner(current, owner, nowMs) }
    }
    if (input.expectedRevision !== undefined && input.expectedRevision !== current.revision) {
      return { kind: "conflict" as const, position: current, reason: "revision" as const }
    }
    return saveOwnedChange(db, input.sessionId, current, normalized, owner, nowIso, nowMs)
  })
  if (outcome.kind === "saved") pruneAfterSave(db, nowMs)
  return outcome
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
  const { nowIso, leaseIso, nowMs } = stampOf(now)
  const normalized = normalizeFields(input)
  const outcome = withMemorySavepoint(db, "reading_position_write", () => {
    const loaded = loadReadingPosition(db, input.sessionId, nowMs)
    const current = loaded?.position
    if (current !== undefined && sameReadingPosition(current, normalized)) {
      return { kind: "unchanged" as const, position: current }
    }
    const currentRevision = current?.revision ?? 0
    if (input.expectedRevision !== undefined && input.expectedRevision !== currentRevision) {
      return {
        kind: "conflict" as const,
        position: current ?? emptyReadingPosition(input.sessionId),
        reason: "revision" as const,
      }
    }
    const derivedOwnerId = `${normalized.origin.deviceId}:${normalized.origin.tabId}`
    const sameActive = current !== undefined && current.ownerActive && current.ownerId === derivedOwnerId
    const owner: OwnerFields = sameActive
      ? {
          ownerId: derivedOwnerId,
          ownerEpoch: current.ownerEpoch,
          ownerSince: current.ownerSince,
          ownerHeartbeatAt: nowIso,
          ownerLeaseExpiresAt: leaseIso,
        }
      : {
          ownerId: derivedOwnerId,
          ownerEpoch: (current?.ownerEpoch ?? 0) + 1,
          ownerSince: nowIso,
          ownerHeartbeatAt: nowIso,
          ownerLeaseExpiresAt: leaseIso,
        }
    return saveOwnedChange(db, input.sessionId, current, normalized, owner, nowIso, nowMs)
  })
  if (outcome.kind === "saved") pruneAfterSave(db, nowMs)
  return outcome
}
