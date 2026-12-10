import { API_ROOT } from "../../shared/protocol.ts"
import { errorMessage } from "../../shared/strings.ts"
import { apiRequest, requestOf, writers } from "../http.ts"
import type { ClientOptions } from "../http.ts"

export const AGENT_ABORT_PATH = `${API_ROOT}/agent/abort`

export interface CliAbortReply {
  aborted?: boolean
}

export async function runAbortCommand(options: ClientOptions): Promise<number> {
  const { out, err } = writers(options)
  try {
    const reply = await apiRequest<CliAbortReply>(AGENT_ABORT_PATH, { ...requestOf(options), method: "POST" })
    out(options.json ? JSON.stringify(reply, null, 2) : formatAbort(reply))
    return 0
  } catch (error) {
    err(`ctrl: ${errorMessage(error)}`)
    return 1
  }
}

export function formatAbort(reply: CliAbortReply): string {
  return reply.aborted === true ? "turn aborted" : "nothing to abort"
}
