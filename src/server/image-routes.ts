import { readFile, realpath, stat } from "node:fs/promises"
import type { ServerResponse } from "node:http"
import path from "node:path"
import { imageMimeType, MAX_IMAGE_BYTES, VIEW_ROOTS } from "../media/images.ts"
import { containedInclusive } from "../util/path.ts"
import { sendText } from "./http.ts"
import { contentDisposition } from "./media-routes.ts"
import { sendErrno } from "./preview-routes.ts"
import { methodNotAllowed } from "./route-shared.ts"
import type { AppContext } from "./route-shared.ts"

export const IMAGE_PATH = "/api/image"

export const IMAGE_POLICY = "default-src 'none'; sandbox"

export interface ImageRequest {
  agentHome: string
  requested: string
  method: string
}

async function imageRoots(agentHome: string): Promise<string[]> {
  const roots: string[] = []
  for (const root of [path.resolve(agentHome), ...VIEW_ROOTS]) {
    try {
      roots.push(await realpath(root))
    } catch {
      continue
    }
  }
  return roots
}

export async function serveImage(response: ServerResponse, request: ImageRequest): Promise<void> {
  if (request.method !== "GET" && request.method !== "HEAD") {
    methodNotAllowed(response, request.method, ["GET", "HEAD"])
    return
  }
  const raw = request.requested.trim()
  if (raw === "") {
    sendText(response, 400, "image path required")
    return
  }
  if (raw.includes("\0")) {
    sendText(response, 400, "invalid image path")
    return
  }
  if (!path.isAbsolute(raw)) {
    sendText(response, 403, "forbidden")
    return
  }
  let target: string
  try {
    target = await realpath(raw)
  } catch (error) {
    sendErrno(response, error)
    return
  }
  const roots = await imageRoots(request.agentHome)
  if (!roots.some((root) => containedInclusive(root, target))) {
    sendText(response, 403, "forbidden")
    return
  }
  const mimeType = imageMimeType(target)
  if (mimeType === undefined) {
    sendText(response, 404, "not found")
    return
  }
  let size = 0
  try {
    const info = await stat(target)
    if (!info.isFile()) {
      sendText(response, 404, "not found")
      return
    }
    size = info.size
  } catch (error) {
    sendErrno(response, error)
    return
  }
  if (size <= 0) {
    sendText(response, 404, "not found")
    return
  }
  if (size > MAX_IMAGE_BYTES) {
    sendText(response, 413, "too large")
    return
  }
  let body: Buffer
  try {
    body = await readFile(target)
  } catch (error) {
    sendErrno(response, error)
    return
  }
  if (body.byteLength > MAX_IMAGE_BYTES) {
    sendText(response, 413, "too large")
    return
  }
  response.setHeader("x-content-type-options", "nosniff")
  response.setHeader("content-security-policy", IMAGE_POLICY)
  response.writeHead(200, {
    "content-type": mimeType,
    "content-disposition": contentDisposition(target),
    "content-length": body.byteLength,
    "cache-control": "no-store",
  })
  if (request.method === "HEAD") response.end()
  else response.end(body)
}

export async function handleImageRoute(
  response: ServerResponse,
  url: URL,
  method: string,
  ctx: AppContext,
): Promise<boolean> {
  await serveImage(response, {
    agentHome: ctx.agentHome,
    requested: url.searchParams.get("path") ?? "",
    method,
  })
  return true
}
