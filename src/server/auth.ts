import { createHmac, randomBytes, timingSafeEqual } from "node:crypto"
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import type { IncomingMessage, ServerResponse } from "node:http"
import { join } from "node:path"
import { headerValue, readJson, sendJson, sendText } from "./http.ts"
import { unversion } from "../shared/protocol.ts"

export const SESSION_COOKIE = "ctrl_session"

export const SESSION_COOKIE_MAX_AGE_S = 2_592_000

export const AUTH_TOKEN_FILENAME = "auth-token"

export const PAIR_CODE_TTL_MS = 15 * 60_000

export const SESSION_CONTEXT = "ctrl-session-v1"

export const PAIR_PATH_PREFIX = "/pair/"

export type AuthTokenSource = "config" | "env" | "file"

export interface AuthTokenResolution {
  token: string
  source: AuthTokenSource
  path: string
}

export interface AuthStatus {
  required: boolean
  authenticated: boolean
}

export interface AuthManager {
  readonly required: boolean
  readonly token: string
  readonly tokenPath: string
  isAuthenticated(request: IncomingMessage): boolean
  renewalCookie(request: IncomingMessage): string | undefined
  status(request: IncomingMessage): AuthStatus
  sessionCookie(): string
  clearedCookie(): string
  createPairCode(now?: number): string
  consumePairCode(code: string, now?: number): boolean
  pairUrl(base: string): string
}

const LOOPBACK_NAMES = new Set(["127.0.0.1", "::1", "0:0:0:0:0:0:0:1", "localhost"])

export function isLoopbackHost(host: string | undefined): boolean {
  const raw = (host ?? "").trim().toLowerCase()
  if (raw === "") return false
  const bare = raw.startsWith("[") && raw.endsWith("]") ? raw.slice(1, -1) : raw
  if (LOOPBACK_NAMES.has(bare)) return true
  if (bare.startsWith("::ffff:")) return bare.slice(7) === "127.0.0.1"
  return false
}

export function authTokenPath(root: string): string {
  return join(root, AUTH_TOKEN_FILENAME)
}

function readTokenFile(file: string): string | undefined {
  try {
    const text = readFileSync(file, "utf8").trim()
    return text === "" ? undefined : text
  } catch {
    return undefined
  }
}

export function resolveAuthToken(opts: {
  root: string
  env?: NodeJS.ProcessEnv
  configToken?: string
}): AuthTokenResolution {
  const env = opts.env ?? process.env
  const path = authTokenPath(opts.root)
  const fromConfig = opts.configToken?.trim() ?? ""
  if (fromConfig !== "") return { token: fromConfig, source: "config", path }
  const fromEnv = (env.CTRL_AUTH_TOKEN ?? "").trim()
  if (fromEnv !== "") return { token: fromEnv, source: "env", path }
  const stored = readTokenFile(path)
  if (stored !== undefined) {
    try {
      chmodSync(path, 0o600)
    } catch {}
    return { token: stored, source: "file", path }
  }
  const generated = randomBytes(32).toString("hex")
  mkdirSync(opts.root, { recursive: true })
  writeFileSync(path, `${generated}\n`, { mode: 0o600 })
  try {
    chmodSync(path, 0o600)
  } catch {}
  return { token: generated, source: "file", path }
}

function digest(token: string): Buffer {
  return createHmac("sha256", token).update(SESSION_CONTEXT).digest()
}

function safeEqual(left: string, right: string): boolean {
  const a = Buffer.from(left)
  const b = Buffer.from(right)
  if (a.length !== b.length) {
    timingSafeEqual(a, a)
    return false
  }
  return timingSafeEqual(a, b)
}

function cookiesOf(request: IncomingMessage): Map<string, string> {
  const found = new Map<string, string>()
  const raw = headerValue(request, "cookie")
  if (raw === undefined) return found
  for (const part of raw.split(";")) {
    const equals = part.indexOf("=")
    if (equals <= 0) continue
    const name = part.slice(0, equals).trim()
    const value = part.slice(equals + 1).trim()
    if (name !== "") found.set(name, value)
  }
  return found
}

export function bearerToken(request: IncomingMessage): string | undefined {
  const header = headerValue(request, "authorization")
  if (header === undefined) return undefined
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header.trim())
  return match?.[1]
}

export function sessionCookieHeader(token: string, value: string): string {
  return `${SESSION_COOKIE}=${value}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_COOKIE_MAX_AGE_S}`
}

export function createAuth(opts: {
  required: boolean
  token: string
  tokenPath: string
  now?: () => number
}): AuthManager {
  const now = opts.now ?? Date.now
  const signature = digest(opts.token).toString("hex")
  const pairCodes = new Map<string, number>()
  const cookieAuthenticated = (request: IncomingMessage): boolean => {
    const cookie = cookiesOf(request).get(SESSION_COOKIE)
    return cookie !== undefined && safeEqual(cookie, signature)
  }
  const isAuthenticated = (request: IncomingMessage): boolean => {
    if (!opts.required) return true
    const bearer = bearerToken(request)
    if (bearer !== undefined && safeEqual(bearer, opts.token)) return true
    return cookieAuthenticated(request)
  }
  const createPairCode = (): string => {
    const code = randomBytes(12).toString("hex")
    pairCodes.set(code, now() + PAIR_CODE_TTL_MS)
    return code
  }
  const consumePairCode = (code: string, at?: number): boolean => {
    const key = code.trim()
    if (key === "") return false
    if (key === opts.token) return true
    const expiresAt = pairCodes.get(key)
    if (expiresAt === undefined) return false
    pairCodes.delete(key)
    return (at ?? now()) <= expiresAt
  }
  return {
    required: opts.required,
    token: opts.token,
    tokenPath: opts.tokenPath,
    isAuthenticated,
    renewalCookie: (request) =>
      cookieAuthenticated(request) ? sessionCookieHeader(opts.token, signature) : undefined,
    status: (request) => ({ required: opts.required, authenticated: isAuthenticated(request) }),
    sessionCookie: () => sessionCookieHeader(opts.token, signature),
    clearedCookie: () => `${SESSION_COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`,
    createPairCode,
    consumePairCode,
    pairUrl: (base) => `${base.replace(/\/+$/, "")}${PAIR_PATH_PREFIX}${createPairCode()}`,
  }
}

const PUBLIC_PATHS = new Set([
  "/api/health",
  "/api/auth/status",
  "/api/auth/login",
  "/api/auth/pair",
  "/",
  "/index.html",
  "/icon.svg",
  "/favicon-32.png",
  "/apple-touch-icon.png",
  "/logo.svg",
  "/logo-dark.svg",
  "/styles.css",
  "/panel.css",
  "/palettes.css",
  "/ui.css",
  "/composer.css",
  "/attach.css",
  "/preview.css",
  "/work.css",
  "/sheet.css",
  "/memory.css",
])

export function isPublicPath(pathname: string): boolean {
  const asked = unversion(pathname).pathname
  if (PUBLIC_PATHS.has(asked)) return true
  if (asked.startsWith(PAIR_PATH_PREFIX)) return true
  if (asked.includes("..")) return false
  if (asked.endsWith(".js") || asked.endsWith(".mjs")) return true
  if (asked.startsWith("/vendor/fonts/")) return true
  if (asked.startsWith("/vendor/mermaid/")) return true
  return false
}

export function requiresAuthentication(pathname: string): boolean {
  return !isPublicPath(pathname)
}

function pairPage(): string {
  return (
    "<!doctype html><html lang=\"zh-CN\"><head><meta charset=\"utf-8\">" +
    "<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">" +
    "<meta name=\"referrer\" content=\"no-referrer\">" +
    "<link rel=\"icon\" href=\"/icon.svg\" type=\"image/svg+xml\">" +
    "<link rel=\"apple-touch-icon\" href=\"/apple-touch-icon.png\">" +
    "<title>ctrl 配对</title></head>" +
    "<body style=\"font:16px/1.6 system-ui;padding:24px;max-width:32rem;margin:0 auto\">" +
    "<h1 style=\"font-size:20px\">已配对</h1>" +
    "<p>这台设备已经拿到会话，可以继续使用 ctrl。</p>" +
    "<p><a href=\"/\">打开 ctrl</a></p></body></html>"
  )
}

function sendPairPage(response: ServerResponse): void {
  response.writeHead(200, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
  })
  response.end(pairPage())
}

export async function handleAuthRoutes(
  request: IncomingMessage,
  response: ServerResponse,
  auth: AuthManager,
  url: URL,
  method: string,
): Promise<boolean> {
  const pathname = unversion(url.pathname).pathname
  const renewal = auth.renewalCookie(request)
  if (renewal !== undefined && pathname !== "/api/auth/logout") response.setHeader("set-cookie", renewal)
  if (pathname === "/api/auth/status") {
    if (method !== "GET") {
      sendJson(response, 405, { error: "method not allowed" })
      return true
    }
    sendJson(response, 200, auth.status(request))
    return true
  }
  if (pathname === "/api/auth/login") {
    if (method !== "POST") {
      sendJson(response, 405, { error: "method not allowed" })
      return true
    }
    const body = await readJson(request)
    const token = typeof body.token === "string" ? body.token.trim() : ""
    if (token === "" || !safeEqual(token, auth.token)) {
      sendJson(response, 401, { error: "invalid token" })
      return true
    }
    response.setHeader("set-cookie", auth.sessionCookie())
    sendJson(response, 200, { ok: true, required: auth.required })
    return true
  }
  if (pathname === "/api/auth/logout") {
    if (method !== "POST") {
      sendJson(response, 405, { error: "method not allowed" })
      return true
    }
    if (!auth.isAuthenticated(request)) {
      sendJson(response, 401, { error: "unauthorized" })
      return true
    }
    response.setHeader("set-cookie", auth.clearedCookie())
    sendJson(response, 200, { ok: true })
    return true
  }
  if (pathname === "/api/auth/pair") {
    if (method !== "POST") {
      sendJson(response, 405, { error: "method not allowed" })
      return true
    }
    const body = await readJson(request)
    const code = typeof body.code === "string" ? body.code.trim() : ""
    if (!auth.consumePairCode(code)) {
      sendJson(response, 401, { error: "invalid or expired pairing code" })
      return true
    }
    response.setHeader("set-cookie", auth.sessionCookie())
    sendJson(response, 200, { paired: true })
    return true
  }
  if (pathname.startsWith(PAIR_PATH_PREFIX)) {
    if (method !== "GET") {
      sendJson(response, 405, { error: "method not allowed" })
      return true
    }
    const code = decodeURIComponent(pathname.slice(PAIR_PATH_PREFIX.length))
    if (!auth.consumePairCode(code)) {
      sendText(response, 401, "配对码无效或已经用过")
      return true
    }
    response.setHeader("set-cookie", auth.sessionCookie())
    sendPairPage(response)
    return true
  }
  return false
}
