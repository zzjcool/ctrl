import type { IncomingMessage, ServerResponse } from "node:http"
import { eventsReadStats, openSession } from "../engine/durable.ts"
import type { ToolSpec } from "../engine/durable.ts"
import { readAutonomyPaused, readDevMode, writeAutonomyPaused, writeDevMode } from "../memory/db.ts"
import { readReadingPosition } from "../memory/store-read-position.ts"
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
import { configuredText } from "./server-locale.ts"
import { LOG_ID } from "./agents.ts"
import { BUS_TOPICS, SSE_HEARTBEAT_MS, SSE_PATH } from "./event-bus.ts"
import { handleAgentRoutes, agentSessionCacheEnabled, startInboxTurn } from "./agent-routes.ts"
import { resumeInbox, scheduleInboxDrain } from "./inbox.ts"
import { handleAgentsRoutes } from "./agents-routes.ts"
import { COUNTS_PATH, handleCountsRoute } from "./counts-routes.ts"
import { HOST_HISTORY_PATH, HOST_PATH, handleHostHistoryRoute, handleHostRoute, isHostPath } from "./host-route.ts"
import { appendDevModeNotice } from "./dev-mode-notice.ts"
import { DIAGNOSTICS_DEFAULT_DAYS, DIAGNOSTICS_MAX_DAYS, collectDiagnostics } from "./diagnostics.ts"
import { healthPayload, readHeartbeatStatus } from "./heartbeat.ts"
import { VERSION_PATH, readBuildInfo } from "./build-stamp.ts"
import { TIME_PATH, handleTimeRoute } from "./time-route.ts"
import { HttpError, errorBody, readJson, sendJson } from "./http.ts"
import { IMAGE_PATH, handleImageRoute } from "./image-routes.ts"
import { handleFocusActorRoutes, isFocusActorPath } from "./focus-actor-routes.ts"
import { handleTriggerRoutes, isTriggerPath } from "./trigger-routes.ts"
import { handleJobsRoute } from "./job-routes.ts"
import { handleRoleCapabilityRoutes } from "./capabilities-routes.ts"
import { handleMachinesRoutes, isMachinesPath } from "./machines-routes.ts"
import { resolveFocusPiConfig } from "../runtime/pi-config.ts"
import { handleMemoryRoutes, isMemoryPath } from "./memory-routes.ts"
import { PROVIDERS_PATH, handleProvidersRoute } from "./providers-routes.ts"
import { ONBOARDING_PATH, handleOnboardingRoute } from "./onboarding-routes.ts"
import { toolTimingSnapshot } from "./tool-timing.ts"
import {
  METRICS_SERIES_PATH,
  OBSERVE_COST_PATH,
  OBSERVE_PATH,
  handleMetricsSeriesRoute,
  handleObserveCostRoute,
  handleObserveRoute,
} from "./observe-route.ts"
import { PREVIEW_PATH, handlePreviewRoute, previewRoot } from "./preview-routes.ts"
import { handleProposalRoutes, isProposalPath } from "./proposal-routes.ts"
import {
  errorStatus,
  methodNotAllowed,
  notFound,
} from "./route-shared.ts"
import type { AppContext } from "./route-shared.ts"
import { notifyFocusMutation } from "./focus-mutation.ts"
import { handleUpdateRoute, UPDATE_API_PATH } from "./update-routes.ts"
import { invalidateHotCache } from "./hot-cache.ts"
import { ctrlVersion } from "../shared/ctrl-version.ts"
import { API_PREFIX, API_VERSION, SUPPORTED_API_VERSIONS, WORKER_PROTOCOL, unversion } from "../shared/protocol.ts"
import { localeFromAcceptLanguage, localizeSettingCopy } from "../shared/i18n.ts"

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

export function installInbox(ctx: AppContext): void {
  ctx.inboxStart = (request) => startInboxTurn(ctx, request)
  ctx.turns.onSettled(() => scheduleInboxDrain(ctx))
  resumeInbox(ctx)
}

export {
  agentSystemPrompt,
  buildSystemPrompt,
  renderToolInventory,
  runTurn,
  TOOL_INVENTORY_LEAD,
  toolCatalogueForPrompt,
  toolNamesForPrompt,
} from "./agent-routes.ts"
export { jobSummary } from "./job-routes.ts"

export function assembleTools(ctx: AppContext): ToolSpec[] {
  return createTools({
    agentHome: ctx.agentHome,
    previewDir: previewRoot(ctx),
    onPreview: (file) => ctx.eventBus?.publish("preview.show", { path: file }),
    runner: ctx.jobs,
    memory: ctx.memory,
    selfEdit: ctx.selfEdit,
    sessionId: LOG_ID,
    attachments: ctx.attachments,
    onFocusChange: (id) => {
      notifyFocusMutation(ctx, id)
      ctx.eventBus?.publish("focus.update", id === undefined || id === "" ? {} : { id })
    },
    onQuestionAsked: (question) => {
      const focusText = question.focusId === undefined ? "" : configuredText(`focus ${question.focusId} 在等这一句`, "server.focus-0-is-waiting-for-this-question", [question.focusId])
      notifyQuestion(questionNotification(question.text, focusText))
    },
    lastSeq: () => {
      try {
        return openSession(LOG_ID, { home: ctx.agentHome }).lastSeq()
      } catch {
        return undefined
      }
    },
    focusActors: ctx.focusActors,
    triggers: ctx.triggers,
    onTriggerChange: () => ctx.triggerScheduler?.notify(),
    roleConfig: resolveFocusPiConfig({ ctrlRoot: ctx.root, env: ctx.env }),
    ctrlRoot: ctx.root,
  })
}

const DEV_MODE_PATH = "/api/dev-mode"

export const DIAGNOSTICS_PATH = "/api/diagnostics"
const AUTONOMY_PATH = "/api/autonomy"


type ApiRouting = { readonly handled: boolean } | { readonly url: URL }

function routeApiRequest(request: IncomingMessage, response: ServerResponse): ApiRouting {
  const url = new URL(request.url ?? "/", "http://127.0.0.1")
  const asked = unversion(url.pathname)
  if (asked.version !== undefined && !SUPPORTED_API_VERSIONS.includes(asked.version)) {
    sendJson(response, 404, {
      error: `unsupported api version: ${asked.version}`,
      supported: [...SUPPORTED_API_VERSIONS],
    })
    return { handled: true }
  }
  if (asked.pathname !== API_PREFIX && !asked.pathname.startsWith(`${API_PREFIX}/`)) return { handled: false }
  if (asked.pathname === API_PREFIX) {
    const method = request.method ?? "GET"
    if (method !== "GET") methodNotAllowed(response, method)
    else sendJson(response, 200, describeApi())
    return { handled: true }
  }
  url.pathname = asked.pathname
  return { url }
}

export async function handleApiRequest(
  request: IncomingMessage,
  response: ServerResponse,
  ctx: AppContext,
): Promise<boolean> {
  if (request.method !== "GET" && request.method !== "HEAD") invalidateHotCache()
  const routing = routeApiRequest(request, response)
  if ("handled" in routing) return routing.handled
  const url = routing.url
  const method = request.method ?? "GET"
  const segments = url.pathname.split("/").filter((part) => part.length > 0)
  try {
    if (handleReadRoutes(response, ctx, url, method)) return true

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
    if (url.pathname === DIAGNOSTICS_PATH || url.pathname === OBSERVE_PATH || url.pathname === OBSERVE_COST_PATH || url.pathname === METRICS_SERIES_PATH || isHostPath(url.pathname)) {
      await handleReadoutRoute(response, ctx, url, method)
      return true
    }
    if (url.pathname === PREVIEW_PATH) return await handlePreviewRoute(response, url, method, ctx)
    if (url.pathname === IMAGE_PATH) return await handleImageRoute(response, url, method, ctx)
    if (segments[0] === "api" && segments[1] === "jobs") {
      await handleJobsRoute(response, ctx, method, segments[2] ?? "", url, segments[3] ?? "", request)
      return true
    }

    if (isFocusActorPath(url.pathname, segments)) return await handleFocusActorRoutes(request, response, ctx, url, method, segments)
    if (isTriggerPath(url.pathname, segments)) { await handleTriggerRoutes(request, response, ctx, url, method, segments); return true }
    if (await handleRoleCapabilityRoutes(request, response, ctx, url, method, segments)) return true
    if (isMachinesPath(url.pathname, segments)) return await handleMachinesRoutes(request, response, ctx, url, method, segments)

    if (isMemoryPath(url.pathname, segments)) {
      await handleMemoryRoutes(request, response, ctx, url, method, segments)
      return true
    }

    if (isProposalPath(url.pathname, segments)) {
      await handleProposalRoutes(response, ctx, method, segments, request)
      return true
    }

    if (await handleAgentFamily(request, response, ctx, url, method, segments)) return true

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
    if (url.pathname === ONBOARDING_PATH) { await handleOnboardingRoute(request, response, ctx, method); return true }
    if (url.pathname === PROVIDERS_PATH || url.pathname.startsWith(`${PROVIDERS_PATH}/`)) return await handleProvidersRoute(request, response, ctx, url, method)

    if (url.pathname === UPDATE_API_PATH) {
      await handleUpdateRoute(request, response, method, ctx.env)
      return true
    }

    notFound(response)
    return true
  } catch (error) {
    sendJson(response, errorStatus(error), errorBody(error))
    return true
  }
}

async function handleAgentFamily(
  request: IncomingMessage,
  response: ServerResponse,
  ctx: AppContext,
  url: URL,
  method: string,
  segments: string[],
): Promise<boolean> {
  if (segments[1] === "agent") {
    await handleAgentRoutes(request, response, ctx, url, method, segments)
    return true
  }
  if (segments[1] === "agents") {
    await handleAgentsRoutes(request, response, ctx, method, segments)
    return true
  }
  return false
}

function handleReadRoutes(response: ServerResponse, ctx: AppContext, url: URL, method: string): boolean {
  if (method === "GET" && url.pathname === "/api/health") {
    sendJson(response, 200, healthPayload(ctx.agent, readHeartbeatStatus(ctx.heartbeat)))
    return true
  }
  if (url.pathname === TIME_PATH) {
    handleTimeRoute(response, method)
    return true
  }
  if (url.pathname === VERSION_PATH) {
    if (method !== "GET") {
      methodNotAllowed(response, method)
      return true
    }
    const stamp = readBuildInfo()
    sendJson(response, 200, { build: stamp.build, builtAt: stamp.builtAt, ctrlVersion: ctrlVersion() })
    return true
  }
  return false
}

function describeApi(): Record<string, unknown> {
  return {
    apiVersion: API_VERSION,
    workerProtocol: WORKER_PROTOCOL,
    ctrlVersion: ctrlVersion(),
    topics: [...BUS_TOPICS],
  }
}

function handleStreamRoute(request: IncomingMessage, response: ServerResponse, ctx: AppContext): void {
  const streams = ctx.streams
  if (streams === undefined) {
    sendJson(response, 503, { error: "the event stream is not available" })
    return
  }
  const logId = ctx.defaultLogId ?? LOG_ID
  streams.open(request, response, () => {
    const db = ctx.memory.handle()
    const readingPosition = db === undefined ? null : readReadingPosition(db, logId)
    return {
      hello: {
        ok: true,
        at: new Date().toISOString(),
        heartbeatMs: SSE_HEARTBEAT_MS,
        topics: BUS_TOPICS,
        logId,
      },
      snapshot: {
        turn: ctx.turns.state(logId),
        speed: ctx.speed?.currentTps() ?? 0,
        readingPosition,
        jobs: listJobs(ctx.agentHome, { limit: getIntSetting("jobsListLimit") }).map((job) => ({
          id: job.id,
          state: job.state,
          focusId: job.focusId ?? null,
        })),
        ...toolTimingSnapshot(ctx),
      },
    }
  })
}

async function handleReadoutRoute(
  response: ServerResponse,
  ctx: AppContext,
  url: URL,
  method: string,
): Promise<void> {
  if (url.pathname === HOST_PATH) {
    await handleHostRoute(response, ctx, method)
    return
  }
  if (url.pathname === HOST_HISTORY_PATH) {
    handleHostHistoryRoute(response, url, method, ctx)
    return
  }
  if (url.pathname === OBSERVE_PATH) {
    await handleObserveRoute(response, ctx, url, method)
    return
  }
  if (url.pathname === OBSERVE_COST_PATH) {
    await handleObserveCostRoute(response, ctx, url, method)
    return
  }
  if (url.pathname === METRICS_SERIES_PATH) {
    await handleMetricsSeriesRoute(response, ctx, url, method)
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
    streams: ctx.streams?.stats() ?? null,
    ...(typeof ctx.agent === "string" && ctx.agent !== "" && typeof ctx.workspace === "string" && ctx.workspace !== ""
      ? { prompt: { agentName: ctx.agent, cwd: ctx.workspace } }
      : {}),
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

function localizeSettingsFor(request: IncomingMessage, views: ReturnType<typeof describeSettings>): ReturnType<typeof describeSettings> {
  const locale = localeFromAcceptLanguage(request.headers?.["accept-language"])
  if (locale === undefined) return views
  return views.map((view) => ({ ...view, ...localizeSettingCopy(view, locale) }))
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
    sendJson(response, 200, { settings: localizeSettingsFor(request, describeSettings()) })
    return
  }
  if (method === "DELETE") {
    if (db === undefined) throw new HttpError(503, "memory database unavailable")
    const key = url.searchParams.get("key")
    try {
      const settings = key === null ? resetSettings(db) : [deleteSetting(db, key)]
      sendJson(response, 200, { settings: localizeSettingsFor(request, settings) })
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
    const result = setSettings(db, values as Record<string, unknown>)
    sendJson(response, 200, { ...result, settings: localizeSettingsFor(request, result.settings) })
  } catch (error) {
    if (error instanceof SettingsError) throw new HttpError(error.status, error.message)
    throw error
  }
}

