import type { IncomingMessage, ServerResponse } from "node:http"
import { actorFocusViewState, resolveActorFocusState } from "../kernel/focus/actor-state.ts"
import { focusChecksRefusal, normalizeFocusChecks } from "../kernel/focus/checks.ts"
import type { FocusCheck } from "../kernel/focus/checks.ts"
import { FOCUS_DEPENDS_ON_LIMIT, FOCUS_DEPENDS_ON_MAX, FOCUS_DEPENDS_ON_MAX_HARD, evaluateFocusDependencies } from "../kernel/focus/dependencies.ts"
import { limitExceededMessage } from "../shared/limits.ts"
import { FOCUS_OPEN_STAGES_REQUIRED, validateFocusStageList } from "../focus/stage.ts"
import type { FocusActionResult, FocusActorService } from "../focus/service.ts"
import { completeFocusActorUsage, focusViewUsage } from "../focus/usage-accounting.ts"
import { actorHasHumanWait, getActorFocus, isActorFocus, listFocusMessages, listQueuedFocusActors } from "../memory/focus-actor-ledger.ts"
import type { ActorFocusRecord } from "../memory/focus-actor-ledger.ts"
import type { MemoryDb } from "../memory/store-sqlite.ts"
import { emptyFocusActorUsage, isFocusMessageMode } from "../ports/focus-actor.ts"
import type { FocusActorImage, FocusActorUsage, FocusMessageMode } from "../ports/focus-actor.ts"
import { readFocusSessionLog } from "../runtime/focus-session-log.ts"
import { HttpError, readJson, sendJson } from "./http.ts"
import { SSE_HEARTBEAT_MS, sseFrame } from "./event-bus.ts"
import { actorRoleOf, focusMessageSenderOf } from "./focus-identity.ts"
import type { BusFrame } from "./event-bus.ts"
import { methodNotAllowed } from "./route-shared.ts"
import type { AppContext } from "./route-shared.ts"
import { focusStatsView } from "./focus-stats.ts"

const FOCUS_ACTOR_ACTIONS: readonly string[] = ["messages", "events", "stream", "stats", "drop", "complete", "reopen", "update", "abort", "amend"]

const FOCUS_EVENTS_DEFAULT_LIMIT = 50

const FOCUS_EVENTS_MAX_LIMIT = 200

function waitingBlockerSummary(db: MemoryDb, focusId: string): { id: string; title: string; state: string } {
  const blocker = getActorFocus(db, focusId)
  if (blocker === undefined) return { id: focusId, title: focusId, state: "dropped" }
  const title = blocker.title.trim()
  const effective = resolveActorFocusState(blocker.actorState, actorHasHumanWait(db, blocker.id))
  return { id: blocker.id, title: title === "" ? blocker.id : title, state: actorFocusViewState(effective, blocker.actorStatus) }
}

export function actorViewPatch(db: MemoryDb, focusId: string, liveUsage?: FocusActorUsage): Record<string, unknown> {
  if (!isActorFocus(db, focusId)) return {}
  const actor = getActorFocus(db, focusId)
  if (actor === undefined) return {}
  const effective = resolveActorFocusState(actor.actorState, actorHasHumanWait(db, actor.id))
  const state = actorFocusViewState(effective, actor.actorStatus)
  const verdict = evaluateFocusDependencies(actor.dependsOn ?? [], (id) => getActorFocus(db, id)?.actorState)
  const waitingOn = verdict.status === "waiting" ? verdict.pendingIds : []
  const waitingOnFocus = waitingOn.map((id) => waitingBlockerSummary(db, id))
  return {
    state,
    actorState: effective,
    actorStatus: actor.actorStatus,
    deployRequired: actor.deployRequired,
    ...(actor.key === undefined ? {} : { key: actor.key }),
    ...(actor.dependsOn === undefined || actor.dependsOn.length === 0 ? {} : { dependsOn: actor.dependsOn }),
    ...(waitingOn.length === 0 ? {} : { waitingOn }),
    ...(waitingOnFocus.length === 0 ? {} : { waitingOnFocus }),
    ...(actor.queuedAt === undefined ? {} : { queuedAt: actor.queuedAt }),
    ...(actor.actorState === "queued"
      ? { queuePosition: listQueuedFocusActors(db).findIndex((item) => item.id === actor.id) + 1 }
      : {}),
    ...(actor.roleId === undefined ? {} : { roleId: actor.roleId }),
    ...(actor.roleName === undefined ? {} : { roleName: actor.roleName }),
    ...(actor.machineId === undefined ? {} : { machineId: actor.machineId }),
    ...(actor.machineName === undefined ? {} : { machineName: actor.machineName }),
    ...(actor.cwd === undefined || actor.cwd === "" ? {} : { cwd: actor.cwd }),
    ...(actor.triggerId === undefined ? {} : { triggerId: actor.triggerId }),
    ...(actor.triggerName === undefined ? {} : { triggerName: actor.triggerName }),
    ...(actor.stageSummary === undefined ? {} : { stageSummary: actor.stageSummary }),
    ...(Array.isArray(actor.stages) && actor.stages.length > 0 ? { stages: actor.stages } : {}),
    ...(typeof actor.stageCurrent === "string" && actor.stageCurrent !== "" ? { stageCurrent: actor.stageCurrent } : {}),
    ...(actor.tokenBudget === undefined ? {} : { tokenBudget: actor.tokenBudget }),
    ...(actor.maxSteps === undefined ? {} : { maxSteps: actor.maxSteps }),
    usage: focusViewUsage(db, focusId, liveUsage),
  }
}

const ACTOR_ACTIONS: ReadonlySet<string> = new Set<string>(FOCUS_ACTOR_ACTIONS)

export function isFocusActorPath(_pathname: string, segments: string[]): boolean {
  return segments[0] === "api" && segments[1] === "focus" && segments.length === 4 && ACTOR_ACTIONS.has(segments[3] ?? "")
}

function requireActors(ctx: AppContext): FocusActorService {
  if (ctx.focusActors === undefined) throw new HttpError(503, "focus actors are not available")
  return ctx.focusActors
}

function actorErrorStatus(message: string): number {
  if (/not found/u.test(message)) return 404
  if (/reopen|settled/u.test(message)) return 409
  if (/unavailable/u.test(message)) return 503
  if (/must be|must stay|required|invalid|remote working directory|^ROOT_NOT_FOUND:|^PATH_DENIED:|^AUTH_FAILED:|^AUTH_AGENT_UNAVAILABLE:|^AUTH_KEY_INVALID:|^AUTH_LOCAL_UNAVAILABLE:|^HOST_KEY_UNKNOWN:|^MACHINE_OFFLINE:|^PROXY_FAILED:|^CONNECTION_LOST:|^TIMEOUT:/u.test(message)) return 400
  return 409
}

function actorResult(result: FocusActionResult): Extract<FocusActionResult, { ok: true }> {
  if (result.ok) return result
  throw new HttpError(actorErrorStatus(result.error), result.error)
}

function actorView(actors: FocusActorService, focusId: string, fallback: ActorFocusRecord): Record<string, unknown> {
  const view = actors.inspectFocus(focusId) ?? fallback
  return {
    ...view,
    ...(view.machineId === undefined && fallback.machineId !== undefined ? { machineId: fallback.machineId } : {}),
    ...(view.machineName === undefined && fallback.machineName !== undefined ? { machineName: fallback.machineName } : {}),
    ...(view.cwd === undefined && fallback.cwd !== undefined && fallback.cwd !== "" ? { cwd: fallback.cwd } : {}),
    stageSummary: typeof view.stageSummary === "string" ? view.stageSummary : "",
    stages: Array.isArray(view.stages) ? view.stages : [],
    stageCurrent: typeof view.stageCurrent === "string" ? view.stageCurrent : "",
    deliverable: typeof view.deliverable === "string" ? view.deliverable : "",
    repo: typeof view.repo === "string" ? view.repo : "",
    checks: Array.isArray(view.checks) ? view.checks : [],
    deployRequired: view.deployRequired === true,
    activeSubagents: "activeSubagents" in view && Array.isArray(view.activeSubagents) ? view.activeSubagents : [],
    usage: "usage" in view && view.usage !== undefined && view.usage !== null ? view.usage : emptyFocusActorUsage(),
    messages: "messages" in view && Array.isArray(view.messages) ? view.messages : [],
  }
}

function actorItem(actors: FocusActorService, focusId: string, fallback: ActorFocusRecord): unknown {
  return actorView(actors, focusId, fallback)
}

function openChecks(value: unknown): FocusCheck[] | undefined {
  if (value === undefined) return undefined
  const problem = focusChecksRefusal(value)
  if (problem !== undefined) throw new HttpError(400, problem)
  return normalizeFocusChecks(value) ?? []
}

function openPositiveInt(value: unknown, field: string): number | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    throw new HttpError(400, `${field} must be a positive integer`)
  }
  return value
}

function openText(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  return trimmed === "" ? undefined : trimmed
}

function openRole(value: unknown): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== "string") throw new HttpError(400, "role must be a non-empty string")
  const text = value.trim()
  if (text === "") throw new HttpError(400, "role must be a non-empty string")
  return text
}

function openStages(value: unknown): string[] | undefined {
  if (value === undefined || value === null) return undefined
  const checked = validateFocusStageList(value)
  if (!checked.ok) throw new HttpError(400, checked.error)
  return checked.values
}

function openRequiredStages(value: unknown): string[] {
  if (value === undefined || value === null) throw new HttpError(400, FOCUS_OPEN_STAGES_REQUIRED)
  const checked = validateFocusStageList(value)
  if (!checked.ok) throw new HttpError(400, checked.error)
  return checked.values
}

function openKey(value: unknown): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== "string") throw new HttpError(400, "key must be a non-empty string")
  const text = value.trim()
  if (text === "") throw new HttpError(400, "key must be a non-empty string")
  return text
}

function openDependsOn(value: unknown): string[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) throw new HttpError(400, "depends_on must be an array of strings")
  if (value.length > FOCUS_DEPENDS_ON_MAX_HARD) {
    throw new HttpError(
      400,
      limitExceededMessage({
        label: "depends_on 收到",
        current: value.length,
        spec: FOCUS_DEPENDS_ON_LIMIT,
        kind: "count",
        fix: `请只保留最关键的前 ${FOCUS_DEPENDS_ON_MAX} 个前置 Focus id/key（容错上限 ${FOCUS_DEPENDS_ON_MAX_HARD} 个）`,
      }),
    )
  }
  const seen = new Set<string>()
  const result: string[] = []
  for (let index = 0; index < value.length; index += 1) {
    const entry = value[index]
    if (typeof entry !== "string") throw new HttpError(400, `depends_on[${index}] must be a non-empty string`)
    const text = entry.trim()
    if (text === "") throw new HttpError(400, `depends_on[${index}] must be a non-empty string`)
    if (seen.has(text)) continue
    seen.add(text)
    result.push(text)
  }
  return result
}

export async function handleFocusActorOpen(
  response: ServerResponse,
  ctx: AppContext,
  body: Record<string, unknown>,
): Promise<void> {
  const actors = requireActors(ctx)
  const title = bodyText(body.title, "title")
  const goal = bodyText(body.goal, "goal")
  const deploy = body.deploy_required ?? body.deployRequired
  if (deploy !== undefined && typeof deploy !== "boolean") {
    throw new HttpError(400, "deploy_required must be a boolean")
  }
  const checks = openChecks(body.checks)
  const tokenBudget = openPositiveInt(body.token_budget ?? body.tokenBudget, "token_budget")
  const maxSteps = openPositiveInt(body.max_steps ?? body.maxSteps, "max_steps")
  const repo = openText(body.repo)
  const cwd = openText(body.cwd)
  const machine = openText(body.machine)
  if (body.role_id !== undefined || body.roleId !== undefined) {
    throw new HttpError(400, "role must be passed as role; role_id is not accepted")
  }
  const role = openRole(body.role)
  const stages = openRequiredStages(body.stages)
  const key = openKey(body.key)
  const dependsOn = openDependsOn(body.depends_on ?? body.dependsOn)
  let record: ActorFocusRecord
  try {
    record = await actors.openFocus({
      title,
      goal,
      ...(repo === undefined ? {} : { repo }),
      ...(cwd === undefined ? {} : { cwd }),
      ...(machine === undefined ? {} : { machine }),
      ...(checks === undefined ? {} : { checks }),
      ...(deploy === undefined ? {} : { deployRequired: deploy }),
      ...(tokenBudget === undefined ? {} : { tokenBudget }),
      ...(maxSteps === undefined ? {} : { maxSteps }),
      stages,
      ...(role === undefined ? {} : { role }),
      ...(key === undefined ? {} : { key }),
      ...(dependsOn === undefined ? {} : { dependsOn }),
    })
  } catch (error) {
    throw new HttpError(400, error instanceof Error ? error.message : String(error))
  }
  sendJson(response, 200, { item: actors.inspectFocus(record.id) ?? record, outcome: "created" })
}

function bodyText(value: unknown, field: string): string {
  const text = typeof value === "string" ? value.trim() : ""
  if (text === "") throw new HttpError(400, `${field} must be a non-empty string`)
  return text
}

function optionalText(value: unknown, field: string): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== "string") throw new HttpError(400, `${field} must be a string`)
  const text = value.trim()
  return text === "" ? undefined : text
}

function messageMode(value: unknown): FocusMessageMode {
  if (value === undefined) return "normal"
  if (!isFocusMessageMode(value)) {
    throw new HttpError(400, "mode must be one of normal, steer, follow_up, redirect")
  }
  return value
}

function focusImages(value: unknown): FocusActorImage[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) throw new HttpError(400, "images must be an array")
  const images: FocusActorImage[] = []
  for (const entry of value) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      throw new HttpError(400, "images must be objects with data and mimeType")
    }
    const record = entry as Record<string, unknown>
    const data = typeof record.data === "string" ? record.data : ""
    const mimeType = typeof record.mimeType === "string" ? record.mimeType.trim() : ""
    if (data === "" || mimeType === "") throw new HttpError(400, "images must be objects with data and mimeType")
    images.push({ data, mimeType })
  }
  return images
}

async function handleMessages(
  request: IncomingMessage,
  response: ServerResponse,
  ctx: AppContext,
  focusId: string,
  method: string,
): Promise<void> {
  if (method !== "POST") {
    methodNotAllowed(response, method)
    return
  }
  const actors = requireActors(ctx)
  const body = await readJson(request)
  const text = bodyText(body.text, "text")
  const mode = messageMode(body.mode)
  const images = focusImages(body.images)
  const sender = focusMessageSenderOf(request, ctx, body.sender)
  if (body.reopen !== undefined && typeof body.reopen !== "boolean") {
    throw new HttpError(400, "reopen must be a boolean")
  }
  if (body.stages !== undefined && body.stages !== null && body.reopen !== true) {
    throw new HttpError(400, "stages requires reopen=true on focus_message; use focus_update to replace stages")
  }
  const stages = openStages(body.stages)
  const result = actorResult(
    await actors.sendMessage({
      focusId,
      sender,
      text,
      mode,
      ...(body.reopen === undefined ? {} : { reopen: body.reopen }),
      ...(stages === undefined ? {} : { stages }),
      ...(images === undefined ? {} : { images }),
    }),
  )
  sendJson(response, 200, {
    ok: true,
    focusId,
    ack: result.ack ?? null,
    item: actorItem(actors, focusId, result.focus),
    message: result.message ?? null,
  })
}

function eventsLimit(limit: string | null): number {
  if (limit === null || limit.trim() === "") return FOCUS_EVENTS_DEFAULT_LIMIT
  const trimmed = limit.trim()
  if (!/^\d+$/u.test(trimmed)) throw new HttpError(400, "limit must be a positive integer")
  const value = Number.parseInt(trimmed, 10)
  if (!Number.isFinite(value) || value < 1) throw new HttpError(400, "limit must be a positive integer")
  return Math.min(value, FOCUS_EVENTS_MAX_LIMIT)
}

function eventsUsage(
  view: Record<string, unknown>,
  diskUsage: FocusActorUsage,
  focusId: string,
  model: string | null,
): FocusActorUsage {
  const raw = view.usage
  if (typeof raw === "object" && raw !== null && (raw as FocusActorUsage).calls > 0) return raw as FocusActorUsage
  return completeFocusActorUsage(diskUsage, focusId, model)
}

function handleStats(response: ServerResponse, ctx: AppContext, focusId: string, method: string): void {
  if (method !== "GET") {
    methodNotAllowed(response, method)
    return
  }
  const db = ctx.memory.handle()
  if (db === undefined) throw new HttpError(503, "memory database unavailable")
  const liveUsage = ctx.focusActors?.inspectFocus(focusId)?.usage
  const view = focusStatsView(db, focusId, ctx.focusSpeed, liveUsage)
  if (view === undefined) throw new HttpError(404, `focus ${focusId} not found`)
  sendJson(response, 200, view)
}

function handleEvents(response: ServerResponse, ctx: AppContext, focusId: string, url: URL, method: string): void {
  if (method !== "GET") {
    methodNotAllowed(response, method)
    return
  }
  const actors = requireActors(ctx)
  const raw = actors.inspectFocus(focusId)
  if (raw === undefined) throw new HttpError(404, `focus ${focusId} not found`)
  const view = actorView(actors, focusId, raw)
  const limit = eventsLimit(url.searchParams.get("limit"))
  const db = ctx.memory.handle()
  const fallback = Array.isArray(view.messages) ? view.messages.slice(-limit) : []
  let messages = fallback
  if (db !== undefined) {
    try {
      messages = listFocusMessages(db, focusId, limit)
    } catch {
      messages = fallback
    }
  }
  const disk = readFocusSessionLog(view.sessionDir)
  const model = disk.model ?? (typeof view.model === "string" && view.model !== "" ? view.model : null)
  sendJson(response, 200, {
    ...view,
    usage: eventsUsage(view, disk.usage, focusId, model),
    model,
    activity: disk.activity,
    messages,
  })
}

function payloadFocusId(data: unknown): string {
  if (typeof data !== "object" || data === null) return ""
  const record = data as Record<string, unknown>
  if (typeof record.focusId === "string") return record.focusId
  if (typeof record.id === "string") return record.id
  return ""
}

function streamWrite(response: ServerResponse, chunk: string): void {
  if (response.writableEnded || response.destroyed) return
  try {
    response.write(chunk)
  } catch {
    return
  }
}

function handleStream(request: IncomingMessage, response: ServerResponse, ctx: AppContext, focusId: string, method: string): void {
  if (method !== "GET") {
    methodNotAllowed(response, method)
    return
  }
  const actors = requireActors(ctx)
  if (actors.inspectFocus(focusId) === undefined) throw new HttpError(404, `focus ${focusId} not found`)
  const bus = ctx.eventBus
  if (bus === undefined) throw new HttpError(503, "the event bus is not available")
  response.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache",
    connection: "keep-alive",
    "x-accel-buffering": "no",
  })
  response.flushHeaders?.()
  let detach: () => void = () => undefined
  let timer: NodeJS.Timeout | undefined
  let closed = false
  const cleanup = (): void => {
    if (closed) return
    closed = true
    detach()
    if (timer !== undefined) clearInterval(timer)
    timer = undefined
  }
  detach = bus.subscribe((frame: BusFrame) => {
    if (closed) return
    if (frame.topic !== "focus.actor.event" && frame.topic !== "focus.update") return
    if (payloadFocusId(frame.data) !== focusId) return
    streamWrite(response, sseFrame(frame.topic, frame.data))
  })
  timer = setInterval(() => {
    streamWrite(response, ": heartbeat\n\n")
  }, SSE_HEARTBEAT_MS)
  timer.unref?.()
  request.on?.("close", cleanup)
  request.on?.("error", cleanup)
  response.on?.("close", cleanup)
  response.on?.("error", cleanup)
}

async function handleDrop(
  request: IncomingMessage,
  response: ServerResponse,
  ctx: AppContext,
  focusId: string,
  method: string,
): Promise<void> {
  if (method !== "POST") {
    methodNotAllowed(response, method)
    return
  }
  const actors = requireActors(ctx)
  const body = await readJson(request)
  const reason = bodyText(body.reason, "reason")
  const sender = focusMessageSenderOf(request, ctx, body.sender)
  const result = actorResult(await actors.dropFocus(focusId, reason, actorRoleOf(sender)))
  sendJson(response, 200, { ok: true, item: actorItem(actors, focusId, result.focus) })
}

async function handleComplete(
  request: IncomingMessage,
  response: ServerResponse,
  ctx: AppContext,
  focusId: string,
  method: string,
): Promise<void> {
  if (method !== "POST") {
    methodNotAllowed(response, method)
    return
  }
  const actors = requireActors(ctx)
  const body = await readJson(request)
  const summary = optionalText(body.summary, "summary")
  const sender = focusMessageSenderOf(request, ctx, body.sender)
  const result = actorResult(await actors.completeFocusByHuman(focusId, summary, actorRoleOf(sender)))
  sendJson(response, 200, { ok: true, item: actorItem(actors, focusId, result.focus) })
}

async function handleReopen(
  request: IncomingMessage,
  response: ServerResponse,
  ctx: AppContext,
  focusId: string,
  method: string,
): Promise<void> {
  if (method !== "POST") {
    methodNotAllowed(response, method)
    return
  }
  const actors = requireActors(ctx)
  const body = await readJson(request)
  const note = optionalText(body.note, "note")
  const stages = openStages(body.stages)
  const sender = focusMessageSenderOf(request, ctx, body.sender)
  const result = actorResult(await actors.reopenFocus(focusId, note, sender, stages))
  sendJson(response, 200, { ok: true, item: actorItem(actors, focusId, result.focus) })
}

function updateLimit(value: unknown, field: string): number | null | undefined {
  if (value === undefined) return undefined
  if (value === null) return null
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    throw new HttpError(400, `${field} must be a positive integer or null`)
  }
  return value
}

function updateText(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== "string") throw new HttpError(400, `${field} must be a non-empty string`)
  const text = value.trim()
  if (text === "") throw new HttpError(400, `${field} must be a non-empty string`)
  return text
}

function updateRepo(value: unknown): string | null | undefined {
  if (value === undefined) return undefined
  if (value === null) return null
  if (typeof value !== "string") throw new HttpError(400, "repo must be a non-empty string or null")
  const text = value.trim()
  if (text === "") throw new HttpError(400, "repo must be a non-empty string or null")
  return text
}

async function handleAmend(
  request: IncomingMessage,
  response: ServerResponse,
  ctx: AppContext,
  focusId: string,
  method: string,
): Promise<void> {
  if (method !== "POST") {
    methodNotAllowed(response, method)
    return
  }
  const actors = requireActors(ctx)
  if (actors.inspectFocus(focusId) === undefined) throw new HttpError(404, `focus ${focusId} not found`)
  const body = await readJson(request)
  const text = bodyText(body.text, "text")
  if (body.mode !== undefined && body.mode !== "append" && body.mode !== "redirect") {
    throw new HttpError(400, "mode must be one of append, redirect")
  }
  const sender = focusMessageSenderOf(request, ctx, body.sender)
  const result = actorResult(
    await actors.sendMessage({
      focusId,
      sender,
      text,
      mode: body.mode === "redirect" ? "redirect" : "steer",
    }),
  )
  sendJson(response, 200, {
    ok: true,
    focusId,
    item: actorItem(actors, focusId, result.focus),
    message: result.message ?? null,
  })
}

async function handleUpdate(
  request: IncomingMessage,
  response: ServerResponse,
  ctx: AppContext,
  focusId: string,
  method: string,
): Promise<void> {
  if (method !== "POST") {
    methodNotAllowed(response, method)
    return
  }
  const actors = requireActors(ctx)
  const body = await readJson(request)
  if (body.machine !== undefined || body.machineId !== undefined || body.machine_id !== undefined) {
    throw new HttpError(400, "machine is fixed for the Focus lifecycle and cannot be changed; create a new Focus to use another machine")
  }
  const title = updateText(body.title, "title")
  const goal = updateText(body.goal, "goal")
  const checks = openChecks(body.checks)
  const deploy = body.deploy_required ?? body.deployRequired
  if (deploy !== undefined && typeof deploy !== "boolean") {
    throw new HttpError(400, "deploy_required must be a boolean")
  }
  const repo = updateRepo(body.repo)
  const cwd = updateText(body.cwd, "cwd")
  const stages = openStages(body.stages)
  const tokenBudget = updateLimit(body.token_budget ?? body.tokenBudget, "token_budget")
  const maxSteps = updateLimit(body.max_steps ?? body.maxSteps, "max_steps")
  const dependsOn = openDependsOn(body.depends_on ?? body.dependsOn)
  if (body.reopen !== undefined && typeof body.reopen !== "boolean") {
    throw new HttpError(400, "reopen must be a boolean")
  }
  const note = optionalText(body.note, "note")
  const sender = focusMessageSenderOf(request, ctx, body.sender)
  const result = actorResult(
    await actors.updateFocus({
      focusId,
      sender,
      ...(title === undefined ? {} : { title }),
      ...(goal === undefined ? {} : { goal }),
      ...(checks === undefined ? {} : { checks }),
      ...(deploy === undefined ? {} : { deployRequired: deploy }),
      ...(repo === undefined ? {} : { repo }),
      ...(cwd === undefined ? {} : { cwd }),
      ...(tokenBudget === undefined ? {} : { tokenBudget }),
      ...(maxSteps === undefined ? {} : { maxSteps }),
      ...(stages === undefined ? {} : { stages }),
      ...(dependsOn === undefined ? {} : { dependsOn }),
      ...(body.reopen === undefined ? {} : { reopen: body.reopen }),
      ...(note === undefined ? {} : { note }),
    }),
  )
  sendJson(response, 200, {
    ok: true,
    focusId,
    item: actorItem(actors, focusId, result.focus),
    message: result.message ?? null,
  })
}

async function handleAbort(
  request: IncomingMessage,
  response: ServerResponse,
  ctx: AppContext,
  focusId: string,
  method: string,
): Promise<void> {
  if (method !== "POST") {
    methodNotAllowed(response, method)
    return
  }
  const actors = requireActors(ctx)
  if (actors.inspectFocus(focusId) === undefined) throw new HttpError(404, `focus ${focusId} not found`)
  const runtime = ctx.focusRuntime
  if (runtime === undefined) throw new HttpError(503, "focus runtime is not available")
  const body = await readJson(request)
  const handle = await runtime.attach(focusId)
  if (handle !== undefined) await handle.abort(actorRoleOf(focusMessageSenderOf(request, ctx, body.sender)))
  sendJson(response, 200, { ok: true, focusId })
}

export async function handleFocusActorRoutes(
  request: IncomingMessage,
  response: ServerResponse,
  ctx: AppContext,
  url: URL,
  method: string,
  segments: string[],
): Promise<boolean> {
  if (!isFocusActorPath(url.pathname, segments)) return false
  const focusId = segments[2] ?? ""
  const action = segments[3] ?? ""
  if (action === "messages") await handleMessages(request, response, ctx, focusId, method)
  else if (action === "events") handleEvents(response, ctx, focusId, url, method)
  else if (action === "stats") handleStats(response, ctx, focusId, method)
  else if (action === "stream") handleStream(request, response, ctx, focusId, method)
  else if (action === "drop") await handleDrop(request, response, ctx, focusId, method)
  else if (action === "complete") await handleComplete(request, response, ctx, focusId, method)
  else if (action === "reopen") await handleReopen(request, response, ctx, focusId, method)
  else if (action === "update") await handleUpdate(request, response, ctx, focusId, method)
  else if (action === "amend") await handleAmend(request, response, ctx, focusId, method)
  else if (action === "abort") await handleAbort(request, response, ctx, focusId, method)
  return true
}
