import { spawn } from "node:child_process"
import { createReadStream } from "node:fs"
import type { ReadStream, Stats } from "node:fs"
import { mkdir, readFile, rename, rm, stat } from "node:fs/promises"
import type { IncomingMessage, ServerResponse } from "node:http"
import path from "node:path"
import { mediaContentType, mediaDisposition } from "../media/files.ts"
import { inspectImage } from "../media/image-probe.ts"
import { IMAGE_CACHE_CONTROL, imageMimeType, mediaPath } from "../media/images.ts"
import { mediaMetaForFile, namedContentDisposition } from "../media/names.ts"
import { mediaThumbsDirForAgent } from "../shared/data-dirs.ts"
import { etagMatches, sendText, weakEtag } from "./http.ts"
import { sendErrno } from "./preview-routes.ts"

export const MEDIA_PREFIX = "/media/"

export const MEDIA_THUMBS_DIR = "media-thumbs"

export const MEDIA_THUMB_WIDTHS = [386, 772] as const

const MEDIA_POLICY = "default-src 'none'; sandbox"

const UNSAFE_NAME_CHARS = /[^A-Za-z0-9._-]/g

const FFMPEG_CANDIDATES = ["/usr/sbin/ffmpeg", "/usr/bin/ffmpeg", "/usr/local/bin/ffmpeg", "ffmpeg"]

const THUMBNAIL_TIMEOUT_MS = 15_000

interface ByteRange {
  start: number
  end: number
}

function headerString(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) return value[0]
  return value
}

function parseRange(header: string, size: number): ByteRange | "invalid" {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim())
  if (match === null) return "invalid"
  const rawStart = match[1] ?? ""
  const rawEnd = match[2] ?? ""
  if ((rawStart === "" && rawEnd === "") || size <= 0) return "invalid"
  if (rawStart === "") {
    const suffix = Number.parseInt(rawEnd, 10)
    if (!Number.isFinite(suffix) || suffix <= 0) return "invalid"
    const start = suffix >= size ? 0 : size - suffix
    return { start, end: size - 1 }
  }
  const start = Number.parseInt(rawStart, 10)
  if (!Number.isFinite(start) || start < 0 || start >= size) return "invalid"
  if (rawEnd === "") return { start, end: size - 1 }
  const end = Number.parseInt(rawEnd, 10)
  if (!Number.isFinite(end) || end < start) return "invalid"
  return { start, end: Math.min(end, size - 1) }
}

function headerFileName(file: string): string {
  const cleaned = path.basename(file).replace(UNSAFE_NAME_CHARS, "_").replace(/^\.+/, "")
  return cleaned === "" ? "media" : cleaned
}

export function contentDisposition(file: string): string {
  const meta = mediaMetaForFile(file)
  if (meta !== undefined) return namedContentDisposition(mediaDisposition(file), meta.displayName)
  return `${mediaDisposition(file)}; filename="${headerFileName(file)}"`
}

function applyMediaHeaders(response: ServerResponse): void {
  response.setHeader("x-content-type-options", "nosniff")
  response.setHeader("content-security-policy", MEDIA_POLICY)
}

function requestedThumbWidth(request: IncomingMessage): number | undefined {
  let url: URL
  try {
    url = new URL(request.url ?? "/", "http://127.0.0.1")
  } catch {
    return undefined
  }
  const raw = url.searchParams.get("w")
  if (raw === null) return undefined
  const width = Number(raw)
  return (MEDIA_THUMB_WIDTHS as readonly number[]).includes(width) ? width : undefined
}

function ffmpegCandidates(): string[] {
  const override = (process.env.CTRL_FFMPEG ?? "").trim()
  if (override !== "") return [override]
  return FFMPEG_CANDIDATES
}

function ffmpegOutcome(candidate: string, input: string, output: string, width: number): Promise<"ok" | "missing" | "failed"> {
  const args = [
    "-hide_banner",
    "-loglevel",
    "error",
    "-nostdin",
    "-y",
    "-i",
    input,
    "-vf",
    `scale='min(${width},iw)':-2`,
    "-frames:v",
    "1",
    "-c:v",
    "libwebp",
    "-quality",
    "82",
    "-f",
    "webp",
    output,
  ]
  let child: ReturnType<typeof spawn>
  try {
    child = spawn(candidate, args, { stdio: ["ignore", "ignore", "ignore"], windowsHide: true })
  } catch {
    return Promise.resolve("missing")
  }
  return new Promise((resolve) => {
    let settled = false
    const finish = (outcome: "ok" | "missing" | "failed"): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(outcome)
    }
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL")
      } catch {}
      finish("failed")
    }, THUMBNAIL_TIMEOUT_MS)
    child.once("error", (error: NodeJS.ErrnoException) => {
      finish(error.code === "ENOENT" || error.code === "EACCES" || error.code === "ENOEXEC" ? "missing" : "failed")
    })
    child.once("close", (code, signal) => {
      finish(code === 0 && signal === null ? "ok" : "failed")
    })
  })
}

async function generateThumbnail(
  source: string,
  sourceInfo: Stats,
  agentHome: string,
  name: string,
  width: number,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | undefined> {
  const directory = mediaThumbsDirForAgent(agentHome, env)
  const output = path.join(directory, `${name}.${width}.webp`)
  try {
    const cached = await stat(output)
    if (cached.isFile() && cached.size > 0 && cached.mtimeMs >= sourceInfo.mtimeMs) return output
  } catch {}
  try {
    await mkdir(directory, { recursive: true })
  } catch {
    return undefined
  }
  const temporary = `${output}.${process.pid}.${Date.now()}.${Math.floor(Math.random() * 1e9)}.tmp`
  for (const candidate of ffmpegCandidates()) {
    const outcome = await ffmpegOutcome(candidate, source, temporary, width)
    if (outcome === "missing") continue
    if (outcome === "failed") {
      await rm(temporary, { force: true }).catch(() => {})
      return undefined
    }
    try {
      const produced = await stat(temporary)
      if (!produced.isFile() || produced.size <= 0) throw new Error("empty thumbnail")
      await rename(temporary, output)
      return output
    } catch {
      await rm(temporary, { force: true }).catch(() => {})
      return undefined
    }
  }
  await rm(temporary, { force: true }).catch(() => {})
  return undefined
}

async function resolveThumbnail(
  target: string,
  sourceInfo: Stats,
  agentHome: string,
  name: string,
  width: number,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | undefined> {
  if (imageMimeType(target) === undefined) return undefined
  let bytes: Buffer
  try {
    bytes = await readFile(target)
  } catch {
    return undefined
  }
  const info = inspectImage(bytes)
  if (info === undefined || info.animated) return undefined
  return await generateThumbnail(target, sourceInfo, agentHome, name, width, env)
}

function modifiedSince(request: IncomingMessage, mtimeMs: number): boolean {
  const raw = request.headers["if-modified-since"]
  const value = Array.isArray(raw) ? raw[0] : raw
  if (typeof value !== "string" || value === "") return false
  const since = Date.parse(value)
  if (!Number.isFinite(since)) return false
  return Math.floor(mtimeMs / 1000) <= Math.floor(since / 1000)
}

function notModified(request: IncomingMessage, etag: string, mtimeMs: number): boolean {
  const header = request.headers["if-none-match"]
  if (header !== undefined) return etagMatches(header, etag)
  return modifiedSince(request, mtimeMs)
}

function openMediaStream(file: string, range?: ByteRange): Promise<ReadStream> {
  return new Promise((resolve, reject) => {
    const stream = createReadStream(file, range === undefined ? undefined : { start: range.start, end: range.end })
    const onError = (error: Error): void => reject(error)
    stream.once("error", onError)
    stream.once("open", () => {
      stream.removeListener("error", onError)
      resolve(stream)
    })
  })
}

async function streamOpened(response: ServerResponse, stream: ReturnType<typeof createReadStream>): Promise<void> {
  if (typeof response.write !== "function" || typeof response.once !== "function") {
    const chunks: Buffer[] = []
    for await (const chunk of stream) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    response.end(Buffer.concat(chunks))
    return
  }
  await new Promise<void>((resolve) => {
    let settled = false
    const finish = (): void => {
      if (settled) return
      settled = true
      response.off("close", onResponseClose)
      resolve()
    }
    const onResponseClose = (): void => {
      if (!stream.destroyed) stream.destroy()
      finish()
    }
    stream.once("error", (error) => {
      if (!response.headersSent) sendErrno(response, error)
      else response.destroy()
      finish()
    })
    stream.once("close", finish)
    response.once("close", onResponseClose)
    stream.pipe(response)
  })
}

async function resolveServedMedia(
  target: string,
  info: Stats,
  agentHome: string,
  decoded: string,
  request: IncomingMessage,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ served: string; servedInfo: Stats }> {
  let served = target
  const width = requestedThumbWidth(request)
  if (width !== undefined) {
    const thumbnail = await resolveThumbnail(target, info, agentHome, decoded, width, env)
    if (thumbnail !== undefined) served = thumbnail
  }
  if (served === target) return { served, servedInfo: info }
  try {
    return { served, servedInfo: await stat(served) }
  } catch {
    return { served: target, servedInfo: info }
  }
}

export async function serveMedia(
  request: IncomingMessage,
  response: ServerResponse,
  pathname: string,
  agentHome: string,
  env: NodeJS.ProcessEnv = process.env,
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
  if (target === undefined) { sendText(response, 404, "not found"); return }
  let info: Stats
  try {
    info = await stat(target)
  } catch (error) {
    sendErrno(response, error)
    return
  }
  if (!info.isFile()) { sendText(response, 404, "not found"); return }
  const { served, servedInfo } = await resolveServedMedia(target, info, agentHome, decoded, request, env)
  const etag = weakEtag(servedInfo.size, servedInfo.mtimeMs)
  const lastModified = servedInfo.mtime.toUTCString()
  const baseHeaders: Record<string, string | number> = {
    "accept-ranges": "bytes",
    "cache-control": IMAGE_CACHE_CONTROL,
    etag,
    "last-modified": lastModified,
  }
  if (notModified(request, etag, servedInfo.mtimeMs)) {
    response.writeHead(304, baseHeaders)
    response.end()
    return
  }
  const rangeHeader = headerString(request.headers.range)
  const range = rangeHeader === undefined ? undefined : parseRange(rangeHeader, servedInfo.size)
  if (range === "invalid") {
    response.writeHead(416, {
      ...baseHeaders,
      "content-range": `bytes */${servedInfo.size}`,
    })
    response.end()
    return
  }
  const start = range?.start ?? 0
  const end = range === undefined ? servedInfo.size - 1 : range.end
  const headers: Record<string, string | number> = {
    ...baseHeaders,
    "content-type": served === target ? mediaContentType(target) : "image/webp",
    "content-disposition": contentDisposition(target),
    "content-length": range === undefined ? servedInfo.size : end - start + 1,
  }
  if (range !== undefined) headers["content-range"] = `bytes ${start}-${end}/${servedInfo.size}`
  if (method === "HEAD") {
    response.writeHead(range === undefined ? 200 : 206, headers)
    response.end()
    return
  }
  let stream: ReadStream
  try {
    stream = await openMediaStream(served, range)
  } catch (error) {
    sendErrno(response, error)
    return
  }
  response.writeHead(range === undefined ? 200 : 206, headers)
  await streamOpened(response, stream)
}
