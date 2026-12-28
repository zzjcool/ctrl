import { isLazyEvent } from "./lazy.ts"
import { isFocusNoticeData } from "./notice.ts"
import { eventVersionOf } from "./version.ts"

export const EVENT_TYPE_NAMES = [
  "session_created",
  "user_message",
  "queued_message",
  "assistant_message",
  "assistant_pending",
  "tool_call",
  "tool_result",
  "memory_write",
  "memory_recall",
  "compaction",
  "focus_notice",
  "error",
] as const

export const EVENT_TYPES: ReadonlySet<string> = new Set<string>(EVENT_TYPE_NAMES)

export function isSessionEventShape(value: unknown): boolean {
  if (value === null || typeof value !== "object") return false
  const candidate = value as Record<string, unknown>
  if (
    typeof candidate.id !== "string" ||
    typeof candidate.seq !== "number" ||
    !Number.isFinite(candidate.seq) ||
    typeof candidate.ts !== "string" ||
    !EVENT_TYPES.has(String(candidate.type))
  ) return false
  eventVersionOf(candidate)
  if (isLazyEvent(value)) return true
  if (candidate.data === null || typeof candidate.data !== "object") return false

  const data = candidate.data as Record<string, unknown>
  switch (candidate.type) {
    case "session_created":
      return typeof data.cwd === "string" && typeof data.model === "string"
    case "user_message":
      return typeof data.text === "string" && (data.clientMessageId === undefined || (typeof data.clientMessageId === "string" && data.clientMessageId.trim() !== ""))
    case "queued_message":
      return typeof data.text === "string" && (data.clientMessageId === undefined || (typeof data.clientMessageId === "string" && data.clientMessageId.trim() !== ""))
    case "assistant_message":
      return typeof data.text === "string" && (data.toolCalls === undefined || Array.isArray(data.toolCalls))
    case "assistant_pending":
      return typeof data.model === "string" && typeof data.step === "number" && Number.isFinite(data.step)
    case "tool_call":
      return typeof data.callId === "string" && typeof data.name === "string" && "args" in data
    case "tool_result":
      return typeof data.callId === "string" && typeof data.name === "string" &&
        typeof data.ok === "boolean" && typeof data.output === "string" &&
        (data.durationMs === undefined || (typeof data.durationMs === "number" && Number.isFinite(data.durationMs) && data.durationMs >= 0)) &&
        (data.startedAt === undefined || typeof data.startedAt === "string") &&
        (data.endedAt === undefined || typeof data.endedAt === "string")
    case "memory_write":
      return typeof data.memoryId === "string" && typeof data.kind === "string" && typeof data.text === "string"
    case "memory_recall":
      return Array.isArray(data.memoryIds) && data.memoryIds.every((id) => typeof id === "string") &&
        typeof data.query === "string" && (data.text === undefined || typeof data.text === "string")
    case "compaction":
      return typeof data.summary === "string" && typeof data.firstKeptSeq === "number" &&
        Number.isFinite(data.firstKeptSeq)
    case "focus_notice":
      return isFocusNoticeData(data)
    case "error":
      return typeof data.message === "string" && typeof data.fatal === "boolean"
    default:
      return false
  }
}
