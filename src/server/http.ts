import { createHash } from "node:crypto"
import type { Stats } from "node:fs"
import { readFile, realpath, stat } from "node:fs/promises"
import type { IncomingMessage, ServerResponse } from "node:http"
import { isIP } from "node:net"
import { hostname as systemHostname } from "node:os"
import path from "node:path"
import { containedInclusive } from "../util/path.ts"
import { buildTagOf, injectBuildMeta, readBuildInfo } from "./build-stamp.ts"
import { unversion } from "../shared/protocol.ts"
import { errorMessage } from "../shared/strings.ts"
import {
  MIN_COMPRESS_BYTES,
  compressBodyCached,
  compressStaticBody,
  encodingCandidates,
  isCompressibleType,
  type CompressedEncoding,
  type ContentEncoding,
} from "./compress.ts"
import { errnoStatus, statusWord } from "./errno.ts"
import { localeFromAcceptLanguage } from "../shared/i18n.ts"
import { localizeErrorPayload } from "../shared/error-i18n.ts"

const MAX_BODY_BYTES = 1_048_576

const SECURITY_HEADERS: ReadonlyArray<readonly [string, string]> = [
  ["x-content-type-options", "nosniff"],
  ["x-frame-options", "DENY"],
  ["referrer-policy", "no-referrer"],
  [
    "content-security-policy",
    "default-src 'self'; script-src 'self' 'unsafe-inline' 'unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https: http:; font-src 'self'; connect-src 'self'; frame-src 'self' blob: data:; media-src 'self' blob:; worker-src 'self' blob:; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'",
  ],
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

function responseClosed(response: ServerResponse): boolean {
  return response.writableEnded || response.destroyed
}

interface WireRequest {
  readonly method: string
  readonly acceptEncoding: string | string[] | undefined
  readonly ifNoneMatch: string | string[] | undefined
}

function wireFromResponse(response: ServerResponse): WireRequest {
  const req = (response as ServerResponse & { req?: IncomingMessage }).req
  return {
    method: (req?.method ?? "GET").toUpperCase(),
    acceptEncoding: req?.headers?.["accept-encoding"],
    ifNoneMatch: req?.headers?.["if-none-match"],
  }
}

function sendImmediate(
  response: ServerResponse,
  status: number,
  headers: Record<string, string | number>,
  body: Buffer,
  method: string,
  text?: string,
): void {
  const finalHeaders: Record<string, string | number> = {
    ...headers,
    "content-length": body.byteLength,
  }
  response.writeHead(status, finalHeaders)
  if (method === "HEAD") response.end()
  else if (text !== undefined) response.end(text)
  else response.end(body)
}

function sendDynamicBody(
  response: ServerResponse,
  status: number,
  headers: Record<string, string | number>,
  body: Buffer,
  wire: WireRequest,
  text?: string,
): void {
  if (responseClosed(response)) return
  const type = String(headers["content-type"] ?? "")
  const compressible = isCompressibleType(type)
  const candidates = compressible ? encodingCandidates(wire.acceptEncoding) : []
  const canCompress = compressible && body.byteLength >= MIN_COMPRESS_BYTES
  const finalHeaders = canCompress ? { ...headers, vary: "Accept-Encoding" } : headers
  if (!canCompress || candidates.length === 0) {
    sendImmediate(response, status, finalHeaders, body, wire.method, text)
    return
  }
  const encoding = candidates[0]
  void compressBodyCached(body, encoding)
    .then((compressed) => {
      if (responseClosed(response)) return
      if (response.headersSent) {
        if (!response.writableEnded) response.end()
        return
      }
      sendImmediate(
        response,
        status,
        { ...finalHeaders, "content-encoding": encoding },
        compressed,
        wire.method,
      )
    })
    .catch(() => {
      if (responseClosed(response)) return
      if (response.headersSent) {
        if (!response.writableEnded) response.end()
        return
      }
      sendImmediate(response, status, finalHeaders, body, wire.method, text)
    })
}

function sendJsonNotModified(response: ServerResponse, etag: string): void {
  if (responseClosed(response)) return
  response.writeHead(304, {
    etag,
    "cache-control": "no-store",
    vary: "Accept-Encoding",
  })
  response.end()
}

export function sendJson(response: ServerResponse, status: number, value: unknown, options?: { etag?: boolean }): void {
  if (responseClosed(response)) return
  const wire = wireFromResponse(response)
  let payload = value
  if (status >= 400) {
    const req = (response as ServerResponse & { req?: IncomingMessage }).req
    const locale = localeFromAcceptLanguage(req?.headers?.["accept-language"])
    if (locale !== undefined) payload = localizeErrorPayload(value, locale)
  }
  const text = JSON.stringify(payload)
  const body = Buffer.from(text)
  const etagAllowed = options?.etag !== false
  const conditional = etagAllowed && status === 200 && (wire.method === "GET" || wire.method === "HEAD")
  if (!conditional) {
    sendDynamicBody(
      response,
      status,
      {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
      },
      body,
      wire,
      text,
    )
    return
  }
  const etag = `W/"${createHash("sha1").update(body).digest("base64url")}"`
  if (etagMatches(wire.ifNoneMatch, etag)) {
    sendJsonNotModified(response, etag)
    return
  }
  sendDynamicBody(
    response,
    status,
    {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      etag,
      vary: "Accept-Encoding",
    },
    body,
    wire,
    text,
  )
}

export function sendText(response: ServerResponse, status: number, value: string): void {
  if (responseClosed(response)) return
  const body = Buffer.from(value)
  sendDynamicBody(
    response,
    status,
    {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "no-store",
    },
    body,
    wireFromResponse(response),
    value,
  )
}

const JSON_MEDIA_TYPE = "application/json"

const HEALTH_PATH = "/api/health"

const STATE_CHANGING_METHODS: readonly string[] = ["POST", "PUT", "PATCH", "DELETE"]

const RAW_BODY_ROUTES: Readonly<Record<string, readonly string[]>> = {
  "/api/agent/images": ["image/png", "image/jpeg", "image/webp"],
  "/api/agent/files": ["*/*"],
}

export function headerValue(message: IncomingMessage, name: string): string | undefined {
  const raw = message.headers[name]
  if (raw === undefined) return undefined
  return Array.isArray(raw) ? raw[0] : raw
}

function mediaTypeOf(header: string | undefined): string {
  if (header === undefined) return ""
  const semicolon = header.indexOf(";")
  const base = semicolon === -1 ? header : header.slice(0, semicolon)
  return base.trim().toLowerCase()
}

function requestHasBody(request: IncomingMessage): boolean {
  const length = headerValue(request, "content-length")
  const declared = length === undefined ? Number.NaN : Number.parseInt(length, 10)
  if (Number.isFinite(declared) && declared > 0) return true
  const encoding = (headerValue(request, "transfer-encoding") ?? "").trim().toLowerCase()
  return encoding !== "" && encoding !== "identity"
}

function bodyContentTypeAllowed(pathname: string, header: string | undefined): boolean {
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

function hostnameOf(hostHeader: string): string | undefined {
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

interface LocalHostIdentity {
  readonly short: string
  readonly names: readonly string[]
}

const TAILNET_SUFFIX = ".ts.net"

const LOCAL_SUFFIX = ".local"

export function localHostIdentity(hostname: string = systemHostname()): LocalHostIdentity {
  const raw = hostname.trim().toLowerCase().replace(/\.+$/, "")
  if (raw === "") return { short: "", names: [] }
  const short = raw.endsWith(LOCAL_SUFFIX) ? raw.slice(0, -LOCAL_SUFFIX.length) : raw
  if (short === "") return { short: "", names: [] }
  return { short, names: [...new Set([raw, short, `${short}${LOCAL_SUFFIX}`])] }
}

let cachedLocalHost: LocalHostIdentity | undefined

function defaultLocalHost(): LocalHostIdentity {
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

function hostnameAllowed(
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

function hostRefusalDetail(host: string, local: LocalHostIdentity): string {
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

interface ResolvedStatic {
  readonly base: string
  readonly target: string
  readonly relative: string
  readonly info: Stats
}

type StaticResolve =
  | { readonly ok: true; readonly value: ResolvedStatic }
  | { readonly ok: false; readonly status: number; readonly body: string }

async function resolveStatic(root: string, pathname: string): Promise<StaticResolve> {
  let decoded: string
  try {
    decoded = decodeURIComponent(pathname)
  } catch {
    return { ok: false, status: 400, body: "invalid path encoding" }
  }
  const relative = decoded === "/" || decoded === "" ? "/index.html" : decoded
  const base = path.resolve(root)
  const target = path.resolve(base, `.${relative}`)
  if (!containedInclusive(base, target)) return { ok: false, status: 403, body: "forbidden" }
  const verdict = await staticVerdict(base, target)
  if (verdict === "forbidden") return { ok: false, status: 403, body: "forbidden" }
  if (verdict !== "ok") {
    const status = errnoStatus(verdict.failure)
    return { ok: false, status, body: statusWord(status) }
  }
  let info: Stats
  try {
    info = await stat(target)
  } catch (error) {
    const status = errnoStatus(error)
    return { ok: false, status, body: statusWord(status) }
  }
  if (!info.isFile()) return { ok: false, status: 404, body: "not found" }
  return { ok: true, value: { base, target, relative, info } }
}

interface StaticPolicy {
  readonly documentBuild: string
  readonly cacheControl: string
}

function staticPolicy(request: IncomingMessage, pathname: string, isDocument: boolean): StaticPolicy {
  let version = ""
  try {
    version = new URL(request.url ?? pathname, "http://127.0.0.1").searchParams.get("v") ?? ""
  } catch {
    version = ""
  }
  const build = isDocument || version !== "" ? readBuildInfo().build : ""
  const documentBuild = isDocument ? buildTagOf(build) : ""
  const immutable = !isDocument && version !== "" && build !== "" && version === build
  return {
    documentBuild,
    cacheControl: immutable ? "public, max-age=31536000, immutable" : "no-cache",
  }
}

function siblingPath(target: string, encoding: CompressedEncoding): string {
  return `${target}${encoding === "br" ? ".br" : ".gz"}`
}

async function readPrecompressed(
  base: string,
  target: string,
  candidates: readonly CompressedEncoding[],
): Promise<{ encoding: CompressedEncoding; body: Buffer } | undefined> {
  for (const encoding of candidates) {
    const sibling = siblingPath(target, encoding)
    if (!containedInclusive(base, sibling)) continue
    const verdict = await staticVerdict(base, sibling)
    if (verdict !== "ok") continue
    try {
      const siblingInfo = await stat(sibling)
      if (!siblingInfo.isFile()) continue
      const body = await readFile(sibling)
      return { encoding, body }
    } catch {
      continue
    }
  }
  return undefined
}

async function precompressedSibling(
  base: string,
  target: string,
  isDocument: boolean,
  candidates: readonly CompressedEncoding[],
): Promise<{ encoding: CompressedEncoding; body: Buffer } | undefined> {
  if (isDocument || candidates.length === 0) return undefined
  return await readPrecompressed(base, target, candidates)
}

async function encodeStaticBody(
  target: string,
  info: Stats,
  body: Buffer,
  documentBuild: string,
  candidates: readonly CompressedEncoding[],
  compressible: boolean,
): Promise<{ body: Buffer; encoding: ContentEncoding }> {
  if (!compressible || body.byteLength < MIN_COMPRESS_BYTES || candidates.length === 0) {
    return { body, encoding: "identity" }
  }
  const encoding = candidates[0]
  const cacheKey = `${target}|${info.mtimeMs}|${info.size}|${documentBuild}`
  try {
    const compressed = await compressStaticBody(cacheKey, body, encoding)
    return { body: compressed, encoding }
  } catch {
    return { body, encoding: "identity" }
  }
}

function staticSuccessHeaders(type: string, etag: string, cacheControl: string): Record<string, string> {
  return {
    "content-type": type,
    "cache-control": cacheControl,
    etag,
  }
}

function sendStaticNotModified(
  response: ServerResponse,
  etag: string,
  cacheControl: string,
  vary: string | undefined,
): void {
  if (responseClosed(response)) return
  const headers: Record<string, string> = { etag, "cache-control": cacheControl }
  if (vary !== undefined) headers.vary = vary
  response.writeHead(304, headers)
  response.end()
}

function sendStaticResponse(
  response: ServerResponse,
  method: string,
  headers: Record<string, string>,
  body: Buffer,
  encoding: ContentEncoding,
  vary: string | undefined,
): void {
  if (responseClosed(response)) return
  const finalHeaders: Record<string, string | number> = {
    ...headers,
    "content-length": body.byteLength,
  }
  if (encoding !== "identity") finalHeaders["content-encoding"] = encoding
  if (vary !== undefined) finalHeaders.vary = vary
  response.writeHead(200, finalHeaders)
  if (method === "HEAD") response.end()
  else response.end(body)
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
  const resolved = await resolveStatic(root, pathname)
  if (!resolved.ok) {
    sendText(response, resolved.status, resolved.body)
    return true
  }
  const { base, target, relative, info } = resolved.value
  const isDocument = relative === "/index.html"
  const policy = staticPolicy(request, pathname, isDocument)
  const etag = isDocument
    ? weakEtag(info.size, info.mtimeMs, policy.documentBuild)
    : weakEtag(info.size, info.mtimeMs)
  const type = contentType(target)
  const compressible = isCompressibleType(type)
  const vary = compressible ? "Accept-Encoding" : undefined
  if (etagMatches(request.headers["if-none-match"], etag)) {
    sendStaticNotModified(response, etag, policy.cacheControl, vary)
    return true
  }
  const candidates = compressible ? encodingCandidates(request.headers["accept-encoding"]) : []
  const sibling = await precompressedSibling(base, target, isDocument, candidates)
  if (sibling !== undefined) {
    const headers = staticSuccessHeaders(type, etag, policy.cacheControl)
    sendStaticResponse(response, method, headers, sibling.body, sibling.encoding, vary)
    return true
  }
  let body: Buffer
  try {
    body = await readFile(target)
  } catch (error) {
    sendStaticFailure(response, error)
    return true
  }
  if (isDocument) body = Buffer.from(injectBuildMeta(body.toString("utf8"), policy.documentBuild), "utf8")
  const encoded = await encodeStaticBody(target, info, body, policy.documentBuild, candidates, compressible)
  const headers = staticSuccessHeaders(type, etag, policy.cacheControl)
  sendStaticResponse(response, method, headers, encoded.body, encoded.encoding, vary)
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
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".wasm": "application/wasm",
  ".txt": "text/plain; charset=utf-8",
}

export function contentType(file: string): string {
  return MIME[path.extname(file).toLowerCase()] ?? "application/octet-stream"
}
