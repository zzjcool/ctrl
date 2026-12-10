import { WORKER_PROTOCOL_VERSION } from "../shared/protocol.ts"

export { WORKER_PROTOCOL_VERSION }

export const FRAME_TYPES = ["submit", "control", "event", "settled"] as const
export type FrameType = (typeof FRAME_TYPES)[number]

export const CONTROL_ACTIONS = ["interrupt", "cancel", "ping"] as const
export type ControlAction = (typeof CONTROL_ACTIONS)[number]

export const EVENT_KINDS = [
  "session",
  "turn_start",
  "turn_end",
  "text",
  "thinking",
  "tool_call",
  "tool_result",
  "usage",
  "log",
  "heartbeat",
  "error",
] as const
export type EventKind = (typeof EVENT_KINDS)[number]

export const SETTLED_OUTCOMES = ["exited", "failed", "killed", "cancelled"] as const
export type SettledOutcome = (typeof SETTLED_OUTCOMES)[number]

export interface WorkerUsage {
  calls?: number
  promptTokens?: number
  completionTokens?: number
  cachedTokens?: number
  totalTokens?: number
  costUsd?: number
  model?: string
}

export interface WorkerSession {
  dir: string
  path?: string
  resume: boolean
}

export interface WorkerLimits {
  timeoutMs?: number
  idleTimeoutMs?: number
  maxTurns?: number
  maxOutputBytes?: number
}

export interface SubmitFrame {
  v: number
  type: "submit"
  jobId: string
  seq: number
  task: string
  cwd: string
  session: WorkerSession
  role?: string
  model?: string
  provider?: string
  thinking?: string
  tools?: string
  systemPromptAppend?: string
  limits?: WorkerLimits
  meta?: Record<string, unknown>
  at: string
}

export interface ControlFrame {
  v: number
  type: "control"
  jobId: string
  seq: number
  action: ControlAction
  reason?: string
}

export interface WorkerEventData {
  text?: string
  toolCallId?: string
  toolName?: string
  args?: unknown
  result?: unknown
  isError?: boolean
  durationMs?: number
  usage?: WorkerUsage
  message?: unknown
}

export interface EventFrame {
  v: number
  type: "event"
  jobId: string
  seq: number
  kind: EventKind
  at: string
  data: WorkerEventData
}

export interface SettledFrame {
  v: number
  type: "settled"
  jobId: string
  outcome: SettledOutcome
  code: number | null
  reason?: string
  usage?: WorkerUsage
  session?: WorkerSession
  at: string
}

export type Frame = SubmitFrame | ControlFrame | EventFrame | SettledFrame

export interface SplitFrames {
  frames: string[]
  rest: string
}

export function splitFrames(buffer: string): SplitFrames {
  const frames: string[] = []
  let start = 0
  let index = buffer.indexOf("\n")
  while (index >= 0) {
    const line = stripCarriageReturn(buffer.slice(start, index))
    if (line.trim() !== "") frames.push(line)
    start = index + 1
    index = buffer.indexOf("\n", start)
  }
  return { frames, rest: buffer.slice(start) }
}

export function encodeFrame(frame: Frame): string {
  return `${JSON.stringify(frame)}\n`
}

export function parseFrame(line: string): Frame | undefined {
  const text = stripCarriageReturn(line).trim()
  if (text === "") return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return undefined
  }
  const record = asRecord(parsed)
  if (record === undefined) return undefined
  switch (record.type) {
    case "submit":
      return isSubmitFrame(record) ? (record as unknown as SubmitFrame) : undefined
    case "control":
      return isControlFrame(record) ? (record as unknown as ControlFrame) : undefined
    case "event":
      return isEventFrame(record) ? (record as unknown as EventFrame) : undefined
    case "settled":
      return isSettledFrame(record) ? (record as unknown as SettledFrame) : undefined
    default:
      return undefined
  }
}

export interface WorkerSpawnSpec {
  file: string
  args: string[]
  env?: Record<string, string>
}

export interface WorkerAdapter {
  readonly id?: string
  spawn(frame: SubmitFrame): WorkerSpawnSpec
  parse?(line: string): Frame[] | undefined
  drop?(line: string): boolean
  render?(frame: SubmitFrame | ControlFrame): string | undefined
}

export interface WorkerHandle {
  readonly jobId: string
  readonly pid?: number
  submit(frame: SubmitFrame): void
  control(frame: ControlFrame): void
  onFrame(listener: (frame: Frame) => void): () => void
  close(): Promise<void>
}

export function isFrameType(value: unknown): value is FrameType {
  return typeof value === "string" && (FRAME_TYPES as readonly string[]).includes(value)
}

export function isControlAction(value: unknown): value is ControlAction {
  return typeof value === "string" && (CONTROL_ACTIONS as readonly string[]).includes(value)
}

export function isEventKind(value: unknown): value is EventKind {
  return typeof value === "string" && (EVENT_KINDS as readonly string[]).includes(value)
}

export function isSettledOutcome(value: unknown): value is SettledOutcome {
  return typeof value === "string" && (SETTLED_OUTCOMES as readonly string[]).includes(value)
}

function stripCarriageReturn(line: string): string {
  return line.endsWith("\r") ? line.slice(0, -1) : line
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function isSubmitFrame(record: Record<string, unknown>): boolean {
  return (
    record.v === WORKER_PROTOCOL_VERSION &&
    typeof record.jobId === "string" &&
    isSeq(record.seq) &&
    typeof record.task === "string" &&
    typeof record.cwd === "string" &&
    isSession(record.session) &&
    optionalMatches(record.role, isString) &&
    optionalMatches(record.model, isString) &&
    optionalMatches(record.provider, isString) &&
    optionalMatches(record.thinking, isString) &&
    optionalMatches(record.tools, isString) &&
    optionalMatches(record.systemPromptAppend, isString) &&
    optionalMatches(record.limits, isLimits) &&
    optionalMatches(record.meta, (value) => asRecord(value) !== undefined) &&
    typeof record.at === "string"
  )
}

function isControlFrame(record: Record<string, unknown>): boolean {
  return (
    record.v === WORKER_PROTOCOL_VERSION &&
    typeof record.jobId === "string" &&
    isSeq(record.seq) &&
    isControlAction(record.action) &&
    optionalMatches(record.reason, isString)
  )
}

function isEventFrame(record: Record<string, unknown>): boolean {
  return (
    record.v === WORKER_PROTOCOL_VERSION &&
    typeof record.jobId === "string" &&
    isSeq(record.seq) &&
    isEventKind(record.kind) &&
    typeof record.at === "string" &&
    isEventData(record.data)
  )
}

function isSettledFrame(record: Record<string, unknown>): boolean {
  return (
    record.v === WORKER_PROTOCOL_VERSION &&
    typeof record.jobId === "string" &&
    isSettledOutcome(record.outcome) &&
    ("code" in record && (record.code === null || isFiniteNumber(record.code))) &&
    optionalMatches(record.reason, isString) &&
    optionalMatches(record.usage, isUsage) &&
    optionalMatches(record.session, isSession) &&
    typeof record.at === "string"
  )
}

function isEventData(value: unknown): boolean {
  const data = asRecord(value)
  if (data === undefined) return false
  return (
    optionalMatches(data.text, isString) &&
    optionalMatches(data.toolCallId, isString) &&
    optionalMatches(data.toolName, isString) &&
    optionalMatches(data.isError, (item) => typeof item === "boolean") &&
    optionalMatches(data.durationMs, isFiniteNumber) &&
    optionalMatches(data.usage, isUsage)
  )
}

function isSession(value: unknown): boolean {
  const session = asRecord(value)
  if (session === undefined) return false
  return (
    typeof session.dir === "string" &&
    typeof session.resume === "boolean" &&
    optionalMatches(session.path, isString)
  )
}

function isLimits(value: unknown): boolean {
  const limits = asRecord(value)
  if (limits === undefined) return false
  return (
    optionalMatches(limits.timeoutMs, isFiniteNumber) &&
    optionalMatches(limits.idleTimeoutMs, isFiniteNumber) &&
    optionalMatches(limits.maxTurns, isFiniteNumber) &&
    optionalMatches(limits.maxOutputBytes, isFiniteNumber)
  )
}

function isUsage(value: unknown): boolean {
  const usage = asRecord(value)
  if (usage === undefined) return false
  return (
    optionalMatches(usage.calls, isFiniteNumber) &&
    optionalMatches(usage.promptTokens, isFiniteNumber) &&
    optionalMatches(usage.completionTokens, isFiniteNumber) &&
    optionalMatches(usage.cachedTokens, isFiniteNumber) &&
    optionalMatches(usage.totalTokens, isFiniteNumber) &&
    optionalMatches(usage.costUsd, isFiniteNumber) &&
    optionalMatches(usage.model, isString)
  )
}

function optionalMatches(value: unknown, matches: (value: unknown) => boolean): boolean {
  return value === undefined || matches(value)
}

function isString(value: unknown): boolean {
  return typeof value === "string"
}

function isFiniteNumber(value: unknown): boolean {
  return typeof value === "number" && Number.isFinite(value)
}

function isSeq(value: unknown): boolean {
  return typeof value === "number" && Number.isInteger(value) && value >= 0
}
