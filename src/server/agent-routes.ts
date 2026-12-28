import { readFile } from "node:fs/promises"
import type { IncomingMessage, ServerResponse } from "node:http"
import type { DatabaseSync } from "node:sqlite"
import { openSession, makeUserMessage } from "../engine/durable.ts"
import type { DurableAgentRunOptions, LlmClient, LlmDelta, PromptTailNote, Session, SessionEvent, SessionSink } from "../engine/durable.ts"
import { runTurnAgent } from "./turn-engine.ts"
import type { EventsReadKind } from "../engine/durable.ts"
import { readJobMeta } from "../jobs/store.ts"
import { attachmentSink } from "../media/attachments.ts"
import { probeImageDimensions } from "../media/image-probe.ts"
import type { ImageDimensions } from "../media/image-probe.ts"
import { MAX_IMAGE_BYTES, imageType, saveImage } from "../media/images.ts"
import { saveUploadedFile } from "./file-upload.ts"
import type { UsageKind } from "../memory/usage.ts"
import { focusPromptBlockWithIds, openFocusCount } from "../memory/focus.ts"
import { liveMemoryCount } from "../memory/memories.ts"
import { getPendingEdit, listPendingEdits } from "../memory/pending-edits.ts"
import type { PendingEditRow } from "../memory/pending-edits.ts"
import { memoryCatalogueLine } from "../memory/recall.ts"
import { composePromptTail, renderProseQuestionPromptBlock } from "../memory/prompt-tail.ts"
import { lastTurnProseQuestions } from "../memory/prose-question.ts"
import { recordCompactionSummary } from "../memory/window.ts"
import type { RestartState } from "../selfedit/gate.ts"
import { buildSystemPrompt, checkSystemPrompt } from "./system-prompt.ts"
import { PROMPT_SELF_CHECK_KEY, promptDigest, segmentManifest } from "./prompt-injection.ts"
import type { PromptSelfCheckRecord } from "./prompt-injection.ts"
import { writeMeta } from "../memory/db.ts"
import { LOG_ID } from "./agents.ts"
import { noteToolExecution } from "./tool-timing.ts"
import { readAgentSnapshotAt, readAgentSnapshotFromLog, readAgentSnapshotWith, withDurableInterrupt } from "./agent-snapshot.ts"
import { projectCards, type Card } from "./cards.ts"
import { readHeartbeatStatus } from "./heartbeat.ts"
import { HttpError, headerValue, readBody, readJson, sendJson } from "./http.ts"
import { enqueueUserMessage, handleInboxRoute, noteConsumedTurnMessage, readInboxState } from "./inbox.ts"
import { handleEventSearchRoute } from "./event-search-route.ts"
import { handleReadingPositionRoute } from "./reading-position-routes.ts"
import {
  conversationEvents,
  errorMessage,
  HEARTBEAT_MESSAGE_KIND,
  JOB_MESSAGE_KIND,
  methodNotAllowed,
  notFound,
  pageEvents,
  pageEventsAt,
  sinceWindow,
  SYSTEM_MESSAGE_KIND,
} from "./route-shared.ts"
import type { AppContext, EventPage, EventQuery, InboxTurnOutcome, InboxTurnRequest } from "./route-shared.ts"
import { createAbortableLlm } from "./turns.ts"
import { turnView } from "./ui-projection.ts"
import type { TurnAbortReason, TurnPhase } from "./turns.ts"
import type { AgentSnapshot } from "./agent-snapshot.ts"
import { mediaAttachmentNamesForEvents, mediaMetadataForEvents } from "./agent-media.ts"
import type { MediaNameEntry } from "./agent-media.ts"
import { dropPendingTurn, enqueueInterruptedTurn, enqueuePendingTurn, noteAbortedTurn, SHUTDOWN_TURN_ERROR } from "./pending-turns.ts"
import { readSidecar } from "./sidecar.ts"
import { beginSlow } from "../shared/slow-op.ts"
import { VIEW_IMAGE_KIND, withViewImageNotes } from "../shared/media-markers.ts"

const processStartedAt = Date.now()

const ABORT_NOTES: Record<TurnAbortReason, string> = {
  user: "turn aborted by the user",
  shutdown: "turn interrupted by shutdown",
  timeout: "turn timed out",
}

import { openSessionCached } from "./session-cache.ts"
import { cachedHot, invalidateHotCache, memorySignature, sessionSignature } from "./hot-cache.ts"

export {
  __cachedAgentSessionCountForTests,
  __resetAgentSessionCacheForTests,
  __setAgentSessionCacheForTests,
  agentSessionCacheEnabled,
  CACHED_SESSIONS_MAX,
  openSessionCached,
  resetAgentSessionCache,
  SESSION_CACHE_ENV,
} from "./session-cache.ts"

export async function handleAgentRoutes(
  request: IncomingMessage,
  response: ServerResponse,
  ctx: AppContext,
  url: URL,
  method: string,
  segments: string[],
): Promise<void> {
  if (method !== "GET" && method !== "HEAD") invalidateHotCache()
  const action = segments[2]
  const isEventSearch = action === "events" && segments[3] === "search" && segments[4] === undefined
  if (action !== "inbox" && segments[3] !== undefined && !isEventSearch) {
    notFound(response)
    return
  }

  if (action === undefined) {
    await sendAgentDetail(response, ctx, method)
    return
  }

  if (action === "events") {
    if (isEventSearch) handleEventSearchRoute(response, ctx, url, method)
    else sendAgentEvents(response, ctx, url, method)
    return
  }

  if (action === "messages") {
    await acceptMessage(request, response, ctx, method)
    return
  }

  if (action === "inbox") {
    if (segments[3] === undefined && method === "GET") await sendInboxView(response, ctx)
    else await handleInboxRoute(response, ctx, method, segments[3])
    return
  }

  if (action === "abort") {
    sendAbort(response, ctx, method)
    return
  }

  if (action === "images") {
    await acceptImage(request, response, ctx, method)
    return
  }

  if (action === "files") {
    await acceptFile(request, response, ctx, method)
    return
  }

  if (action === "reading-position") {
    await handleReadingPositionRoute(request, response, ctx, method)
    return
  }

  notFound(response)
}

async function sendInboxView(response: ServerResponse, ctx: AppContext): Promise<void> {
  const view = await cachedHot(ctx, inboxCacheKey(ctx), () => {
    const state = readInboxState(ctx)
    return {
      consumedSeq: state.consumedSeq,
      pending: state.pending,
      limit: state.limit,
      items: state.messages.map((message) => ({ seq: message.seq, ts: message.ts, text: message.text })),
    }
  })
  sendJson(response, 200, view)
}

function inboxCacheKey(ctx: AppContext): string | undefined {
  let memory: string | undefined
  try {
    memory = memorySignature(ctx.memory.handle())
  } catch {
    return undefined
  }
  if (memory === undefined) return undefined
  const session = sessionSignature(ctx.agentHome, LOG_ID)
  if (session === undefined) return undefined
  return `inbox:${memory}:${session}`
}

async function sendAgentDetail(response: ServerResponse, ctx: AppContext, method: string): Promise<void> {
  if (method !== "GET") {
    methodNotAllowed(response, method)
    return
  }
  sendJson(response, 200, await describeAgent(ctx))
}

function sendAgentEvents(response: ServerResponse, ctx: AppContext, url: URL, method: string): void {
  if (method !== "GET") {
    methodNotAllowed(response, method)
    return
  }
  const { page, events, cards, read, media, mediaNames } = agentEvents(ctx.agentHome, url)
  sendJson(response, 200, { ...page, events, cards, turn: turnView(ctx.turns.state(LOG_ID)), read, media, mediaNames })
}

interface AgentEventsResult {
  page: EventPage
  events: SessionEvent[]
  read: EventsReadKind
  cards?: Card[]
  media: Record<string, ImageDimensions>
  mediaNames: Record<string, MediaNameEntry>
}

export function agentEvents(home: string, url: URL): AgentEventsResult {
  const log = openSessionCached(home, LOG_ID)
  const query: EventQuery = {
    since: url.searchParams.get("since"),
    tail: url.searchParams.get("tail"),
    before: url.searchParams.get("before"),
    around: url.searchParams.get("around"),
  }
  const { page, read } = agentEventPage(log, query)
  const events = withViewImageNotes(page.events)
  const conversation = conversationEvents(events)
  const narrowed = url.searchParams.get("view") === "conversation"
  const cards = url.searchParams.get("view") === "cards" ? projectCards(conversation) : undefined
  const visible = narrowed || cards !== undefined ? conversation : events
  return {
    page,
    events: visible,
    cards,
    read,
    media: mediaMetadataForEvents(home, visible),
    mediaNames: mediaAttachmentNamesForEvents(home, visible),
  }
}

function agentEventPage(log: Session, query: EventQuery): { page: EventPage; read: EventsReadKind } {
  const window = sinceWindow(query)
  if (window === undefined) {
    const read = log.eventsRead()
    return { page: pageEvents(read.events, query), read: read.read }
  }
  const paged = log.eventsPage(window.from, window.limit)
  if (paged === undefined) {
    const read = log.eventsRead()
    return { page: pageEvents(read.events, query), read: read.read }
  }
  return { page: pageEventsAt(paged.events, paged.total, window.from), read: paged.read }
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
  const text = typeof body.text === "string" ? body.text : ""
  const idempotencyKey = typeof body.idempotencyKey === "string" ? body.idempotencyKey : undefined
  sendJson(response, 202, enqueueUserMessage(ctx, { text, idempotencyKey }))
}

export function startInboxTurn(ctx: AppContext, request: InboxTurnRequest): boolean {
  const log = openSession(LOG_ID, { home: ctx.agentHome })
  return ctx.turns.start(LOG_ID, async (signal, onDelta) => {
    let settled = false
    const settle = (outcome: InboxTurnOutcome): void => {
      if (settled) return
      settled = true
      request.onSettled(outcome)
    }
    try {
      await runTurn(ctx, log, request.text, signal, "turn", onDelta, {
        adoptUserMessageIds: request.adopt,
        skipUserMessageSeqs: request.skip,
        originSeqs: request.originSeqs,
        ...(request.kind === undefined ? {} : { kind: request.kind }),
      })
      settle(signal.aborted ? { kind: "aborted", reason: ctx.turns.abortReason(LOG_ID) } : { kind: "done" })
    } catch (error) {
      settle({ kind: "failed" })
      throw error
    }
  })
}

export function startUserTurn(ctx: AppContext, text: string): boolean {
  const log = openSession(LOG_ID, { home: ctx.agentHome })
  return ctx.turns.start(LOG_ID, (signal, onDelta) => runTurn(ctx, log, text, signal, "turn", onDelta))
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
  const encoded = headerValue(request, "x-file-name") ?? ""
  let name = ""
  if (encoded !== "") {
    try { name = decodeURIComponent(encoded) } catch { throw new HttpError(400, "x-file-name must be percent-encoded", { code: "upload.invalidName" }) }
  }
  const saved = saveImage({ agentHome: ctx.agentHome, contentType, bytes, name })
  const dimensions = probeImageDimensions(bytes)
  sendJson(response, 200, dimensions === undefined ? saved : { ...saved, ...dimensions })
}

async function acceptFile(
  request: IncomingMessage,
  response: ServerResponse,
  ctx: AppContext,
  method: string,
): Promise<void> {
  if (method !== "POST") {
    methodNotAllowed(response, method)
    return
  }
  const encoded = headerValue(request, "x-file-name") ?? ""
  let name: string
  try {
    name = decodeURIComponent(encoded)
  } catch {
    throw new HttpError(400, "x-file-name must be percent-encoded", { code: "upload.invalidName" })
  }
  const saved = await saveUploadedFile(request, {
    agentHome: ctx.agentHome,
    name,
    contentType: headerValue(request, "content-type"),
  })
  if (saved.kind === "image") {
    const dimensions = probeImageDimensions(await readFile(saved.path))
    sendJson(response, 200, dimensions === undefined ? saved : { ...saved, ...dimensions })
    return
  }
  sendJson(response, 200, saved)
}

function sendAbort(response: ServerResponse, ctx: AppContext, method: string): void {
  if (method !== "POST") {
    methodNotAllowed(response, method)
    return
  }
  const aborted = ctx.turns.abort(LOG_ID)
  sendJson(response, 200, { aborted, pending: readInboxState(ctx).pending })
}

async function describeAgent(ctx: AppContext): Promise<Record<string, unknown>> {
  const state = await agentSnapshot(ctx)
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
    turn: turnView(ctx.turns.state(LOG_ID)),
    memory: {
      memories: db === undefined ? null : safeCountOrNull(() => liveMemoryCount(db)),
      focusOpen: db === undefined ? 0 : safeCount(() => openFocusCount(db)),
    },
    selfEdit: readSelfEdit(ctx, db),
    proposals: { open: db === undefined ? 0 : safeCount(() => countOpenProposals(db)) },
    jobs: { running: runningWorkers(ctx) },
    scheduler: ctx.triggerScheduler?.stats(),
    heartbeat: readHeartbeatStatus(ctx.heartbeat),
    context: state.context,
    ...restartStatus(ctx),
  }
}

function restartStatus(ctx: AppContext): Record<string, unknown> {
  let restart: RestartState
  try {
    restart = ctx.selfEdit.restartState()
  } catch (error) {
    noteSwallowed("restart state", error, undefined)
    return {}
  }
  if (!restart.pending) return {}
  return restart.deferred === undefined
    ? { restartPending: true }
    : { restartPending: true, restartDeferred: restart.deferred }
}

const OPEN_PROPOSAL_SQL = "SELECT count(*) AS n FROM proposals WHERE status = 'open'"

interface SelfEditStatus {
  busy: boolean
  jobId: string | null
  branch: string | null
  proposalId: string | null
}

const IDLE_SELF_EDIT: SelfEditStatus = { busy: false, jobId: null, branch: null, proposalId: null }

export function countOpenProposals(db: DatabaseSync): number {
  const value = (db.prepare(OPEN_PROPOSAL_SQL).get() as Record<string, unknown> | undefined)?.n
  return typeof value === "bigint" ? Number(value) : typeof value === "number" ? value : 0
}

function readSelfEdit(ctx: AppContext, db: DatabaseSync | undefined): SelfEditStatus {
  return safeSelfEdit(() => liveSelfEdit(ctx, db)) ?? safeSelfEdit(() => storedSelfEdit(ctx, db)) ?? IDLE_SELF_EDIT
}

function liveSelfEdit(ctx: AppContext, db: DatabaseSync | undefined): SelfEditStatus | undefined {
  const jobId = ctx.selfEdit.activeJobId()
  if (jobId === undefined) return undefined
  const row = db === undefined ? undefined : safePending(() => getPendingEdit(db, jobId))
  if (row !== undefined) return { busy: true, jobId: row.jobId, branch: row.branch, proposalId: row.proposalId }
  return { busy: true, jobId, branch: null, proposalId: null }
}

function storedSelfEdit(ctx: AppContext, db: DatabaseSync | undefined): SelfEditStatus | undefined {
  if (db === undefined) return undefined
  const row = listPendingEdits(db).find((edit) => pendingEditRunning(ctx.agentHome, edit.jobId))
  if (row === undefined) return undefined
  return { busy: true, jobId: row.jobId, branch: row.branch, proposalId: row.proposalId }
}

function pendingEditRunning(agentHome: string, jobId: string): boolean {
  try {
    const meta = readJobMeta(agentHome, jobId)
    if (meta === undefined) return false
    return !(typeof meta.exitedAt === "string" && meta.exitedAt !== "")
  } catch (error) {
    return noteSwallowed("pending edit job meta", error, false)
  }
}

function safePending(read: () => PendingEditRow | undefined): PendingEditRow | undefined {
  try {
    return read()
  } catch (error) {
    return noteSwallowed("pending edit", error, undefined)
  }
}

function safeSelfEdit(read: () => SelfEditStatus | undefined): SelfEditStatus | undefined {
  try {
    return read()
  } catch (error) {
    return noteSwallowed("self edit status", error, undefined)
  }
}

export function runningWorkers(ctx: AppContext): number {
  return runningWorkersReading(ctx).count ?? 0
}

export function runningWorkersReading(ctx: AppContext): { count: number | null; known: boolean } {
  const ids = new Set<string>()
  const first = readIds(() => ctx.jobs.liveJobIds())
  const second = readIds(() => ctx.liveJobs?.jobs() ?? [])
  if (first === undefined && second === undefined) return { count: null, known: false }
  if (first !== undefined) for (const id of first) ids.add(id)
  if (second !== undefined) for (const id of second) ids.add(id)
  return { count: ids.size, known: true }
}

function readIds(read: () => Iterable<string>): string[] | undefined {
  try {
    return [...read()]
  } catch (error) {
    return noteSwallowed("live job ids", error, undefined)
  }
}

function uptimeSeconds(): number {
  return Math.max(0, Math.floor((Date.now() - processStartedAt) / 1000))
}

function safeCount(read: () => number): number {
  try {
    return read()
  } catch (error) {
    return noteSwallowed("memory count", error, 0)
  }
}

function safeCountOrNull(read: () => number): number | null {
  try {
    const value = read()
    return Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : null
  } catch (error) {
    return noteSwallowed("memory count", error, null)
  }
}

async function agentSnapshot(ctx: AppContext): Promise<AgentSnapshot | undefined> {
  const base = describeSnapshot(ctx) ?? readAgentSnapshotFromLog(ctx.agentHome, LOG_ID)
  if (base === undefined || ctx.turns.isRunning(LOG_ID)) return base
  return await withDurableInterrupt(ctx.agentHome, base)
}

function describeSnapshot(ctx: AppContext): AgentSnapshot | undefined {
  const pool = ctx.snapshots
  if (pool === undefined) return readAgentSnapshotAt(ctx.agentHome, LOG_ID)
  return readAgentSnapshotWith(pool, ctx.agentHome, LOG_ID)
}

export async function runTurn(
  ctx: AppContext,
  log: Session,
  text: string,
  signal: AbortSignal,
  origin: UsageKind = "turn",
  onDelta?: LlmDelta,
  opts?: {
    pendingKey?: string
    adoptUserMessageIds?: readonly string[]
    skipUserMessageSeqs?: readonly number[]
    originSeqs?: readonly number[]
    kind?: string
  },
): Promise<void> {
  const before = log.lastSeq()
  const pendingKey = opts?.pendingKey ?? text
  try {
    await runTurnOnce(ctx, log, text, signal, origin, onDelta, opts)
  } finally {
    noteSettledTurn(ctx, log, pendingKey, origin, before, signal.aborted)
    importAfterTurn(ctx)
    ctx.eventBus?.publish("events.append", { seq: before })
  }
}

function noteSettledTurn(
  ctx: AppContext,
  log: Session,
  text: string,
  origin: UsageKind,
  before: number,
  aborted: boolean,
): void {
  if (aborted) {
    noteInterruptedTurn(ctx, text, origin)
    return
  }
  noteFailedTurn(ctx, log, text, origin, before)
}

function noteInterruptedTurn(ctx: AppContext, text: string, origin: UsageKind): void {
  switch (ctx.turns.abortReason(LOG_ID)) {
    case "shutdown": {
      const queued = enqueueInterruptedTurn(ctx.agentHome, { text, origin, error: SHUTDOWN_TURN_ERROR })
      if (queued === undefined) return
      process.stderr.write(`ctrl: turn interrupted by shutdown (${origin}) — queued for retry\n`)
      return
    }
    case "timeout":
    case "user":
      noteAbortedTurn(ctx.agentHome, text)
  }
}

function noteFailedTurn(ctx: AppContext, log: Session, text: string, origin: UsageKind, before: number): void {
  const fatal = log
    .contextEvents()
    .events.filter((event) => event.seq > before)
    .find((event) => event.type === "error" && event.data.fatal === true)
  if (fatal === undefined) {
    dropPendingTurn(ctx.agentHome, text)
    return
  }
  const message = fatal.type === "error" ? fatal.data.message : "turn failed"
  const queued = enqueuePendingTurn(ctx.agentHome, { text, origin, error: message })
  if (queued === undefined) return
  process.stderr.write(`ctrl: turn failed (${origin}) — queued for retry: ${message}\n`)
}

export function noteSwallowed<T>(what: string, error: unknown, fallback: T): T {
  process.stderr.write(`ctrl: ${what} unavailable: ${errorMessage(error)}\n`)
  return fallback
}

function importAfterTurn(ctx: AppContext): void {
  try {
    ctx.memory.importEvents()
  } catch (error) {
    noteSwallowed("memory import", error, undefined)
  }
}

function toolExecutionHook(ctx: AppContext): DurableAgentRunOptions["onToolExecution"] {
  return (event) => {
    const payload = { sessionId: LOG_ID, ...event, serverNow: new Date().toISOString() }
    noteToolExecution(ctx, payload)
    ctx.eventBus?.publish("tool.execution", payload)
  }
}

export function turnSession(log: Session, origin: UsageKind): SessionSink {
  const kind = messageKindFor(origin)
  if (kind === undefined) return log
  return {
    sessionId: log.sessionId,
    events: () => log.events(),
    appendUserMessage: (text, promptTail) => log.append(taggedUserMessage(text, kind, promptTail)),
    appendAssistantMessage: (input) => log.appendAssistantMessage(input),
    appendAssistantPending: (input) => log.appendAssistantPending(input),
    appendToolCall: (input) => log.appendToolCall(input),
    appendToolResult: (input) => log.appendToolResult(input),
    appendMemoryWrite: (input) => log.appendMemoryWrite(input),
    appendCompaction: (input) => log.appendCompaction(input),
    appendError: (input) => log.appendError(input),
    append: (event) => log.append(event),
  }
}

function messageKindFor(origin: UsageKind): string | undefined {
  if (origin === "wake") return JOB_MESSAGE_KIND
  if (origin === "heartbeat") return HEARTBEAT_MESSAGE_KIND
  if (origin === "scheduler") return SYSTEM_MESSAGE_KIND
  return undefined
}

function taggedUserMessage(
  text: string,
  kind: string,
  promptTail?: PromptTailNote,
): ReturnType<typeof makeUserMessage> {
  return makeUserMessage(text, promptTail, kind)
}

async function runTurnOnce(
  ctx: AppContext,
  log: Session,
  text: string,
  signal: AbortSignal,
  origin: UsageKind,
  onDelta?: LlmDelta,
  opts?: { adoptUserMessageIds?: readonly string[]; skipUserMessageSeqs?: readonly number[]; originSeqs?: readonly number[]; kind?: string },
): Promise<void> {
  const span = beginSlow("turn.total")
  const before = log.lastSeq()
  try {
    await runTurnBody(ctx, log, text, signal, origin, onDelta, before, opts)
  } finally {
    span.end({ events: Math.max(0, log.lastSeq() - before) })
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
  opts?: { adoptUserMessageIds?: readonly string[]; skipUserMessageSeqs?: readonly number[]; originSeqs?: readonly number[]; kind?: string },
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

  const session = attachmentSink(turnSession(log, origin), ctx.attachments, (text) => {
    log.append(taggedUserMessage(text, VIEW_IMAGE_KIND))
  })
  const tools = ctx.toolsForTurn === undefined ? ctx.tools : ctx.toolsForTurn()
  let turnUser: SessionEvent | undefined
  try {
    const memoryDb = ctx.memory.handle()
    const focus = memoryDb === undefined ? { block: "", ids: [] } : focusPromptBlockWithIds(memoryDb)
    const tail = turnPromptTail(ctx.agentHome, memoryDb, focus.block, log, before)
    const systemPrompt = buildSystemPrompt({ name: ctx.agent, cwd })
    logPromptSelfCheck(log, systemPrompt, memoryDb)
    const runOptions: DurableAgentRunOptions = {
      sessionId: LOG_ID,
      input: text,
      session,
      llm: createAbortableLlm(base, signal),
      signal,
      memory: ctx.agentMemory,
      tools,
      cwd,
      agentDir: ctx.agentHome,
      allowBash: false,
      ...(onDelta !== undefined ? { onDelta } : {}),
      onPhase: phasePublisher(ctx),
      onToolExecution: toolExecutionHook(ctx),
      ...turnStateHooks(ctx),
      onLogAppend: () => {
        ctx.eventBus?.publish("events.append", { seq: log.lastSeq() })
      },
      onCompaction: (record) => {
        recordCompactionSummary(ctx.memory.handle(), { ...record, at: new Date() })
      },
      systemPrompt,
      ...(tail !== "" ? { promptTail: tail } : {}),
      promptTailFocusIds: focus.ids,
      userMessageKind: opts?.kind ?? messageKindFor(origin),
      ...(opts?.adoptUserMessageIds === undefined ? {} : { adoptUserMessageIds: opts.adoptUserMessageIds }),
      ...(opts?.skipUserMessageSeqs === undefined ? {} : { skipUserMessageSeqs: opts.skipUserMessageSeqs }),
      ...(opts?.originSeqs === undefined ? {} : { originSeqs: opts.originSeqs }),
      onTurnUserMessage: (event) => {
        turnUser = event
        noteConsumedTurnMessage(ctx, event)
      },
    }
    await runTurnAgent({ runOptions, agentHome: ctx.agentHome, memoryDb })
  } catch (error) {
    if (signal.aborted) {
      log.appendError({ message: ABORT_NOTES[ctx.turns.abortReason(LOG_ID)], fatal: false })
      return
    }
    const alreadyLogged = log.events().slice(before).some((event) => event.type === "error" && event.data.fatal)
    if (alreadyLogged) return
    throw error
  } finally {
    if (turnUser !== undefined) noteConsumedTurnMessage(ctx, turnUser)
  }
}

export function logPromptSelfCheck(log: Session, prompt: string, db?: DatabaseSync): void {
  const check = checkSystemPrompt(prompt)
  if (!check.ok) log.appendError({ message: `system prompt self-check failed: ${check.problems.join("; ")}`, fatal: false })
  if (db === undefined) return
  const record: PromptSelfCheckRecord = {
    at: new Date().toISOString(),
    ok: check.ok,
    problems: check.problems,
    length: prompt.length,
    hash: promptDigest(prompt),
    segments: segmentManifest(prompt),
  }
  try {
    writeMeta(db, PROMPT_SELF_CHECK_KEY, JSON.stringify(record))
  } catch (error) {
    noteSwallowed("prompt self-check meta", error, undefined)
  }
}

function turnStateHooks(ctx: AppContext): Pick<DurableAgentRunOptions, "onRequestStart" | "onDetail" | "onContext" | "onTurnUsage"> {
  return {
    onRequestStart: (startedAt) => {
      ctx.turns.markRequestStart(LOG_ID, startedAt)
      publishTurnState(ctx)
    },
    onDetail: (detail) => {
      if (ctx.turns.setDetail(LOG_ID, detail)) publishTurnState(ctx)
    },
    onContext: (tokens) => {
      if (ctx.turns.setContextTokens(LOG_ID, tokens)) publishTurnState(ctx)
    },
    onTurnUsage: (usage) => {
      if (ctx.turns.setUsage(LOG_ID, usage)) publishTurnState(ctx)
    },
  }
}

function phasePublisher(ctx: AppContext): (phase: TurnPhase, tool?: string) => void {
  return (phase, tool) => {
    const before = ctx.turns.state(LOG_ID)
    if (!ctx.turns.setPhase(LOG_ID, phase, tool)) return
    const after = ctx.turns.state(LOG_ID)
    if (before.phase === after.phase && before.tool === after.tool) return
    publishTurnState(ctx)
  }
}

function publishTurnState(ctx: AppContext): void {
  ctx.eventBus?.publish("turn.state", { turn: turnView(ctx.turns.state(LOG_ID)), serverNow: new Date().toISOString() })
}

export {
  agentSystemPrompt,
  buildSystemPrompt,
  renderToolInventory,
  TOOL_INVENTORY_LEAD,
  toolCatalogueForPrompt,
  toolNamesForPrompt,
} from "./system-prompt.ts"

export function askGateBlock(events: readonly SessionEvent[], before?: number): string {
  return renderProseQuestionPromptBlock(lastTurnProseQuestions(events, before))
}

export function turnPromptTail(
  agentHome: string,
  memoryDb: DatabaseSync | undefined,
  focusBlock: string,
  log: Session,
  before: number,
): string {
  return composePromptTail([
    focusBlock,
    askGateBlock(log.events(), before),
    memoryCatalogueLine(memoryDb),
  ])
}
