import { API_ROOT } from "../../shared/protocol.ts"
import { errorMessage } from "../../shared/strings.ts"
import { apiRequest, requestOf, writers } from "../http.ts"
import type { ClientOptions } from "../http.ts"

export const AGENT_MESSAGES_PATH = `${API_ROOT}/agent/messages`

export interface CliSayReply {
  accepted?: boolean
  seq?: number
  pending?: number
  running?: boolean
  deduped?: boolean
}

export interface SayOptions extends ClientOptions {
  text: string
  idempotencyKey?: string
}

export async function runSayCommand(options: SayOptions): Promise<number> {
  const { out, err } = writers(options)
  try {
    const body = options.idempotencyKey === undefined ? { text: options.text } : { text: options.text, idempotencyKey: options.idempotencyKey }
    const reply = await apiRequest<CliSayReply>(AGENT_MESSAGES_PATH, {
      ...requestOf(options),
      method: "POST",
      body,
    })
    out(options.json ? JSON.stringify(reply, null, 2) : formatSay(reply, options.text))
    return 0
  } catch (error) {
    err(`ctrl: ${errorMessage(error)}`)
    return 1
  }
}

export function formatSay(reply: CliSayReply, text: string): string {
  const seq = typeof reply.seq === "number" ? reply.seq : -1
  if (reply.deduped === true) return `said ${text.length} chars — seq ${seq} was already queued, nothing sent twice`
  const pending = typeof reply.pending === "number" ? reply.pending : 0
  if (reply.running === true) return `said ${text.length} chars — seq ${seq} queued behind the running turn, ${pending} pending`
  return `said ${text.length} chars — seq ${seq} is the next turn, ${pending} pending`
}
