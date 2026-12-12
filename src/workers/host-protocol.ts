import { createHash } from "node:crypto"
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs"
import path from "node:path"
import { splitFrames } from "../ports/worker.ts"
import type {
  SettledFrame,
  SplitFrames,
  WorkerCommandAck,
  WorkerCommandDisposition,
  WorkerSession,
  WorkerSpawnSpec,
  WorkerSteerInput,
  WorkerUsage,
} from "../ports/worker.ts"
import { WORKER_COMMAND_DISPOSITIONS, WORKER_STEER_MODES, isWorkerCommandRejectReason, parseFrame } from "../ports/worker.ts"

export const HOST_CONFIG_FILENAME = "host.json"
export const HOST_SETTLED_FILENAME = "settled.json"
export const HOST_SOCKET_FILENAME = "r.sock"
export const HOST_SOCKET_BUDGET_BYTES = 96
export const HOST_SOCKET_DIR = "/tmp/ctrl-ws"

export const HOST_OPS = ["ping", "steer", "abort", "cancel"] as const
export type HostOp = (typeof HOST_OPS)[number]

export interface HostUsage {
  calls: number
  promptTokens: number
  completionTokens: number
  cachedTokens: number
  model?: string
}

export interface HostStatus {
  jobId: string
  hostPid: number
  workerPid?: number
  steerable: boolean
}

export interface HostConfig {
  jobId: string
  spec: WorkerSpawnSpec
  cwd: string
  logPath: string
  session?: WorkerSession
  initialPrompt?: string
  socketPath: string
  settledPath: string
  timeoutMs?: number
  idleTimeoutMs?: number
  commandTimeoutMs?: number
}

export interface HostSettledRecord {
  frame: SettledFrame
  usage?: HostUsage
}

export interface HostRequestPing {
  id: string
  op: "ping"
}

export interface HostRequestSteer {
  id: string
  op: "steer"
  input: WorkerSteerInput
}

export interface HostRequestAbort {
  id: string
  op: "abort"
  clearQueue?: boolean
}

export interface HostRequestCancel {
  id: string
  op: "cancel"
  reason?: string
}

export type HostRequest = HostRequestPing | HostRequestSteer | HostRequestAbort | HostRequestCancel

export interface HostReplyLine {
  id: string
  type: "reply"
  ack: WorkerCommandAck
  state?: HostStatus
}

export interface HostReadyLine extends HostStatus {
  type: "ready"
}

export interface HostSettledLine {
  type: "settled"
  frame: SettledFrame
  usage?: HostUsage
}

export type HostLine = HostRequest | HostReplyLine | HostReadyLine | HostSettledLine

export function isHostRequest(line: HostLine): line is HostRequest {
  return !("type" in line)
}

export function isHostReply(line: HostLine): line is HostReplyLine {
  return "type" in line && line.type === "reply"
}

export function isHostReady(line: HostLine): line is HostReadyLine {
  return "type" in line && line.type === "ready"
}

export function isHostSettled(line: HostLine): line is HostSettledLine {
  return "type" in line && line.type === "settled"
}

export function isHostOp(value: unknown): value is HostOp {
  return typeof value === "string" && (HOST_OPS as readonly string[]).includes(value)
}

export function encodeHostLine(line: HostLine): string {
  return `${JSON.stringify(line)}\n`
}

export function splitHostLines(buffer: string): SplitFrames {
  return splitFrames(buffer)
}

export function parseHostLine(line: string): HostLine | undefined {
  const record = jsonRecord(line)
  if (record === undefined) return undefined
  if (record.type === "reply") return asReply(record)
  if (record.type === "ready") return asReady(record)
  if (record.type === "settled") return asSettledLine(record)
  return asRequest(record)
}

export function normalizeHostUsage(usage: WorkerUsage | undefined): HostUsage | undefined {
  if (usage === undefined) return undefined
  const normalized: HostUsage = {
    calls: count(usage.calls ?? 1),
    promptTokens: count(usage.promptTokens),
    completionTokens: count(usage.completionTokens),
    cachedTokens: count(usage.cachedTokens),
  }
  const model = usage.model?.trim()
  if (model !== undefined && model !== "") normalized.model = model
  return normalized
}

export function addHostUsage(first: HostUsage | undefined, second: HostUsage | undefined): HostUsage | undefined {
  if (first === undefined) return second
  if (second === undefined) return first
  const merged: HostUsage = {
    calls: first.calls + second.calls,
    promptTokens: first.promptTokens + second.promptTokens,
    completionTokens: first.completionTokens + second.completionTokens,
    cachedTokens: first.cachedTokens + second.cachedTokens,
  }
  const model = second.model ?? first.model
  if (model !== undefined) merged.model = model
  return merged
}

export function resolveHostSocketPath(jobDir: string): string {
  const direct = path.join(jobDir, HOST_SOCKET_FILENAME)
  if (socketPathFits(direct)) return direct
  mkdirSync(HOST_SOCKET_DIR, { recursive: true, mode: 0o700 })
  return path.join(HOST_SOCKET_DIR, `${socketDigest(jobDir)}.sock`)
}

export function socketPathFits(socketPath: string): boolean {
  return Buffer.byteLength(socketPath, "utf8") <= HOST_SOCKET_BUDGET_BYTES
}

export function clearHostSocket(socketPath: string): void {
  try {
    unlinkSync(socketPath)
  } catch {

  }
}

export function writeHostConfig(file: string, config: HostConfig): void {
  writeJsonAtomic(file, config)
}

export function readHostConfig(file: string): HostConfig | undefined {
  const text = readText(file)
  if (text === undefined) return undefined
  return asConfig(jsonRecord(text))
}

export function writeHostSettled(file: string, record: HostSettledRecord): void {
  writeJsonAtomic(file, record)
}

export function readHostSettled(file: string): HostSettledRecord | undefined {
  const text = readText(file)
  if (text === undefined) return undefined
  return asSettledRecord(jsonRecord(text))
}

function socketDigest(jobDir: string): string {
  return createHash("sha256").update(jobDir).digest("hex").slice(0, 16)
}

function count(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0
  return Math.max(0, Math.trunc(value))
}

function writeJsonAtomic(file: string, body: unknown): void {
  const tmp = `${file}.tmp`
  writeFileSync(tmp, `${JSON.stringify(body, null, 2)}\n`, "utf8")
  renameSync(tmp, file)
}

function readText(file: string): string | undefined {
  try {
    return readFileSync(file, "utf8")
  } catch {
    return undefined
  }
}

function asRequest(record: Record<string, unknown>): HostRequest | undefined {
  const id = record.id
  if (typeof id !== "string" || id === "") return undefined
  if (!isHostOp(record.op)) return undefined
  switch (record.op) {
    case "ping":
      return { id, op: "ping" }
    case "steer": {
      const input = asSteerInput(record.input)
      return input === undefined ? undefined : { id, op: "steer", input }
    }
    case "abort":
      if (!optionalMatches(record.clearQueue, isBoolean)) return undefined
      return { id, op: "abort", ...(record.clearQueue === true ? { clearQueue: true } : {}) }
    case "cancel":
      if (!optionalMatches(record.reason, isString)) return undefined
      return { id, op: "cancel", ...(typeof record.reason === "string" ? { reason: record.reason } : {}) }
    default:
      return undefined
  }
}

function asReply(record: Record<string, unknown>): HostReplyLine | undefined {
  const id = record.id
  if (typeof id !== "string" || id === "") return undefined
  const ack = asAck(record.ack)
  if (ack === undefined) return undefined
  const state = record.state === undefined ? undefined : asStatus(record.state)
  if (record.state !== undefined && state === undefined) return undefined
  return { id, type: "reply", ack, ...(state === undefined ? {} : { state }) }
}

function asReady(record: Record<string, unknown>): HostReadyLine | undefined {
  const status = asStatus(record)
  return status === undefined ? undefined : { type: "ready", ...status }
}

function asStatus(value: unknown): HostStatus | undefined {
  const record = asRecord(value)
  if (record === undefined) return undefined
  if (typeof record.jobId !== "string" || record.jobId === "") return undefined
  if (!isPid(record.hostPid)) return undefined
  if (!optionalMatches(record.workerPid, isPid)) return undefined
  if (typeof record.steerable !== "boolean") return undefined
  return {
    jobId: record.jobId,
    hostPid: record.hostPid,
    ...(isPid(record.workerPid) ? { workerPid: record.workerPid } : {}),
    steerable: record.steerable,
  }
}

function asSettledLine(record: Record<string, unknown>): HostSettledLine | undefined {
  const frame = asSettledFrame(record.frame)
  if (frame === undefined) return undefined
  if (!optionalMatches(record.usage, (value) => asHostUsage(value) !== undefined)) return undefined
  const usage = asHostUsage(record.usage)
  return { type: "settled", frame, ...(usage === undefined ? {} : { usage }) }
}

function asSettledRecord(record: Record<string, unknown> | undefined): HostSettledRecord | undefined {
  if (record === undefined) return undefined
  const frame = asSettledFrame(record.frame)
  if (frame === undefined) return undefined
  if (!optionalMatches(record.usage, (value) => asHostUsage(value) !== undefined)) return undefined
  const usage = asHostUsage(record.usage)
  return { frame, ...(usage === undefined ? {} : { usage }) }
}

function asSettledFrame(value: unknown): SettledFrame | undefined {
  if (asRecord(value) === undefined) return undefined
  const frame = parseFrame(JSON.stringify(value))
  return frame !== undefined && frame.type === "settled" ? frame : undefined
}

function asAck(value: unknown): WorkerCommandAck | undefined {
  const record = asRecord(value)
  if (record === undefined) return undefined
  if (record.ok === true) {
    const disposition = asDisposition(record.disposition)
    return disposition === undefined ? undefined : { ok: true, disposition }
  }
  if (record.ok !== false) return undefined
  if (!isWorkerCommandRejectReason(record.reason)) return undefined
  if (!optionalMatches(record.error, isString)) return undefined
  return {
    ok: false,
    reason: record.reason,
    ...(typeof record.error === "string" ? { error: record.error } : {}),
  }
}

function asDisposition(value: unknown): WorkerCommandDisposition | undefined {
  return typeof value === "string" && (WORKER_COMMAND_DISPOSITIONS as readonly string[]).includes(value)
    ? (value as WorkerCommandDisposition)
    : undefined
}

function asSteerInput(value: unknown): WorkerSteerInput | undefined {
  const record = asRecord(value)
  if (record === undefined) return undefined
  if (typeof record.text !== "string") return undefined
  if (!optionalMatches(record.id, isString)) return undefined
  if (!optionalMatches(record.mode, (item) => (WORKER_STEER_MODES as readonly string[]).includes(String(item)))) return undefined
  if (!optionalMatches(record.images, isImages)) return undefined
  return {
    ...(typeof record.id === "string" ? { id: record.id } : {}),
    text: record.text,
    ...(typeof record.mode === "string" ? { mode: record.mode as WorkerSteerInput["mode"] } : {}),
    ...(Array.isArray(record.images) ? { images: record.images as WorkerSteerInput["images"] } : {}),
  }
}

function isImages(value: unknown): boolean {
  if (!Array.isArray(value)) return false
  return value.every((item) => {
    const image = asRecord(item)
    return image !== undefined && typeof image.data === "string" && typeof image.mimeType === "string"
  })
}

function asHostUsage(value: unknown): HostUsage | undefined {
  const record = asRecord(value)
  if (record === undefined) return undefined
  if (!optionalMatches(record.model, isString)) return undefined
  return {
    calls: count(record.calls),
    promptTokens: count(record.promptTokens),
    completionTokens: count(record.completionTokens),
    cachedTokens: count(record.cachedTokens),
    ...(typeof record.model === "string" ? { model: record.model } : {}),
  }
}

function asConfig(record: Record<string, unknown> | undefined): HostConfig | undefined {
  if (record === undefined) return undefined
  const jobId = record.jobId
  const spec = asSpawnSpec(record.spec)
  if (typeof jobId !== "string" || jobId === "" || spec === undefined) return undefined
  if (typeof record.cwd !== "string" || typeof record.logPath !== "string") return undefined
  if (typeof record.socketPath !== "string" || typeof record.settledPath !== "string") return undefined
  const session = record.session === undefined ? undefined : asSession(record.session)
  if (record.session !== undefined && session === undefined) return undefined
  if (!optionalMatches(record.initialPrompt, isString)) return undefined
  if (!optionalMatches(record.timeoutMs, isNumber)) return undefined
  if (!optionalMatches(record.idleTimeoutMs, isNumber)) return undefined
  if (!optionalMatches(record.commandTimeoutMs, isNumber)) return undefined
  return {
    jobId,
    spec,
    cwd: record.cwd,
    logPath: record.logPath,
    ...(session === undefined ? {} : { session }),
    ...(typeof record.initialPrompt === "string" ? { initialPrompt: record.initialPrompt } : {}),
    socketPath: record.socketPath,
    settledPath: record.settledPath,
    ...(typeof record.timeoutMs === "number" ? { timeoutMs: record.timeoutMs } : {}),
    ...(typeof record.idleTimeoutMs === "number" ? { idleTimeoutMs: record.idleTimeoutMs } : {}),
    ...(typeof record.commandTimeoutMs === "number" ? { commandTimeoutMs: record.commandTimeoutMs } : {}),
  }
}

function asSpawnSpec(value: unknown): WorkerSpawnSpec | undefined {
  const record = asRecord(value)
  if (record === undefined) return undefined
  if (typeof record.file !== "string" || record.file === "") return undefined
  if (!Array.isArray(record.args) || !record.args.every((item) => typeof item === "string")) return undefined
  const env = record.env === undefined ? undefined : asStringMap(record.env)
  if (record.env !== undefined && env === undefined) return undefined
  return {
    file: record.file,
    args: record.args as string[],
    ...(env === undefined ? {} : { env }),
  }
}

function asStringMap(value: unknown): Record<string, string> | undefined {
  const record = asRecord(value)
  if (record === undefined) return undefined
  const entries: Array<[string, string]> = []
  for (const [key, item] of Object.entries(record)) {
    if (typeof item !== "string") return undefined
    entries.push([key, item])
  }
  return Object.fromEntries(entries)
}

function asSession(value: unknown): WorkerSession | undefined {
  const record = asRecord(value)
  if (record === undefined) return undefined
  if (typeof record.dir !== "string" || typeof record.resume !== "boolean") return undefined
  if (!optionalMatches(record.path, isString)) return undefined
  return {
    dir: record.dir,
    ...(typeof record.path === "string" ? { path: record.path } : {}),
    resume: record.resume,
  }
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

function isBoolean(value: unknown): boolean {
  return typeof value === "boolean"
}

function isNumber(value: unknown): boolean {
  return typeof value === "number" && Number.isFinite(value)
}

function isPid(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0
}
