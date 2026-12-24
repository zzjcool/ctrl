import type { IncomingMessage, ServerResponse } from "node:http"
import {
  emptyReadingPosition,
  readReadingPosition,
  sameReadingPosition,
  writeReadingPosition,
  READING_POSITION_ORIGIN_MAX_LENGTH,
} from "../memory/store-read-position.ts"
import type { ReadingPosition } from "../memory/store-read-position.ts"
import type { MemoryDb } from "../memory/store-sqlite.ts"
import { LOG_ID } from "./agents.ts"
import { HttpError, readJson, sendJson } from "./http.ts"
import { methodNotAllowed } from "./route-shared.ts"
import type { AppContext } from "./route-shared.ts"
import { openSessionCached } from "./session-cache.ts"

export const READING_POSITION_PATH = "/api/agent/reading-position"

export const READING_POSITION_BODY_MAX_BYTES = 16 * 1024

export const READING_POSITION_WRITE_LIMIT = 8

export const READING_POSITION_WRITE_WINDOW_MS = 2000

const RATE_LIMIT_MAX_KEYS = 256

interface ParsedReadingPositionBody {
  anchor: { seq: number; offsetRatio: number } | null
  atBottom: boolean
  scrollRatio: number | null
  origin: { deviceId: string; tabId: string }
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
  methodNotAllowed(response, method, ["GET", "PUT"])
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
  sendJson(response, 200, position)
}

async function updateReadingPosition(
  request: IncomingMessage,
  response: ServerResponse,
  ctx: AppContext,
): Promise<void> {
  const body = await readJson(request, { maxBytes: READING_POSITION_BODY_MAX_BYTES })
  const parsed = parseReadingPositionBody(body)
  const db = requireMemoryDb(ctx)
  const sessionId = ctx.defaultLogId ?? LOG_ID
  validateAnchorSeq(ctx, sessionId, parsed.anchor)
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
  })
  if (outcome.kind === "conflict") {
    sendJson(response, 409, { error: "revision conflict", position: outcome.position })
    return
  }
  if (outcome.kind === "saved") ctx.eventBus?.publish("reading.position", outcome.position)
  sendJson(response, 200, outcome.position)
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

function parseReadingPositionBody(body: Record<string, unknown>): ParsedReadingPositionBody {
  const anchor = parseAnchor(body.anchor)
  if (typeof body.atBottom !== "boolean") throw new HttpError(400, "atBottom must be a boolean")
  const scrollRatio = parseScrollRatio(body.scrollRatio)
  const origin = parseOrigin(body.origin)
  const revision = parseRevision(body.revision)
  return {
    anchor,
    atBottom: body.atBottom,
    scrollRatio,
    origin,
    ...(revision === undefined ? {} : { revision }),
  }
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
