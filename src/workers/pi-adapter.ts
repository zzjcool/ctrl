import { WORKER_PROTOCOL_VERSION } from "../ports/worker.ts"
import type {
  EventFrame,
  EventKind,
  Frame,
  SubmitFrame,
  WorkerAdapter,
  WorkerEventData,
  WorkerImage,
  WorkerSpawnSpec,
  WorkerUsage,
} from "../ports/worker.ts"

export const PI_ADAPTER_ID = "pi"

type JsonRecord = Record<string, unknown>

export interface PiRpcResponse {
  id?: string
  command: string
  success: boolean
  data?: JsonRecord
  error?: string
}

export function piSpawn(frame: SubmitFrame, piBin: string = "pi"): WorkerSpawnSpec {
  const args: string[] = []
  pushOption(args, "--provider", nonEmpty(frame.provider))
  pushOption(args, "--model", nonEmpty(frame.model))
  pushOption(args, "--thinking", nonEmpty(frame.thinking))
  args.push("--mode", "rpc")
  args.push("--session-dir", frame.session.dir)
  if (frame.session.resume) pushOption(args, "--session", nonEmpty(frame.session.path))
  pushOption(args, "--tools", nonEmpty(frame.tools))
  pushOption(args, "--append-system-prompt", nonEmpty(frame.systemPromptAppend))
  return { file: piBin, args }
}

export function encodePiPrompt(
  id: string,
  message: string,
  images?: WorkerImage[],
  streamingBehavior?: "steer" | "followUp",
): string {
  return encodePiCommand({
    id,
    type: "prompt",
    message,
    ...(streamingBehavior === undefined ? {} : { streamingBehavior }),
    images: piImages(images),
  })
}

export function encodePiSteer(id: string, message: string, images?: WorkerImage[]): string {
  return encodePiPrompt(id, message, images, "steer")
}

export function encodePiFollowUp(id: string, message: string, images?: WorkerImage[]): string {
  return encodePiPrompt(id, message, images, "followUp")
}

export function encodePiAbort(id: string): string {
  return encodePiCommand({ id, type: "abort" })
}

export function encodePiClearQueue(id: string): string {
  return encodePiCommand({ id, type: "clear_queue" })
}

export function parsePiRpcResponse(line: string): PiRpcResponse | undefined {
  const record = jsonRecord(line)
  if (record === undefined || record.type !== "response") return undefined
  const command = asString(record.command)
  if (command === undefined) return undefined
  const success = record.success === true
  const id = asString(record.id)
  const data = asRecord(record.data)
  const error = asString(record.error)
  return {
    ...(id === undefined ? {} : { id }),
    command,
    success,
    ...(data === undefined ? {} : { data }),
    ...(error === undefined ? {} : { error }),
  }
}

export function piRecordType(line: string): string | undefined {
  const record = jsonRecord(line)
  const type = record === undefined ? undefined : asString(record.type)
  return type
}

export function piParse(line: string, jobId: string): Frame[] {
  const record = jsonRecord(line)
  if (record === undefined) return [eventFrame(jobId, "log", { text: line })]
  switch (typeof record.type === "string" ? record.type : "") {
    case "session":
      return [eventFrame(jobId, "session", { message: record })]
    case "turn_start":
      return [eventFrame(jobId, "turn_start", {})]
    case "turn_end":
      return [eventFrame(jobId, "turn_end", messageData(record))]
    case "agent_end":
      if (record.willRetry === true) return []
      return [eventFrame(jobId, "turn_end", {})]
    case "agent_settled":
      return [eventFrame(jobId, "turn_end", {})]
    case "message_update":
      return updateFrames(record, jobId)
    case "message_end":
      return messageEndFrames(record, jobId)
    case "tool_execution_start":
      return [eventFrame(jobId, "tool_call", toolCallData(record))]
    case "tool_execution_end":
      return [eventFrame(jobId, "tool_result", toolResultData(record))]
    case "response":
      return responseFrames(line, jobId)
    default:
      return []
  }
}

export function piDrop(line: string): boolean {
  const record = jsonRecord(line)
  if (record === undefined || record.type !== "message_update") return false
  const update = asRecord(record.assistantMessageEvent)
  const kind = update?.type
  return kind !== "text_delta" && kind !== "thinking_delta"
}

export function piAdapter(jobId: string): WorkerAdapter {
  return {
    id: PI_ADAPTER_ID,
    spawn: (frame) => piSpawn(frame),
    parse: (line) => piParse(line, jobId),
    drop: piDrop,
  }
}

function encodePiCommand(command: JsonRecord): string {
  return `${JSON.stringify(command)}\n`
}

function piImages(images: WorkerImage[] | undefined): JsonRecord[] | undefined {
  if (images === undefined || images.length === 0) return undefined
  return images.map((image) => ({ type: "image", data: image.data, mimeType: image.mimeType }))
}

function responseFrames(line: string, jobId: string): Frame[] {
  const response = parsePiRpcResponse(line)
  if (response === undefined) return [eventFrame(jobId, "log", { text: line })]
  if (response.success) return []
  const error = response.error ?? "pi refused the command"
  return [eventFrame(jobId, "error", { text: `pi ${response.command}: ${error}` })]
}

function updateFrames(record: JsonRecord, jobId: string): Frame[] {
  const update = asRecord(record.assistantMessageEvent)
  if (update === undefined) return []
  if (typeof update.delta !== "string") return []
  if (update.type === "text_delta") return [eventFrame(jobId, "text", { text: update.delta })]
  if (update.type === "thinking_delta") return [eventFrame(jobId, "thinking", { text: update.delta })]
  return []
}

function messageEndFrames(record: JsonRecord, jobId: string): Frame[] {
  const message = asRecord(record.message)
  if (message === undefined) return []
  const usage = usageOf(message)
  if (usage === undefined) return []
  return [eventFrame(jobId, "usage", { usage })]
}

function messageData(record: JsonRecord): WorkerEventData {
  const message = record.message
  return message === undefined ? {} : { message }
}

function toolCallData(record: JsonRecord): WorkerEventData {
  const data: WorkerEventData = {}
  const toolCallId = asString(record.toolCallId)
  if (toolCallId !== undefined) data.toolCallId = toolCallId
  const toolName = asString(record.toolName)
  if (toolName !== undefined) data.toolName = toolName
  if (record.args !== undefined) data.args = record.args
  return data
}

function toolResultData(record: JsonRecord): WorkerEventData {
  const data = toolCallData(record)
  if (record.result !== undefined) data.result = record.result
  if (typeof record.isError === "boolean") data.isError = record.isError
  if (typeof record.durationMs === "number" && Number.isFinite(record.durationMs)) data.durationMs = record.durationMs
  return data
}

function usageOf(message: JsonRecord): WorkerUsage | undefined {
  const raw = asRecord(message.usage)
  if (raw === undefined) return undefined
  const usage: WorkerUsage = {}
  assignNumber(usage, "promptTokens", raw.input)
  assignNumber(usage, "completionTokens", raw.output)
  assignNumber(usage, "cachedTokens", raw.cacheRead)
  assignNumber(usage, "totalTokens", raw.totalTokens)
  const cost = asRecord(raw.cost)
  if (cost !== undefined) assignNumber(usage, "costUsd", cost.total)
  const model = asString(message.model)
  if (model !== undefined) usage.model = model
  return usage
}

function assignNumber(usage: WorkerUsage, key: NumericUsageKey, value: unknown): void {
  if (typeof value !== "number" || !Number.isFinite(value)) return
  usage[key] = value
}

type NumericUsageKey = "calls" | "promptTokens" | "completionTokens" | "cachedTokens" | "totalTokens" | "costUsd"

function eventFrame(jobId: string, kind: EventKind, data: WorkerEventData): EventFrame {
  return {
    v: WORKER_PROTOCOL_VERSION,
    type: "event",
    jobId,
    seq: 0,
    kind,
    at: new Date().toISOString(),
    data,
  }
}

function pushOption(args: string[], flag: string, value: string | undefined): void {
  if (value === undefined) return
  args.push(flag, value)
}

function nonEmpty(value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  const trimmed = value.trim()
  return trimmed === "" ? undefined : trimmed
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined
}

function asRecord(value: unknown): JsonRecord | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as JsonRecord) : undefined
}

function jsonRecord(line: string): JsonRecord | undefined {
  const text = line.trim()
  if (text === "") return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return undefined
  }
  return asRecord(parsed)
}
