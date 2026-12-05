import type { IncomingMessage, ServerResponse } from "node:http"
import { appendRecord, createMemoryStore, eventsReadStats, openSession, resolvePaths } from "../engine/durable.ts"
import type { MemoryKind, ToolSpec } from "../engine/durable.ts"
import { readAutonomyPaused, readDevMode, writeAutonomyPaused, writeDevMode } from "../memory/db.ts"
import {
  SETTINGS_PATH,
  SettingsError,
  deleteSetting,
  describeSettings,
  getIntSetting,
  resetSettings,
  setSettings,
} from "../settings/settings.ts"
import { listJobs } from "../jobs/store.ts"
import { createTools } from "../tools/index.ts"
import { notifyQuestion, questionNotification } from "./notify.ts"
import { LOG_ID } from "./agents.ts"
import { BUS_TOPICS, SSE_HEARTBEAT_MS, SSE_PATH } from "./event-bus.ts"
import { handleAgentRoutes, agentSessionCacheEnabled } from "./agent-routes.ts"
import { COUNTS_PATH, handleCountsRoute } from "./counts-routes.ts"
import { appendDevModeNotice } from "./dev-mode-notice.ts"
import { DIAGNOSTICS_DEFAULT_DAYS, DIAGNOSTICS_MAX_DAYS, collectDiagnostics } from "./diagnostics.ts"
import { healthPayload, readHeartbeatStatus } from "./heartbeat.ts"
import { HttpError, readJson, sendJson } from "./http.ts"
import { handleJobsRoute } from "./job-routes.ts"
import { handleMemoryRoutes, isMemoryPath } from "./memory-routes.ts"
import { OBSERVE_PATH, handleObserveRoute } from "./observe-route.ts"
import { PREVIEW_PATH, handlePreviewRoute } from "./preview-routes.ts"
import { handleProposalRoutes, isProposalPath } from "./proposal-routes.ts"
import {
  errorMessage,
  errorStatus,
  methodNotAllowed,
  notFound,
} from "./route-shared.ts"
import type { AppContext } from "./route-shared.ts"
import { notifyScheduler } from "./scheduler-hook.ts"
import { handleUpdateRoute, UPDATE_API_PATH } from "./update-routes.ts"
import type { Scheduler } from "./scheduler.ts"
import type { TurnRegistry } from "./turns.ts"
import type { Waker } from "./wake.ts"

export {
  JOB_MESSAGE_KIND,
  MAX_EVENTS_PER_CALL,
  conversationEvents,
  errorMessage,
  intParam,
  isJobLifecycleMessage,
  methodNotAllowed,
  notFound,
  pageEvents,
  pageEventsAt,
  sinceWindow,
} from "./route-shared.ts"
export type { AppContext, EventPage, EventQuery, EventWindow } from "./route-shared.ts"

export {
  agentSystemPrompt,
  buildSystemPrompt,
  renderToolInventory,
  runTurn,
  TOOL_INVENTORY_LEAD,
  toolCatalogueForPrompt,
  toolNamesForPrompt,
} from "./agent-routes.ts"
export { dreamOnce } from "./memory-routes.ts"
export { jobSummary } from "./job-routes.ts"

export function assembleTools(ctx: AppContext): ToolSpec[] {
  return createTools({
    agentHome: ctx.agentHome,
    runner: ctx.jobs,
    memory: ctx.memory,
    selfEdit: ctx.selfEdit,
    sessionId: LOG_ID,
    attachments: ctx.attachments,
    onFocusChange: () => notifyScheduler(ctx, "focus"),
    onQuestionsChange: () => notifyScheduler(ctx, "focus"),
    onQuestionAsked: (question) => {
      const focusText = question.focusId === undefined ? "" : `focus ${question.focusId} 在等这一句`
      notifyQuestion(questionNotification(question.text, focusText))
    },
    lastSeq: () => {
      try {
        return openSession(LOG_ID, { home: ctx.agentHome }).lastSeq()
      } catch {
        return undefined
      }
    },
    devMode: readDevMode(ctx.memory.handle()),
  })
}

export const DEV_MODE_PATH = "/api/dev-mode"

export const DIAGNOSTICS_PATH = "/api/diagnostics"
export const AUTONOMY_PATH = "/api/autonomy"

const MEMORY_KINDS = new Set<MemoryKind>(["fact", "preference", "event", "skill"])


export async function handleApiRequest(
  request: IncomingMessage,
  response: ServerResponse,
  ctx: AppContext,
): Promise<boolean> {
  const url = new URL(request.url ?? "/", "http://127.0.0.1")
  if (!url.pathname.startsWith("/api/")) return false
  const method = request.method ?? "GET"
  const segments = url.pathname.split("/").filter((part) => part.length > 0)

  try {
    if (method === "GET" && url.pathname === "/api/health") {
      sendJson(response, 200, healthPayload(ctx.agent, readHeartbeatStatus(ctx.heartbeat)))
      return true
    }

    if (url.pathname === COUNTS_PATH) {
      handleCountsRoute(response, ctx, method)
      return true
    }

    if (url.pathname === SSE_PATH) {
      if (method !== "GET") {
        methodNotAllowed(response, method)
        return true
      }
      handleStreamRoute(request, response, ctx)
      return true
    }

    if (url.pathname === "/api/events/stats") {
      if (method !== "GET") {
        methodNotAllowed(response, method)
        return true
      }
      sendJson(response, 200, { eventsReads: eventsReadStats(), sessionCache: agentSessionCacheEnabled() })
      return true
    }

    if (url.pathname === DIAGNOSTICS_PATH || url.pathname === OBSERVE_PATH) {
      await handleReadoutRoute(response, ctx, url, method)
      return true
    }
    if (url.pathname === PREVIEW_PATH) return await handlePreviewRoute(response, url, method, ctx)

    if (segments[0] === "api" && segments[1] === "jobs") {
      await handleJobsRoute(response, ctx, method, segments[2] ?? "", url, segments[3] ?? "", request)
      return true
    }

    if (isMemoryPath(url.pathname, segments)) {
      await handleMemoryRoutes(request, response, ctx, url, method, segments)
      return true
    }

    if (isProposalPath(url.pathname, segments)) {
      await handleProposalRoutes(response, ctx, method, segments, request)
      return true
    }

    if (segments[1] === "agent") {
      await handleAgentRoutes(request, response, ctx, url, method, segments)
      return true
    }

    if (segments[1] === "memory") {
      await handleMemoryStoreRoutes(request, response, ctx, url, method, segments)
      return true
    }

    if (url.pathname === DEV_MODE_PATH) {
      await handleDevModeRoute(request, response, ctx, method)
      return true
    }

    if (url.pathname === AUTONOMY_PATH) {
      await handleAutonomyRoute(request, response, ctx, method)
      return true
    }

    if (url.pathname === SETTINGS_PATH) {
      await handleSettingsRoute(request, response, ctx, url, method)
      return true
    }

    if (url.pathname === UPDATE_API_PATH) {
      await handleUpdateRoute(request, response, method, ctx.env)
      return true
    }

    notFound(response)
    return true
  } catch (error) {
    sendJson(response, errorStatus(error), { error: errorMessage(error) })
    return true
  }
}

function handleStreamRoute(request: IncomingMessage, response: ServerResponse, ctx: AppContext): void {
  const streams = ctx.streams
  if (streams === undefined) {
    sendJson(response, 503, { error: "the event stream is not available" })
    return
  }
  const logId = ctx.defaultLogId ?? LOG_ID
  streams.open(request, response, () => ({
    hello: {
      ok: true,
      at: new Date().toISOString(),
      heartbeatMs: SSE_HEARTBEAT_MS,
      topics: BUS_TOPICS,
      logId,
    },
    snapshot: {
      turn: ctx.turns.state(logId),
      jobs: listJobs(ctx.agentHome, { limit: getIntSetting("jobsListLimit") }).map((job) => ({
        id: job.id,
        state: job.state,
        focusId: job.focusId ?? null,
      })),
    },
  }))
}

async function handleReadoutRoute(
  response: ServerResponse,
  ctx: AppContext,
  url: URL,
  method: string,
): Promise<void> {
  if (url.pathname === OBSERVE_PATH) {
    await handleObserveRoute(response, ctx, url, method)
    return
  }
  await handleDiagnosticsRoute(response, ctx, url, method)
}

async function handleDiagnosticsRoute(
  response: ServerResponse,
  ctx: AppContext,
  url: URL,
  method: string,
): Promise<void> {
  if (method !== "GET") {
    methodNotAllowed(response, method)
    return
  }
  const days = diagnosticsDays(url)
  const db = ctx.memory.handle()
  if (db === undefined) throw new HttpError(503, "memory database unavailable")
  const snapshot = await collectDiagnostics({
    db,
    agentHome: ctx.agentHome,
    repoRoot: ctx.repoRoot ?? process.cwd(),
    baseBranch: ctx.baseBranch ?? "main",
    days,
  })
  sendJson(response, 200, snapshot)
}

function diagnosticsDays(url: URL): number {
  const raw = (url.searchParams.get("days") ?? "").trim()
  if (raw === "") return DIAGNOSTICS_DEFAULT_DAYS
  const invalid = new HttpError(400, `days must be an integer between 1 and ${DIAGNOSTICS_MAX_DAYS}`)
  if (!/^\d+$/.test(raw)) throw invalid
  const parsed = Number.parseInt(raw, 10)
  if (parsed < 1 || parsed > DIAGNOSTICS_MAX_DAYS) throw invalid
  return parsed
}

async function handleDevModeRoute(
  request: IncomingMessage,
  response: ServerResponse,
  ctx: AppContext,
  method: string,
): Promise<void> {
  const db = ctx.memory.handle()
  if (method === "GET") {
    sendJson(response, 200, { devMode: readDevMode(db) })
    return
  }
  if (method !== "POST") {
    methodNotAllowed(response, method)
    return
  }
  const body = await readJson(request)
  if (typeof body.devMode !== "boolean") throw new HttpError(400, "devMode must be a boolean")
  if (db === undefined) throw new HttpError(503, "memory database unavailable")
  const flipped = readDevMode(db) !== body.devMode
  writeDevMode(db, body.devMode)
  if (flipped) appendDevModeNotice({ agentHome: ctx.agentHome, devMode: body.devMode })
  sendJson(response, 200, { devMode: readDevMode(db) })
}

async function handleAutonomyRoute(
  request: IncomingMessage,
  response: ServerResponse,
  ctx: AppContext,
  method: string,
): Promise<void> {
  const db = ctx.memory.handle()
  if (method === "GET") {
    sendJson(response, 200, { paused: readAutonomyPaused(db) })
    return
  }
  if (method !== "POST") {
    methodNotAllowed(response, method)
    return
  }
  const body = await readJson(request)
  if (typeof body.paused !== "boolean") throw new HttpError(400, "paused must be a boolean")
  if (db === undefined) throw new HttpError(503, "memory database unavailable")
  writeAutonomyPaused(db, body.paused)
  const paused = readAutonomyPaused(db)
  ctx.eventBus?.publish("focus.update", { source: "autonomy", paused })
  sendJson(response, 200, { paused })
}

async function handleSettingsRoute(
  request: IncomingMessage,
  response: ServerResponse,
  ctx: AppContext,
  url: URL,
  method: string,
): Promise<void> {
  const db = ctx.memory.handle()
  if (method === "GET") {
    sendJson(response, 200, { settings: describeSettings() })
    return
  }
  if (method === "DELETE") {
    if (db === undefined) throw new HttpError(503, "memory database unavailable")
    const key = url.searchParams.get("key")
    try {
      const settings = key === null ? resetSettings(db) : [deleteSetting(db, key)]
      sendJson(response, 200, { settings })
    } catch (error) {
      if (error instanceof SettingsError) throw new HttpError(error.status, error.message)
      throw error
    }
    return
  }
  if (method !== "POST") {
    methodNotAllowed(response, method)
    return
  }
  const body = await readJson(request)
  const values = body.values
  if (typeof values !== "object" || values === null || Array.isArray(values)) {
    throw new HttpError(400, "values must be an object mapping setting keys to values")
  }
  if (db === undefined) throw new HttpError(503, "memory database unavailable")
  try {
    sendJson(response, 200, setSettings(db, values as Record<string, unknown>))
  } catch (error) {
    if (error instanceof SettingsError) throw new HttpError(error.status, error.message)
    throw error
  }
}

async function handleMemoryStoreRoutes(
  request: IncomingMessage,
  response: ServerResponse,
  ctx: AppContext,
  url: URL,
  method: string,
  segments: string[],
): Promise<void> {
  const id = segments[2]
  const store = createMemoryStore(resolvePaths(ctx.agentHome))
  if (id === undefined) {
    if (method === "GET") {
      const includeSuperseded = url.searchParams.get("all") === "1"
      sendJson(response, 200, { memories: store.all(includeSuperseded ? { includeSuperseded: true } : {}) })
      return
    }
    if (method === "POST") {
      const body = await readJson(request)
      const kind = body.kind
      if (typeof kind !== "string" || !MEMORY_KINDS.has(kind as MemoryKind)) {
        throw new HttpError(400, "kind must be fact, preference, event, or skill")
      }
      if (typeof body.text !== "string" || body.text.trim() === "") {
        throw new HttpError(400, "text must be a non-empty string")
      }
      if (body.tags !== undefined && (!Array.isArray(body.tags) || body.tags.some((tag) => typeof tag !== "string"))) {
        throw new HttpError(400, "tags must be an array of strings")
      }
      const salience = typeof body.salience === "number" && Number.isFinite(body.salience) ? body.salience : undefined
      const memory = store.add({
        kind: kind as MemoryKind,
        text: body.text,
        ...(Array.isArray(body.tags) ? { tags: body.tags as string[] } : {}),
        ...(salience !== undefined ? { salience } : {}),
      })
      sendJson(response, 201, { memory })
      return
    }
    methodNotAllowed(response, method)
    return
  }

  if (method === "DELETE") {
    if (!/^[a-zA-Z0-9_-]{1,80}$/.test(id)) throw new HttpError(400, "invalid memory id")
    const entry = store.get(id)
    if (!entry || entry.supersededBy) throw new HttpError(404, "memory not found")
    appendRecord(resolvePaths(ctx.agentHome).memoryLog, { ...entry, supersededBy: `deleted:${id}` })
    sendJson(response, 200, { deleted: id })
    return
  }

  methodNotAllowed(response, method)
}
