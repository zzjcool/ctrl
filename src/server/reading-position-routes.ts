import type { IncomingMessage, ServerResponse } from "node:http"
import {
  acquireReadingPosition,
  claimReadingPosition,
  emptyReadingPosition,
  readReadingPosition,
  releaseReadingPosition,
  renewReadingPosition,
  sameReadingPosition,
  writeOwnedReadingPosition,
  writeReadingPosition,
  READING_POSITION_ORIGIN_MAX_LENGTH,
  READING_POSITION_OWNER_MAX_LENGTH,
} from "../memory/store-read-position.ts"
import type {
  ReadingPosition,
  ReadingPositionFields,
  ReadingPositionResult,
} from "../memory/store-read-position.ts"
import type { MemoryDb } from "../memory/store-sqlite.ts"
import { LOG_ID } from "./agents.ts"
import { HttpError, readJson, sendJson } from "./http.ts"
import { conversationEvents, methodNotAllowed } from "./route-shared.ts"
import type { AppContext } from "./route-shared.ts"
import { openSessionCached } from "./session-cache.ts"

export const READING_POSITION_PATH = "/api/agent/reading-position"

export const READING_POSITION_BODY_MAX_BYTES = 16 * 1024

export const READING_POSITION_WRITE_LIMIT = 8

export const READING_POSITION_WRITE_WINDOW_MS = 2000

const RATE_LIMIT_MAX_KEYS = 256

const READING_ACTIONS = ["claim", "acquire", "renew", "release"] as const

type ReadingAction = (typeof READING_ACTIONS)[number]

interface ParsedReadingPositionBody extends ReadingPositionFields {
  revision?: number
}

const writeAttempts = new Map<string, number[]>()

export async function handleReadingPositionRoute(
  request: IncomingMessage,
  response: ServerResponse,
  ctx: AppContext,
  method: string,
): Promise<void> {
  if (method === "GET") {
    sendReadingPosition(response, ctx)
    return
  }
  if (method === "PUT") {
    await updateReadingPosition(request, response, ctx)
    return
  }
  if (method === "POST") {
    await createReadingPosition(request, response, ctx)
    return
  }
  methodNotAllowed(response, method, ["GET", "PUT", "POST"])
}

function requireMemoryDb(ctx: AppContext): MemoryDb {
  const db = ctx.memory.handle()
  if (db === undefined) throw new HttpError(503, "memory database unavailable")
  return db
}

function sendReadingPosition(response: ServerResponse, ctx: AppContext): void {
  const db = requireMemoryDb(ctx)
  const sessionId = ctx.defaultLogId ?? LOG_ID
  const position: ReadingPosition = readReadingPosition(db, sessionId) ?? emptyReadingPosition(sessionId)
  const mark = latestConversationMark(ctx, sessionId)
  sendJson(response, 200, { ...position, latestSeq: mark.seq, latestAt: mark.at })
}

function latestConversationMark(ctx: AppContext, sessionId: string): { seq: number; at: string | null } {
  try {
    const events = conversationEvents(openSessionCached(ctx.agentHome, sessionId).events())
    const last = events.at(-1)
    if (last === undefined) return { seq: 0, at: null }
    return { seq: last.seq, at: typeof last.ts === "string" && last.ts !== "" ? last.ts : null }
  } catch {
    return { seq: 0, at: null }
  }
}

async function updateReadingPosition(
  request: IncomingMessage,
  response: ServerResponse,
  ctx: AppContext,
): Promise<void> {
  const body = await readJson(request, { maxBytes: READING_POSITION_BODY_MAX_BYTES })
  const action = parseAction(body.action, false)
  if (action !== undefined) {
    handleOwnershipAction(body, response, ctx, action, true)
    return
  }
  if (body.ownerId !== undefined || body.ownerEpoch !== undefined) {
    updateOwnedReadingPosition(body, response, ctx)
    return
  }
  updateLegacyReadingPosition(body, response, ctx)
}

async function createReadingPosition(
  request: IncomingMessage,
  response: ServerResponse,
  ctx: AppContext,
): Promise<void> {
  const body = await readJson(request, { maxBytes: READING_POSITION_BODY_MAX_BYTES })
  const action = parseAction(body.action, true)
  if (action === undefined) throw new HttpError(400, "action is required")
  handleOwnershipAction(body, response, ctx, action, false)
}

function updateLegacyReadingPosition(body: Record<string, unknown>, response: ServerResponse, ctx: AppContext): void {
  const parsed = parseReadingPositionBody(body)
  const db = requireMemoryDb(ctx)
  const sessionId = ctx.defaultLogId ?? LOG_ID
  validateAnchorSeq(ctx, sessionId, parsed.anchor)
  validateSeenThroughSeq(ctx, sessionId, parsed.seenThroughSeq)
  const current = readReadingPosition(db, sessionId)
  if (current === null || !sameReadingPosition(current, parsed)) {
    enforceWriteRate(sessionId, parsed.origin)
  }
  const outcome = writeReadingPosition(db, {
    sessionId,
    ...(parsed.revision === undefined ? {} : { expectedRevision: parsed.revision }),
    anchor: parsed.anchor,
    atBottom: parsed.atBottom,
    scrollRatio: parsed.scrollRatio,
    origin: parsed.origin,
    ...(parsed.seenThroughSeq === undefined ? {} : { seenThroughSeq: parsed.seenThroughSeq }),
  })
  respondOutcome(response, ctx, outcome)
}

function updateOwnedReadingPosition(body: Record<string, unknown>, response: ServerResponse, ctx: AppContext): void {
  const ownerId = parseOwnerId(body.ownerId)
  const ownerEpoch = parseOwnerEpoch(body.ownerEpoch, true) as number
  const parsed = parseReadingPositionBody(body)
  const db = requireMemoryDb(ctx)
  const sessionId = ctx.defaultLogId ?? LOG_ID
  validateAnchorSeq(ctx, sessionId, parsed.anchor)
  validateSeenThroughSeq(ctx, sessionId, parsed.seenThroughSeq)
  const current = readReadingPosition(db, sessionId)
  if (current === null || !sameReadingPosition(current, parsed)) {
    enforceWriteRate(sessionId, parsed.origin)
  }
  const outcome = writeOwnedReadingPosition(db, {
    sessionId,
    ownerId,
    ownerEpoch,
    ...(parsed.revision === undefined ? {} : { expectedRevision: parsed.revision }),
    anchor: parsed.anchor,
    atBottom: parsed.atBottom,
    scrollRatio: parsed.scrollRatio,
    origin: parsed.origin,
    ...(parsed.seenThroughSeq === undefined ? {} : { seenThroughSeq: parsed.seenThroughSeq }),
  })
  respondOutcome(response, ctx, outcome)
}

function handleOwnershipAction(
  body: Record<string, unknown>,
  response: ServerResponse,
  ctx: AppContext,
  action: ReadingAction,
  rateLimited: boolean,
): void {
  const db = requireMemoryDb(ctx)
  const sessionId = ctx.defaultLogId ?? LOG_ID
  const ownerId = parseOwnerId(body.ownerId)
  const needsEpoch = action === "renew" || action === "release"
  const ownerEpoch = parseOwnerEpoch(body.ownerEpoch, needsEpoch)
  const revision = parseRevision(body.revision)
  const position = action === "release" ? undefined : parseOptionalPosition(body)
  if (position !== undefined) {
    validateAnchorSeq(ctx, sessionId, position.anchor)
    validateSeenThroughSeq(ctx, sessionId, position.seenThroughSeq)
  }
  if (rateLimited && position !== undefined) {
    const current = readReadingPosition(db, sessionId)
    if (current === null || !sameReadingPosition(current, position)) {
      enforceWriteRate(sessionId, position.origin)
    }
  }
  const outcome = executeOwnershipAction(db, sessionId, action, ownerId, ownerEpoch, revision, position)
  if (action === "acquire" && outcome.kind === "denied" && outcome.reason === "owner-active") {
    sendJson(response, 200, { ...outcome.position, reason: "owner-active" })
    return
  }
  respondOutcome(response, ctx, outcome)
}

function executeOwnershipAction(
  db: MemoryDb,
  sessionId: string,
  action: ReadingAction,
  ownerId: string,
  ownerEpoch: number | undefined,
  revision: number | undefined,
  position: ReadingPositionFields | undefined,
): ReadingPositionResult {
  if (action === "claim") {
    return claimReadingPosition(db, { sessionId, ownerId, ...(position === undefined ? {} : { position }) })
  }
  if (action === "acquire") {
    return acquireReadingPosition(db, { sessionId, ownerId, ...(position === undefined ? {} : { position }) })
  }
  if (action === "renew") {
    return renewReadingPosition(db, {
      sessionId,
      ownerId,
      ownerEpoch: ownerEpoch as number,
      ...(revision === undefined ? {} : { expectedRevision: revision }),
      ...(position === undefined ? {} : { position }),
    })
  }
  return releaseReadingPosition(db, {
    sessionId,
    ownerId,
    ownerEpoch: ownerEpoch as number,
  })
}

function deniedMessage(reason: string): string {
  if (reason === "owner-active") return "owner active"
  if (reason === "expired") return "owner lease expired"
  return "stale owner"
}

function respondOutcome(response: ServerResponse, ctx: AppContext, outcome: ReadingPositionResult): void {
  if (outcome.kind === "conflict") {
    sendJson(response, 409, { error: "revision conflict", reason: "revision", position: outcome.position })
    return
  }
  if (outcome.kind === "denied") {
    sendJson(response, 409, {
      error: deniedMessage(outcome.reason),
      reason: outcome.reason,
      position: outcome.position,
    })
    return
  }
  if (outcome.kind === "saved") ctx.eventBus?.publish("reading.position", outcome.position)
  if (outcome.kind === "ownership") ctx.eventBus?.publish("reading.owner", outcome.position)
  sendJson(response, 200, outcome.position)
}

function parseAction(value: unknown, required: boolean): ReadingAction | undefined {
  if (value === undefined && !required) return undefined
  if (typeof value === "string" && (READING_ACTIONS as readonly string[]).includes(value)) {
    return value as ReadingAction
  }
  throw new HttpError(400, "action must be claim, acquire, renew or release")
}

function parseAnchor(value: unknown): { seq: number; offsetRatio: number } | null {
  if (value === undefined) throw new HttpError(400, "anchor is required")
  if (value === null) return null
  if (typeof value !== "object" || Array.isArray(value)) throw new HttpError(400, "anchor must be null or an object")
  const anchor = value as Record<string, unknown>
  if (typeof anchor.seq !== "number" || !Number.isInteger(anchor.seq) || anchor.seq < 0) {
    throw new HttpError(400, "anchor.seq must be a non-negative integer")
  }
  if (
    typeof anchor.offsetRatio !== "number" ||
    !Number.isFinite(anchor.offsetRatio) ||
    anchor.offsetRatio < 0 ||
    anchor.offsetRatio > 1
  ) {
    throw new HttpError(400, "anchor.offsetRatio must be a number between 0 and 1")
  }
  return { seq: anchor.seq, offsetRatio: anchor.offsetRatio }
}

function parseSeenThroughSeq(value: unknown): number | null | undefined {
  if (value === undefined) return undefined
  if (value === null) return null
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new HttpError(400, "seenThroughSeq must be null or a non-negative integer")
  }
  return value
}

function parseScrollRatio(value: unknown): number | null {
  if (value === undefined || value === null) return null
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) {
    throw new HttpError(400, "scrollRatio must be null or a number between 0 and 1")
  }
  return value
}

function parseOriginId(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim() === "" || value.length > READING_POSITION_ORIGIN_MAX_LENGTH) {
    throw new HttpError(
      400,
      `${field} must be a non-empty string of at most ${READING_POSITION_ORIGIN_MAX_LENGTH} characters`,
    )
  }
  return value
}

function parseOrigin(value: unknown): { deviceId: string; tabId: string } {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new HttpError(400, "origin must be an object")
  }
  const origin = value as Record<string, unknown>
  return {
    deviceId: parseOriginId(origin.deviceId, "origin.deviceId"),
    tabId: parseOriginId(origin.tabId, "origin.tabId"),
  }
}

function parseRevision(value: unknown): number | undefined {
  if (value === undefined) return undefined
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new HttpError(400, "revision must be a non-negative integer")
  }
  return value
}

function parseOwnerId(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.trim() === "" ||
    value.length > READING_POSITION_OWNER_MAX_LENGTH
  ) {
    throw new HttpError(
      400,
      `ownerId must be a non-empty string of at most ${READING_POSITION_OWNER_MAX_LENGTH} characters`,
    )
  }
  return value
}

function parseOwnerEpoch(value: unknown, required: boolean): number | undefined {
  if (value === undefined && !required) return undefined
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new HttpError(400, "ownerEpoch must be a non-negative integer")
  }
  return value
}

function parsePositionBody(body: Record<string, unknown>): ReadingPositionFields {
  const anchor = parseAnchor(body.anchor)
  if (typeof body.atBottom !== "boolean") throw new HttpError(400, "atBottom must be a boolean")
  const scrollRatio = parseScrollRatio(body.scrollRatio)
  const origin = parseOrigin(body.origin)
  const seenThroughSeq = parseSeenThroughSeq(body.seenThroughSeq)
  return {
    anchor,
    atBottom: body.atBottom,
    scrollRatio,
    origin,
    ...(seenThroughSeq === undefined ? {} : { seenThroughSeq }),
  }
}

function parseOptionalPosition(body: Record<string, unknown>): ReadingPositionFields | undefined {
  const present =
    body.anchor !== undefined ||
    body.atBottom !== undefined ||
    body.scrollRatio !== undefined ||
    body.origin !== undefined ||
    body.seenThroughSeq !== undefined
  return present ? parsePositionBody(body) : undefined
}

function parseReadingPositionBody(body: Record<string, unknown>): ParsedReadingPositionBody {
  const fields = parsePositionBody(body)
  const revision = parseRevision(body.revision)
  return revision === undefined ? fields : { ...fields, revision }
}

function validateAnchorSeq(ctx: AppContext, sessionId: string, anchor: { seq: number } | null): void {
  if (anchor === null) return
  let lastSeq: number
  try {
    lastSeq = openSessionCached(ctx.agentHome, sessionId).lastSeq()
  } catch {
    throw new HttpError(503, "session log unavailable")
  }
  if (lastSeq < 0 || anchor.seq > lastSeq) {
    throw new HttpError(400, "anchor.seq is beyond the end of the session log")
  }
}

function validateSeenThroughSeq(
  ctx: AppContext,
  sessionId: string,
  seenThroughSeq: number | null | undefined,
): void {
  if (seenThroughSeq === null || seenThroughSeq === undefined) return
  let lastSeq: number
  try {
    lastSeq = openSessionCached(ctx.agentHome, sessionId).lastSeq()
  } catch {
    throw new HttpError(503, "session log unavailable")
  }
  if (lastSeq < 0 || seenThroughSeq > lastSeq) {
    throw new HttpError(400, "seenThroughSeq is beyond the end of the session log")
  }
}

function rateLimitKey(sessionId: string, origin: { deviceId: string; tabId: string }): string {
  return `${sessionId}\u0000${origin.deviceId}\u0000${origin.tabId}`
}

function pruneWriteAttempts(now: number): void {
  for (const [key, stamps] of [...writeAttempts]) {
    const kept = stamps.filter((stamp) => now - stamp < READING_POSITION_WRITE_WINDOW_MS)
    if (kept.length === 0) writeAttempts.delete(key)
    else writeAttempts.set(key, kept)
  }
  while (writeAttempts.size > RATE_LIMIT_MAX_KEYS) {
    const oldest = writeAttempts.keys().next()
    if (oldest.done === true) break
    writeAttempts.delete(oldest.value)
  }
}

function enforceWriteRate(sessionId: string, origin: { deviceId: string; tabId: string }): void {
  const now = Date.now()
  pruneWriteAttempts(now)
  const key = rateLimitKey(sessionId, origin)
  const recent = (writeAttempts.get(key) ?? []).filter((stamp) => now - stamp < READING_POSITION_WRITE_WINDOW_MS)
  if (recent.length >= READING_POSITION_WRITE_LIMIT) {
    const oldest = recent[0] ?? now
    throw new HttpError(429, "reading position updates are too frequent", {
      retryAfterMs: Math.max(0, READING_POSITION_WRITE_WINDOW_MS - (now - oldest)),
    })
  }
  recent.push(now)
  writeAttempts.set(key, recent)
}
