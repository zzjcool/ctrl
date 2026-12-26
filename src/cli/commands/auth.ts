import { homedir } from "node:os"
import { renderQr } from "../../server/qr.ts"
import { PAIR_CODE_TTL_MS, PAIR_PAGE_PATH, newPairCode } from "../../shared/pair.ts"
import { API_ROOT } from "../../shared/protocol.ts"
import { errorMessage } from "../../shared/strings.ts"
import { ApiError, apiRequest, baseUrl, requestOf, writeAuthToken, writers } from "../http.ts"
import type { ClientOptions } from "../http.ts"

export const AUTH_STATUS_PATH = `${API_ROOT}/auth/status`

export const AUTH_PAIR_PATH = `${API_ROOT}/auth/pair`

const PAIR_POLL_INTERVAL_MS = 2_000

interface CliAuthStatus {
  required?: boolean
  authenticated?: boolean
}

interface PairPollReply {
  status?: string
  token?: string
}

interface AuthLoginOptions extends ClientOptions {
  code?: string
  intervalMs?: number
  deadlineMs?: number
  now?: () => number
  sleep?: (ms: number) => Promise<void>
}

export function pairCodePath(code: string): string {
  return `${AUTH_PAIR_PATH}/${code}`
}

function pairPageUrl(options: ClientOptions, code: string): string {
  return `${baseUrl(options, options.env ?? process.env)}${PAIR_PAGE_PATH}?code=${code}`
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
  return "auth: required, no valid token — set CTRL_TOKEN or write auth-token in the data root (~/.ctrl by default)"
}

export async function runAuthLoginCommand(options: AuthLoginOptions): Promise<number> {
  const { out, err } = writers(options)
  const code = (options.code ?? newPairCode()).trim().toUpperCase()
  const url = pairPageUrl(options, code)
  try {
    await apiRequest(AUTH_PAIR_PATH, { ...requestOf(options), method: "POST", body: { code } })
  } catch (error) {
    err(`ctrl: ${errorMessage(error)}`)
    return 1
  }
  if (options.json !== true) {
    out(`open this link in a browser signed in to ctrl:\n  ${url}`)
    for (const line of renderQr(url)) out(`  ${line}`)
    out(`waiting for approval — the code is good for ${Math.round(PAIR_CODE_TTL_MS / 60_000)} minutes…`)
  }
  const polled = await waitForApproval(code, options)
  if (polled.token === undefined) {
    err(`ctrl: ${polled.failure}`)
    return 1
  }
  const file = writeAuthToken(polled.token, options.home ?? homedir(), options.env ?? process.env)
  out(options.json ? JSON.stringify({ status: "approved", code, url, tokenFile: file }, null, 2) : `approved — wrote ${file}`)
  return 0
}

async function waitForApproval(
  code: string,
  options: AuthLoginOptions,
): Promise<{ token?: string; failure?: string }> {
  const now = options.now ?? Date.now
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  const intervalMs = options.intervalMs ?? PAIR_POLL_INTERVAL_MS
  const deadline = now() + (options.deadlineMs ?? PAIR_CODE_TTL_MS)
  while (now() < deadline) {
    let reply: PairPollReply
    try {
      reply = await apiRequest<PairPollReply>(pairCodePath(code), requestOf(options))
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) {
        return { failure: "this pairing code is gone (expired or already claimed) — run ctrl auth login again" }
      }
      return { failure: errorMessage(error) }
    }
    if (reply.status === "approved" && typeof reply.token === "string" && reply.token !== "") {
      return { token: reply.token }
    }
    await sleep(intervalMs)
  }
  return { failure: "the pairing code expired before a browser approved it — run ctrl auth login again" }
}
