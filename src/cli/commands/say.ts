import { API_ROOT } from "../../shared/protocol.ts"
import { errorMessage } from "../../shared/strings.ts"
import { apiRequest, requestOf, writers } from "../http.ts"
import type { ClientOptions } from "../http.ts"
import type { CliTurn } from "./status.ts"

export const AGENT_MESSAGES_PATH = `${API_ROOT}/agent/messages`

export interface CliSayReply {
  accepted?: boolean
  turn?: CliTurn
}

export interface SayOptions extends ClientOptions {
  text: string
}

export async function runSayCommand(options: SayOptions): Promise<number> {
  const { out, err } = writers(options)
  try {
    const reply = await apiRequest<CliSayReply>(AGENT_MESSAGES_PATH, {
      ...requestOf(options),
      method: "POST",
      body: { text: options.text },
    })
    out(options.json ? JSON.stringify(reply, null, 2) : formatSay(reply, options.text))
    return 0
  } catch (error) {
    err(`ctrl: ${errorMessage(error)}`)
    return 1
  }
}

export function formatSay(reply: CliSayReply, text: string): string {
  const state = reply.turn?.running === true ? "turn started" : "queued"
  return `said ${text.length} chars — ${reply.accepted === false ? "not accepted" : state}`
}
