import { createHmac, randomBytes, timingSafeEqual } from "node:crypto"
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import type { IncomingMessage, ServerResponse } from "node:http"
import { join } from "node:path"
import { headerValue, readJson, sendJson, sendText } from "./http.ts"
import { PAIR_CODE_LENGTH, PAIR_CODE_TTL_MS, PAIR_PAGE_PATH, isPairCode } from "../shared/pair.ts"
import { API_ROOT, unversion } from "../shared/protocol.ts"
import { DEFAULT_LOCALE, localeFromAcceptLanguage, translate, type Locale } from "../shared/i18n.ts"

export const SESSION_COOKIE = "ctrl_session"

export const SESSION_COOKIE_MAX_AGE_S = 2_592_000

const AUTH_TOKEN_FILENAME = "auth-token"

export const SESSION_CONTEXT = "ctrl-session-v1"

export const PAIR_API_PATH = `${API_ROOT}/auth/pair`

const PAIR_ROUTE_PATH = unversion(PAIR_API_PATH).pathname

const PAIR_APPROVE_SUFFIX = "/approve"

type PairPoll = { status: "pending" } | { status: "approved"; token: string }

type AuthTokenSource = "config" | "env" | "file"

interface AuthTokenResolution {
  token: string
  source: AuthTokenSource
  path: string
}

interface AuthStatus {
  required: boolean
  authenticated: boolean
}

export type RequestCredential = "bearer" | "session" | "anonymous"

export interface AuthManager {
  readonly required: boolean
  readonly token: string
  readonly tokenPath: string
  isAuthenticated(request: IncomingMessage): boolean
  hasSession(request: IncomingMessage): boolean
  credentialOf(request: IncomingMessage): RequestCredential
  renewalCookie(request: IncomingMessage): string | undefined
  status(request: IncomingMessage): AuthStatus
  sessionCookie(): string
  clearedCookie(): string
  registerPairCode(code: string, now?: number): boolean
  pairPoll(code: string, now?: number): PairPoll | undefined
  approvePairCode(code: string, now?: number): boolean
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

function authTokenPath(root: string): string {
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
  mkdirSync(opts.root, { recursive: true, mode: 0o700 })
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

export function sessionCookieHeader(_token: string, value: string): string {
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
  const pending = new Map<string, { expiresAt: number; approved: boolean }>()
  const cookieAuthenticated = (request: IncomingMessage): boolean => {
    const cookie = cookiesOf(request).get(SESSION_COOKIE)
    return cookie !== undefined && safeEqual(cookie, signature)
  }
  const livePending = (code: string, at: number) => {
    const entry = pending.get(code)
    if (entry === undefined) return undefined
    if (at > entry.expiresAt) {
      pending.delete(code)
      return undefined
    }
    return entry
  }
  const credentialOf = (request: IncomingMessage): RequestCredential => {
    const bearer = request.headers === undefined ? undefined : bearerToken(request)
    if (bearer !== undefined && safeEqual(bearer, opts.token)) return "bearer"
    if (cookieAuthenticated(request)) return "session"
    if (bearer !== undefined) return "bearer"
    return "anonymous"
  }
  const isAuthenticated = (request: IncomingMessage): boolean => {
    if (!opts.required) return true
    const bearer = bearerToken(request)
    if (bearer !== undefined && safeEqual(bearer, opts.token)) return true
    return cookieAuthenticated(request)
  }
  const registerPairCode = (code: string, at?: number): boolean => {
    if (!isPairCode(code)) return false
    const stamp = at ?? now()
    if (livePending(code, stamp) !== undefined) return false
    pending.set(code, { expiresAt: stamp + PAIR_CODE_TTL_MS, approved: false })
    return true
  }
  const pairPoll = (code: string, at?: number): PairPoll | undefined => {
    const entry = livePending(code, at ?? now())
    if (entry === undefined) return undefined
    if (!entry.approved) return { status: "pending" }
    pending.delete(code)
    return { status: "approved", token: opts.token }
  }
  const approvePairCode = (code: string, at?: number): boolean => {
    const entry = livePending(code, at ?? now())
    if (entry === undefined) return false
    entry.approved = true
    return true
  }
  return {
    required: opts.required,
    token: opts.token,
    tokenPath: opts.tokenPath,
    isAuthenticated,
    hasSession: cookieAuthenticated,
    credentialOf,
    renewalCookie: (request) =>
      cookieAuthenticated(request) ? sessionCookieHeader(opts.token, signature) : undefined,
    status: (request) => ({ required: opts.required, authenticated: isAuthenticated(request) }),
    sessionCookie: () => sessionCookieHeader(opts.token, signature),
    clearedCookie: () => `${SESSION_COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`,
    registerPairCode,
    pairPoll,
    approvePairCode,
  }
}

const PUBLIC_PATHS = new Set([
  "/api/health",
  "/api/time",
  "/metrics",
  "/api/auth/status",
  "/api/auth/login",
  "/api/auth/pair",
  "/",
  "/index.html",
  "/icon.svg",
  "/favicon.ico",
  "/favicon-32.png",
  "/apple-touch-icon.png",
  "/logo.svg",
  "/logo-dark.svg",
  "/styles.css",
  "/onboarding.css",
  "/work-critical.css",
  "/notice.css",
  "/panel.css",
  "/palettes.css",
  "/ui.css",
  "/prose.css",
  "/iui.css",
  "/iui-action.css",
  "/composer.css",
  "/attach.css",
  "/quote.css",
  "/preview.css",
  "/work.css",
  "/model-providers.css",
  "/settings.css",
  "/observe-cost.css",
  "/observe-refresh.css",
  "/agent-tree.css",
  "/focus-agent.css",
  "/focus-question.css",
  "/focus-search.css",
  "/focus-stats.css",
  "/sheet.css",
  "/memory.css",
  "/skeleton.css",
  "/load-state.css",
  "/build-notice.css",
  "/rail.css",
  "/revamp.css",
  "/focus-deck.css",
  "/focus-skeleton.css",
  "/role-focuses.css",
  "/scroll.css",
  "/speed.css",
  "/tool-duration.css",
  "/tool-stream.css",
  "/triggers.css",
  "/machine-metrics.css",
  "/machines-forwards.css",
  "/machines-draft-test.css",
  "/machines-ssh-import.css",
  "/view-focus.css",
  "/view-work.css",
  "/terminal.css",
  "/view-observe.css",
])

export function isPublicPath(pathname: string): boolean {
  const asked = unversion(pathname).pathname
  if (PUBLIC_PATHS.has(asked)) return true
  if (asked === "/deferred.css") return true
  if (asked === PAIR_PAGE_PATH || asked.startsWith(`${PAIR_PAGE_PATH}/`)) return true
  if (asked.includes("..")) return false
  if (asked.startsWith("/i18n/") && asked.endsWith(".json")) return true
  if (asked.endsWith(".js") || asked.endsWith(".mjs")) return true
  if (asked.startsWith("/vendor/fonts/")) return true
  if (asked.startsWith("/vendor/mermaid/")) return true
  if (asked.startsWith("/vendor/ghostty/")) return true
  return false
}

export function requiresAuthentication(pathname: string): boolean {
  return !isPublicPath(pathname)
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
}

function approvalScript(code: string, locale: Locale): string {
  const approvePath = `${PAIR_API_PATH}/${code}/approve`
  const approvedText = JSON.stringify(translate(locale, "pair.approved"))
  const failedPrefix = JSON.stringify(translate(locale, "pair.approveFailed"))
  return (
    "<script>(function(){" +
    "var button=document.getElementById('approve');" +
    "var result=document.getElementById('result');" +
    "if(!button||!result){return}" +
    "button.addEventListener('click',function(){" +
    "button.disabled=true;" +
    `fetch(${JSON.stringify(approvePath)},{method:'POST',headers:{'content-type':'application/json'},body:'{}',credentials:'same-origin'})` +
    ".then(function(response){return response.json().then(function(body){return {ok:response.ok,detail:String(body&&body.error||'')}})})" +
    ".then(function(out){" +
    `result.textContent=out.ok?${approvedText}:${failedPrefix}+out.detail;` +
    "button.disabled=out.ok;" +
    "})" +
    `.catch(function(error){result.textContent=${failedPrefix}+String(error);button.disabled=false})` +
    "})" +
    "})()</script>"
  )
}

interface PairPageOptions {
  code: string
  signedIn: boolean
}

export function pairPageHtml(opts: PairPageOptions, locale: Locale = DEFAULT_LOCALE): string {
  const code = escapeHtml(opts.code)
  const report = escapeHtml(translate(locale, "pair.confirmCode"))
  const body = opts.signedIn
    ? `<h1 style="font-size:20px">${escapeHtml(translate(locale, "pair.approveHeading"))}</h1>` +
      `<p>${report} <code style="font:16px ui-monospace,monospace">${code}</code></p>` +
      `<p>${translate(locale, "pair.onlyOwnLogin")}</p>` +
      `<button id="approve" style="font:16px system-ui;padding:10px 18px;border-radius:8px;border:1px solid currentColor;background:transparent;color:inherit">${escapeHtml(translate(locale, "pair.approve"))}</button>` +
      "<p id=\"result\" role=\"status\"></p>" +
      approvalScript(opts.code, locale)
    : `<h1 style="font-size:20px">${escapeHtml(translate(locale, "pair.loginFirstHeading"))}</h1>` +
      `<p>${translate(locale, "pair.loginFirstBody")}</p>` +
      `<p>${report} <code style="font:16px ui-monospace,monospace">${code}</code></p>` +
      `<p><a href="/">${escapeHtml(translate(locale, "pair.openCtrl"))}</a></p>`
  return (
    `<!doctype html><html lang="${locale}"><head><meta charset="utf-8">` +
    "<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">" +
    "<meta name=\"referrer\" content=\"no-referrer\">" +
    "<link rel=\"icon\" href=\"/icon.svg\" type=\"image/svg+xml\">" +
    "<link rel=\"apple-touch-icon\" href=\"/apple-touch-icon.png\">" +
    `<title>${escapeHtml(translate(locale, "pair.title"))}</title></head>` +
    "<body style=\"font:16px/1.6 system-ui;padding:24px;max-width:32rem;margin:0 auto\">" +
    body +
    "</body></html>"
  )
}

function sendPairPage(response: ServerResponse, opts: PairPageOptions, locale: Locale = DEFAULT_LOCALE): void {
  response.writeHead(200, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
  })
  response.end(pairPageHtml(opts, locale))
}

function decoded(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

function pairCodeOf(raw: string): string {
  return decoded(raw).trim().toUpperCase()
}

function methodNotAllowed(response: ServerResponse): void {
  sendJson(response, 405, { error: "method not allowed" })
}

async function handlePairRoutes(
  request: IncomingMessage,
  response: ServerResponse,
  auth: AuthManager,
  pathname: string,
  method: string,
): Promise<void> {
  if (pathname === PAIR_ROUTE_PATH) {
    await registerPairing(request, response, auth, method)
    return
  }
  const rest = pathname.slice(PAIR_ROUTE_PATH.length + 1)
  if (rest.endsWith(PAIR_APPROVE_SUFFIX)) {
    approvePairing(request, response, auth, rest.slice(0, -PAIR_APPROVE_SUFFIX.length), method)
    return
  }
  pollPairing(response, auth, rest, method)
}

async function registerPairing(
  request: IncomingMessage,
  response: ServerResponse,
  auth: AuthManager,
  method: string,
): Promise<void> {
  if (method !== "POST") {
    methodNotAllowed(response)
    return
  }
  const body = await readJson(request)
  const code = typeof body.code === "string" ? body.code.trim().toUpperCase() : ""
  if (!isPairCode(code)) {
    sendJson(response, 400, { error: `pairing code must be ${PAIR_CODE_LENGTH} Crockford base32 characters` })
    return
  }
  if (!auth.registerPairCode(code)) {
    sendJson(response, 409, { error: "this pairing code is already waiting for approval" })
    return
  }
  sendJson(response, 200, { status: "pending", code, expiresInMs: PAIR_CODE_TTL_MS })
}

function approvePairing(
  request: IncomingMessage,
  response: ServerResponse,
  auth: AuthManager,
  rawCode: string,
  method: string,
): void {
  if (method !== "POST") {
    methodNotAllowed(response)
    return
  }
  if (!auth.hasSession(request)) {
    sendJson(response, 401, { error: "sign in to ctrl in this browser before approving a device" })
    return
  }
  const code = pairCodeOf(rawCode)
  if (!isPairCode(code) || !auth.approvePairCode(code)) {
    sendJson(response, 404, { error: "unknown or expired pairing code" })
    return
  }
  sendJson(response, 200, { status: "approved", code })
}

function pollPairing(response: ServerResponse, auth: AuthManager, rawCode: string, method: string): void {
  if (method !== "GET") {
    methodNotAllowed(response)
    return
  }
  const code = pairCodeOf(rawCode)
  const poll = isPairCode(code) ? auth.pairPoll(code) : undefined
  if (poll === undefined) {
    sendJson(response, 404, { error: "unknown or expired pairing code" })
    return
  }
  sendJson(response, 200, poll)
}

function servePairPage(
  request: IncomingMessage,
  response: ServerResponse,
  auth: AuthManager,
  url: URL,
  method: string,
): void {
  if (method !== "GET") {
    sendText(response, 405, "method not allowed")
    return
  }
  const locale = localeFromAcceptLanguage(request.headers?.["accept-language"]) ?? DEFAULT_LOCALE
  const code = (url.searchParams.get("code") ?? "").trim().toUpperCase()
  if (!isPairCode(code)) {
    sendText(response, 400, translate(locale, "pair.invalidCode", [PAIR_CODE_LENGTH]))
    return
  }
  sendPairPage(response, { code, signedIn: auth.hasSession(request) }, locale)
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
  if (pathname === PAIR_ROUTE_PATH || pathname.startsWith(`${PAIR_ROUTE_PATH}/`)) {
    await handlePairRoutes(request, response, auth, pathname, method)
    return true
  }
  if (pathname === PAIR_PAGE_PATH) {
    servePairPage(request, response, auth, url, method)
    return true
  }
  return false
}
