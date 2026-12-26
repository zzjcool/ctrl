import { asInteger, asString } from "./values.ts"

export const READING_POSITION_ORIGIN_MAX_LENGTH = 64

export const READING_POSITION_OWNER_MAX_LENGTH = 160

export interface ReadingPositionAnchor {
  seq: number
  offsetRatio: number
}

export interface ReadingPositionOrigin {
  deviceId: string
  tabId: string
}

export interface ReadingPositionFields {
  anchor: { seq: number; offsetRatio: number } | null
  atBottom: boolean
  scrollRatio: number | null
  origin: { deviceId: string; tabId: string }
  seenThroughSeq?: number | null
}

export interface NormalizedReadingPositionFields extends ReadingPositionFields {
  seenThroughSeq: number | null
}

export interface ReadingPosition extends ReadingPositionFields {
  sessionId: string
  revision: number
  updatedAt: string | null
  seenThroughSeq: number | null
  ownerId: string
  ownerEpoch: number
  ownerSince: string | null
  ownerHeartbeatAt: string | null
  ownerLeaseExpiresAt: string | null
  ownerActive: boolean
}

export interface WriteReadingPositionInput extends ReadingPositionFields {
  sessionId: string
  expectedRevision?: number
  now?: Date
}

export interface WriteOwnedReadingPositionInput extends ReadingPositionFields {
  sessionId: string
  ownerId: string
  ownerEpoch: number
  expectedRevision?: number
  now?: Date
}

export interface ClaimReadingPositionInput {
  sessionId: string
  ownerId: string
  position?: ReadingPositionFields
  now?: Date
}

export interface AcquireReadingPositionInput {
  sessionId: string
  ownerId: string
  position?: ReadingPositionFields
  now?: Date
}

export interface RenewReadingPositionInput {
  sessionId: string
  ownerId: string
  ownerEpoch: number
  position?: ReadingPositionFields
  expectedRevision?: number
  now?: Date
}

export interface ReleaseReadingPositionInput {
  sessionId: string
  ownerId: string
  ownerEpoch: number
  now?: Date
}

export function seenThroughOf(anchor: { seq: number } | null, value: number | null | undefined): number | null {
  if (value !== undefined) return value
  return anchor === null ? null : anchor.seq
}

export function sameReadingPosition(
  position: Pick<ReadingPosition, "anchor" | "atBottom" | "scrollRatio"> & { seenThroughSeq?: number | null },
  input: Pick<ReadingPositionFields, "anchor" | "atBottom" | "scrollRatio" | "seenThroughSeq">,
): boolean {
  if (position.atBottom !== input.atBottom) return false
  if (position.scrollRatio !== input.scrollRatio) return false
  if (seenThroughOf(position.anchor, position.seenThroughSeq) !== seenThroughOf(input.anchor, input.seenThroughSeq)) {
    return false
  }
  if (position.anchor === null || input.anchor === null) return position.anchor === null && input.anchor === null
  return position.anchor.seq === input.anchor.seq && position.anchor.offsetRatio === input.anchor.offsetRatio
}

export function invalid(message: string): never {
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

export function validateSeenThroughSeq(value: unknown): void {
  if (value === undefined || value === null) return
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    invalid("seenThroughSeq must be null or a non-negative integer")
  }
}

function validateSessionId(value: unknown): string {
  if (typeof value !== "string" || value === "") invalid("sessionId must be a non-empty string")
  return value
}

function validateOwnerId(value: unknown): string {
  if (typeof value !== "string" || value.trim() === "" || value.length > READING_POSITION_OWNER_MAX_LENGTH) {
    invalid(`ownerId must be a non-empty string of at most ${READING_POSITION_OWNER_MAX_LENGTH} characters`)
  }
  return value
}

function validateOwnerEpoch(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    invalid("ownerEpoch must be a non-negative integer")
  }
  return value
}

function validateNow(now: Date | undefined): void {
  if (now !== undefined && (!(now instanceof Date) || !Number.isFinite(now.getTime()))) {
    invalid("now must be a valid Date")
  }
}

function validateExpectedRevision(value: number | undefined): void {
  if (value !== undefined && (!Number.isInteger(value) || value < 0)) {
    invalid("expectedRevision must be a non-negative integer")
  }
}

export function validatePositionFields(input: ReadingPositionFields): void {
  if (typeof input !== "object" || input === null) invalid("reading position input must be an object")
  if (input.anchor !== null) {
    if (typeof input.anchor !== "object" || input.anchor === null || Array.isArray(input.anchor)) {
      invalid("anchor must be null or an object")
    }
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
  validateSeenThroughSeq(input.seenThroughSeq)
}

function validatePositionBlock(position: ReadingPositionFields | undefined): void {
  if (position === undefined) return
  if (typeof position !== "object" || position === null) invalid("position must be an object")
  validatePositionFields(position)
}

export function validateWriteInput(input: WriteReadingPositionInput): void {
  if (typeof input !== "object" || input === null) invalid("reading position input must be an object")
  validateSessionId(input.sessionId)
  validatePositionFields(input)
  validateExpectedRevision(input.expectedRevision)
  validateNow(input.now)
}

export function validateClaimInput(input: ClaimReadingPositionInput | AcquireReadingPositionInput): void {
  if (typeof input !== "object" || input === null) invalid("reading position input must be an object")
  validateSessionId(input.sessionId)
  validateOwnerId(input.ownerId)
  validatePositionBlock(input.position)
  validateNow(input.now)
}

export function validateRenewInput(input: RenewReadingPositionInput): void {
  if (typeof input !== "object" || input === null) invalid("reading position input must be an object")
  validateSessionId(input.sessionId)
  validateOwnerId(input.ownerId)
  validateOwnerEpoch(input.ownerEpoch)
  validatePositionBlock(input.position)
  validateExpectedRevision(input.expectedRevision)
  validateNow(input.now)
}

export function validateReleaseInput(input: ReleaseReadingPositionInput): void {
  if (typeof input !== "object" || input === null) invalid("reading position input must be an object")
  validateSessionId(input.sessionId)
  validateOwnerId(input.ownerId)
  validateOwnerEpoch(input.ownerEpoch)
  validateNow(input.now)
}

export function validateOwnedWriteInput(input: WriteOwnedReadingPositionInput): void {
  if (typeof input !== "object" || input === null) invalid("reading position input must be an object")
  validateSessionId(input.sessionId)
  validateOwnerId(input.ownerId)
  validateOwnerEpoch(input.ownerEpoch)
  validatePositionFields(input)
  validateExpectedRevision(input.expectedRevision)
  validateNow(input.now)
}

export function normalizeFields(input: ReadingPositionFields): NormalizedReadingPositionFields {
  validateSeenThroughSeq(input.seenThroughSeq)
  const anchor = input.anchor === null ? null : { seq: input.anchor.seq, offsetRatio: input.anchor.offsetRatio }
  return {
    anchor,
    atBottom: input.atBottom,
    scrollRatio: input.scrollRatio,
    origin: { deviceId: input.origin.deviceId, tabId: input.origin.tabId },
    seenThroughSeq: seenThroughOf(anchor, input.seenThroughSeq),
  }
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
    seenThroughSeq: null,
    ownerId: "",
    ownerEpoch: 0,
    ownerSince: null,
    ownerHeartbeatAt: null,
    ownerLeaseExpiresAt: null,
    ownerActive: false,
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

function nullableText(row: Record<string, unknown>, key: string): string | null {
  const value = row[key]
  return typeof value === "string" && value !== "" ? value : null
}

function seenThroughFromRow(row: Record<string, unknown>): number | null {
  if (row.seen_through_seq === null || row.seen_through_seq === undefined) return null
  return asInteger(row.seen_through_seq) ?? null
}

export function isOwnerActive(ownerId: string, leaseExpiresAt: string | null, nowMs: number): boolean {
  if (ownerId === "" || leaseExpiresAt === null) return false
  const expires = Date.parse(leaseExpiresAt)
  return Number.isFinite(expires) && expires > nowMs
}

export function readingPositionFromRow(
  row: Record<string, unknown>,
  sessionId: string,
  nowMs: number,
): ReadingPosition {
  const rawScroll = row.scroll_ratio
  const scrollRatio = typeof rawScroll === "number" && Number.isFinite(rawScroll) ? rawScroll : null
  const rawRevision = asInteger(row.revision)
  const revision = rawRevision === undefined ? 0 : rawRevision
  const ownerId = asString(row.owner_id) ?? ""
  const ownerEpoch = asInteger(row.owner_epoch) ?? 0
  const ownerSince = nullableText(row, "owner_since")
  const ownerHeartbeatAt = nullableText(row, "owner_heartbeat_at")
  const ownerLeaseExpiresAt = nullableText(row, "owner_lease_expires_at")
  const rawUpdatedAt = typeof row.updated_at === "string" ? row.updated_at : ""
  return {
    sessionId: asString(row.session_id) ?? sessionId,
    revision,
    anchor: anchorFromRow(row),
    atBottom: Number(row.at_bottom) !== 0,
    scrollRatio,
    updatedAt: revision > 0 && rawUpdatedAt !== "" ? rawUpdatedAt : null,
    origin: {
      deviceId: asString(row.origin_device) ?? "",
      tabId: asString(row.origin_tab) ?? "",
    },
    seenThroughSeq: seenThroughFromRow(row),
    ownerId,
    ownerEpoch,
    ownerSince,
    ownerHeartbeatAt,
    ownerLeaseExpiresAt,
    ownerActive: isOwnerActive(ownerId, ownerLeaseExpiresAt, nowMs),
  }
}

export function nowMsOf(now: Date | number): number {
  return typeof now === "number" ? now : now.getTime()
}
