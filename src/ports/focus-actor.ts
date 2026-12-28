import type { RoleSnapshot } from "../shared/role-types.ts"

export const FOCUS_ACTOR_PROTOCOL_VERSION = 2

export const FOCUS_ACTOR_STATUSES = ["idle", "running", "hibernated", "dead"] as const

export type FocusActorStatus = (typeof FOCUS_ACTOR_STATUSES)[number]

export const FOCUS_MESSAGE_MODES = ["normal", "steer", "follow_up", "redirect"] as const

export type FocusMessageMode = (typeof FOCUS_MESSAGE_MODES)[number]

export const FOCUS_ACTOR_EVENT_KINDS = [
  "turn_start",
  "turn_end",
  "text",
  "thinking",
  "tool_delta",
  "tool_call",
  "tool_result",
  "subagent_update",
  "progress",
  "usage",
  "hibernated",
  "woken",
  "error",
] as const

export type FocusActorEventKind = (typeof FOCUS_ACTOR_EVENT_KINDS)[number]

export interface FocusActorImage {
  data: string
  mimeType: string
}

export type FocusMessageSender = "main" | "human" | "system" | "subagent"

export interface FocusActorMessage {
  id: string
  sender: FocusMessageSender
  text: string
  mode: FocusMessageMode
  images?: FocusActorImage[]
  at: string
}

export type FocusSendDisposition = "started" | "steered" | "queued" | "woken"

export type FocusSendRejectReason =
  | "not_found"
  | "hibernated"
  | "dead"
  | "budget_exceeded"
  | "rejected"

export type FocusSendAck =
  | { ok: true; disposition: FocusSendDisposition }
  | { ok: false; reason: FocusSendRejectReason; error?: string }

export interface FocusActorLimits {
  maxTokens?: number
  maxSteps?: number
  globalMaxTokens?: number
  idleHibernateMs?: number
  wallTimeoutMs?: number
}

export interface FocusActorUsageAgent {
  agentKind: string
  calls: number
  promptTokens: number
  completionTokens: number
  cachedTokens: number
  cacheRate: number
  thoughtTokens: number
  totalTokens: number
  durationMs: number
  avgMs: number | null
  ttftMs: number | null
  ttftSamples: number
  okCalls: number
  errorCalls: number
}

export interface FocusActorUsageModel {
  model: string
  calls: number
  promptTokens: number
  completionTokens: number
  cachedTokens: number
  cacheRate: number
  durationMs: number
  avgMs: number | null
}

export interface FocusActorUsage {
  calls: number
  promptTokens: number
  completionTokens: number
  cachedTokens: number
  steps: number
  cacheRate?: number
  thoughtTokens?: number
  totalTokens?: number
  durationMs?: number
  avgMs?: number | null
  ttftMs?: number | null
  okCalls?: number
  errorCalls?: number
  byAgent?: FocusActorUsageAgent[]
  models?: FocusActorUsageModel[]
}

export interface FocusActorSpec {
  focusId: string
  title: string
  goal: string
  repo?: string
  cwd: string
  sessionDir: string
  model?: string
  thinking?: string
  systemPrompt?: string
  protocolVersion?: number
  limits?: FocusActorLimits
  deployRequired?: boolean
  role?: RoleSnapshot
  machineId?: string
  machineName?: string
}

export interface FocusActorEvent {
  focusId: string
  seq: number
  kind: FocusActorEventKind
  at: string
  data: Record<string, unknown>
}

export interface FocusActorSummary {
  focusId: string
  status: FocusActorStatus
  activeSubagents: number
  usage: FocusActorUsage
  lastActivityAt: string
}

export interface FocusActorHandle {
  readonly focusId: string
  send(message: FocusActorMessage): Promise<FocusSendAck>
  abort(reason?: string): Promise<void>
  hibernate(): Promise<void>
  onEvent(listener: (event: FocusActorEvent) => void): () => void
  status(): FocusActorStatus
  usage(): FocusActorUsage
}

export interface FocusActorOpenOptions {
  allowStaleDaemon?: boolean
}

export interface FocusActorRuntime {
  open(spec: FocusActorSpec, options?: FocusActorOpenOptions): Promise<FocusActorHandle>
  attach(focusId: string): Promise<FocusActorHandle | undefined>
  listActive(): Promise<FocusActorSummary[]>
  close(): Promise<void>
  ensureCurrentBuild?(options?: { reason?: string }): Promise<void>
}

export function isFocusActorStatus(value: unknown): value is FocusActorStatus {
  return typeof value === "string" && (FOCUS_ACTOR_STATUSES as readonly string[]).includes(value)
}

export function isFocusMessageMode(value: unknown): value is FocusMessageMode {
  return typeof value === "string" && (FOCUS_MESSAGE_MODES as readonly string[]).includes(value)
}

export function isFocusActorEventKind(value: unknown): value is FocusActorEventKind {
  return typeof value === "string" && (FOCUS_ACTOR_EVENT_KINDS as readonly string[]).includes(value)
}

export function emptyFocusActorUsage(): FocusActorUsage {
  return {
    calls: 0,
    promptTokens: 0,
    completionTokens: 0,
    cachedTokens: 0,
    steps: 0,
  }
}
