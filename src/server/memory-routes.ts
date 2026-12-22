import type { IncomingMessage, ServerResponse } from "node:http"
import { join } from "node:path"
import type { DatabaseSync } from "node:sqlite"
import { openSession } from "../engine/durable.ts"
import { jobsByFocus } from "../jobs/store.ts"
import type { FocusJobRef } from "../jobs/store.ts"
import { DEFAULT_FOCUS_STATE, FOCUS_DISPATCH_KINDS, FOCUS_KINDS, FOCUS_STATES, FocusError, PANEL_FOCUS_ACCEPT, ackAllFocus, ackFocus, completeFocus, focusChildren, getFocus, goalChildProgress, isFocusDispatchKind, isFocusKind, isFocusState, isFocusUnread, listFocus, listUnreadFocus, normalizeBlockedRefs, normalizeEvidenceEntry, reconcileTickets, resolveBlocked, transitionFocus, unreadFocusCount, writeFocus } from "../memory/focus.ts"
import type { BlockedRef, FocusEvidence, FocusItem, FocusState, FocusWriteResult, ListFocusOptions, ResolvedRef } from "../memory/focus.ts"
import { focusMessageSenderOf, requireHumanAck } from "./focus-identity.ts"
import { wakeActorQuestion } from "./question-actor-wake.ts"
import { getArchivedFocus, listArchivedFocus } from "../memory/focus-archive.ts"
import { focusIdsBlockedOnQuestion } from "../memory/focus-lookup.ts"
import { clampLimit } from "../memory/index.ts"
import { MEMORY_STATES, addMemory, deleteMemory, isMemoryKind, isMemoryState, listMemories, updateMemory } from "../memory/memories.ts"
import { addMemoryPointer, deleteMemoryPointer, getMemoryPointer, getMemoryPointerByLegacyId, listMemoryPointers, memoryPointerLegacyIds, updateMemoryPointer, type MemoryPointer } from "../memory/pointers.ts"
import { purgeMemory } from "../memory/memory-tombstone.ts"
import type { MemoryRow, MemoryState } from "../memory/memories.ts"
import { QUESTION_ANSWERED, QUESTION_NOTE_MAX, QUESTION_OPEN, WITHDRAWN_QUESTION_FOCUS_REASON, answerQuestion, formatAnswerMessage, formatClosedMessage, getQuestion, listQuestions, openQuestionCount, withdrawQuestion } from "../memory/questions.ts"
import type { Question } from "../memory/questions.ts"
import { getProposalByJob } from "../memory/proposals.ts"
import { isValidSchedule } from "../memory/schedule.ts"
import { distillSopsFromLessons, listSops } from "../memory/sops.ts"
import type { SopRow } from "../memory/sops.ts"
import { USAGE_MAX_DAYS, usageSummary, usageSummaryByKind } from "../memory/usage.ts"
import { focusUsageSummary } from "../memory/llm-requests.ts"
import { usageTimeZone } from "./usage-zone.ts"
import { LOG_ID } from "./agents.ts"
import { startUserTurn } from "./agent-routes.ts"
import { HttpError, readJson, sendJson } from "./http.ts"
import { finishedFocusCount, finishedFocusPage, focusPanel, focusPanelFinishedLimit } from "./ui-projection.ts"
import { COMPACTION_PATH, handleCompactionRoute } from "./compaction-routes.ts"
import { actorViewPatch, handleFocusActorOpen } from "./focus-actor-routes.ts"
import { focusStatsOf } from "./focus-stats.ts"
import { focusViewUsage } from "../focus/usage-accounting.ts"
import { handleMemoryAdminRoutes, isMemoryAdminPath } from "./memory-admin-routes.ts"
import { intParam, methodNotAllowed, notFound } from "./route-shared.ts"
import type { AppContext } from "./route-shared.ts"
import type { FocusActorUsage } from "../ports/focus-actor.ts"
import type { FocusDispatchability } from "./scheduler.ts"
import { notifyFocusMutation, notifyScheduler } from "./scheduler-hook.ts"
import { errorMessage } from "../shared/strings.ts"
import { cachedHotSync, cachedJobsByFocus, invalidateHotCache } from "./hot-cache.ts"
import { focusQuestionMemo, panelFocusCacheKey, type FocusQuestionMemo } from "./focus-cache.ts"
import { getIntSetting } from "../settings/settings.ts"
const MEMORY_ROOT_PATHS = new Set(["/api/search", "/api/usage", "/api/sops", COMPACTION_PATH])
export function isMemoryPath(pathname: string, segments: string[]): boolean {
  return MEMORY_ROOT_PATHS.has(pathname) || segments[1] === "focus" || segments[1] === "questions" || segments[1] === "memories" || isMemoryAdminPath(segments)
}
export async function handleMemoryRoutes(
  request: IncomingMessage,
  response: ServerResponse,
  ctx: AppContext,
  url: URL,
  method: string,
  segments: string[],
): Promise<void> {
  if (method !== "GET" && method !== "HEAD") invalidateHotCache()
  if (url.pathname === "/api/search") return handleSearch(response, ctx, url, method)
  if (url.pathname === "/api/usage") return handleUsage(response, ctx, url, method)
  if (url.pathname === "/api/sops") return handleSops(response, ctx, method)
  if (url.pathname === COMPACTION_PATH) return await handleCompactionRoute(request, response, ctx, method)
  if (segments[1] === "questions") return await handleQuestions(request, response, ctx, url, method, segments)
  if (segments[1] === "focus") return await handleFocus(request, response, ctx, url, method, segments)
  if (isMemoryAdminPath(segments)) return await handleMemoryAdminRoutes(request, response, ctx, url, method, segments)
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
      answered: answered.map((question) => ({
        ...questionView(question),
        orphan: question.focusId === undefined || getFocus(db, question.focusId) === undefined,
      })),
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
    const pendingWithdraw = getQuestion(db, id)
    if (unownedQuestion(db, pendingWithdraw)) reconcileQuestionFocus(db, ctx.agentHome, id)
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
  let pending = getQuestion(db, id)
  if (pending === undefined || pending.status !== QUESTION_OPEN) throw new HttpError(404, `question ${id} is not open`)
  if (unownedQuestion(db, pending)) {
    reconcileQuestionFocus(db, ctx.agentHome, id)
    pending = getQuestion(db, id) ?? pending
  }
  const sender = focusMessageSenderOf(request, ctx, body.sender)
  const woken = await wakeActorQuestion(ctx, db, pending, text, sender)
  const answered = woken ?? answerQuestion(db, { id, answer: text })
  if (answered === undefined) throw new HttpError(404, `question ${id} is not open`)
  if (woken === undefined) reconcileQuestionFocus(db, ctx.agentHome, id)
  notifyScheduler(ctx, "focus")
  const message = formatAnswerMessage(answered, text)
  const started = startUserTurn(ctx, message)
  if (!started) openSession(LOG_ID, { home: ctx.agentHome }).appendUserMessage(message)
  sendJson(response, 202, { question: questionView(answered), started, turn: ctx.turns.state(LOG_ID) })
}
function unownedQuestion(db: DatabaseSync, question: Question | undefined): boolean {
  return question !== undefined && (question.focusId === undefined || getFocus(db, question.focusId) === undefined)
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
      systemKind: "panel-close",
      systemReason: "the question was closed on the panel without an answer",
    })
    dropped.push(id)
  }
  return dropped
}
function questionRef(db: DatabaseSync, ref: ResolvedRef, memo?: FocusQuestionMemo): Record<string, unknown> {
  const question = ref.kind === "user" ? (memo === undefined ? getQuestion(db, ref.id) : memo.byId.get(ref.id)) : undefined
  if (question === undefined) return { ...ref }
  return {
    ...ref,
    question: {
      id: question.id,
      text: question.text,
      ...(question.options.length > 0 ? { options: question.options } : {}),
      askedAt: question.askedAt,
      status: question.status,
      ...(question.answer === undefined || question.answer === "" ? {} : { answer: question.answer }),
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
      removed: result.removed,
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
  const action = segments[3]
  if (action !== undefined && action !== "ack") {
    notFound(response)
    return
  }
  if (id === "ack" && action === undefined) {
    if (method !== "POST") {
      methodNotAllowed(response, method)
      return
    }
    requireHumanAck(request, ctx)
    const acked = ackAllFocus(db, undefined, "human")
    ctx.eventBus?.publish("focus.update", { all: true, acked })
    sendJson(response, 200, { acked, unreadCount: unreadFocusCount(db) })
    return
  }
  if (id === undefined) {
    await handleFocusRoot(request, response, ctx, url, method)
    return
  }
  if (action === "ack") {
    if (method !== "POST") {
      methodNotAllowed(response, method)
      return
    }
    requireHumanAck(request, ctx)
    const item = ackFocus(db, id, undefined, "human")
    if (item === undefined) throw new HttpError(404, "focus item not found")
    ctx.eventBus?.publish("focus.update", { id: item.id, state: item.state })
    sendJson(response, 200, { item: focusViewOne(item, ctx, db), unreadCount: unreadFocusCount(db) })
    return
  }
  if (method === "GET") {
    const item = getFocus(db, id) ?? getArchivedFocus(db, id)
    if (item === undefined) throw new HttpError(404, "focus item not found")
    sendJson(response, 200, { item: focusViewOne(item, ctx, db) })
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
      item: focusViewOne(item, ctx, db),
    })
    return
  }
  methodNotAllowed(response, method)
}
function sendArchivedFocus(response: ServerResponse, ctx: AppContext, db: DatabaseSync, url: URL): void {
  const limit = intParam((url.searchParams.get("limit") ?? "").trim()) ?? 50
  sendJson(response, 200, {
    items: focusViews(listArchivedFocus(db, limit), ctx, db),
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
    if (sendFocusPage(response, ctx, db, url)) return
    const items =
      url.searchParams.get("unread") === "1" ? listUnreadFocus(db) : listFocus(db, focusListOptions(url))
    sendJson(response, 200, { items: focusViews(items, ctx, db), unreadCount: unreadFocusCount(db) })
    return
  }
  if (method === "POST") {
    const body = await readJson(request)
    if (typeof body.goal === "string" && (typeof body.text !== "string" || body.text.trim() === "")) {
      await handleFocusActorOpen(response, ctx, body)
      return
    }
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
    const title = typeof body.title === "string" ? body.title.trim() : ""
    const landsOpen = body.state === undefined || body.state === DEFAULT_FOCUS_STATE
    const accept = typeof body.accept === "string" ? body.accept : landsNew && landsOpen ? PANEL_FOCUS_ACCEPT : undefined
    let written: FocusWriteResult
    try {
      written = writeFocus(db, {
        ...(updateId !== undefined && updateId !== "" ? { id: updateId } : {}),
        ...(text !== undefined && text !== "" ? { text } : {}),
        ...(title === "" ? {} : { title }),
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
        sendJson(response, 400, { error: error.message, code: error.code, field: error.field })
        return
      }
      throw error
    }
    const item = written.item
    notifyFocusMutation(ctx, item.id)
    ctx.eventBus?.publish("focus.update", { id: item.id, state: item.state })
    sendJson(response, 200, {
      item: focusViewOne(item, ctx, db),
      outcome: written.outcome,
    })
    return
  }
  methodNotAllowed(response, method)
}
function sendFocusPage(response: ServerResponse, ctx: AppContext, db: DatabaseSync, url: URL): boolean {
  if (url.searchParams.get("archived") === "1") {
    sendArchivedFocus(response, ctx, db, url)
    return true
  }
  if (url.searchParams.get("view") === "panel") {
    sendPanelFocus(response, ctx, db, url)
    return true
  }
  if (url.searchParams.get("view") === "finished") {
    sendFinishedFocus(response, ctx, db, url)
    return true
  }
  return false
}
function sendPanelFocus(response: ServerResponse, ctx: AppContext, db: DatabaseSync, url: URL): void {
  const payload = cachedHotSync(ctx, panelFocusCacheKey(ctx, db, url), () => {
    const items = focusPanel(db, {
      finishedLimit: focusPanelFinishedLimit(url.searchParams.get("finished")),
      includeUnread: url.searchParams.get("all") !== "1",
    })
    return {
      items: focusViews(items, ctx, db),
      unreadCount: unreadFocusCount(db),
      finishedTotal: finishedFocusCount(db),
      workQueueLimit: getIntSetting("workQueueLimit"),
    }
  })
  sendJson(response, 200, payload)
}
function sendFinishedFocus(response: ServerResponse, ctx: AppContext, db: DatabaseSync, url: URL): void {
  const page = finishedFocusPage(db, {
    limit: url.searchParams.get("limit"),
    cursor: url.searchParams.get("cursor"),
  })
  sendJson(response, 200, {
    items: focusViews(page.items, ctx, db),
    total: page.total,
    nextCursor: page.nextCursor,
  })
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
  const limit: ListFocusOptions["limit"] = rawLimit === "all" ? "all" : rawLimit === "" ? getIntSetting("workQueueLimit") : intParam(rawLimit)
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
  if (segments[3] === "purge") {
    if (segments[4] !== undefined) {
      notFound(response)
      return
    }
    if (method !== "DELETE") {
      methodNotAllowed(response, method, ["DELETE"])
      return
    }
    if (id === undefined || !/^[a-zA-Z0-9_-]{1,80}$/.test(id)) throw new HttpError(400, "invalid memory id")
    const purged = purgeMemory(db, id)
    if (!purged.ok) throw new HttpError(purged.missing === true ? 404 : 409, purged.reason ?? "purge refused")
    sendJson(response, 200, { purged: id, removed: true })
    return
  }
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
    const pointer = getMemoryPointer(db, id) ?? getMemoryPointerByLegacyId(db, id)
    if (pointer !== undefined) {
      if (!deleteMemoryPointer(db, pointer.id)) throw new HttpError(404, "memory not found")
      sendJson(response, 200, { deleted: id, removed: true, state: "deleted", pointer: true }); return
    }
    const row = deleteMemory(db, id)
    if (row === undefined) throw new HttpError(404, "memory not found")
    sendJson(response, 200, { deleted: id, removed: false, state: "deleted" })
    return
  }
  if (method === "PATCH") {
    if (!/^[a-zA-Z0-9_-]{1,80}$/.test(id)) throw new HttpError(400, "invalid memory id")
    const body = await readJson(request)
    const pointer = getMemoryPointer(db, id) ?? getMemoryPointerByLegacyId(db, id)
    if (pointer !== undefined) {
      const patched = await updatePointerRoute(db, pointer, body)
      sendJson(response, 200, { memory: pointerView(patched) }); return
    }
    if (typeof body.pinned !== "boolean") throw new HttpError(400, "pinned must be a boolean")
    const row = updateMemory(db, id, { pinned: body.pinned })
    if (row === undefined) throw new HttpError(404, "memory not found")
    sendJson(response, 200, { memory: memoryView(row) })
    return
  }
  methodNotAllowed(response, method)
}
function pointerView(pointer: MemoryPointer): Record<string, unknown> {
  return { id: pointer.id, kind: "pointer", text: pointer.note, note: pointer.note, refs: pointer.refs, tags: pointer.tags, pinned: pointer.pinned, state: "live", createdAt: pointer.createdAt, updatedAt: pointer.updatedAt, origin: pointer.origin ?? null, pointer: true }
}
function pointerStateIncluded(states: readonly MemoryState[] | undefined): boolean {
  return states === undefined || states.length === 0 || states.includes("live")
}
function pointerListOptions(url: URL, query: string, limit: number | undefined) {
  const tag = (url.searchParams.get("tag") ?? "").trim()
  const pinnedRaw = (url.searchParams.get("pinned") ?? "").trim().toLowerCase()
  const pinned = pinnedRaw === "1" || pinnedRaw === "true" ? true : pinnedRaw === "0" || pinnedRaw === "false" ? false : undefined
  return { ...(query === "" ? {} : { query }), ...(tag === "" ? {} : { tag }), ...(pinned === undefined ? {} : { pinned }), ...(limit === undefined ? {} : { limit }) }
}
function listMemoriesPayload(db: DatabaseSync, url: URL) {
  const query = (url.searchParams.get("query") ?? "").trim()
  const kind = (url.searchParams.get("kind") ?? "").trim()
  if (kind !== "" && kind !== "pointer" && !isMemoryKind(kind)) throw new HttpError(400, "kind must be one of fact, preference, decision, event, skill, lesson")
  const state = memoryStateParam(url)
  const limit = intParam(url.searchParams.get("limit"))
  const pointers = pointerStateIncluded(state) && (kind === "" || kind === "pointer") ? listMemoryPointers(db, pointerListOptions(url, query, limit)) : []
  const covered = memoryPointerLegacyIds(db)
  const oldLimit = limit !== undefined ? Math.min(100, Math.max(1, limit) + covered.size) : covered.size > 0 ? Math.min(100, 20 + covered.size) : undefined
  const rows = listMemories(db, { ...(query !== "" ? { query } : {}), ...(kind !== "" && kind !== "pointer" ? { kind } : {}), ...(state !== undefined ? { states: state } : {}), ...(oldLimit !== undefined ? { limit: oldLimit } : {}) }).filter((row) => !covered.has(row.id))
  const pointerViews = pointers.map(pointerView)
  const memories = [...pointerViews, ...rows.map(memoryView)].slice(0, limit === undefined ? 20 : Math.max(1, Math.min(limit, 100)))
  return { memories, count: memories.length, ...(pointerViews.length > 0 ? { pointers: pointerViews } : {}) }
}
async function updatePointerRoute(db: DatabaseSync, pointer: MemoryPointer, body: Record<string, unknown>) {
  if (body.pinned !== undefined && typeof body.pinned !== "boolean") throw new HttpError(400, "pinned must be a boolean")
  if (body.tags !== undefined && (!Array.isArray(body.tags) || body.tags.some((tag) => typeof tag !== "string"))) throw new HttpError(400, "tags must be an array of strings")
  if (body.note !== undefined && typeof body.note !== "string") throw new HttpError(400, "note must be a string")
  if (body.pinned === undefined && body.tags === undefined && body.note === undefined) throw new HttpError(400, "pinned, tags or note is required")
  try {
    const updated = updateMemoryPointer(db, pointer.id, { ...(typeof body.pinned === "boolean" ? { pinned: body.pinned } : {}), ...(Array.isArray(body.tags) ? { tags: body.tags as string[] } : {}), ...(typeof body.note === "string" ? { note: body.note } : {}) })
    if (updated === undefined) throw new HttpError(404, "memory not found")
    return updated
  } catch (error) {
    if (error instanceof HttpError) throw error
    throw new HttpError(400, errorMessage(error))
  }
}
async function createPointerRoute(db: DatabaseSync, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  if (body.tags !== undefined && (!Array.isArray(body.tags) || body.tags.some((tag) => typeof tag !== "string"))) throw new HttpError(400, "tags must be an array of strings")
  if (body.pin !== undefined && typeof body.pin !== "boolean") throw new HttpError(400, "pin must be a boolean")
  if (body.note !== undefined && typeof body.note !== "string") throw new HttpError(400, "note must be a string")
  if (body.text !== undefined && typeof body.text !== "string") throw new HttpError(400, "text must be a string")
  const note = typeof body.note === "string" ? body.note : typeof body.text === "string" ? body.text : ""
  try {
    const pointer = addMemoryPointer(db, { refs: body.refs as number[], note, ...(Array.isArray(body.tags) ? { tags: body.tags as string[] } : {}), pinned: body.pin === true })
    return { memory: pointerView(pointer), created: true }
  } catch (error) {
    throw new HttpError(400, errorMessage(error))
  }
}
async function handleMemoriesRoot(
  request: IncomingMessage,
  response: ServerResponse,
  db: DatabaseSync,
  url: URL,
  method: string,
): Promise<void> {
  if (method === "GET") {
    sendJson(response, 200, listMemoriesPayload(db, url))
    return
  }
  if (method === "POST") {
    const body = await readJson(request)
    if (body.refs !== undefined) {
      sendJson(response, 201, await createPointerRoute(db, body)); return
    }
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
    sendJson(response, 201, { memory: memoryView(written.memory), created: written.created })
    return
  }
  methodNotAllowed(response, method)
}
function memoryStateParam(url: URL): readonly MemoryState[] | undefined {
  const raw = (url.searchParams.get("state") ?? "").trim()
  if (raw === "") return url.searchParams.get("all") === "1" ? [] : undefined
  if (raw === "all") return []
  const state = isMemoryState(raw) ? raw : undefined
  if (state === undefined) throw new HttpError(400, `state must be one of ${MEMORY_STATES.join(", ")} or all`)
  return [state]
}
function handleUsage(response: ServerResponse, ctx: AppContext, url: URL, method: string): void {
  if (method !== "GET") {
    methodNotAllowed(response, method)
    return
  }
  const focusId = (url.searchParams.get("focus_id") || url.searchParams.get("focus") || "").trim()
  if (focusId !== "") {
    sendJson(response, 200, focusUsageSummary(requireMemoryDb(ctx), focusId))
    return
  }
  const raw = (url.searchParams.get("days") ?? "").trim()
  const days = raw === "" ? undefined : usageDays(raw)
  const timeZone = usageTimeZone()
  if (url.searchParams.get("byKind") === "1") {
    const db = requireMemoryDb(ctx)
    sendJson(response, 200, usageSummaryByKind(db, { days, timeZone }))
    return
  }
  const db = requireMemoryDb(ctx)
  sendJson(response, 200, usageSummary(db, { days, timeZone }))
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
function focusViews(items: FocusItem[], ctx: AppContext, db: DatabaseSync): Array<Record<string, unknown>> {
  const jobs = cachedJobsByFocus(ctx.agentHome)
  const children = focusChildren(db)
  const auto = focusAuto(ctx)
  const questions = focusQuestionMemo(db)
  return items.map((item) => focusView(item, db, ctx.agentHome, jobs, children, auto, ctx.focusActors?.inspectFocus(item.id)?.usage, questions, ctx.focusSpeed?.rateFor(item.id), Date.now()))
}
function focusViewOne(item: FocusItem, ctx: AppContext, db: DatabaseSync): Record<string, unknown> {
  const views = focusViews([item], ctx, db)
  const view = views[0]
  return view ?? focusView(item, db, ctx.agentHome, new Map(), new Map(), focusAuto(ctx), undefined, undefined, ctx.focusSpeed?.rateFor(item.id), Date.now())
}
function focusView(
  item: FocusItem,
  db: DatabaseSync,
  agentHome: string,
  jobs: Map<string, FocusJobRef[]> = jobsByFocus(agentHome),
  children: Map<string, string[]> = new Map(),
  auto?: Map<string, FocusDispatchability>,
  liveUsage?: FocusActorUsage,
  memo?: FocusQuestionMemo,
  tps?: number,
  nowMs?: number,
): Record<string, unknown> {
  const blocked = resolveBlocked({ db, agentHome }, item)
  const blockedBy = blocked.blockedBy.map((ref) => questionRef(db, ref, memo))
  const questions = memo === undefined ? listQuestions(db, { focusId: item.id }) : memo.byFocus.get(item.id) ?? []
  const related = jobs.get(item.id) ?? []
  const dispatchable = auto === undefined ? UNAVAILABLE : auto.get(item.id) ?? UNAVAILABLE
  const kids = children.get(item.id) ?? []
  const actorPatch = actorViewPatch(db, item.id, liveUsage)
  const state = typeof actorPatch.state === "string" ? actorPatch.state : item.state
  const usage = actorPatch.usage !== undefined ? (actorPatch.usage as FocusActorUsage) : focusViewUsage(db, item.id, liveUsage)
  return {
    id: item.id,
    text: item.text,
    state: item.state,
    ...actorPatch, ...(item.roleId === undefined ? {} : { roleId: item.roleId }), ...(item.roleName === undefined ? {} : { roleName: item.roleName }),
    updatedAt: item.updatedAt,
    stats: focusStatsOf({ state, createdAt: item.createdAt, updatedAt: item.updatedAt, deliveredAt: item.deliveredAt, usage, tps, nowMs }),
    seq: item.seq ?? null,
    unread: isFocusUnread(item),
    ...(item.deliveredAt === undefined ? {} : { deliveredAt: item.deliveredAt }),
    ...(item.ackedAt === undefined ? {} : { ackedAt: item.ackedAt }),
    ...(item.ackedBy === undefined ? {} : { ackedBy: item.ackedBy }),
    ...(item.noticeSeq === undefined ? {} : { noticeSeq: item.noticeSeq }),
    ...(item.noticeSummary === undefined ? {} : { noticeSummary: item.noticeSummary }),
    parent: item.parent ?? null,
    source: item.source ?? null,
    children: kids,
    ...(item.kind !== undefined ? { kind: item.kind } : {}),
    ...(item.title !== undefined ? { title: item.title } : {}),
    ...(item.deliverable !== undefined ? { deliverable: item.deliverable } : {}),
    ...(item.schedule !== undefined ? { schedule: item.schedule } : {}),
    ...(kids.length > 0 ? { childProgress: goalChildProgress(db, item.id) } : {}),
    ...(item.evidence !== undefined && item.evidence.length > 0 ? { evidence: item.evidence } : {}),
    ...(item.accept !== undefined ? { accept: item.accept } : {}),
    ...(item.checks !== undefined && item.checks.length > 0 ? { checks: item.checks } : {}),
    ...(item.why !== undefined ? { why: item.why } : {}),
    ...(item.reason !== undefined ? { reason: item.reason } : {}),
    ready: blocked.ready,
    asking: item.state === "blocked" && blocked.ready !== true && blockedBy.some((ref) => ref.met !== true && ref.kind === "user"),
    originSeqs: item.originSeqs ?? [],
    blockedBy,
    ...(questions.length > 0 ? { questions: questions.map(questionView) } : {}),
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
    state: row.state,
    pinned: row.pinned,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    ...(row.intoId !== undefined ? { intoId: row.intoId } : {}),
    ...(row.reason !== undefined ? { reason: row.reason } : {}),
    ...(row.sourceFrom !== undefined ? { sourceFrom: row.sourceFrom } : {}),
    ...(row.sourceTo !== undefined ? { sourceTo: row.sourceTo } : {}),
  }
}
function requireMemoryDb(ctx: AppContext): DatabaseSync {
  const db = ctx.memory.handle()
  if (db === undefined) throw new HttpError(503, `memory database unavailable${ctx.memory.error !== undefined ? `: ${ctx.memory.error}` : ""}`)
  return db
}
