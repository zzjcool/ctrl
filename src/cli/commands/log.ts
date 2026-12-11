import { API_ROOT } from "../../shared/protocol.ts"
import { errorMessage } from "../../shared/strings.ts"
import { apiRequest, flatLine, requestOf, writers } from "../http.ts"
import type { ClientOptions } from "../http.ts"
import type { Card } from "../../server/cards.ts"
import type { CliTurn } from "./status.ts"

export const AGENT_EVENTS_PATH = `${API_ROOT}/agent/events`

export const DEFAULT_LOG_TAIL = 20

export const LOG_LINE_CHARS = 200

export const LOG_VIEW = "conversation"

export const CARDS_VIEW = "cards"

export interface CliEvent {
  seq?: number
  ts?: string
  type?: string
  data?: Record<string, unknown>
}

export interface CliEventsPayload {
  events?: CliEvent[]
  cards?: Card[]
  total?: number
  since?: number
  turn?: CliTurn
  read?: string
}

export interface LogOptions extends ClientOptions {
  tail?: number
}

export function logView(json: boolean): string {
  return json ? CARDS_VIEW : LOG_VIEW
}

export function eventsPath(tail: number, view: string = LOG_VIEW): string {
  return `${AGENT_EVENTS_PATH}?view=${view}&tail=${tail}`
}

export async function runLogCommand(options: LogOptions): Promise<number> {
  const { out, err } = writers(options)
  const tail = options.tail ?? DEFAULT_LOG_TAIL
  try {
    const payload = await apiRequest<CliEventsPayload>(eventsPath(tail, logView(options.json)), requestOf(options))
    out(options.json ? JSON.stringify(payload, null, 2) : formatEvents(payload))
    return 0
  } catch (error) {
    err(`ctrl: ${errorMessage(error)}`)
    return 1
  }
}

export function formatEvents(payload: CliEventsPayload): string {
  const events = payload.events ?? []
  if (events.length === 0) return "no events yet"
  const width = String(Math.max(...events.map((event) => event.seq ?? 0))).length
  return events.map((event) => `${String(event.seq ?? 0).padStart(width)} ${eventLine(event)}`).join("\n")
}

export function eventLine(event: CliEvent): string {
  const data = event.data ?? {}
  const type = event.type ?? "unknown"
  switch (type) {
    case "session_created":
      return `session opened in ${text(data.cwd)} with ${text(data.model)}`
    case "user_message":
      return `user: ${flatLine(text(data.text), LOG_LINE_CHARS)}`
    case "assistant_message": {
      const calls = Array.isArray(data.toolCalls) ? data.toolCalls.length : 0
      const body = flatLine(text(data.text), LOG_LINE_CHARS)
      const suffix = calls === 0 ? "" : ` (+${calls} tool call${calls === 1 ? "" : "s"})`
      return `${body === "" ? "assistant:" : `assistant: ${body}`}${suffix}`
    }
    case "assistant_pending":
      return `pending ${text(data.model)} step ${text(data.step)}`
    case "tool_call":
      return `tool ${text(data.name)} ${flatLine(JSON.stringify(data.args ?? {}), LOG_LINE_CHARS)}`
    case "tool_result":
      return `tool ${text(data.name)} ${data.ok === true ? "ok" : "failed"}: ${flatLine(text(data.output), LOG_LINE_CHARS)}`
    case "memory_write":
      return `memory ${text(data.kind)}: ${flatLine(text(data.text), LOG_LINE_CHARS)}`
    case "memory_recall":
      return `recall ${flatLine(text(data.query), LOG_LINE_CHARS)}`
    case "compaction":
      return `compaction: ${flatLine(text(data.summary), LOG_LINE_CHARS)}`
    case "error":
      return `error${data.fatal === true ? " (fatal)" : ""}: ${flatLine(text(data.message), LOG_LINE_CHARS)}`
    default:
      return `${type}: ${flatLine(JSON.stringify(data), LOG_LINE_CHARS)}`
  }
}

function text(value: unknown): string {
  return typeof value === "string" ? value : value === undefined || value === null ? "" : String(value)
}
