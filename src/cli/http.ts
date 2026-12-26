import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { resolveDataDir } from "../shared/data-dirs.ts"
import { oneLine } from "../shared/strings.ts"

export const DEFAULT_API_HOST = "127.0.0.1"

export const DEFAULT_API_PORT = 7333

export const API_TIMEOUT_MS = 30_000

const TOKEN_ENV = "CTRL_TOKEN"

const TOKEN_FILENAMES = ["auth-token", "token"] as const

interface ConnectionFlags {
  host?: string
  port?: number
}

interface ApiRequestOptions extends ConnectionFlags {
  method?: string
  body?: unknown
  headers?: Record<string, string>
  token?: string | null
  env?: NodeJS.ProcessEnv
  home?: string
  timeoutMs?: number
  fetch?: typeof globalThis.fetch
}

export interface ClientOptions extends ConnectionFlags {
  json: boolean
  out?: (line: string) => void
  err?: (line: string) => void
  env?: NodeJS.ProcessEnv
  token?: string | null
  home?: string
  timeoutMs?: number
  fetch?: typeof globalThis.fetch
}

export class ApiError extends Error {
  readonly status: number

  readonly body: unknown

  constructor(status: number, body: unknown, message: string) {
    super(message)
    this.name = "ApiError"
    this.status = status
    this.body = body
  }
}

export function baseUrl(flags: ConnectionFlags = {}, env: NodeJS.ProcessEnv = process.env): string {
  const host = flags.host?.trim() || (env.CTRL_HOST ?? "").trim() || DEFAULT_API_HOST
  const port = flags.port ?? portFromEnv(env)
  return `http://${hostPart(host)}:${port}`
}

function tokenRoot(env: NodeJS.ProcessEnv, home: string): string {
  return resolveDataDir({ env, home }).root
}

export function readToken(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string | undefined {
  const fromEnv = (env[TOKEN_ENV] ?? "").trim()
  if (fromEnv !== "") return fromEnv
  const root = tokenRoot(env, home)
  for (const name of TOKEN_FILENAMES) {
    const token = readTokenFile(join(root, name))
    if (token !== undefined) return token
  }
  return undefined
}

export function writeAuthToken(token: string, home: string = homedir(), env: NodeJS.ProcessEnv = process.env): string {
  const file = join(tokenRoot(env, home), TOKEN_FILENAMES[0])
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  writeFileSync(file, `${token}\n`, { mode: 0o600 })
  chmodSync(file, 0o600)
  return file
}

export function tokenOf(options: { token?: string | null; env?: NodeJS.ProcessEnv; home?: string }): string | undefined {
  if (options.token !== undefined) return options.token ?? undefined
  return readToken(options.env ?? process.env, options.home ?? homedir())
}

export function bearerHeaders(token: string | undefined): Record<string, string> {
  return token === undefined || token === "" ? {} : { authorization: `Bearer ${token}` }
}

export function requestOf(options: ClientOptions): ApiRequestOptions {
  return {
    host: options.host,
    port: options.port,
    token: options.token,
    env: options.env,
    home: options.home,
    timeoutMs: options.timeoutMs,
    fetch: options.fetch,
  }
}

export function flatLine(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim()
  return flat.length > max ? `${flat.slice(0, max)}…` : flat
}

export function writers(options: ClientOptions): { out: (line: string) => void; err: (line: string) => void } {
  return {
    out: options.out ?? ((line: string) => process.stdout.write(`${line}\n`)),
    err: options.err ?? ((line: string) => process.stderr.write(`${line}\n`)),
  }
}

export async function apiRequest<T>(path: string, options: ApiRequestOptions = {}): Promise<T> {
  const env = options.env ?? process.env
  const url = `${baseUrl(options, env)}${path}`
  const method = (options.method ?? "GET").toUpperCase()
  const token = tokenOf({ token: options.token, env, ...(options.home === undefined ? {} : { home: options.home }) })
  const headers: Record<string, string> = { accept: "application/json", ...bearerHeaders(token), ...options.headers }
  const init: RequestInit = { method, headers }
  if (options.body !== undefined) {
    headers["content-type"] = "application/json"
    init.body = JSON.stringify(options.body)
  }
  const timeoutMs = options.timeoutMs ?? API_TIMEOUT_MS
  const signal = AbortSignal.timeout(timeoutMs)
  const send = options.fetch ?? globalThis.fetch
  let status: number
  let text: string
  try {
    const response = await send(url, { ...init, signal })
    status = response.status
    text = await response.text()
  } catch (error) {
    if (signal.aborted) throw new Error(`${method} ${path} timed out after ${timeoutMs}ms`)
    throw new Error(`${method} ${url} failed: ${reasonOf(error)}`)
  }
  const body = decode(text)
  if (status < 200 || status > 299) {
    throw new ApiError(status, body, `${method} ${path} failed with ${status}: ${detailOf(body)}`)
  }
  return body as T
}

function portFromEnv(env: NodeJS.ProcessEnv): number {
  const raw = (env.CTRL_PORT ?? "").trim()
  if (raw === "") return DEFAULT_API_PORT
  if (!/^\d+$/.test(raw)) throw new Error(`CTRL_PORT must be a port number, got "${raw}"`)
  const port = Number.parseInt(raw, 10)
  if (port > 65_535) throw new Error(`CTRL_PORT must be between 0 and 65535, got ${port}`)
  return port
}

function hostPart(host: string): string {
  if (host.startsWith("[")) return host
  return host.includes(":") ? `[${host}]` : host
}

function readTokenFile(file: string): string | undefined {
  try {
    const text = readFileSync(file, "utf8").trim()
    return text === "" ? undefined : text
  } catch {
    return undefined
  }
}

function decode(text: string): unknown {
  const trimmed = text.trim()
  if (trimmed === "") return undefined
  try {
    return JSON.parse(trimmed)
  } catch {
    return trimmed
  }
}

function reasonOf(error: unknown): string {
  const message = typeof error === "object" && error !== null ? (error as { message?: unknown }).message : undefined
  const head = typeof message === "string" && message !== "" ? message : String(error)
  const cause = (error as { cause?: unknown } | null)?.cause
  if (typeof cause !== "object" || cause === null) return head
  const inner = (cause as { message?: unknown }).message
  const code = (cause as { code?: unknown }).code
  const detail = typeof inner === "string" && inner !== "" ? inner : typeof code === "string" ? code : ""
  return detail === "" ? head : `${head} (${detail})`
}

function detailOf(body: unknown): string {
  if (typeof body === "object" && body !== null && !Array.isArray(body)) {
    const message = (body as { error?: unknown }).error
    if (typeof message === "string" && message.trim() !== "") return message
  }
  if (typeof body === "string" && body.trim() !== "") return oneLine(body, 300)
  return "no detail"
}
