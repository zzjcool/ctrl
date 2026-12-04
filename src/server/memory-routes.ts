import type { IncomingMessage, ServerResponse } from "node:http"
import { join } from "node:path"
import type { DatabaseSync } from "node:sqlite"
import { openSession } from "../engine/durable.ts"
import { jobsByFocus } from "../jobs/store.ts"
import type { FocusJobRef } from "../jobs/store.ts"
import { markConditionSignal } from "../memory/conditions.ts"
import { listDreamRuns, runDream, yieldToEventLoop } from "../memory/dream.ts"
import type { DreamTrigger, DreamLlm, DreamResult } from "../memory/dream.ts"
import {
  DEFAULT_FOCUS_STATE,
  FOCUS_DISPATCH_KINDS,
  FOCUS_KINDS,
  FOCUS_STATES,
  FocusError,
  PANEL_FOCUS_ACCEPT,
  completeFocus,
  focusChildren,
  getFocus,
  goalChildProgress,
  isFocusDispatchKind,
  isFocusKind,
  isFocusState,
  listFocus,
  normalizeBlockedRefs,
  normalizeEvidenceEntry,
  reconcileTickets,
  resolveBlocked,
  transitionFocus,
  writeFocus,
} from "../memory/focus.ts"
import type {
  BlockedRef,
  FocusEvidence,
  FocusItem,
  FocusState,
  FocusWriteResult,
  ListFocusOptions,
  ResolvedRef,
} from "../memory/focus.ts"
import { listArchivedFocus } from "../memory/focus-archive.ts"
import { focusIdsBlockedOnQuestion } from "../memory/focus-lookup.ts"
import { clampLimit } from "../memory/index.ts"
import { addMemory, isMemoryKind, listMemories, tombstoneMemory } from "../memory/memories.ts"
import type { MemoryRow } from "../memory/memories.ts"
import {
  QUESTION_ANSWERED,
  QUESTION_NOTE_MAX,
  QUESTION_OPEN,
  WITHDRAWN_QUESTION_FOCUS_REASON,
  answerQuestion,
  formatAnswerMessage,
  formatClosedMessage,
  getQuestion,
  listQuestions,
  openQuestionCount,
  withdrawQuestion,
} from "../memory/questions.ts"
import type { Question } from "../memory/questions.ts"
import { getProposalByJob } from "../memory/proposals.ts"
import { isValidSchedule } from "../memory/schedule.ts"
import { distillSopsFromLessons, listSops } from "../memory/sops.ts"
import type { SopRow } from "../memory/sops.ts"
import { USAGE_MAX_DAYS, usageSummary, usageSummaryByKind } from "../memory/usage.ts"
import { LOG_ID } from "./agents.ts"
import { startUserTurn } from "./agent-routes.ts"
import { HttpError, readJson, sendJson } from "./http.ts"
import { intParam, methodNotAllowed, notFound } from "./route-shared.ts"
import type { AppContext } from "./route-shared.ts"
import type { FocusDispatchability } from "./scheduler.ts"
import { notifyScheduler } from "./scheduler-hook.ts"

const MEMORY_ROOT_PATHS = new Set(["/api/search", "/api/dreams", "/api/dream", "/api/usage", "/api/sops"])

export function isMemoryPath(pathname: string, segments: string[]): boolean {
  return (
    MEMORY_ROOT_PATHS.has(pathname) ||
    segments[1] === "focus" ||
    segments[1] === "questions" ||
    segments[1] === "focus-signals" ||
    segments[1] === "memories"
  )
}

export async function handleMemoryRoutes(
  request: IncomingMessage,
  response: ServerResponse,
  ctx: AppContext,
  url: URL,
  method: string,
  segments: string[],
): Promise<void> {
  if (url.pathname === "/api/search") {
    handleSearch(response, ctx, url, method)
    return
  }
  if (url.pathname === "/api/dreams") {
    handleDreams(response, ctx, url, method)
    return
  }
  if (url.pathname === "/api/dream") {
    handleDream(response, ctx, method)
    return
  }
  if (url.pathname === "/api/usage") {
    handleUsage(response, ctx, url, method)
    return
  }
  if (url.pathname === "/api/sops") {
    handleSops(response, ctx, method)
    return
  }
  if (segments[1] === "questions") {
    await handleQuestions(request, response, ctx, url, method, segments)
    return
  }
  if (segments[1] === "focus-signals") {
    await handleFocusSignals(response, ctx, method, segments)
    return
  }
  if (segments[1] === "focus") {
    await handleFocus(request, response, ctx, url, method, segments)
    return
  }
  await handleMemories(request, response, ctx, url, method, segments)
}


async function handleQuestions(
  request: IncomingMessage,
  response: ServerResponse,
  ctx: AppContext,
  url: URL,
  method: string,
  segments: string[],
): Promise<void> {
  const db = requireMemoryDb(ctx)
  const id = typeof segments[2] === "string" && segments[2] !== "" ? segments[2] : undefined
  if (id === undefined) {
    if (method !== "GET") {
      methodNotAllowed(response, method)
      return
    }
    const limit = clampLimit(url.searchParams.get("limit") ?? "20")
    const open = listQuestions(db, { status: QUESTION_OPEN })
    const answered = listQuestions(db, { status: QUESTION_ANSWERED, limit })
    sendJson(response, 200, {
      open: open.map(questionView),
      answered: answered.map(questionView),
      count: openQuestionCount(db),
    })
    return
  }
  if (segments[3] !== "answer" && segments[3] !== "withdraw") {
    methodNotAllowed(response, method)
    return
  }
  if (method !== "POST") {
    methodNotAllowed(response, method)
    return
  }
  if (segments[3] === "withdraw") {
    const body = await readJson(request)
    const reason = typeof body.reason === "string" ? body.reason.trim() : ""
    if (reason.length > QUESTION_NOTE_MAX) {
      throw new HttpError(400, `reason must be at most ${QUESTION_NOTE_MAX} characters`)
    }
    const withdrawn = withdrawQuestion(db, { id, reason })
    if (withdrawn === undefined) throw new HttpError(404, `question ${id} is not open`)
    dropQuestionFocus(db, withdrawn)
    reconcileQuestionFocus(db, ctx.agentHome, id)
    notifyScheduler(ctx, "focus")
    const started = tellAgentQuestionClosed(ctx, withdrawn)
    sendJson(response, 200, { question: questionView(withdrawn), started })
    return
  }
  const body = await readJson(request)
  const text = typeof body.text === "string" ? body.text.trim() : ""
  if (text === "") throw new HttpError(400, "text must be a non-empty string")
  const answered = answerQuestion(db, { id, answer: text })
  if (answered === undefined) throw new HttpError(404, `question ${id} is not open`)
  reconcileQuestionFocus(db, ctx.agentHome, id)
  notifyScheduler(ctx, "focus")
  const message = formatAnswerMessage(answered, text)
  const started = startUserTurn(ctx, message)
  if (!started) openSession(LOG_ID, { home: ctx.agentHome }).appendUserMessage(message)
  sendJson(response, 202, { question: questionView(answered), started, turn: ctx.turns.state(LOG_ID) })
}

function reconcileQuestionFocus(db: DatabaseSync, agentHome: string, questionId: string): void {
  try {
    reconcileTickets({ db, agentHome })
  } catch (error) {
    process.stderr.write(
      `ctrl: question ${questionId} could not reconcile its focus: ${errorMessage(error)} — the answer is stored and still goes to the agent\n`,
    )
  }
}

function tellAgentQuestionClosed(ctx: AppContext, question: Question): boolean {
  const message = formatClosedMessage(question)
  try {
    if (startUserTurn(ctx, message)) return true
  } catch {}
  try {
    openSession(LOG_ID, { home: ctx.agentHome }).appendUserMessage(message)
  } catch {}
  return false
}

function dropQuestionFocus(db: DatabaseSync, question: Question): string[] {
  const dropped: string[] = []
  for (const id of focusIdsBlockedOnQuestion(db, question.id)) {
    if (getFocus(db, id)?.state !== "blocked") continue
    transitionFocus(db, {
      id,
      state: "dropped",
      reason: WITHDRAWN_QUESTION_FOCUS_REASON,
      blockedBy: [],
      system: true,
      systemReason: "the question was closed on the panel without an answer",
    })
    dropped.push(id)
  }
  return dropped
}

function questionRef(db: DatabaseSync, ref: ResolvedRef): Record<string, unknown> {
  const question = ref.kind === "user" ? getQuestion(db, ref.id) : undefined
  if (question === undefined) return { ...ref }
  return {
    ...ref,
    question: {
      text: question.text,
      ...(question.options.length > 0 ? { options: question.options } : {}),
      askedAt: question.askedAt,
      status: question.status,
    },
  }
}

function questionView(question: Question): Record<string, unknown> {
  return {
    id: question.id,
    text: question.text,
    options: question.options,
    focusId: question.focusId,
    key: question.key,
    askedAt: question.askedAt,
    status: question.status,
    answer: question.answer ?? null,
    closedAt: question.closedAt ?? null,
    closedReason: question.closedReason ?? null,
  }
}

function handleSops(response: ServerResponse, ctx: AppContext, method: string): void {
  const db = requireMemoryDb(ctx)
  if (method === "GET") {
    const sops = listSops(db).map((row) => sopView(row))
    sendJson(response, 200, { sops, count: sops.length })
    return
  }
  if (method === "POST") {
    const result = distillSopsFromLessons(db, { exportDir: join(ctx.agentHome, "sops") })
    sendJson(response, 200, {
      created: result.created,
      updated: result.updated,
      unchanged: result.unchanged,
      sops: result.sops.map((row) => sopView(row)),
    })
    return
  }
  methodNotAllowed(response, method)
}

function sopView(row: SopRow): Record<string, unknown> {
  return {
    id: row.id,
    scope: row.scope,
    pathGlobs: row.pathGlobs,
    title: row.title,
    body: row.body,
    sourceLessonIds: row.sourceLessonIds,
    importance: row.importance,
    updatedAt: row.updatedAt,
  }
}

function handleSearch(response: ServerResponse, ctx: AppContext, url: URL, method: string): void {
  if (method !== "GET") {
    methodNotAllowed(response, method)
    return
  }
  const q = (url.searchParams.get("q") ?? "").trim()
  if (q === "") {
    throw new HttpError(400, "q must be a non-empty string (GET /api/search?q=<text>&limit=<1-20>&before=<seq>)")
  }
  const limit = clampLimit(url.searchParams.get("limit"))
  const before = intParam(url.searchParams.get("before"))

  try {
    ctx.memory.importEvents()
  } catch {

  }
  const hits = ctx.memory.search(q, {
    limit,
    ...(before !== undefined && before >= 0 ? { beforeSeq: before } : {}),
  })
  sendJson(response, 200, { query: q, hits, count: hits.length })
}

async function handleFocus(
  request: IncomingMessage,
  response: ServerResponse,
  ctx: AppContext,
  url: URL,
  method: string,
  segments: string[],
): Promise<void> {
  const db = requireMemoryDb(ctx)
  const id = segments[2]
  if (segments[3] !== undefined) {
    notFound(response)
    return
  }
  if (id === undefined) {
    await handleFocusRoot(request, response, ctx, url, method)
    return
  }
  if (method === "DELETE") {
    let item: FocusItem | undefined
    try {
      item = completeFocus(db, id)
    } catch (error) {
      if (error instanceof FocusError) {
        sendJson(response, 400, { error: error.message, code: error.code })
        return
      }
      throw error
    }
    if (item === undefined) throw new HttpError(404, "focus item not found")
    notifyScheduler(ctx, "focus")
    ctx.eventBus?.publish("focus.update", { id: item.id, state: item.state })
    sendJson(response, 200, {
      item: focusView(item, db, ctx.agentHome, jobsByFocus(ctx.agentHome), focusChildren(db), focusAuto(ctx)),
    })
    return
  }
  methodNotAllowed(response, method)
}

function sendArchivedFocus(response: ServerResponse, ctx: AppContext, db: DatabaseSync, url: URL): void {
  const limit = intParam((url.searchParams.get("limit") ?? "").trim()) ?? 50
  const jobs = jobsByFocus(ctx.agentHome)
  const children = focusChildren(db)
  const auto = focusAuto(ctx)
  sendJson(response, 200, {
    items: listArchivedFocus(db, limit).map((item) => focusView(item, db, ctx.agentHome, jobs, children, auto)),
  })
}

async function handleFocusRoot(
  request: IncomingMessage,
  response: ServerResponse,
  ctx: AppContext,
  url: URL,
  method: string,
): Promise<void> {
  const db = requireMemoryDb(ctx)
  if (method === "GET") {
    if (url.searchParams.get("archived") === "1") return sendArchivedFocus(response, ctx, db, url)
    const items = listFocus(db, focusListOptions(url))
    const jobs = jobsByFocus(ctx.agentHome)
    const children = focusChildren(db)
    const auto = focusAuto(ctx)
    sendJson(response, 200, {
      items: items.map((item) => focusView(item, db, ctx.agentHome, jobs, children, auto)),
    })
    return
  }
  if (method === "POST") {
    const body = await readJson(request)
    const text = typeof body.text === "string" ? body.text.trim() : undefined
    const updateId = typeof body.id === "string" ? body.id.trim() : undefined
    if ((text === undefined || text === "") && (updateId === undefined || updateId === "")) {
      throw new HttpError(400, "text is required (or an id to update)")
    }
    if (body.state !== undefined && !isFocusState(body.state)) {
      throw new HttpError(400, `state must be one of ${FOCUS_STATES.join(", ")}`)
    }
    if (body.evidence !== undefined && (!Array.isArray(body.evidence) || body.evidence.some((value) => normalizeEvidenceEntry(value) === undefined))) {
      throw new HttpError(400, "evidence must be an array of strings or {kind:'job'|'proposal', id}")
    }
    if (body.parent !== undefined && typeof body.parent !== "string") {
      throw new HttpError(400, "parent must be the id of an existing focus item")
    }
    if (body.dispatch_kind !== undefined && !isFocusDispatchKind(body.dispatch_kind)) {
      throw new HttpError(400, `dispatch_kind must be one of ${FOCUS_DISPATCH_KINDS.join(", ")}`)
    }
    if (body.kind !== undefined && body.kind !== "" && !isFocusKind(body.kind)) {
      throw new HttpError(400, `kind must be one of ${FOCUS_KINDS.join(", ")}`)
    }
    if (body.schedule !== undefined && body.schedule !== "" && !isValidSchedule(body.schedule)) {
      throw new HttpError(
        400,
        "schedule must be a 5-field cron in UTC, an @hourly/@daily/@weekly alias, or 'every 30m'",
      )
    }
    const blockedBy = routeBlockedBy(body.blocked_by)
    const landsNew = updateId === undefined || updateId === "" || getFocus(db, updateId) === undefined
    const landsOpen = body.state === undefined || body.state === DEFAULT_FOCUS_STATE
    const accept = typeof body.accept === "string" ? body.accept : landsNew && landsOpen ? PANEL_FOCUS_ACCEPT : undefined
    let written: FocusWriteResult
    try {
      written = writeFocus(db, {
        ...(updateId !== undefined && updateId !== "" ? { id: updateId } : {}),
        ...(text !== undefined && text !== "" ? { text } : {}),
        ...(typeof body.key === "string" ? { key: body.key } : {}),
        ...(body.state !== undefined ? { state: String(body.state) } : {}),
        ...(Array.isArray(body.evidence) ? { evidence: body.evidence as FocusEvidence[] } : {}),
        ...(accept !== undefined ? { accept } : {}),
        ...(typeof body.why === "string" ? { why: body.why } : {}),
        ...(typeof body.reason === "string" ? { reason: body.reason } : {}),
        ...(typeof body.parent === "string" ? { parent: body.parent } : {}),
        ...(typeof body.dispatch_kind === "string" ? { dispatchKind: body.dispatch_kind } : {}),
        ...(typeof body.kind === "string" ? { kind: body.kind } : {}),
        ...(typeof body.schedule === "string" ? { schedule: body.schedule } : {}),
        ...(body.clear_schedule === true ? { clearSchedule: true } : {}),
        ...(typeof body.repo === "string" ? { repo: body.repo } : {}),
        ...(blockedBy !== undefined ? { blockedBy } : {}),
        ...(body.clear_blocked_by === true ? { clearBlockedBy: true } : {}),
        source: "user",
      })
    } catch (error) {
      if (error instanceof FocusError) {
        sendJson(response, 400, { error: error.message, code: error.code })
        return
      }
      throw error
    }
    const item = written.item
    notifyScheduler(ctx, "focus")
    ctx.eventBus?.publish("focus.update", { id: item.id, state: item.state })
    sendJson(response, 200, {
      item: focusView(item, db, ctx.agentHome, jobsByFocus(ctx.agentHome), focusChildren(db), focusAuto(ctx)),
      outcome: written.outcome,
    })
    return
  }
  methodNotAllowed(response, method)
}

function focusListOptions(url: URL): ListFocusOptions {
  const states: FocusState[] = []
  for (const part of (url.searchParams.get("state") ?? "").split(",")) {
    const state = part.trim()
    if (state === "") continue
    if (!isFocusState(state)) throw new HttpError(400, `state must be one of ${FOCUS_STATES.join(", ")}`)
    if (!states.includes(state)) states.push(state)
  }
  const rawLimit = (url.searchParams.get("limit") ?? "").trim()
  const limit: ListFocusOptions["limit"] = rawLimit === "all" ? "all" : intParam(rawLimit)
  return {
    includeDone: url.searchParams.get("all") === "1",
    ...(states.length > 0 ? { states } : {}),
    ...(limit !== undefined ? { limit } : {}),
  }
}

function routeBlockedBy(value: unknown): BlockedRef[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) throw new HttpError(400, "blocked_by must be an array of refs")
  for (const entry of value) {
    if (normalizeBlockedRefs([entry]).length === 0) {
      throw new HttpError(400, "blocked_by entries need kind plus id, note, name and until, or a condition check and target")
    }
  }
  return normalizeBlockedRefs(value)
}

function handleFocusSignals(
  response: ServerResponse,
  ctx: AppContext,
  method: string,
  segments: string[],
): void {
  if (method !== "POST") {
    methodNotAllowed(response, method)
    return
  }
  const name = typeof segments[2] === "string" ? safeSegment(segments[2]).trim() : ""
  if (name === "" || segments[3] !== undefined) throw new HttpError(400, "POST /api/focus-signals/:name needs one signal name")
  const db = requireMemoryDb(ctx)
  const states = markConditionSignal(db, name)
  let changed: Array<{ id: string; from: string; to: string }> = []
  try {
    changed = reconcileTickets({ db, agentHome: ctx.agentHome }).changed.map((entry) => ({
      id: entry.id,
      from: entry.from,
      to: entry.to,
    }))
  } catch (error) {
    process.stderr.write(`ctrl: focus signal ${name} could not reconcile: ${errorMessage(error)}\n`)
  }
  notifyScheduler(ctx, "focus")
  for (const entry of changed) ctx.eventBus?.publish("focus.update", { id: entry.id, state: entry.to })
  sendJson(response, 200, { signal: name, met: true, conditions: states, changed })
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function safeSegment(raw: string): string {
  try {
    return decodeURIComponent(raw)
  } catch {
    return raw
  }
}

async function handleMemories(
  request: IncomingMessage,
  response: ServerResponse,
  ctx: AppContext,
  url: URL,
  method: string,
  segments: string[],
): Promise<void> {
  const db = requireMemoryDb(ctx)
  const id = segments[2]
  if (segments[3] !== undefined) {
    notFound(response)
    return
  }
  if (id === undefined) {
    await handleMemoriesRoot(request, response, db, url, method)
    return
  }
  if (method === "DELETE") {
    if (!/^[a-zA-Z0-9_-]{1,80}$/.test(id)) throw new HttpError(400, "invalid memory id")
    const row = tombstoneMemory(db, id)
    if (row === undefined) throw new HttpError(404, "memory not found")
    sendJson(response, 200, { deleted: id })
    return
  }
  methodNotAllowed(response, method)
}

async function handleMemoriesRoot(
  request: IncomingMessage,
  response: ServerResponse,
  db: DatabaseSync,
  url: URL,
  method: string,
): Promise<void> {
  if (method === "GET") {
    const query = (url.searchParams.get("query") ?? "").trim()
    const kind = (url.searchParams.get("kind") ?? "").trim()
    if (kind !== "" && !isMemoryKind(kind)) {
      throw new HttpError(400, "kind must be fact, preference, decision, event, skill, or lesson")
    }
    const limit = intParam(url.searchParams.get("limit"))
    const rows = listMemories(db, {
      ...(query !== "" ? { query } : {}),
      ...(kind !== "" ? { kind } : {}),
      includeSuperseded: url.searchParams.get("all") === "1",
      ...(limit !== undefined ? { limit } : {}),
    })
    sendJson(response, 200, { memories: rows.map(memoryView), count: rows.length })
    return
  }
  if (method === "POST") {
    const body = await readJson(request)
    const text = typeof body.text === "string" ? body.text.trim() : ""
    if (text === "") throw new HttpError(400, "text must be a non-empty string")
    if (body.kind !== undefined && !isMemoryKind(body.kind)) {
      throw new HttpError(400, "kind must be fact, preference, decision, event, skill, or lesson")
    }
    if (body.tags !== undefined && (!Array.isArray(body.tags) || body.tags.some((tag) => typeof tag !== "string"))) {
      throw new HttpError(400, "tags must be an array of strings")
    }
    if (body.importance !== undefined && (typeof body.importance !== "number" || !Number.isFinite(body.importance))) {
      throw new HttpError(400, "importance must be a number between 0 and 1")
    }
    const written = addMemory(db, {
      text,
      ...(body.kind !== undefined ? { kind: String(body.kind) } : {}),
      ...(Array.isArray(body.tags) ? { tags: body.tags as string[] } : {}),
      ...(typeof body.importance === "number" ? { importance: body.importance } : {}),
    })
    sendJson(response, 201, {
      memory: memoryView(written.memory),
      ...(written.supersededIds !== undefined ? { supersededIds: written.supersededIds } : {}),
    })
    return
  }
  methodNotAllowed(response, method)
}

function handleDreams(response: ServerResponse, ctx: AppContext, url: URL, method: string): void {
  if (method !== "GET") {
    methodNotAllowed(response, method)
    return
  }
  const db = requireMemoryDb(ctx)
  const limit = intParam(url.searchParams.get("limit"))
  sendJson(response, 200, { runs: listDreamRuns(db, limit !== undefined ? { limit } : {}) })
}

function handleDream(response: ServerResponse, ctx: AppContext, method: string): void {
  if (method !== "POST") {
    methodNotAllowed(response, method)
    return
  }
  requireMemoryDb(ctx)
  if (ctx.dreams.running) throw new HttpError(409, "a dream is already running")
  void ctx.dreams.start(true)
  sendJson(response, 202, { started: true })
}

function handleUsage(response: ServerResponse, ctx: AppContext, url: URL, method: string): void {
  if (method !== "GET") {
    methodNotAllowed(response, method)
    return
  }
  const raw = (url.searchParams.get("days") ?? "").trim()
  const days = raw === "" ? undefined : usageDays(raw)
  if (url.searchParams.get("byKind") === "1") {
    const db = requireMemoryDb(ctx)
    sendJson(response, 200, usageSummaryByKind(db, days !== undefined ? { days } : {}))
    return
  }
  const db = requireMemoryDb(ctx)
  sendJson(response, 200, usageSummary(db, days !== undefined ? { days } : {}))
}

function usageDays(raw: string): number {
  const invalid = new HttpError(400, `days must be an integer between 1 and ${USAGE_MAX_DAYS}`)
  if (!/^\d+$/.test(raw)) throw invalid
  const parsed = Number.parseInt(raw, 10)
  if (parsed < 1 || parsed > USAGE_MAX_DAYS) throw invalid
  return parsed
}

const UNAVAILABLE: FocusDispatchability = {
  attempts: 0,
  dispatchedToday: 0,
  backedOff: false,
  inFlight: false,
  whyNotDispatchable: "no-worker",
}

function focusAuto(ctx: AppContext): Map<string, FocusDispatchability> {
  try {
    return ctx.scheduler?.dispatchability() ?? new Map()
  } catch {
    return new Map()
  }
}

function focusView(
  item: FocusItem,
  db: DatabaseSync,
  agentHome: string,
  jobs: Map<string, FocusJobRef[]> = jobsByFocus(agentHome),
  children: Map<string, string[]> = new Map(),
  auto?: Map<string, FocusDispatchability>,
): Record<string, unknown> {
  const blocked = resolveBlocked({ db, agentHome }, item)
  const blockedBy = blocked.blockedBy.map((ref) => questionRef(db, ref))
  const related = jobs.get(item.id) ?? []
  const dispatchable = auto === undefined ? UNAVAILABLE : auto.get(item.id) ?? UNAVAILABLE
  const kids = children.get(item.id) ?? []
  return {
    id: item.id,
    text: item.text,
    state: item.state,
    updatedAt: item.updatedAt,
    seq: item.seq ?? null,
    parent: item.parent ?? null,
    source: item.source ?? null,
    children: kids,
    ...(item.kind !== undefined ? { kind: item.kind } : {}),
    ...(item.schedule !== undefined ? { schedule: item.schedule } : {}),
    ...(kids.length > 0 ? { childProgress: goalChildProgress(db, item.id) } : {}),
    ...(item.evidence !== undefined && item.evidence.length > 0 ? { evidence: item.evidence } : {}),
    ...(item.accept !== undefined ? { accept: item.accept } : {}),
    ...(item.why !== undefined ? { why: item.why } : {}),
    ...(item.reason !== undefined ? { reason: item.reason } : {}),
    ready: blocked.ready,
    blockedBy,
    attempts: dispatchable.attempts,
    dispatchedToday: dispatchable.dispatchedToday,
    backedOff: dispatchable.backedOff,
    whyNotDispatchable: dispatchable.whyNotDispatchable,
    jobs: related.map((job) => ({
      id: job.id,
      state: job.state,
      task: job.task,
      startedAt: job.startedAt,
      elapsedMs: job.elapsedMs,
    })),
    proposals: related.flatMap((job) => {
      const proposal = getProposalByJob(db, job.id)
      return proposal === undefined ? [] : [{ id: proposal.id, status: proposal.status }]
    }),
  }
}

function memoryView(row: MemoryRow): Record<string, unknown> {
  return {
    id: row.id,
    kind: row.kind,
    text: row.text,
    tags: row.tags,
    importance: row.importance,
    confidence: row.confidence,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    ...(row.supersededBy !== undefined ? { supersededBy: row.supersededBy } : {}),
    ...(row.sourceFrom !== undefined ? { sourceFrom: row.sourceFrom } : {}),
    ...(row.sourceTo !== undefined ? { sourceTo: row.sourceTo } : {}),
  }
}

function requireMemoryDb(ctx: AppContext): DatabaseSync {
  const db = ctx.memory.handle()
  if (db === undefined) throw new HttpError(503, `memory database unavailable${ctx.memory.error !== undefined ? `: ${ctx.memory.error}` : ""}`)
  return db
}

export async function dreamOnce(ctx: AppContext, trigger: DreamTrigger = { force: false }): Promise<DreamResult> {
  const db = requireMemoryDb(ctx)
  try {
    ctx.memory.importEvents()
  } catch {

  }
  const log = openSession(LOG_ID, { home: ctx.agentHome })
  const meta = log.meta()
  await yieldToEventLoop()
  const model = meta.model !== "" ? meta.model : ctx.defaultModel
  const llm: DreamLlm = {
    complete: async (request) => {
      const client = ctx.createLlm(model, "dream")
      return await client.complete(request)
    },
  }

  const result = await runDream({
    db,
    agentHome: ctx.agentHome,
    incremental: true,
    llm,
    ...(trigger.force ? { force: true } : {}),
  })
  try {
    distillSopsFromLessons(db)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    process.stderr.write(`ctrl: could not refresh the project SOPs: ${message}\n`)
  }
  return result
}
