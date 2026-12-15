import { readFile, realpath, stat } from "node:fs/promises"
import type { IncomingMessage, ServerResponse } from "node:http"
import { isIP } from "node:net"
import { hostname as systemHostname } from "node:os"
import path from "node:path"
import { containedInclusive } from "../util/path.ts"
import { buildTagOf, injectBuildMeta, readBuildInfo } from "./build-stamp.ts"
import { unversion } from "../shared/protocol.ts"
import { errorMessage } from "../shared/strings.ts"
import { errnoStatus, statusWord } from "./errno.ts"

export const MAX_BODY_BYTES = 1_048_576

const SECURITY_HEADERS: ReadonlyArray<readonly [string, string]> = [
  ["x-content-type-options", "nosniff"],
  ["x-frame-options", "DENY"],
  ["referrer-policy", "no-referrer"],
]

export function applySecurityHeaders(response: ServerResponse): void {
  for (const [name, value] of SECURITY_HEADERS) response.setHeader(name, value)
}

export class HttpError extends Error {
  readonly status: number
  readonly body: Record<string, unknown> | undefined
  constructor(status: number, message: string, body?: Record<string, unknown>) {
    super(message)
    this.name = "HttpError"
    this.status = status
    this.body = body
  }
}

export function errorBody(error: unknown): Record<string, unknown> {
  const detail = error instanceof HttpError && error.body !== undefined ? error.body : {}
  return { error: errorMessage(error), ...detail }
}

export function sendJson(response: ServerResponse, status: number, value: unknown): void {
  if (response.writableEnded) return
  const body = JSON.stringify(value)
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
  })
  response.end(body)
}

export function sendText(response: ServerResponse, status: number, value: string): void {
  if (response.writableEnded) return
  response.writeHead(status, {
    "content-type": "text/plain; charset=utf-8",
    "content-length": Buffer.byteLength(value),
    "cache-control": "no-store",
  })
  response.end(value)
}

export const JSON_MEDIA_TYPE = "application/json"

export const HEALTH_PATH = "/api/health"

export const STATE_CHANGING_METHODS: readonly string[] = ["POST", "PUT", "PATCH", "DELETE"]

export const RAW_BODY_ROUTES: Readonly<Record<string, readonly string[]>> = {
  "/api/agent/images": ["image/png", "image/jpeg", "image/webp"],
  "/api/agent/files": ["*/*"],
}

export function headerValue(message: IncomingMessage, name: string): string | undefined {
  const raw = message.headers[name]
  if (raw === undefined) return undefined
  return Array.isArray(raw) ? raw[0] : raw
}

export function mediaTypeOf(header: string | undefined): string {
  if (header === undefined) return ""
  const semicolon = header.indexOf(";")
  const base = semicolon === -1 ? header : header.slice(0, semicolon)
  return base.trim().toLowerCase()
}

export function requestHasBody(request: IncomingMessage): boolean {
  const length = headerValue(request, "content-length")
  const declared = length === undefined ? Number.NaN : Number.parseInt(length, 10)
  if (Number.isFinite(declared) && declared > 0) return true
  const encoding = (headerValue(request, "transfer-encoding") ?? "").trim().toLowerCase()
  return encoding !== "" && encoding !== "identity"
}

export function bodyContentTypeAllowed(pathname: string, header: string | undefined): boolean {
  const type = mediaTypeOf(header)
  if (type === JSON_MEDIA_TYPE) return true
  const raw = RAW_BODY_ROUTES[unversion(pathname).pathname]
  return raw !== undefined && (raw.includes("*/*") || raw.includes(type))
}

export function originAllowed(
  request: IncomingMessage,
  allowedHosts: readonly string[] = [],
  local: LocalHostIdentity = defaultLocalHost(),
): boolean {
  const origin = headerValue(request, "origin")
  if (origin === undefined) return true
  const host = (headerValue(request, "host") ?? "").trim().toLowerCase()
  if (host === "" || !hostHeaderAllowed(host, allowedHosts, local)) return false
  let parsed: URL
  try {
    parsed = new URL(origin)
  } catch {
    return false
  }
  const socket = request.socket as typeof request.socket & { encrypted?: boolean }
  const scheme = socket.encrypted === true ? "https:" : "http:"
  return parsed.protocol === scheme && parsed.host.toLowerCase() === host
}

export function hostnameOf(hostHeader: string): string | undefined {
  const raw = hostHeader.trim().toLowerCase()
  if (raw === "") return undefined
  try {
    return new URL(`http://${raw}`).hostname.replace(/^\[|\]$/g, "")
  } catch {
    return undefined
  }
}

export function hostNamesAllowed(configured: readonly (string | undefined)[], env: NodeJS.ProcessEnv): string[] {
  const names = new Set<string>()
  for (const raw of [...configured, env.CTRL_HOST]) {
    if (raw === undefined) continue
    const name = hostnameOf(raw.trim())
    if (name !== undefined && name !== "") names.add(name)
  }
  return [...names]
}

export interface LocalHostIdentity {
  readonly short: string
  readonly names: readonly string[]
}

export const TAILNET_SUFFIX = ".ts.net"

const LOCAL_SUFFIX = ".local"

export function localHostIdentity(hostname: string = systemHostname()): LocalHostIdentity {
  const raw = hostname.trim().toLowerCase().replace(/\.+$/, "")
  if (raw === "") return { short: "", names: [] }
  const short = raw.endsWith(LOCAL_SUFFIX) ? raw.slice(0, -LOCAL_SUFFIX.length) : raw
  if (short === "") return { short: "", names: [] }
  return { short, names: [...new Set([raw, short, `${short}${LOCAL_SUFFIX}`])] }
}

let cachedLocalHost: LocalHostIdentity | undefined

export function defaultLocalHost(): LocalHostIdentity {
  if (cachedLocalHost === undefined) {
    try {
      cachedLocalHost = localHostIdentity()
    } catch {
      cachedLocalHost = { short: "", names: [] }
    }
  }
  return cachedLocalHost
}

export function magicDnsName(hostname: string, short: string): boolean {
  if (short === "" || !hostname.endsWith(TAILNET_SUFFIX)) return false
  const rest = hostname.slice(0, -TAILNET_SUFFIX.length)
  const dot = rest.indexOf(".")
  if (dot <= 0 || dot >= rest.length - 1) return false
  if (rest.indexOf(".", dot + 1) !== -1) return false
  return rest.slice(0, dot) === short
}

export function hostnameAllowed(
  hostname: string,
  allowedHosts: readonly string[] = [],
  local: LocalHostIdentity = defaultLocalHost(),
): boolean {
  if (hostname === "") return false
  if (hostname === "localhost" || hostname.endsWith(".localhost")) return true
  if (isIP(hostname) !== 0) return true
  if (local.names.includes(hostname)) return true
  if (magicDnsName(hostname, local.short)) return true
  return allowedHosts.some((allowed) => hostnameOf(allowed) === hostname)
}

export function hostHeaderAllowed(
  hostHeader: string,
  allowedHosts: readonly string[] = [],
  local: LocalHostIdentity = defaultLocalHost(),
): boolean {
  const hostname = hostnameOf(hostHeader)
  return hostname === undefined ? false : hostnameAllowed(hostname, allowedHosts, local)
}

export function requestHostAllowed(
  request: IncomingMessage,
  allowedHosts: readonly string[] = [],
  local: LocalHostIdentity = defaultLocalHost(),
): boolean {
  const host = headerValue(request, "host")
  return host !== undefined && hostHeaderAllowed(host, allowedHosts, local)
}

export function hostRefusalDetail(host: string, local: LocalHostIdentity): string {
  const names = [...local.names, "localhost"]
  const tailnet = local.short === "" ? "" : `, ${local.short}.<tailnet>${TAILNET_SUFFIX}`
  return `ctrl does not answer to the host "${host}"; it answers to ${names.join(", ")}${tailnet} and to ip literals. set CTRL_HOST to the name you use to reach it`
}

export function refuseUnsafeRequest(
  request: IncomingMessage,
  response: ServerResponse,
  pathname: string,
  allowedHosts: readonly string[] = [],
  local: LocalHostIdentity = defaultLocalHost(),
): boolean {
  if (unversion(pathname).pathname === HEALTH_PATH) return false
  if (!requestHostAllowed(request, allowedHosts, local)) {
    const host = (headerValue(request, "host") ?? "").trim()
    const detail = hostRefusalDetail(host, local)
    if (pathname.startsWith("/api/")) sendJson(response, 403, { error: "host not allowed", host, hint: detail })
    else sendText(response, 403, detail)
    return true
  }
  if (!originAllowed(request, allowedHosts, local)) {
    sendJson(response, 403, { error: "cross-origin request refused" })
    return true
  }
  const method = (request.method ?? "GET").toUpperCase()
  if (!STATE_CHANGING_METHODS.includes(method)) return false
  if (!requestHasBody(request)) return false
  if (bodyContentTypeAllowed(pathname, headerValue(request, "content-type"))) return false
  sendJson(response, 415, { error: "content-type must be application/json" })
  return true
}

export async function readBody(
  request: IncomingMessage,
  opts: { maxBytes?: number } = {},
): Promise<Buffer> {
  const maxBytes = opts.maxBytes ?? MAX_BODY_BYTES
  const chunks: Buffer[] = []
  let bytes = 0
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string)
    bytes += buffer.byteLength
    if (bytes > maxBytes) throw new HttpError(413, `request body too large (limit ${maxBytes} bytes)`)
    chunks.push(buffer)
  }
  return Buffer.concat(chunks)
}

export async function readJson(
  request: IncomingMessage,
  opts: { maxBytes?: number } = {},
): Promise<Record<string, unknown>> {
  const body = await readBody(request, opts)
  if (body.byteLength === 0) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(body.toString("utf8"))
  } catch {
    throw new HttpError(400, "invalid JSON request body")
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new HttpError(400, "request body must be a JSON object")
  }
  return parsed as Record<string, unknown>
}

type StaticVerdict = "ok" | "forbidden" | { failure: unknown }

export { errnoStatus as staticErrnoStatus, statusWord as staticStatusWord }

function sendStaticFailure(response: ServerResponse, error: unknown): void {
  const status = errnoStatus(error)
  sendText(response, status, statusWord(status))
}

async function staticVerdict(base: string, target: string): Promise<StaticVerdict> {
  let baseReal: string
  try {
    baseReal = await realpath(base)
  } catch (error) {
    return { failure: error }
  }
  let targetReal: string
  try {
    targetReal = await realpath(target)
  } catch (error) {
    return { failure: error }
  }
  const relative = path.relative(baseReal, targetReal)
  if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative)) return "forbidden"
  return "ok"
}

export async function serveStatic(
  request: IncomingMessage,
  response: ServerResponse,
  pathname: string,
  root: string,
): Promise<boolean> {
  const method = request.method ?? "GET"
  if (method !== "GET" && method !== "HEAD") {
    sendText(response, 405, "method not allowed")
    return true
  }
  let decoded: string
  try {
    decoded = decodeURIComponent(pathname)
  } catch {
    sendText(response, 400, "invalid path encoding")
    return true
  }
  const relative = decoded === "/" || decoded === "" ? "/index.html" : decoded
  const base = path.resolve(root)
  const target = path.resolve(base, `.${relative}`)

  if (!containedInclusive(base, target)) {
    sendText(response, 403, "forbidden")
    return true
  }
  const verdict = await staticVerdict(base, target)
  if (verdict === "forbidden") {
    sendText(response, 403, "forbidden")
    return true
  }
  if (verdict !== "ok") {
    sendStaticFailure(response, verdict.failure)
    return true
  }
  let info
  try {
    info = await stat(target)
  } catch (error) {
    sendStaticFailure(response, error)
    return true
  }
  if (!info.isFile()) {
    sendText(response, 404, "not found")
    return true
  }
  const isDocument = relative === "/index.html"
  const build = isDocument ? buildTagOf(readBuildInfo().build) : ""
  const etag = isDocument ? weakEtag(info.size, info.mtimeMs, build) : weakEtag(info.size, info.mtimeMs)
  if (etagMatches(request.headers["if-none-match"], etag)) {
    response.writeHead(304, { etag, "cache-control": "no-cache" })
    response.end()
    return true
  }
  let body: Buffer
  try {
    body = await readFile(target)
  } catch (error) {
    sendStaticFailure(response, error)
    return true
  }
  if (isDocument) body = Buffer.from(injectBuildMeta(body.toString("utf8"), build), "utf8")
  response.writeHead(200, {
    "content-type": contentType(target),
    "content-length": body.byteLength,

    "cache-control": "no-cache",
    etag,
  })
  if (method === "HEAD") response.end()
  else response.end(body)
  return true
}

export function weakEtag(size: number, mtimeMs: number, tag = ""): string {
  const suffix = tag === "" ? "" : `-${tag}`
  return `W/"${Math.max(0, Math.floor(size)).toString(16)}-${Math.max(0, Math.floor(mtimeMs)).toString(16)}${suffix}"`
}

export function etagMatches(header: string | string[] | undefined, etag: string): boolean {
  if (header === undefined) return false
  const raw = Array.isArray(header) ? header.join(",") : header
  const wanted = etag.startsWith("W/") ? etag.slice(2) : etag
  for (const entry of raw.split(",")) {
    const candidate = entry.trim()
    if (candidate === "") continue
    if (candidate === "*") return true
    const bare = candidate.startsWith("W/") ? candidate.slice(2) : candidate
    if (bare === wanted) return true
  }
  return false
}

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
}

export function contentType(file: string): string {
  return MIME[path.extname(file).toLowerCase()] ?? "application/octet-stream"
}
