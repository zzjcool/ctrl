import { API_ROOT } from "../../shared/protocol.ts"
import { errorMessage } from "../../shared/strings.ts"
import { apiRequest, requestOf, writers } from "../http.ts"
import type { ClientOptions } from "../http.ts"

export const AUTH_STATUS_PATH = `${API_ROOT}/auth/status`

export interface CliAuthStatus {
  required?: boolean
  authenticated?: boolean
}

export async function runAuthStatusCommand(options: ClientOptions): Promise<number> {
  const { out, err } = writers(options)
  try {
    const status = await apiRequest<CliAuthStatus>(AUTH_STATUS_PATH, requestOf(options))
    out(options.json ? JSON.stringify(status, null, 2) : formatAuthStatus(status))
    return status.required === true && status.authenticated !== true ? 1 : 0
  } catch (error) {
    err(`ctrl: ${errorMessage(error)}`)
    return 1
  }
}

export function formatAuthStatus(status: CliAuthStatus): string {
  if (status.required !== true) return "auth: not required (this server only listens on loopback)"
  if (status.authenticated === true) return "auth: required, this token is accepted"
  return "auth: required, no valid token — set CTRL_TOKEN or write ~/.ctrl/auth-token"
}
