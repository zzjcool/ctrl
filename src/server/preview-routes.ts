import { readFile, realpath, stat } from "node:fs/promises"
import type { ServerResponse } from "node:http"
import path from "node:path"
import { containedStrict } from "../util/path.ts"
import { sendText } from "./http.ts"
import { methodNotAllowed } from "./route-shared.ts"
import type { AppContext } from "./route-shared.ts"

export const PREVIEW_PATH = "/api/preview"
export const PREVIEW_DIR = "preview"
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

const PREVIEW_EXTENSIONS = new Set([".html", ".htm"])

export interface PreviewRequest {
  root: string
  requested: string
  method: string
}

export function previewRoot(ctx: Pick<AppContext, "root">): string {
  return path.join(ctx.root, PREVIEW_DIR)
}

function previewRefusal(requested: string): number | null {
  const raw = requested.trim()
  if (raw === "" || path.isAbsolute(raw) || raw.startsWith("~")) return 403
  if (raw.split(/[\\/]/).includes("..")) return 403
  if (!PREVIEW_EXTENSIONS.has(path.extname(raw).toLowerCase())) return 404
  return null
}

const ERRNO_STATUS: Record<string, number> = {
  ENOENT: 404,
  EACCES: 403,
  EPERM: 403,
  ELOOP: 400,
  ENOTDIR: 400,
}

const STATUS_WORD: Record<number, string> = {
  400: "bad path",
  403: "forbidden",
  404: "not found",
  500: "server error",
}

export function errnoStatus(error: unknown): number {
  const code = typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined
  return typeof code === "string" ? (ERRNO_STATUS[code] ?? 500) : 500
}

export function statusWord(status: number): string {
  return STATUS_WORD[status] ?? "request failed"
}

export function sendErrno(response: ServerResponse, error: unknown): void {
  const status = errnoStatus(error)
  sendText(response, status, statusWord(status))
}

function previewReject(response: ServerResponse, status: number): void {
  sendText(response, status, statusWord(status))
}

export async function servePreview(response: ServerResponse, request: PreviewRequest): Promise<void> {
  if (request.method !== "GET") {
    methodNotAllowed(response, request.method)
    return
  }
  const refused = previewRefusal(request.requested)
  if (refused !== null) {
    previewReject(response, refused)
    return
  }
  const root = path.resolve(request.root)
  let rootReal: string
  try {
    rootReal = await realpath(root)
  } catch (error) {
    sendErrno(response, error)
    return
  }
  const target = path.resolve(root, request.requested)
  if (!containedStrict(root, target)) {
    previewReject(response, 403)
    return
  }
  let fileReal: string
  try {
    fileReal = await realpath(target)
  } catch (error) {
    sendErrno(response, error)
    return
  }
  if (!containedStrict(rootReal, fileReal)) {
    previewReject(response, 403)
    return
  }
  let size = 0
  try {
    const info = await stat(fileReal)
    if (!info.isFile()) {
      previewReject(response, 404)
      return
    }
    size = info.size
  } catch (error) {
    sendErrno(response, error)
    return
  }
  if (size > PREVIEW_MAX_BYTES) {
    sendText(response, 413, "too large")
    return
  }
  let body: Buffer
  try {
    body = await readFile(fileReal)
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
    "content-security-policy": PREVIEW_POLICY,
  })
  response.end(body)
}

export async function handlePreviewRoute(
  response: ServerResponse,
  url: URL,
  method: string,
  ctx: AppContext,
): Promise<boolean> {
  await servePreview(response, {
    root: previewRoot(ctx),
    requested: url.searchParams.get("path") ?? "",
    method,
  })
  return true
}
