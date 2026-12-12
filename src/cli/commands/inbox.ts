import { API_ROOT } from "../../shared/protocol.ts"
import { errorMessage } from "../../shared/strings.ts"
import { apiRequest, requestOf, writers } from "../http.ts"
import type { ClientOptions } from "../http.ts"

export const AGENT_INBOX_PATH = `${API_ROOT}/agent/inbox`

export const INBOX_TEXT_MAX = 80

export interface CliInboxItem {
  seq?: number
  ts?: string
  text?: string
}

export interface CliInboxReply {
  consumedSeq?: number
  pending?: number
  limit?: number
  items?: CliInboxItem[]
}

export interface CliInboxCancelReply {
  cancelled?: boolean
  seq?: number
  pending?: number
}

export interface InboxCancelOptions extends ClientOptions {
  seq: number
}

export async function runInboxListCommand(options: ClientOptions): Promise<number> {
  const { out, err } = writers(options)
  try {
    const reply = await apiRequest<CliInboxReply>(AGENT_INBOX_PATH, { ...requestOf(options) })
    out(options.json ? JSON.stringify(reply, null, 2) : formatInbox(reply))
    return 0
  } catch (error) {
    err(`ctrl: ${errorMessage(error)}`)
    return 1
  }
}

export async function runInboxCancelCommand(options: InboxCancelOptions): Promise<number> {
  const { out, err } = writers(options)
  try {
    const reply = await apiRequest<CliInboxCancelReply>(`${AGENT_INBOX_PATH}/${options.seq}`, {
      ...requestOf(options),
      method: "DELETE",
    })
    out(options.json ? JSON.stringify(reply, null, 2) : formatInboxCancel(reply))
    return 0
  } catch (error) {
    err(`ctrl: ${errorMessage(error)}`)
    return 1
  }
}

export function formatInbox(reply: CliInboxReply): string {
  const pending = countOf(reply.pending)
  const limit = countOf(reply.limit)
  const consumedSeq = countOf(reply.consumedSeq, -1)
  const head = `inbox: ${pending} pending (limit ${limit}, consumed seq ${consumedSeq})`
  const items = reply.items ?? []
  if (items.length === 0) return `${head}\n  nothing waits for the agent`
  const lines = items.map((item) => `  seq ${countOf(item.seq)}  ${item.ts ?? ""}  ${inboxLine(item.text ?? "")}`)
  return [head, ...lines].join("\n")
}

export function formatInboxCancel(reply: CliInboxCancelReply): string {
  if (reply.cancelled !== true) return "nothing to cancel"
  return `cancelled seq ${countOf(reply.seq)} — ${countOf(reply.pending)} pending`
}

export function inboxLine(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim()
  return flat.length <= INBOX_TEXT_MAX ? flat : `${flat.slice(0, INBOX_TEXT_MAX - 1)}…`
}

function countOf(value: number | undefined, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback
}
