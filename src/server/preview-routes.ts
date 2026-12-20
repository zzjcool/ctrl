import { readFile, realpath, stat } from "node:fs/promises"
import type { ServerResponse } from "node:http"
import path from "node:path"
import { containedStrict } from "../util/path.ts"
import { errnoStatus, statusWord } from "./errno.ts"
import { sendJson, sendText } from "./http.ts"
import { methodNotAllowed } from "./route-shared.ts"
import type { AppContext } from "./route-shared.ts"

export const PREVIEW_PATH = "/api/preview"
export const PREVIEW_DIR = "preview"
export const PREVIEW_WORKSPACE_DIR = ".previews"
export const PREVIEW_MAX_BYTES = 1024 * 1024

export const PREVIEW_POLICY = [
  "default-src 'none'",
  "img-src * data: blob:",
  "media-src * data: blob:",
  "font-src * data:",
  "style-src 'unsafe-inline'",
  "script-src 'unsafe-inline' 'unsafe-eval'",
  "connect-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
].join("; ")

export const PREVIEW_SANDBOX = "sandbox allow-scripts"

export const PREVIEW_SANDBOX_POLICY = `${PREVIEW_SANDBOX}; ${PREVIEW_POLICY}`

const PREVIEW_EXTENSIONS = new Set([".html", ".htm"])

interface PreviewRequest {
  root: string
  fallbackRoot?: string
  requested: string
  method: string
}

type PreviewResolved =
  | { kind: "ok"; fileReal: string; size: number }
  | { kind: "missing" }
  | { kind: "reject"; status: number }

export function previewRoot(ctx: Pick<AppContext, "root">): string {
  return path.join(ctx.root, PREVIEW_DIR)
}

export function workspacePreviewRoot(ctx: Pick<AppContext, "workspace">): string {
  return path.join(ctx.workspace, PREVIEW_WORKSPACE_DIR)
}

function previewRefusal(requested: string): number | null {
  const raw = requested
  if (raw === "") return 403
  if (/[\u0000-\u001f\u007f]/.test(raw)) return 400
  if (raw.length > 4096 || raw.split(/[\\/]/).some((segment) => Buffer.byteLength(segment) > 255)) return 400
  if (path.isAbsolute(raw) || raw.startsWith("~")) return 403
  if (raw.split(/[\\/]/).includes("..")) return 403
  if (!PREVIEW_EXTENSIONS.has(path.extname(raw).toLowerCase())) return 404
  return null
}

export { errnoStatus, statusWord }

export function sendErrno(response: ServerResponse, error: unknown): void {
  const status = errnoStatus(error)
  sendText(response, status, statusWord(status))
}

function previewReject(response: ServerResponse, status: number): void {
  sendText(response, status, statusWord(status))
}

async function resolveInRoot(root: string, requested: string): Promise<PreviewResolved> {
  const base = path.resolve(root)
  let rootReal: string
  try {
    rootReal = await realpath(base)
  } catch (error) {
    const status = errnoStatus(error)
    return status === 404 ? { kind: "missing" } : { kind: "reject", status }
  }
  const target = path.resolve(base, requested)
  if (!containedStrict(base, target)) return { kind: "reject", status: 403 }
  let fileReal: string
  try {
    fileReal = await realpath(target)
  } catch (error) {
    const status = errnoStatus(error)
    return status === 404 ? { kind: "missing" } : { kind: "reject", status }
  }
  if (!containedStrict(rootReal, fileReal)) return { kind: "reject", status: 403 }
  let info
  try {
    info = await stat(fileReal)
  } catch (error) {
    return { kind: "reject", status: errnoStatus(error) }
  }
  if (!info.isFile()) return { kind: "reject", status: 404 }
  return { kind: "ok", fileReal, size: info.size }
}

async function resolvePreview(request: PreviewRequest): Promise<PreviewResolved> {
  const requested = request.requested.trim()
  const refused = previewRefusal(requested)
  if (refused !== null) return { kind: "reject", status: refused }
  const roots = [request.root]
  if (typeof request.fallbackRoot === "string" && request.fallbackRoot !== "") roots.push(request.fallbackRoot)
  for (const root of roots) {
    const resolved = await resolveInRoot(root, requested)
    if (resolved.kind !== "missing") return resolved
  }
  return { kind: "missing" }
}

export async function servePreview(response: ServerResponse, request: PreviewRequest): Promise<void> {
  if (request.method !== "GET") {
    methodNotAllowed(response, request.method)
    return
  }
  const resolved = await resolvePreview(request)
  if (resolved.kind !== "ok") {
    previewReject(response, resolved.kind === "reject" ? resolved.status : 404)
    return
  }
  if (resolved.size > PREVIEW_MAX_BYTES) {
    sendText(response, 413, "too large")
    return
  }
  let body: Buffer
  try {
    body = await readFile(resolved.fileReal)
  } catch (error) {
    sendErrno(response, error)
    return
  }
  if (body.byteLength > PREVIEW_MAX_BYTES) {
    sendText(response, 413, "too large")
    return
  }
  response.writeHead(200, {
    "content-type": "text/html; charset=utf-8",
    "content-length": body.byteLength,
    "cache-control": "no-store",
    "content-security-policy": PREVIEW_SANDBOX_POLICY,
  })
  response.end(body)
}

export async function servePreviewMeta(response: ServerResponse, request: PreviewRequest): Promise<void> {
  if (request.method !== "GET") {
    methodNotAllowed(response, request.method)
    return
  }
  const resolved = await resolvePreview(request)
  if (resolved.kind === "reject") {
    previewReject(response, resolved.status)
    return
  }
  if (resolved.kind === "missing") {
    sendJson(response, 200, { exists: false })
    return
  }
  sendJson(response, 200, { exists: true, bytes: resolved.size })
}

export async function handlePreviewRoute(
  response: ServerResponse,
  url: URL,
  method: string,
  ctx: AppContext,
): Promise<boolean> {
  const fallbackRoot = typeof ctx.workspace === "string" && ctx.workspace !== "" ? workspacePreviewRoot(ctx) : undefined
  const request: PreviewRequest = {
    root: previewRoot(ctx),
    fallbackRoot,
    requested: url.searchParams.get("path") ?? "",
    method,
  }
  if (url.searchParams.get("meta") === "1") await servePreviewMeta(response, request)
  else await servePreview(response, request)
  return true
}
