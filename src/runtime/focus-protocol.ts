import { createHash } from "node:crypto"
import { existsSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs"
import path from "node:path"
import { parseRoleSnapshot } from "../shared/role-types.ts"
import type { RoleSnapshot } from "../shared/role-types.ts"
import {
  isFocusActorEventKind,
  isFocusActorStatus,
  isFocusMessageMode,
} from "../ports/focus-actor.ts"
import type {
  FocusActorEvent,
  FocusActorImage,
  FocusActorLimits,
  FocusActorMessage,
  FocusActorSpec,
  FocusActorSummary,
  FocusActorUsage,
  FocusMessageSender,
  FocusSendAck,
  FocusSendDisposition,
  FocusSendRejectReason,
} from "../ports/focus-actor.ts"
import { isSettledOutcome, splitFrames } from "../ports/worker.ts"
import type { SettledFrame, SplitFrames, WorkerUsage } from "../ports/worker.ts"

export const FOCUS_SOCKET_FILENAME = "focus-runtime.sock"
const FOCUS_PID_FILENAME = "focus-runtime.pid"
export const FOCUS_SOCKET_BUDGET_BYTES = 96
export const FOCUS_SOCKET_DIR = "/tmp/ctrl-focus"
const FOCUS_DAEMON_OPS = [
  "open",
  "attach",
  "send",
  "abort",
  "hibernate",
  "list_active",
  "ping",
  "shutdown",
  "tool_result",
  "worker_start",
  "worker_stop",
  "worker_steer",
  "worker_status",
  "worker_list",
] as const
export type FocusDaemonOp = (typeof FOCUS_DAEMON_OPS)[number]

const MESSAGE_SENDERS: readonly FocusMessageSender[] = ["main", "human", "system", "subagent"]
const SEND_DISPOSITIONS: readonly FocusSendDisposition[] = ["started", "steered", "queued", "woken"]
const SEND_REJECT_REASONS: readonly FocusSendRejectReason[] = [
  "not_found",
  "hibernated",
  "dead",
  "budget_exceeded",
  "rejected",
]

export interface FocusActorSnapshot extends FocusActorSummary {
  seq: number
  events?: FocusActorEvent[]
  spec?: FocusActorSpec
}

export interface FocusDaemonPingData {
  pid: number
  version: number
  active: number
  running?: number
  workers?: boolean
  speed?: boolean
  buildId?: string
}

export interface FocusDaemonConfig {
  agentHome: string
  socketPath?: string
  idleHibernateMs?: number
  eventBufferSize?: number
  backend?: "pi" | "echo"
  buildId?: string
}

interface FocusDaemonRequestOpen {
  id: string
  op: "open"
  spec: FocusActorSpec
}

interface FocusDaemonRequestAttach {
  id: string
  op: "attach"
  focusId: string
  sinceSeq?: number
}

interface FocusDaemonRequestSend {
  id: string
  op: "send"
  focusId: string
  message: FocusActorMessage
}

interface FocusDaemonRequestAbort {
  id: string
  op: "abort"
  focusId: string
  reason?: string
}

interface FocusDaemonRequestHibernate {
  id: string
  op: "hibernate"
  focusId: string
}

interface FocusDaemonRequestListActive {
  id: string
  op: "list_active"
}

interface FocusDaemonRequestPing {
  id: string
  op: "ping"
}

interface FocusDaemonRequestShutdown {
  id: string
  op: "shutdown"
}

export interface FocusDaemonWorkerStartSpec {
  jobId: string
  focusId?: string
  cwd: string
  task: string
  readOnly: boolean
  model?: string
  thinking?: string
  sessionDir: string
  sessionPath?: string
  logPath: string
  timeoutMs?: number
  idleTimeoutMs?: number
  appendSystemPrompt?: string
  memoryDbPath?: string
}

interface FocusDaemonRequestWorkerStart {
  id: string
  op: "worker_start"
  spec: FocusDaemonWorkerStartSpec
}

interface FocusDaemonRequestWorkerStop {
  id: string
  op: "worker_stop"
  jobId: string
  reason?: string
}

interface FocusDaemonRequestWorkerSteer {
  id: string
  op: "worker_steer"
  jobId: string
  text: string
  mode?: "steer" | "follow_up"
}

interface FocusDaemonRequestWorkerStatus {
  id: string
  op: "worker_status"
  jobId: string
}

interface FocusDaemonRequestWorkerList {
  id: string
  op: "worker_list"
}

interface FocusDaemonRequestToolResult {
  id: string
  op: "tool_result"
  callId: string
  ok: boolean
  output: string
}

export type FocusDaemonRequest =
  | FocusDaemonRequestOpen
  | FocusDaemonRequestAttach
  | FocusDaemonRequestSend
  | FocusDaemonRequestAbort
  | FocusDaemonRequestHibernate
  | FocusDaemonRequestListActive
  | FocusDaemonRequestPing
  | FocusDaemonRequestShutdown
  | FocusDaemonRequestToolResult
  | FocusDaemonRequestWorkerStart
  | FocusDaemonRequestWorkerStop
  | FocusDaemonRequestWorkerSteer
  | FocusDaemonRequestWorkerStatus
  | FocusDaemonRequestWorkerList

type FocusDaemonResponse =
  | { id: string; ok: true; data?: unknown }
  | { id: string; ok: false; error: string; data?: unknown }

export interface FocusDaemonEventPush {
  push: "event"
  event: FocusActorEvent
}

export interface FocusDaemonToolCallPush {
  push: "tool_call"
  callId: string
  focusId: string
  name: string
  args: Record<string, unknown>
}

interface FocusDaemonWorkerSettledPush {
  push: "worker_settled"
  frame: SettledFrame
}

export interface FocusDaemonSpeedPush {
  push: "speed"
  tps: number
}

export interface FocusDaemonWorkerSpeedPush {
  push: "worker_speed"
  focusId: string
  tps: number
}

export type FocusDaemonFrame =
  | FocusDaemonRequest
  | FocusDaemonResponse
  | FocusDaemonEventPush
  | FocusDaemonToolCallPush
  | FocusDaemonWorkerSettledPush
  | FocusDaemonSpeedPush
  | FocusDaemonWorkerSpeedPush

export function focusRuntimeSocketPath(agentHome: string): string {
  const root = path.resolve(agentHome)
  const direct = path.join(root, FOCUS_SOCKET_FILENAME)
  if (Buffer.byteLength(direct, "utf8") <= FOCUS_SOCKET_BUDGET_BYTES) return direct
  mkdirSync(FOCUS_SOCKET_DIR, { recursive: true, mode: 0o700 })
  const digest = createHash("sha256").update(root).digest("hex").slice(0, 16)
  return path.join(FOCUS_SOCKET_DIR, `${digest}.sock`)
}

export function focusRuntimePidPath(agentHome: string): string {
  return path.join(path.resolve(agentHome), FOCUS_PID_FILENAME)
}

export function writeFocusRuntimePid(agentHome: string, pid: number = process.pid): void {
  const file = focusRuntimePidPath(agentHome)
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, `${pid}\n`, { mode: 0o600 })
}

export function clearFocusRuntimePid(agentHome: string): void {
  const file = focusRuntimePidPath(agentHome)
  if (!existsSync(file)) return
  try {
    unlinkSync(file)
  } catch {

  }
}

export function clearFocusSocket(socketPath: string): void {
  if (!existsSync(socketPath)) return
  try {
    unlinkSync(socketPath)
  } catch {

  }
}

export function encodeFocusFrame(frame: FocusDaemonFrame): string {
  return `${JSON.stringify(frame)}\n`
}

export function splitFocusFrames(buffer: string): SplitFrames {
  return splitFrames(buffer)
}

export function parseFocusFrame(line: string): FocusDaemonFrame | undefined {
  const record = jsonRecord(line)
  if (record === undefined) return undefined
  if (record.push === "event") return asEventPush(record)
  if (record.push === "tool_call") return asToolCallPush(record)
  if (record.push === "worker_settled") return asWorkerSettledPush(record)
  if (record.push === "speed") return asSpeedPush(record)
  if (record.push === "worker_speed") return asWorkerSpeedPush(record)
  if (typeof record.op === "string") return asRequest(record)
  if (typeof record.id === "string" && typeof record.ok === "boolean") return asResponse(record)
  return asRequest(record)
}

export function isFocusDaemonRequest(frame: FocusDaemonFrame): frame is FocusDaemonRequest {
  return !("push" in frame) && typeof (frame as { op?: unknown }).op === "string"
}

export function isFocusDaemonResponse(frame: FocusDaemonFrame): frame is FocusDaemonResponse {
  return (
    !("push" in frame) &&
    typeof (frame as { op?: unknown }).op !== "string" &&
    typeof (frame as FocusDaemonResponse).ok === "boolean"
  )
}

export function isFocusDaemonEventPush(frame: FocusDaemonFrame): frame is FocusDaemonEventPush {
  return "push" in frame && frame.push === "event"
}

export function isFocusDaemonToolCallPush(frame: FocusDaemonFrame): frame is FocusDaemonToolCallPush {
  return "push" in frame && frame.push === "tool_call"
}

export function isFocusDaemonWorkerSettledPush(frame: FocusDaemonFrame): frame is FocusDaemonWorkerSettledPush {
  return "push" in frame && frame.push === "worker_settled"
}

export function isFocusDaemonSpeedPush(frame: FocusDaemonFrame): frame is FocusDaemonSpeedPush {
  return "push" in frame && frame.push === "speed"
}

export function isFocusDaemonWorkerSpeedPush(frame: FocusDaemonFrame): frame is FocusDaemonWorkerSpeedPush {
  return "push" in frame && frame.push === "worker_speed"
}

function isFocusDaemonOp(value: unknown): value is FocusDaemonOp {
  return typeof value === "string" && (FOCUS_DAEMON_OPS as readonly string[]).includes(value)
}

function parseFocusActorSpec(value: unknown): FocusActorSpec | undefined {
  const record = asRecord(value)
  if (record === undefined) return undefined
  const required = ["focusId", "title", "goal", "cwd", "sessionDir"]
  if (!required.every((key) => isNonEmptyString(record[key]))) return undefined
  if (!optionalMatches(record.repo, isString)) return undefined
  if (!optionalMatches(record.model, isString)) return undefined
  if (!optionalMatches(record.thinking, isString)) return undefined
  if (!optionalMatches(record.systemPrompt, isString)) return undefined
  if (!optionalMatches(record.protocolVersion, isNumber)) return undefined
  if (!optionalMatches(record.deployRequired, isBoolean)) return undefined
  const limits = record.limits === undefined ? undefined : parseLimits(record.limits)
  if (record.limits !== undefined && limits === undefined) return undefined
  let role: RoleSnapshot | undefined
  if (record.role !== undefined) {
    role = parseRoleSnapshot(record.role)
    if (role === undefined) return undefined
  }
  return {
    focusId: record.focusId as string,
    title: record.title as string,
    goal: record.goal as string,
    cwd: record.cwd as string,
    sessionDir: record.sessionDir as string,
    ...(typeof record.repo === "string" ? { repo: record.repo } : {}),
    ...(typeof record.model === "string" ? { model: record.model } : {}),
    ...(typeof record.thinking === "string" ? { thinking: record.thinking } : {}),
    ...(typeof record.systemPrompt === "string" ? { systemPrompt: record.systemPrompt } : {}),
    ...(typeof record.protocolVersion === "number" ? { protocolVersion: record.protocolVersion } : {}),
    ...(limits === undefined ? {} : { limits }),
    ...(typeof record.deployRequired === "boolean" ? { deployRequired: record.deployRequired } : {}),
    ...(role === undefined ? {} : { role }),
  }
}

function parseFocusActorMessage(value: unknown): FocusActorMessage | undefined {
  const record = asRecord(value)
  if (record === undefined) return undefined
  if (!isNonEmptyString(record.id)) return undefined
  if (!isMessageSender(record.sender)) return undefined
  if (typeof record.text !== "string") return undefined
  if (!isFocusMessageMode(record.mode)) return undefined
  if (typeof record.at !== "string") return undefined
  const images = record.images === undefined ? undefined : asImages(record.images)
  if (record.images !== undefined && images === undefined) return undefined
  return {
    id: record.id,
    sender: record.sender,
    text: record.text,
    mode: record.mode,
    at: record.at,
    ...(images === undefined ? {} : { images }),
  }
}

function parseFocusActorEvent(value: unknown): FocusActorEvent | undefined {
  const record = asRecord(value)
  if (record === undefined) return undefined
  if (!isNonEmptyString(record.focusId)) return undefined
  if (!isNonNegativeInteger(record.seq)) return undefined
  if (!isFocusActorEventKind(record.kind)) return undefined
  if (typeof record.at !== "string") return undefined
  const data = asRecord(record.data)
  if (data === undefined) return undefined
  return { focusId: record.focusId, seq: record.seq, kind: record.kind, at: record.at, data: { ...data } }
}

function parseFocusActorUsage(value: unknown): FocusActorUsage | undefined {
  const record = asRecord(value)
  if (record === undefined) return undefined
  const keys = ["calls", "promptTokens", "completionTokens", "cachedTokens", "steps"] as const
  if (!keys.every((key) => isCount(record[key]))) return undefined
  return {
    calls: record.calls as number,
    promptTokens: record.promptTokens as number,
    completionTokens: record.completionTokens as number,
    cachedTokens: record.cachedTokens as number,
    steps: record.steps as number,
  }
}

export function parseFocusActorSummary(value: unknown): FocusActorSummary | undefined {
  const record = asRecord(value)
  if (record === undefined) return undefined
  if (!isNonEmptyString(record.focusId)) return undefined
  if (!isFocusActorStatus(record.status)) return undefined
  if (!isCount(record.activeSubagents)) return undefined
  if (typeof record.lastActivityAt !== "string") return undefined
  const usage = parseFocusActorUsage(record.usage)
  if (usage === undefined) return undefined
  return {
    focusId: record.focusId,
    status: record.status,
    activeSubagents: record.activeSubagents,
    usage,
    lastActivityAt: record.lastActivityAt,
  }
}

export function parseFocusActorSnapshot(value: unknown): FocusActorSnapshot | undefined {
  const summary = parseFocusActorSummary(value)
  if (summary === undefined) return undefined
  const record = asRecord(value)
  if (record === undefined) return undefined
  if (!isNonNegativeInteger(record.seq)) return undefined
  const events = record.events === undefined ? undefined : asEventList(record.events)
  if (record.events !== undefined && events === undefined) return undefined
  const spec = record.spec === undefined ? undefined : parseFocusActorSpec(record.spec)
  if (record.spec !== undefined && spec === undefined) return undefined
  return {
    ...summary,
    seq: record.seq,
    ...(events === undefined ? {} : { events }),
    ...(spec === undefined ? {} : { spec }),
  }
}

export function parseFocusSendAck(value: unknown): FocusSendAck | undefined {
  const record = asRecord(value)
  if (record === undefined) return undefined
  if (record.ok === true) {
    const disposition = record.disposition
    if (typeof disposition !== "string" || !(SEND_DISPOSITIONS as readonly string[]).includes(disposition)) {
      return undefined
    }
    return { ok: true, disposition: disposition as FocusSendDisposition }
  }
  if (record.ok !== false) return undefined
  const reason = record.reason
  if (typeof reason !== "string" || !(SEND_REJECT_REASONS as readonly string[]).includes(reason)) {
    return undefined
  }
  if (!optionalMatches(record.error, isString)) return undefined
  return {
    ok: false,
    reason: reason as FocusSendRejectReason,
    ...(typeof record.error === "string" ? { error: record.error } : {}),
  }
}

export function parseFocusDaemonConfig(value: unknown): FocusDaemonConfig | undefined {
  const record = asRecord(value)
  if (record === undefined) return undefined
  if (!isNonEmptyString(record.agentHome)) return undefined
  if (!optionalMatches(record.socketPath, isString)) return undefined
  if (!optionalMatches(record.idleHibernateMs, isPositiveNumber)) return undefined
  if (!optionalMatches(record.eventBufferSize, isPositiveInteger)) return undefined
  if (!optionalMatches(record.backend, isBackendName)) return undefined
  if (!optionalMatches(record.buildId, isString)) return undefined
  return {
    agentHome: record.agentHome,
    ...(typeof record.socketPath === "string" ? { socketPath: record.socketPath } : {}),
    ...(typeof record.idleHibernateMs === "number" ? { idleHibernateMs: record.idleHibernateMs } : {}),
    ...(typeof record.eventBufferSize === "number" ? { eventBufferSize: record.eventBufferSize } : {}),
    ...(record.backend === "pi" || record.backend === "echo" ? { backend: record.backend } : {}),
    ...(typeof record.buildId === "string" ? { buildId: record.buildId } : {}),
  }
}

function asRequest(record: Record<string, unknown>): FocusDaemonRequest | undefined {
  const id = record.id
  if (!isNonEmptyString(id) || !isFocusDaemonOp(record.op)) return undefined
  switch (record.op) {
    case "open": {
      const spec = parseFocusActorSpec(record.spec)
      return spec === undefined ? undefined : { id, op: "open", spec }
    }
    case "attach": {
      if (!isNonEmptyString(record.focusId)) return undefined
      if (!optionalMatches(record.sinceSeq, isCount)) return undefined
      return {
        id,
        op: "attach",
        focusId: record.focusId,
        ...(typeof record.sinceSeq === "number" ? { sinceSeq: record.sinceSeq } : {}),
      }
    }
    case "send": {
      if (!isNonEmptyString(record.focusId)) return undefined
      const message = parseFocusActorMessage(record.message)
      return message === undefined ? undefined : { id, op: "send", focusId: record.focusId, message }
    }
    case "abort": {
      if (!isNonEmptyString(record.focusId)) return undefined
      if (!optionalMatches(record.reason, isString)) return undefined
      return {
        id,
        op: "abort",
        focusId: record.focusId,
        ...(typeof record.reason === "string" ? { reason: record.reason } : {}),
      }
    }
    case "hibernate": {
      if (!isNonEmptyString(record.focusId)) return undefined
      return { id, op: "hibernate", focusId: record.focusId }
    }
    case "list_active":
      return { id, op: "list_active" }
    case "ping":
      return { id, op: "ping" }
    case "shutdown":
      return { id, op: "shutdown" }
    case "tool_result": {
      if (!isNonEmptyString(record.callId)) return undefined
      if (typeof record.ok !== "boolean" || typeof record.output !== "string") return undefined
      return { id, op: "tool_result", callId: record.callId, ok: record.ok, output: record.output }
    }
    case "worker_start":
    case "worker_stop":
    case "worker_steer":
    case "worker_status":
    case "worker_list":
      return parseWorkerRequest(id, record)
    default:
      return undefined
  }
}

function parseWorkerRequest(id: string, record: Record<string, unknown>): FocusDaemonRequest | undefined {
  const op = record.op
  if (op === "worker_start") {
    const spec = parseWorkerStartSpec(record.spec)
    return spec === undefined ? undefined : { id, op: "worker_start", spec }
  }
  if (op === "worker_list") return { id, op: "worker_list" }
  if (op === "worker_status") {
    return isNonEmptyString(record.jobId) ? { id, op: "worker_status", jobId: record.jobId } : undefined
  }
  if (!isNonEmptyString(record.jobId)) return undefined
  if (op === "worker_stop") {
    if (!optionalMatches(record.reason, isString)) return undefined
    return {
      id,
      op: "worker_stop",
      jobId: record.jobId,
      ...(typeof record.reason === "string" ? { reason: record.reason } : {}),
    }
  }
  if (op !== "worker_steer") return undefined
  if (!isNonEmptyString(record.text)) return undefined
  if (record.mode !== undefined && record.mode !== "steer" && record.mode !== "follow_up") return undefined
  return {
    id,
    op: "worker_steer",
    jobId: record.jobId,
    text: record.text,
    ...(record.mode === undefined ? {} : { mode: record.mode as "steer" | "follow_up" }),
  }
}

function parseWorkerStartSpec(value: unknown): FocusDaemonWorkerStartSpec | undefined {
  const record = asRecord(value)
  if (record === undefined) return undefined
  const required = ["jobId", "cwd", "task", "sessionDir", "logPath"]
  if (!required.every((key) => isNonEmptyString(record[key]))) return undefined
  if (typeof record.readOnly !== "boolean") return undefined
  if (!optionalMatches(record.focusId, isString)) return undefined
  if (!optionalMatches(record.model, isString)) return undefined
  if (!optionalMatches(record.thinking, isString)) return undefined
  if (!optionalMatches(record.sessionPath, isString)) return undefined
  if (!optionalMatches(record.appendSystemPrompt, isString)) return undefined
  if (!optionalMatches(record.memoryDbPath, isString)) return undefined
  if (!optionalMatches(record.timeoutMs, isPositiveNumber)) return undefined
  if (!optionalMatches(record.idleTimeoutMs, isPositiveNumber)) return undefined
  return {
    jobId: record.jobId as string,
    cwd: record.cwd as string,
    task: record.task as string,
    readOnly: record.readOnly,
    sessionDir: record.sessionDir as string,
    logPath: record.logPath as string,
    ...(typeof record.focusId === "string" ? { focusId: record.focusId } : {}),
    ...(typeof record.model === "string" ? { model: record.model } : {}),
    ...(typeof record.thinking === "string" ? { thinking: record.thinking } : {}),
    ...(typeof record.sessionPath === "string" ? { sessionPath: record.sessionPath } : {}),
    ...(typeof record.appendSystemPrompt === "string" ? { appendSystemPrompt: record.appendSystemPrompt } : {}),
    ...(typeof record.memoryDbPath === "string" ? { memoryDbPath: record.memoryDbPath } : {}),
    ...(typeof record.timeoutMs === "number" ? { timeoutMs: record.timeoutMs } : {}),
    ...(typeof record.idleTimeoutMs === "number" ? { idleTimeoutMs: record.idleTimeoutMs } : {}),
  }
}

function parseWorkerUsage(value: unknown): WorkerUsage | undefined {
  const record = asRecord(value)
  if (record === undefined) return undefined
  const usage: WorkerUsage = {}
  const keys = ["calls", "promptTokens", "completionTokens", "cachedTokens", "totalTokens", "costUsd"] as const
  for (const key of keys) {
    if (typeof record[key] === "number" && Number.isFinite(record[key])) usage[key] = record[key] as number
  }
  if (typeof record.model === "string" && record.model !== "") usage.model = record.model
  return usage
}

function parseSettledFrame(value: unknown): SettledFrame | undefined {
  const record = asRecord(value)
  if (record === undefined) return undefined
  if (!isNonEmptyString(record.jobId) || !isNonEmptyString(record.at)) return undefined
  if (!isSettledOutcome(record.outcome)) return undefined
  if (record.code !== null && typeof record.code !== "number") return undefined
  if (!optionalMatches(record.reason, isString)) return undefined
  const usage = record.usage === undefined ? undefined : parseWorkerUsage(record.usage)
  if (record.usage !== undefined && usage === undefined) return undefined
  return {
    v: typeof record.v === "number" && Number.isFinite(record.v) ? record.v : 1,
    type: "settled",
    jobId: record.jobId,
    outcome: record.outcome,
    code: record.code,
    at: record.at,
    ...(typeof record.reason === "string" ? { reason: record.reason } : {}),
    ...(usage === undefined ? {} : { usage }),
  }
}

function asWorkerSettledPush(record: Record<string, unknown>): FocusDaemonWorkerSettledPush | undefined {
  if (record.push !== "worker_settled") return undefined
  const frame = parseSettledFrame(record.frame)
  return frame === undefined ? undefined : { push: "worker_settled", frame }
}

function asSpeedPush(record: Record<string, unknown>): FocusDaemonSpeedPush | undefined {
  if (record.push !== "speed") return undefined
  const tps = record.tps
  if (typeof tps !== "number" || !Number.isFinite(tps) || tps < 0) return undefined
  return { push: "speed", tps }
}

function asWorkerSpeedPush(record: Record<string, unknown>): FocusDaemonWorkerSpeedPush | undefined {
  if (record.push !== "worker_speed") return undefined
  const focusId = record.focusId
  const tps = record.tps
  if (typeof focusId !== "string" || focusId.trim() === "") return undefined
  if (typeof tps !== "number" || !Number.isFinite(tps) || tps < 0) return undefined
  return { push: "worker_speed", focusId, tps }
}

function asToolCallPush(record: Record<string, unknown>): FocusDaemonToolCallPush | undefined {
  if (!isNonEmptyString(record.callId) || !isNonEmptyString(record.focusId) || !isNonEmptyString(record.name)) {
    return undefined
  }
  const args = asRecord(record.args)
  if (args === undefined) return undefined
  return { push: "tool_call", callId: record.callId, focusId: record.focusId, name: record.name, args }
}

function asResponse(record: Record<string, unknown>): FocusDaemonResponse | undefined {
  const id = record.id
  if (!isNonEmptyString(id)) return undefined
  if (record.ok === true) {
    return { id, ok: true, ...(record.data === undefined ? {} : { data: record.data }) }
  }
  if (record.ok === false) {
    if (typeof record.error !== "string") return undefined
    return {
      id,
      ok: false,
      error: record.error,
      ...(record.data === undefined ? {} : { data: record.data }),
    }
  }
  return undefined
}

function asEventPush(record: Record<string, unknown>): FocusDaemonEventPush | undefined {
  if (record.push !== "event") return undefined
  const event = parseFocusActorEvent(record.event)
  return event === undefined ? undefined : { push: "event", event }
}

function parseLimits(value: unknown): FocusActorLimits | undefined {
  const record = asRecord(value)
  if (record === undefined) return undefined
  const keys = ["maxTokens", "maxSteps", "idleHibernateMs", "wallTimeoutMs"] as const
  if (!keys.every((key) => optionalMatches(record[key], isNonNegativeNumber))) return undefined
  return {
    ...(typeof record.maxTokens === "number" ? { maxTokens: record.maxTokens } : {}),
    ...(typeof record.maxSteps === "number" ? { maxSteps: record.maxSteps } : {}),
    ...(typeof record.idleHibernateMs === "number" ? { idleHibernateMs: record.idleHibernateMs } : {}),
    ...(typeof record.wallTimeoutMs === "number" ? { wallTimeoutMs: record.wallTimeoutMs } : {}),
  }
}

function asImages(value: unknown): FocusActorImage[] | undefined {
  if (!Array.isArray(value)) return undefined
  const images: FocusActorImage[] = []
  for (const item of value) {
    const record = asRecord(item)
    if (record === undefined || typeof record.data !== "string" || typeof record.mimeType !== "string") {
      return undefined
    }
    images.push({ data: record.data, mimeType: record.mimeType })
  }
  return images
}

function asEventList(value: unknown): FocusActorEvent[] | undefined {
  if (!Array.isArray(value)) return undefined
  const events: FocusActorEvent[] = []
  for (const item of value) {
    const event = parseFocusActorEvent(item)
    if (event === undefined) return undefined
    events.push(event)
  }
  return events
}

function isMessageSender(value: unknown): value is FocusMessageSender {
  return typeof value === "string" && (MESSAGE_SENDERS as readonly string[]).includes(value)
}

function isBackendName(value: unknown): boolean {
  return value === "pi" || value === "echo"
}

function jsonRecord(text: string): Record<string, unknown> | undefined {
  const trimmed = text.trim()
  if (trimmed === "") return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return undefined
  }
  return asRecord(parsed)
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function optionalMatches(value: unknown, matches: (value: unknown) => boolean): boolean {
  return value === undefined || value === null || matches(value)
}

function isString(value: unknown): boolean {
  return typeof value === "string"
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value !== ""
}

function isBoolean(value: unknown): boolean {
  return typeof value === "boolean"
}

function isNumber(value: unknown): boolean {
  return typeof value === "number" && Number.isFinite(value)
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0
}

function isNonNegativeInteger(value: unknown): value is number {
  return isCount(value)
}

function isPositiveInteger(value: unknown): boolean {
  return typeof value === "number" && Number.isInteger(value) && value > 0
}

function isNonNegativeNumber(value: unknown): boolean {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
}

function isPositiveNumber(value: unknown): boolean {
  return typeof value === "number" && Number.isFinite(value) && value > 0
}
