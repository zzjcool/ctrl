import type { IncomingMessage, ServerResponse } from "node:http"
import type { DatabaseSync } from "node:sqlite"
import { openSession, makeUserMessage } from "../engine/durable.ts"
import type { DurableAgentRunOptions, LlmClient, LlmDelta, PromptTailNote, Session, SessionEvent, SessionSink } from "../engine/durable.ts"
import { runTurnAgent } from "./turn-engine.ts"
import type { EventsReadKind } from "../engine/durable.ts"
import { CORE_MEMORY_TOOL_NAMES } from "../engine/tools.ts"
import { readJobMeta } from "../jobs/store.ts"
import { JOB_TOOL_NAMES } from "../jobs/tools.ts"
import { attachmentSink } from "../media/attachments.ts"
import { MAX_IMAGE_BYTES, imageType, saveImage } from "../media/images.ts"
import { fileKindFor, fileMaxBytes, saveFile } from "../media/files.ts"
import { VIEW_IMAGE_TOOL } from "../media/tool.ts"
import type { UsageKind } from "../memory/usage.ts"
import { readAgentsMd } from "../memory/agents-md.ts"
import { ASK_USER_TOOL_NAME } from "../memory/ask.ts"
import { readProfile } from "../memory/profile.ts"
import { focusPromptBlockWithIds, openFocusCount } from "../memory/focus.ts"
import { liveMemoryCount } from "../memory/memories.ts"
import { getPendingEdit, listPendingEdits } from "../memory/pending-edits.ts"
import type { PendingEditRow } from "../memory/pending-edits.ts"
import { memoryCatalogueLine } from "../memory/recall.ts"
import { composePromptTail, renderAgentsMdPromptBlock, renderProfilePromptBlock, renderProseQuestionPromptBlock } from "../memory/prompt-tail.ts"
import { lastTurnProseQuestions } from "../memory/prose-question.ts"
import { MEMORY_TOOL_NAMES } from "../memory/tools.ts"
import { recordCompactionSummary } from "../memory/window.ts"
import type { RestartState } from "../selfedit/gate.ts"
import { CODEMODE_TOOL_NAME } from "../tools/codemode.ts"
import { TOOL_HELP_TOOL_NAME } from "../tools/help.ts"
import { requireToolSummary } from "../tools/summary.ts"
import { readOnlyToolNames } from "../tools/pi-readonly.ts"
import { LOG_ID } from "./agents.ts"
import { readAgentSnapshotAt, readAgentSnapshotFromLog, readAgentSnapshotWith, withDurableInterrupt } from "./agent-snapshot.ts"
import { projectCards, type Card } from "./cards.ts"
import { readHeartbeatStatus } from "./heartbeat.ts"
import { HttpError, headerValue, readBody, readJson, sendJson } from "./http.ts"
import { enqueueUserMessage, handleInboxRoute, noteConsumedTurnMessage, readInboxState } from "./inbox.ts"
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
import { notifyScheduler } from "./scheduler-hook.ts"
import type { Scheduler } from "./scheduler.ts"
import { dropPendingTurn, enqueueInterruptedTurn, enqueuePendingTurn, noteAbortedTurn, SHUTDOWN_TURN_ERROR } from "./pending-turns.ts"
import { readSidecar } from "./sidecar.ts"
import { beginSlow } from "../shared/slow-op.ts"

const processStartedAt = Date.now()

const ABORT_NOTES: Record<TurnAbortReason, string> = {
  user: "turn aborted by the user",
  shutdown: "turn interrupted by shutdown",
  timeout: "turn timed out",
}

export const USER_STOP_QUIET_MS = 30_000

const quietUntil = new WeakMap<AppContext, number>()

export function noteUserStop(ctx: AppContext, now: number = Date.now()): void {
  quietUntil.set(ctx, now + USER_STOP_QUIET_MS)
}

export function stopQuietRemaining(ctx: AppContext, now: number = Date.now()): number {
  const until = quietUntil.get(ctx)
  if (until === undefined) return 0
  return Math.max(0, until - now)
}

export function stopQuietActive(ctx: AppContext, now: number = Date.now()): boolean {
  return stopQuietRemaining(ctx, now) > 0
}

import { openSessionCached } from "./session-cache.ts"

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
  const action = segments[2]
  if (action !== "inbox" && segments[3] !== undefined) {
    notFound(response)
    return
  }

  if (action === undefined) {
    await sendAgentDetail(response, ctx, method)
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

  if (action === "inbox") {
    await handleInboxRoute(response, ctx, method, segments[3])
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

  notFound(response)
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
  const { page, events, cards, read } = agentEvents(ctx.agentHome, url)
  sendJson(response, 200, { ...page, events, cards, turn: turnView(ctx.turns.state(LOG_ID)), read })
}

export interface AgentEventsResult { page: EventPage; events: SessionEvent[]; read: EventsReadKind; cards?: Card[] }

export function agentEvents(home: string, url: URL): AgentEventsResult {
  const log = openSessionCached(home, LOG_ID)
  const query: EventQuery = {
    since: url.searchParams.get("since"),
    tail: url.searchParams.get("tail"),
    before: url.searchParams.get("before"),
  }
  const { page, read } = agentEventPage(log, query)
  const conversation = conversationEvents(page.events)
  const narrowed = url.searchParams.get("view") === "conversation"
  const cards = url.searchParams.get("view") === "cards" ? projectCards(conversation) : undefined
  const events = narrowed || cards !== undefined ? conversation : page.events
  return { page, events, cards, read }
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
      await runTurn(ctx, log, request.text, signal, "turn", onDelta, undefined, {
        adoptUserMessageIds: request.adopt,
        skipUserMessageSeqs: request.skip,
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
  const saved = saveImage({ agentHome: ctx.agentHome, contentType, bytes })
  sendJson(response, 200, saved)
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
    throw new HttpError(400, "x-file-name must be percent-encoded")
  }
  const kind = fileKindFor(name) ?? "binary"
  const bytes = await readBody(request, { maxBytes: fileMaxBytes(kind) })
  if (bytes.byteLength === 0) throw new HttpError(400, "file body is empty")
  const saved = saveFile({ agentHome: ctx.agentHome, name, bytes })
  sendJson(response, 200, saved)
}

function sendAbort(response: ServerResponse, ctx: AppContext, method: string): void {
  if (method !== "POST") {
    methodNotAllowed(response, method)
    return
  }
  const aborted = ctx.turns.abort(LOG_ID)
  if (aborted) noteUserStop(ctx)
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
    jobs: { running: runningWorkers(ctx), max: ctx.jobs.maxWorkers },
    scheduler: describeScheduler(ctx.scheduler),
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

function describeScheduler(scheduler: Scheduler | undefined): Record<string, unknown> | undefined {
  if (scheduler === undefined) return undefined
  const activity = scheduler.activity()
  return {
    ...scheduler.budget(),
    skipped: activity.skipped,
    ticksBySource: activity.ticksBySource,
    countersSince: activity.countersSince,
    suppressed: activity.suppressed,
    lastSkipReason: activity.lastSkipReason,
    lastSkipAt: activity.lastSkipAt,
    lastTickAt: activity.lastTickAt,
    pump: activity.pump,
  }
}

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
  onQuietRefusal?: () => void,
  opts?: { pendingKey?: string; adoptUserMessageIds?: readonly string[]; skipUserMessageSeqs?: readonly number[] },
): Promise<void> {
  if (origin === "wake" && stopQuietActive(ctx)) {
    onQuietRefusal?.()
    process.stderr.write(
      `ctrl: a wake turn was refused inside the ${Math.ceil(stopQuietRemaining(ctx) / 1_000)}s quiet window — no message was written, so the caller must keep the wake queued\n`,
    )
    return
  }
  const before = log.lastSeq()
  const pendingKey = opts?.pendingKey ?? text
  try {
    await runTurnOnce(ctx, log, text, signal, origin, onDelta, opts)
  } finally {
    noteSettledTurn(ctx, log, pendingKey, origin, before, signal.aborted)
    importAfterTurn(ctx)
    ctx.eventBus?.publish("events.append", { seq: before })
    notifyScheduler(ctx, "turn")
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
  const draft = makeUserMessage(text, promptTail)
  const tagged = draft as typeof draft & { data: { kind?: string } }
  tagged.data.kind = kind
  return draft
}

async function runTurnOnce(
  ctx: AppContext,
  log: Session,
  text: string,
  signal: AbortSignal,
  origin: UsageKind,
  onDelta?: LlmDelta,
  opts?: { adoptUserMessageIds?: readonly string[]; skipUserMessageSeqs?: readonly number[] },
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
  opts?: { adoptUserMessageIds?: readonly string[]; skipUserMessageSeqs?: readonly number[] },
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
    log.appendUserMessage(text)
  })
  const tools = ctx.toolsForTurn === undefined ? ctx.tools : ctx.toolsForTurn()
  let turnUser: SessionEvent | undefined
  try {
    const memoryDb = ctx.memory.handle()
    const focus = memoryDb === undefined ? { block: "", ids: [] } : focusPromptBlockWithIds(memoryDb)
    const tail = turnPromptTail(ctx.agentHome, memoryDb, focus.block, log, before)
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
      onTurnUsage: (usage) => {
        if (ctx.turns.setUsage(LOG_ID, usage)) ctx.eventBus?.publish("turn.state", { turn: turnView(ctx.turns.state(LOG_ID)) })
      },
      onLogAppend: () => {
        ctx.eventBus?.publish("events.append", { seq: log.lastSeq() })
      },
      onCompaction: (record) => {
        recordCompactionSummary(ctx.memory.handle(), { ...record, at: new Date() })
      },
      systemPrompt: buildSystemPrompt({ name: ctx.agent, cwd }),
      ...(tail !== "" ? { promptTail: tail } : {}),
      promptTailFocusIds: focus.ids,
      userMessageKind: messageKindFor(origin),
      ...(opts?.adoptUserMessageIds === undefined ? {} : { adoptUserMessageIds: opts.adoptUserMessageIds }),
      ...(opts?.skipUserMessageSeqs === undefined ? {} : { skipUserMessageSeqs: opts.skipUserMessageSeqs }),
      onTurnUserMessage: (event) => {
        turnUser = event
      },
    }
    await runTurnAgent({ runOptions, agentHome: ctx.agentHome, memoryDb })
  } catch (error) {
    if (signal.aborted) {
      log.appendError({ message: ABORT_NOTES[ctx.turns.abortReason(LOG_ID)], fatal: false })
      return
    }
    const alreadyLogged = log
      .events()
      .slice(before)
      .some((event) => event.type === "error" && event.data.fatal)
    if (alreadyLogged) return
    throw error
  } finally {
    if (turnUser !== undefined) noteConsumedTurnMessage(ctx, turnUser)
  }
}

function phasePublisher(ctx: AppContext): (phase: TurnPhase, tool?: string) => void {
  return (phase, tool) => {
    const before = ctx.turns.state(LOG_ID)
    if (!ctx.turns.setPhase(LOG_ID, phase, tool)) return
    const after = ctx.turns.state(LOG_ID)
    if (before.phase === after.phase && before.tool === after.tool) return
    ctx.eventBus?.publish("turn.state", { turn: turnView(after) })
  }
}

export function buildSystemPrompt(opts: { name: string; cwd: string }): string {
  return agentSystemPrompt({ name: opts.name, cwd: opts.cwd })
}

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
    renderProfilePromptBlock(readProfile(agentHome) ?? ""),
    focusBlock,
    renderAgentsMdPromptBlock(readAgentsMd(agentHome) ?? ""),
    askGateBlock(log.events(), before),
    memoryCatalogueLine(memoryDb),
  ])
}

export function toolNamesForPrompt(): string[] {
  return [
    ...readOnlyToolNames(),
    CODEMODE_TOOL_NAME,
    ...JOB_TOOL_NAMES,
    ...MEMORY_TOOL_NAMES,
    ASK_USER_TOOL_NAME,
    ...CORE_MEMORY_TOOL_NAMES,
    VIEW_IMAGE_TOOL,
    TOOL_HELP_TOOL_NAME,
  ]
}

export const TOOL_INVENTORY_LEAD = "Your tools, each with the moment to reach for it:"

export function toolCatalogueForPrompt(): { name: string; summary: string }[] {
  return toolNamesForPrompt().map((name) => ({ name, summary: requireToolSummary(name) }))
}

export function renderToolInventory(): string {
  const lines = toolCatalogueForPrompt().map((tool) => `- ${tool.name} — ${tool.summary}`)
  return `${TOOL_INVENTORY_LEAD}\n${lines.join("\n")}`
}

export function agentSystemPrompt(opts: { name: string; cwd: string }): string {
  return (
    `You are ${opts.name}, a persistent agent with long-term memory. ` +
    `${renderToolInventory()}\n` +
    "Pick the cheapest path to an answer: a single file is one read, and three or more known lookups — files to read " +
    "or searches to run — go into one codemode snippet that fetches them together with Promise.allSettled and text()s " +
    "only the summary, so their output never crosses the model boundary; never one read per step or one grep per step, " +
    "since every separate call is another round trip through the model. " +
    "Work that splits into independent concerns — split by concern, each slice standing on its own evidence rather than " +
    "carved off a file list — goes to several delegate workers at once, running side by side instead of queued one after another. " +
    "Independent workers finish in the time of the slowest one, each returning its own verdict. " +
    "A shell command, a test run or a code change goes to a pi worker with the delegate tool (your own source: " +
    "self_edit), then report what it did. " +
    "When the next step needs a decision from the human — a direction, a spend, a change they have to approve — put the " +
    "question on their focus list with ask_user and name the item that has to wait: that item stays blocked until they " +
    "answer it, and closing the question instead stops it for good. Asking in prose and carrying on is how the question gets lost. " +
    "focus_set with a key marks one piece of work: the same key on a second call lands on the item that already exists, " +
    "and the reply names its id. focus_list reads the list back — each item's key, state, age, why it is blocked and " +
    "what it waits on — for the one moment you are not sure you already opened this work: that read is a round trip, " +
    "so a focus_set repeating the same key is what answers it otherwise. " +
    "Give multi-turn work a plan: open the focus with `plan` and `stage`, and write a `checkpoint` — where you stopped, " +
    "what comes next — before you stop working on it or move it out of doing into blocked, review or open; focus_set " +
    "refuses a doing focus handed off without one. " +
    "The log is your memory; every turn replays the recent window of it. " +
    "You can search your entire history with search_context(query) — use it when the user refers to something not in the recent context. " +
    "When a past decision, a lesson or a pitfall is at stake, call recall before you act: ls lists the library with its per-state " +
    "and per-kind counts, grep finds memories by their words, and read returns one row in full. " +
    `Your workspace is ${opts.cwd}.` +
    " The web client under src/web/public follows DESIGN.md at the repo root: read that file before you change anything there." +
    " A count is a claim: before you say how many rules, contracts, assertions or files pin something, grep the assertions and quote them in your answer; if you cannot, write 未核实 and say where the evidence would be."
  )
}
