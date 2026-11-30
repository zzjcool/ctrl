import type { IncomingMessage, ServerResponse } from "node:http"
import { appendRecord, createMemoryStore, eventsReadStats, resolvePaths } from "../engine/durable.ts"
import type { AgentMemory, LlmClient, MemoryKind, SessionEvent, ToolSpec } from "../engine/durable.ts"
import type { JobRunner } from "../jobs/runner.ts"
import type { LiveJobsHandle } from "../jobs/attach.ts"
import type { ImageAttachments } from "../media/attachments.ts"
import { readDevMode, writeDevMode } from "../memory/db.ts"
import type { DreamController } from "../memory/dream.ts"
import type { MemoryIndex } from "../memory/index.ts"
import type { UsageKind } from "../memory/usage.ts"
import type { SelfEditGate } from "../selfedit/gate.ts"
import {
  SETTINGS_PATH,
  SettingsError,
  deleteSetting,
  describeSettings,
  resetSettings,
  setSettings,
} from "../settings/settings.ts"
import { createTools } from "../tools/index.ts"
import { LOG_ID } from "./agents.ts"
import { handleAgentRoutes, agentSessionCacheEnabled } from "./agent-routes.ts"
import { healthPayload, readHeartbeatStatus, type Heartbeat } from "./heartbeat.ts"
import { HttpError, readJson, sendJson } from "./http.ts"
import { handleJobsRoute } from "./job-routes.ts"
import { handleMemoryRoutes, isMemoryPath } from "./memory-routes.ts"
import { handleProposalRoutes, isProposalPath } from "./proposal-routes.ts"
import { notifyScheduler } from "./scheduler-hook.ts"
import { handleUpdateRoute, UPDATE_API_PATH } from "./update-routes.ts"
import type { Scheduler } from "./scheduler.ts"
import type { TurnRegistry } from "./turns.ts"
import type { Waker } from "./wake.ts"

export { agentSystemPrompt, buildSystemPrompt, runTurn } from "./agent-routes.ts"
export { dreamOnce } from "./memory-routes.ts"
export { jobSummary } from "./job-routes.ts"

export interface AppContext {
  root: string
  agent: string
  agentHome: string
  workspace: string
  maxSteps: number
  defaultModel: string
  jobs: JobRunner
  jobTimeoutMinutes: number
  liveJobs?: LiveJobsHandle
  wake: Waker
  heartbeat: Heartbeat
  scheduler?: Scheduler
  turns: TurnRegistry
  memory: MemoryIndex
  dreams: DreamController
  agentMemory: AgentMemory
  selfEdit: SelfEditGate
  attachments: ImageAttachments
  tools: ToolSpec[]
  toolsForTurn?: () => ToolSpec[]
  env: NodeJS.ProcessEnv
  createLlm: (model: string, kind?: UsageKind) => LlmClient
}

export function assembleTools(ctx: AppContext): ToolSpec[] {
  return createTools({
    agentHome: ctx.agentHome,
    runner: ctx.jobs,
    memory: ctx.memory,
    selfEdit: ctx.selfEdit,
    sessionId: LOG_ID,
    attachments: ctx.attachments,
    onFocusChange: () => notifyScheduler(ctx, "focus"),
    devMode: readDevMode(ctx.memory.handle()),
  })
}

export const DEV_MODE_PATH = "/api/dev-mode"

const MEMORY_KINDS = new Set<MemoryKind>(["fact", "preference", "event", "skill"])

export const MAX_EVENTS_PER_CALL = 200

export const JOB_MESSAGE_KIND = "job"

export function isJobLifecycleMessage(event: SessionEvent): boolean {
  return event.type === "user_message" && (event.data as { kind?: unknown }).kind === JOB_MESSAGE_KIND
}

export function conversationEvents(events: SessionEvent[]): SessionEvent[] {
  return events.filter((event) => !isJobLifecycleMessage(event))
}

export interface EventPage {
  events: SessionEvent[]
  total: number
  since: number
}

export interface EventQuery {
  since?: unknown
  tail?: unknown
  before?: unknown
}

export interface EventWindow {
  from: number
  limit: number
}

export function sinceWindow(query: EventQuery): EventWindow | undefined {
  if (intParam(query.before) !== undefined) return undefined
  if (intParam(query.tail) !== undefined) return undefined
  const since = intParam(query.since)
  if (since === undefined || since <= 0) return undefined
  return { from: since, limit: MAX_EVENTS_PER_CALL }
}

export function pageEventsAt(events: SessionEvent[], total: number, from: number): EventPage {
  const first = events[0]
  if (first !== undefined) return { events, total, since: first.seq }
  return { events: [], total, since: Math.min(from, total) }
}

export function pageEvents(events: SessionEvent[], query: EventQuery): EventPage {
  const total = events.length
  const before = intParam(query.before)
  const tail = intParam(query.tail)
  const since = intParam(query.since)

  let picked: SessionEvent[]
  if (before !== undefined) {
    picked = limitTail(events.filter((event) => event.seq < before), tail ?? MAX_EVENTS_PER_CALL)
  } else if (tail !== undefined) {
    picked = limitTail(events, tail)
  } else {
    const from = since !== undefined && since > 0 ? since : 0
    picked = events.filter((event) => event.seq >= from).slice(0, MAX_EVENTS_PER_CALL)
  }

  const first = picked[0]
  if (first !== undefined) return { events: picked, total, since: first.seq }

  if (before === undefined && tail === undefined) {
    return { events: [], total, since: Math.min(since !== undefined && since > 0 ? since : 0, total) }
  }
  return { events: [], total, since: 0 }
}

function limitTail(events: SessionEvent[], requested: number): SessionEvent[] {
  const limit = Math.min(Math.floor(requested), MAX_EVENTS_PER_CALL)
  if (limit <= 0) return []
  return events.slice(-limit)
}

export function intParam(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return Math.floor(value)
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  if (!/^-?\d+$/.test(trimmed)) return undefined
  const parsed = Number.parseInt(trimmed, 10)
  return Number.isFinite(parsed) ? parsed : undefined
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function methodNotAllowed(response: ServerResponse, method: string): void {
  sendJson(response, 405, { error: `method ${method} not allowed` })
}

export function notFound(response: ServerResponse): void {
  sendJson(response, 404, { error: "not found" })
}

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

    if (url.pathname === "/api/events/stats") {
      if (method !== "GET") {
        methodNotAllowed(response, method)
        return true
      }
      sendJson(response, 200, { eventsReads: eventsReadStats(), sessionCache: agentSessionCacheEnabled() })
      return true
    }

    if (segments[0] === "api" && segments[1] === "jobs") {
      await handleJobsRoute(response, ctx, method, segments[2] ?? "", url, segments[3] ?? "")
      return true
    }

    if (isMemoryPath(url.pathname, segments)) {
      await handleMemoryRoutes(request, response, ctx, url, method, segments)
      return true
    }

    if (isProposalPath(url.pathname, segments)) {
      await handleProposalRoutes(response, ctx, method, segments)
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
    const status =
      error instanceof HttpError
        ? error.status
        : errorMessage(error).startsWith("Session not found:")
          ? 404
          : 500
    sendJson(response, status, { error: errorMessage(error) })
    return true
  }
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
  writeDevMode(db, body.devMode)
  sendJson(response, 200, { devMode: readDevMode(db) })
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
