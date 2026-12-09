import { readFile, stat } from "node:fs/promises"
import type { IncomingMessage, ServerResponse } from "node:http"
import path from "node:path"
import { mediaContentType, mediaDisposition } from "../media/files.ts"
import { IMAGE_CACHE_CONTROL, mediaPath } from "../media/images.ts"
import { sendText } from "./http.ts"
import { sendErrno } from "./preview-routes.ts"

export const MEDIA_PREFIX = "/media/"

export const MEDIA_POLICY = "default-src 'none'; sandbox"

const UNSAFE_NAME_CHARS = /[^A-Za-z0-9._-]/g

function headerFileName(file: string): string {
  const cleaned = path.basename(file).replace(UNSAFE_NAME_CHARS, "_").replace(/^\.+/, "")
  return cleaned === "" ? "media" : cleaned
}

export function contentDisposition(file: string): string {
  return `${mediaDisposition(file)}; filename="${headerFileName(file)}"`
}

function applyMediaHeaders(response: ServerResponse): void {
  response.setHeader("x-content-type-options", "nosniff")
  response.setHeader("content-security-policy", MEDIA_POLICY)
}

export async function serveMedia(
  request: IncomingMessage,
  response: ServerResponse,
  pathname: string,
  agentHome: string,
): Promise<void> {
  applyMediaHeaders(response)
  const method = request.method ?? "GET"
  if (method !== "GET" && method !== "HEAD") {
    sendText(response, 405, "method not allowed")
    return
  }
  let decoded: string
  try {
    decoded = decodeURIComponent(pathname.slice(MEDIA_PREFIX.length))
  } catch {
    sendText(response, 400, "invalid path encoding")
    return
  }
  const target = mediaPath(agentHome, decoded)
  if (target === undefined) {
    sendText(response, 404, "not found")
    return
  }
  let isFile = false
  try {
    isFile = (await stat(target)).isFile()
  } catch (error) {
    sendErrno(response, error)
    return
  }
  if (!isFile) {
    sendText(response, 404, "not found")
    return
  }
  let body: Buffer
  try {
    body = await readFile(target)
  } catch (error) {
    sendErrno(response, error)
    return
  }
  response.writeHead(200, {
    "content-type": mediaContentType(target),
    "content-disposition": contentDisposition(target),
    "content-length": body.byteLength,
    "cache-control": IMAGE_CACHE_CONTROL,
  })
  if (method === "HEAD") response.end()
  else response.end(body)
}
