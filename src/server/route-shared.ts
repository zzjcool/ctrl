import type { ServerResponse } from "node:http"
import type { AgentMemory, LlmClient, SessionEvent, ToolSpec } from "../engine/durable.ts"
import type { LiveJobsHandle } from "../jobs/attach.ts"
import type { JobRunner } from "../jobs/runner.ts"
import type { JobView } from "../jobs/store.ts"
import type { ImageAttachments } from "../media/attachments.ts"
import type { MemoryIndex } from "../memory/index.ts"
import type { UsageKind } from "../memory/usage.ts"
import type { SelfEditGate } from "../selfedit/gate.ts"
import type { Heartbeat } from "./heartbeat.ts"
import type { SnapshotPool } from "./agent-snapshot.ts"
import type { AuthManager } from "./auth.ts"
import type { FocusActorService } from "../focus/service.ts"
import type { FocusActorRuntime } from "../ports/focus-actor.ts"
import type { EventBus, StreamHub } from "./event-bus.ts"
import type { FocusSpeedTracker, GlobalTokenSpeed } from "./token-speed.ts"
import { HttpError, sendJson } from "./http.ts"
import type { TriggerService } from "../triggers/service-types.ts"
import type { TriggerScheduler } from "../triggers/scheduler.ts"
import type { PortForwardManager } from "../machines/port-forward-manager.ts"
import type { TurnAbortReason, TurnRegistry } from "./turns.ts"
import { errorMessage } from "../shared/strings.ts"

export interface SummaryCache {
  get(key: string): Record<string, unknown> | undefined

  set(key: string, value: Record<string, unknown>): void
}

export interface Waker {
  notify(job: JobView): void

  suppress(jobId: string): void

  stop(): void
}

export type InboxTurnOutcome =
  | { kind: "done" }
  | { kind: "failed" }
  | { kind: "aborted"; reason: TurnAbortReason }

export interface InboxTurnRequest {
  text: string
  adopt: readonly string[]
  skip: readonly number[]
  originSeqs: readonly number[]
  toSeq: number
  kind?: string
  onSettled: (outcome: InboxTurnOutcome) => void
}

export type InboxTurnStart = (request: InboxTurnRequest) => boolean

export interface AppContext {
  root: string
  agent: string
  agentHome: string
  workspace: string
  repoRoot?: string
  baseBranch?: string
  defaultModel: string
  jobs: JobRunner
  jobTimeoutMinutes: number
  liveJobs?: LiveJobsHandle
  wake: Waker
  heartbeat: Heartbeat
  triggers?: TriggerService
  triggerScheduler?: TriggerScheduler
  turns: TurnRegistry
  memory: MemoryIndex
  agentMemory: AgentMemory
  selfEdit: SelfEditGate
  attachments: ImageAttachments
  tools: ToolSpec[]
  toolsForTurn?: () => ToolSpec[]
  codemodeStore?: Map<string, unknown>
  allowedHosts?: readonly string[]
  auth?: AuthManager
  stopSettingsPump?: () => void
  env: NodeJS.ProcessEnv
  createLlm: (model: string, kind?: UsageKind) => LlmClient
  defaultLogId?: string
  eventBus?: EventBus
  streams?: StreamHub
  speed?: GlobalTokenSpeed
  focusSpeed?: FocusSpeedTracker
  focusRuntime?: FocusActorRuntime
  focusActors?: FocusActorService
  inboxStart?: InboxTurnStart
  jobSummaries?: SummaryCache
  snapshots?: SnapshotPool
  retryLoop?: { stop: () => void }
  portForwards?: PortForwardManager
}

export const MAX_EVENTS_PER_CALL = 200

export const JOB_MESSAGE_KIND = "job"

export const HEARTBEAT_MESSAGE_KIND = "heartbeat"

export const SYSTEM_MESSAGE_KIND = "system"

export const NOTICE_REPORT_MESSAGE_KIND = "notice_report"

export function isJobLifecycleMessage(event: SessionEvent): boolean {
  return event.type === "user_message" && (event.data as { kind?: unknown }).kind === JOB_MESSAGE_KIND
}

function isNoticeReportMessage(event: SessionEvent): boolean {
  return event.type === "user_message" && (event.data as { kind?: unknown }).kind === NOTICE_REPORT_MESSAGE_KIND
}

function isQueuedMessage(event: SessionEvent): boolean {
  return event.type === "queued_message"
}

function conversationEvent(event: SessionEvent): SessionEvent {
  if (event.type !== "compaction") return event
  return { ...event, data: { ...event.data, summary: "" } }
}

export function conversationEvents(events: SessionEvent[]): SessionEvent[] {
  return events.filter((event) => !isJobLifecycleMessage(event) && !isNoticeReportMessage(event) && !isQueuedMessage(event)).map(conversationEvent)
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
  around?: unknown
}

export interface EventWindow {
  from: number
  limit: number
}

export function sinceWindow(query: EventQuery): EventWindow | undefined {
  if (intParam(query.before) !== undefined) return undefined
  if (intParam(query.around) !== undefined) return undefined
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
  const around = intParam(query.around)
  const aroundMode = around !== undefined && around >= 0

  let picked: SessionEvent[]
  if (aroundMode) {
    const requested = tail ?? MAX_EVENTS_PER_CALL
    const limit = Math.min(Math.max(Math.floor(requested), 1), MAX_EVENTS_PER_CALL)
    const index = events.findIndex((event) => event.seq >= around)
    const insertion = index === -1 ? total : index
    const start = Math.min(Math.max(insertion - Math.floor(limit / 2), 0), Math.max(0, total - limit))
    picked = events.slice(start, start + limit)
  } else if (before !== undefined) {
    picked = limitTail(events.filter((event) => event.seq < before), tail ?? MAX_EVENTS_PER_CALL)
  } else if (tail !== undefined) {
    picked = limitTail(events, tail)
  } else {
    const from = since !== undefined && since > 0 ? since : 0
    picked = events.filter((event) => event.seq >= from).slice(0, MAX_EVENTS_PER_CALL)
  }

  const first = picked[0]
  if (first !== undefined) return { events: picked, total, since: first.seq }

  if (before === undefined && tail === undefined && !aroundMode) {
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

export { errorMessage } from "../shared/strings.ts"

export function errorStatus(error: unknown): number {
  if (error instanceof HttpError) return error.status
  return errorMessage(error).startsWith("Session not found:") ? 404 : 500
}

export function methodNotAllowed(response: ServerResponse, method: string, allow?: readonly string[]): void {
  if (allow !== undefined && allow.length > 0) response.setHeader("allow", allow.join(", "))
  sendJson(response, 405, { error: `method ${method} not allowed` })
}

export function notFound(response: ServerResponse): void {
  sendJson(response, 404, { error: "not found" })
}
