import { focusNoticeBody } from "../kernel/events/notice.ts"
import { VIEW_IMAGE_KIND } from "../shared/media-markers.ts"
import { clipChars, isRecord } from "../shared/strings.ts"

export interface LogEvent {
  seq: number
  ts?: string
  type: string
  data: unknown
}

const EVENT_TEXT_LIMIT = 2_000

function eventRecord(event: LogEvent): Record<string, unknown> {
  return isRecord(event.data) ? event.data : {}
}

export function eventText(event: LogEvent, limit: number = EVENT_TEXT_LIMIT): string | undefined {
  const data = eventRecord(event)
  const text = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined)

  let body: string | undefined
  switch (event.type) {
    case "user_message":
    case "assistant_message":
      body = text(data.text)
      break
    case "tool_call": {
      const name = text(data.name) ?? "tool"
      const args = data.args === undefined ? "" : safeJson(data.args)
      body = args === "" ? name : `${name} ${args}`
      break
    }
    case "tool_result":
      body = text(data.output)
      break
    case "error":
      body = text(data.message)
      break
    case "memory_write":
      body = text(data.text)
      break
    case "compaction":
      body = text(data.summary)
      break
    case "focus_notice":
      body = focusNoticeBody(data)
      break
    default:
      body = undefined
  }
  if (body === undefined) return undefined
  const clipped = clipChars(body, limit).trim()
  return clipped === "" ? undefined : clipped
}

export function eventKindOf(type: string): string {
  if (type === "user_message") return "user"
  if (type === "assistant_message") return "assistant"
  return type
}

export function normaliseEventTypes(types: readonly string[] | undefined): readonly string[] | undefined {
  if (types === undefined || !Array.isArray(types)) return undefined
  const found: string[] = []
  for (const entry of types) {
    if (typeof entry !== "string") continue
    const value = entry.trim().toLowerCase()
    if (value === "" || found.includes(value)) continue
    found.push(value)
  }
  return found.length === 0 ? undefined : found
}

export function eventMatchesTypes(type: string, data: unknown, types: readonly string[] | undefined): boolean {
  if (types === undefined || types.length === 0) return true
  const aliases = [type, eventKindOf(type), eventRole({ seq: 0, type, data })]
  return aliases.some((alias) => types.includes(alias.toLowerCase()))
}

export function eventTimeInRange(ts: string, since: number | undefined, until: number | undefined): boolean {
  if (since === undefined && until === undefined) return true
  const at = Date.parse(ts)
  if (!Number.isFinite(at)) return false
  if (since !== undefined && at < since) return false
  if (until !== undefined && at > until) return false
  return true
}

export function eventRole(event: LogEvent): string {
  switch (event.type) {
    case "user_message": {
      const kind = eventRecord(event).kind
      if (kind === "job") return "worker"
      if (kind === "heartbeat" || kind === "system") return "system"
      if (kind === VIEW_IMAGE_KIND) return "tool"
      return "user"
    }
    case "assistant_message":
      return "assistant"
    case "tool_result":
      return "tool"
    case "tool_call":
      return "tool_call"
    case "memory_write":
      return "memory"
    case "focus_notice":
      return "system"
    case "error":
      return "error"
    default:
      return event.type
  }
}

export function eventChars(event: LogEvent): number {
  const data = eventRecord(event)
  const length = (value: unknown): number => (typeof value === "string" ? charLength(value) : 0)
  switch (event.type) {
    case "user_message":
    case "assistant_message":
    case "memory_write":
      return length(data.text)
    case "tool_result":
      return length(data.output)
    case "tool_call":
      return length(data.name) + (data.args === undefined ? 0 : charLength(safeJson(data.args)))
    case "memory_recall":
      return length(data.query)
    case "compaction":
      return length(data.summary)
    case "focus_notice":
      return charLength(focusNoticeBody(data) ?? "")
    case "error":
      return length(data.message)

    case "assistant_pending":
    case "session_created":
    case "queued_message":
      return 0
    default:
      return length(data.text)
  }
}

export function sessionChars(events: LogEvent[]): number {
  let total = 0
  for (const event of events) total += eventChars(event)
  return total
}

export function charLength(text: string): number {
  return Array.from(text).length
}

export { clipChars, isRecord }

export { errorMessage } from "../shared/strings.ts"

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? ""
  } catch {
    return String(value)
  }
}
