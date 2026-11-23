import { existsSync } from "node:fs"
import type { IncomingMessage, ServerResponse } from "node:http"
import type { DatabaseSync } from "node:sqlite"
import {
  closeStore,
  openSession,
  makeUserMessage,
  resolvePaths,
  runAgent,
  storeIdentity,
} from "../engine/durable.ts"
import type { LlmClient, LlmDelta, Session, SessionEvent, SessionSink } from "../engine/durable.ts"
import { attachmentSink } from "../media/attachments.ts"
import { MAX_IMAGE_BYTES, imageType, saveImage } from "../media/images.ts"
import type { UsageKind } from "../memory/usage.ts"
import { lastDreamAt, readProfile } from "../memory/dream.ts"
import { formatFocusLine, listFocusForPrompt, openFocusCount } from "../memory/focus.ts"
import { liveMemoryCount } from "../memory/memories.ts"
import { recordCompactionSummary } from "../memory/window.ts"
import { LOG_ID } from "./agents.ts"
import { readAgentSnapshotAt, readAgentSnapshotFromLog } from "./agent-snapshot.ts"
import { HttpError, readBody, readJson, sendJson } from "./http.ts"
import { conversationEvents, errorMessage, JOB_MESSAGE_KIND, methodNotAllowed, notFound, pageEvents, pageEventsAt, sinceWindow } from "./routes.ts"
import type { AppContext, EventPage, EventQuery } from "./routes.ts"
import { createAbortableLlm } from "./turns.ts"
import { notifyScheduler } from "./scheduler-hook.ts"
import { dropPendingTurn, enqueuePendingTurn } from "./pending-turns.ts"
import { readSidecar } from "./sidecar.ts"
import { beginSlow } from "./slow-op.ts"

const processStartedAt = Date.now()

export const CACHED_SESSIONS_MAX = 8

export const SESSION_CACHE_ENV = "CTRL_AGENT_SESSION_CACHE"

let sessionCacheEnabled = process.env[SESSION_CACHE_ENV] !== "0"

export function agentSessionCacheEnabled(): boolean {
  return sessionCacheEnabled
}

export function __setAgentSessionCacheForTests(value: boolean): void {
  sessionCacheEnabled = value
}

interface CachedSession {
  session: Session
  stamp: string
}

const sessionCache = new Map<string, CachedSession>()

function sessionKey(home: string, sessionId: string): string {
  return `${home}\u0000${sessionId}`
}

export function openSessionCached(home: string, sessionId: string): Session {
  if (!sessionCacheEnabled) return openSession(sessionId, { home })
  const paths = resolvePaths(home)
  if (!existsSync(paths.eventsFile(sessionId))) throw new Error(`Session not found: ${sessionId}`)
  const key = sessionKey(home, sessionId)
  const identity = storeIdentity(paths)
  const cached = sessionCache.get(key)
  if (cached !== undefined && cached.stamp === identity) return cached.session
  sessionCache.delete(key)
  if (cached !== undefined) closeStore(paths)
  const session = openSession(sessionId, { home })
  while (sessionCache.size >= CACHED_SESSIONS_MAX) {
    const oldest = sessionCache.keys().next()
    if (oldest.done === true) break
    sessionCache.delete(oldest.value)
  }
  sessionCache.set(key, { session, stamp: storeIdentity(paths) })
  return session
}

export function __resetAgentSessionCacheForTests(): void {
  sessionCache.clear()
}

export function __cachedAgentSessionCountForTests(): number {
  return sessionCache.size
}

export async function handleAgentRoutes(
  request: IncomingMessage,
  response: ServerResponse,
  ctx: AppContext,
  url: URL,
  method: string,
  segments: string[],
): Promise<void> {
  const action = segments[2]
  if (segments[3] !== undefined) {
    notFound(response)
    return
  }

  if (action === undefined) {
    sendAgentDetail(response, ctx, method)
    return
  }

  if (action === "events") {
    sendAgentEvents(response, ctx, url, method)
    return
  }

  if (action === "messages") {
    await acceptMessage(request, response, ctx, method)
    return
  }

  if (action === "images") {
    await acceptImage(request, response, ctx, method)
    return
  }

  if (action === "abort") {
    sendAbort(response, ctx, method)
    return
  }

  notFound(response)
}

function sendAgentDetail(response: ServerResponse, ctx: AppContext, method: string): void {
  if (method !== "GET") {
    methodNotAllowed(response, method)
    return
  }
  sendJson(response, 200, describeAgent(ctx))
}

function sendAgentEvents(response: ServerResponse, ctx: AppContext, url: URL, method: string): void {
  if (method !== "GET") {
    methodNotAllowed(response, method)
    return
  }
  const { page, events } = agentEvents(ctx.agentHome, url)
  sendJson(response, 200, { ...page, events, turn: ctx.turns.state(LOG_ID) })
}

export interface AgentEventsResult {
  page: EventPage
  events: SessionEvent[]
}

export function agentEvents(home: string, url: URL): AgentEventsResult {
  const log = openSessionCached(home, LOG_ID)
  const query: EventQuery = {
    since: url.searchParams.get("since"),
    tail: url.searchParams.get("tail"),
    before: url.searchParams.get("before"),
  }
  const page = agentEventPage(log, query)
  const events = url.searchParams.get("view") === "conversation" ? conversationEvents(page.events) : page.events
  return { page, events }
}

function agentEventPage(log: Session, query: EventQuery): EventPage {
  const window = sinceWindow(query)
  if (window === undefined) return pageEvents(log.events(), query)
  const read = log.eventsPage(window.from, window.limit)
  if (read === undefined) return pageEvents(log.events(), query)
  return pageEventsAt(read.events, read.total, window.from)
}

async function acceptMessage(
  request: IncomingMessage,
  response: ServerResponse,
  ctx: AppContext,
  method: string,
): Promise<void> {
  if (method !== "POST") {
    methodNotAllowed(response, method)
    return
  }
  const body = await readJson(request)
  const text = typeof body.text === "string" ? body.text.trim() : ""
  if (text === "") throw new HttpError(400, "text must be a non-empty string")
  const log = openSession(LOG_ID, { home: ctx.agentHome })
  const started = ctx.turns.start(LOG_ID, (signal, onDelta) => runTurn(ctx, log, text, signal, "turn", onDelta))
  if (!started) throw new HttpError(409, "a turn is already running for this agent")
  sendJson(response, 202, { accepted: true, turn: ctx.turns.state(LOG_ID) })
}

async function acceptImage(
  request: IncomingMessage,
  response: ServerResponse,
  ctx: AppContext,
  method: string,
): Promise<void> {
  if (method !== "POST") {
    methodNotAllowed(response, method)
    return
  }
  const contentType = imageType(request.headers["content-type"])
  if (contentType === undefined) {
    throw new HttpError(415, "content-type must be image/png, image/jpeg or image/webp")
  }
  const bytes = await readBody(request, { maxBytes: MAX_IMAGE_BYTES })
  if (bytes.byteLength === 0) throw new HttpError(400, "image body is empty")
  const saved = saveImage({ agentHome: ctx.agentHome, contentType, bytes })
  sendJson(response, 200, saved)
}

function sendAbort(response: ServerResponse, ctx: AppContext, method: string): void {
  if (method !== "POST") {
    methodNotAllowed(response, method)
    return
  }
  sendJson(response, 200, { aborted: ctx.turns.abort(LOG_ID) })
}

function describeAgent(ctx: AppContext): Record<string, unknown> {
  const state = readAgentSnapshotAt(ctx.agentHome, LOG_ID) ?? readAgentSnapshotFromLog(ctx.agentHome, LOG_ID)
  if (state === undefined) throw new Error(`Session not found: ${LOG_ID}`)
  const sidecar = readSidecar(ctx.agentHome, LOG_ID)
  const db = ctx.memory.handle()
  return {
    agent: ctx.agent,
    session: {
      ...state.session,
      cwd: sidecar?.cwd ?? state.session.cwd,
      uptimeSeconds: uptimeSeconds(),
    },
    resumePoint: state.resumePoint,
    turn: ctx.turns.state(LOG_ID),
    memory: {
      memories: db === undefined ? 0 : safeCount(() => liveMemoryCount(db)),
      focusOpen: db === undefined ? 0 : safeCount(() => openFocusCount(db)),
      lastDreamAt: db === undefined ? null : (safeMeta(() => lastDreamAt(db)) ?? null),
    },
    context: state.context,
  }
}

function uptimeSeconds(): number {
  return Math.max(0, Math.floor((Date.now() - processStartedAt) / 1000))
}

function safeCount(read: () => number): number {
  try {
    return read()
  } catch {
    return 0
  }
}

function safeMeta(read: () => string | undefined): string | undefined {
  try {
    return read()
  } catch {
    return undefined
  }
}

export async function runTurn(
  ctx: AppContext,
  log: Session,
  text: string,
  signal: AbortSignal,
  origin: UsageKind = "turn",
  onDelta?: LlmDelta,
): Promise<void> {
  const before = log.events().length
  try {
    await runTurnOnce(ctx, log, text, signal, origin, onDelta)
  } finally {
    if (!signal.aborted) noteFailedTurn(ctx, log, text, origin, before)
    importAfterTurn(ctx)
    ctx.wake?.drain()
    notifyScheduler(ctx, "turn")
  }
}

function noteFailedTurn(ctx: AppContext, log: Session, text: string, origin: UsageKind, before: number): void {
  const fatal = log
    .events()
    .slice(before)
    .find((event) => event.type === "error" && event.data.fatal === true)
  if (fatal === undefined) {
    dropPendingTurn(ctx.agentHome, text)
    return
  }
  const message = fatal.type === "error" ? fatal.data.message : "turn failed"
  enqueuePendingTurn(ctx.agentHome, { text, origin, error: message })
  process.stderr.write(`ctrl: turn failed (${origin}) — queued for retry: ${message}\n`)
}

function importAfterTurn(ctx: AppContext): void {
  try {
    ctx.memory.importEvents()
  } catch {

  }
}

function jobLifecycleSession(log: Session): SessionSink {
  return {
    sessionId: log.sessionId,
    events: () => log.events(),
    appendUserMessage: (text) => log.append(taggedUserMessage(text)),
    appendAssistantMessage: (input) => log.appendAssistantMessage(input),
    appendAssistantPending: (input) => log.appendAssistantPending(input),
    appendToolCall: (input) => log.appendToolCall(input),
    appendToolResult: (input) => log.appendToolResult(input),
    appendMemoryWrite: (input) => log.appendMemoryWrite(input),
    appendMemoryRecall: (input) => log.appendMemoryRecall(input),
    appendCompaction: (input) => log.appendCompaction(input),
    appendError: (input) => log.appendError(input),
  }
}

function taggedUserMessage(text: string): ReturnType<typeof makeUserMessage> {
  const draft = makeUserMessage(text)
  const tagged = draft as typeof draft & { data: { kind?: string } }
  tagged.data.kind = JOB_MESSAGE_KIND
  return draft
}

async function runTurnOnce(
  ctx: AppContext,
  log: Session,
  text: string,
  signal: AbortSignal,
  origin: UsageKind,
  onDelta?: LlmDelta,
): Promise<void> {
  const span = beginSlow("turn.total")
  const before = log.events().length
  try {
    await runTurnBody(ctx, log, text, signal, origin, onDelta, before)
  } finally {
    span.end({ events: Math.max(0, log.events().length - before) })
  }
}

async function runTurnBody(
  ctx: AppContext,
  log: Session,
  text: string,
  signal: AbortSignal,
  origin: UsageKind,
  onDelta: LlmDelta | undefined,
  before: number,
): Promise<void> {
  const meta = log.meta()
  const sidecar = readSidecar(ctx.agentHome, LOG_ID)
  const cwd = sidecar?.cwd ?? meta.cwd

  let base: LlmClient
  try {
    base = ctx.createLlm(meta.model !== "" ? meta.model : ctx.defaultModel, origin)
  } catch (error) {
    log.appendError({ message: `LLM unavailable: ${errorMessage(error)}`, fatal: true })
    throw error
  }

  const sink = origin === "wake" ? jobLifecycleSession(log) : log
  const session = attachmentSink(sink, ctx.attachments, (text) => {
    log.appendUserMessage(text)
  })
  try {
    await runAgent({
      sessionId: LOG_ID,
      input: text,
      session,
      llm: createAbortableLlm(base, signal),
      memory: ctx.agentMemory,
      tools: ctx.tools,
      cwd,
      agentDir: ctx.agentHome,
      maxSteps: ctx.maxSteps,
      allowBash: false,
      ...(onDelta !== undefined ? { onDelta } : {}),
      onCompaction: (record) => {
        recordCompactionSummary(ctx.memory.handle(), { ...record, at: new Date() })
      },
      systemPrompt: buildSystemPrompt({
        name: ctx.agent,
        cwd,
        agentHome: ctx.agentHome,
        db: ctx.memory.handle(),
      }),
    })
  } catch (error) {
    if (signal.aborted) {
      log.appendError({ message: "turn aborted by the user", fatal: false })
      return
    }
    const alreadyLogged = log
      .events()
      .slice(before)
      .some((event) => event.type === "error" && event.data.fatal)
    if (alreadyLogged) return
    throw error
  }
}

export function buildSystemPrompt(opts: {
  name: string
  cwd: string
  agentHome: string
  db?: DatabaseSync
}): string {
  const parts = [agentSystemPrompt({ name: opts.name, cwd: opts.cwd })]
  const profile = readProfile(opts.agentHome) ?? ""
  if (profile !== "") parts.push(`# What you know about this person\n${profile}`)
  if (opts.db !== undefined) {
    const focus = listFocusForPrompt(opts.db, { limit: 20 })
    if (focus.length > 0) {
      parts.push(`# Focus\n${focus.map((item) => formatFocusLine(item)).join("\n")}`)
    }
  }
  return parts.join("\n\n")
}

export function agentSystemPrompt(opts: { name: string; cwd: string }): string {
  return (
    `You are ${opts.name}, a persistent agent with long-term memory. ` +
    "You do not edit files or run commands yourself: delegate work to a pi worker with the delegate tool, " +
    "then report what it did. The log is your memory; there is no conversation. " +
    "You can search your entire history with search_context(query) — use it when the user refers to something not in the recent context. " +
    `Your workspace is ${opts.cwd}.`
  )
}
