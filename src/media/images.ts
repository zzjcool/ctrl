import { randomBytes } from "node:crypto"
import { mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs"
import path from "node:path"
import type { LlmClient, LlmCompleteRequest, LlmContentPart, LlmDelta, LlmMessage } from "../engine/durable.ts"
import { containedInclusive, realOrResolvedSync } from "../util/path.ts"
import { FALLBACK_MEDIA_EXTENSION, SERVABLE_EXTENSIONS } from "./extensions.ts"
import { utcStamp } from "../shared/strings.ts"

export const MEDIA_DIR = "media"

export const MAX_IMAGE_BYTES = 5 * 1024 * 1024

export const IMAGE_CACHE_CONTROL = "max-age=31536000"

const MIME_BY_EXTENSION: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
}

const EXTENSION_BY_TYPE: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
}

const MEDIA_NAME = new RegExp(`^\\d{8}T\\d{6}Z-[0-9a-f]{6}\\.(${SERVABLE_EXTENSIONS.join("|")})$`)

const IMAGE_MARKER = /\[image:([^\[\]\r\n]+)\]/g

export const VIEW_ROOTS = ["/tmp"]

export interface SavedImage {
  id: string
  path: string
  bytes: number
}

export function mediaDir(agentHome: string): string {
  return path.join(agentHome, MEDIA_DIR)
}

export function imageType(contentType: string | undefined): string | undefined {
  if (typeof contentType !== "string") return undefined
  const bare = contentType.split(";")[0]?.trim().toLowerCase() ?? ""
  return EXTENSION_BY_TYPE[bare] === undefined ? undefined : bare
}

export function imageMimeType(file: string): string | undefined {
  return MIME_BY_EXTENSION[path.extname(file).toLowerCase()]
}

export function safeMediaExtension(extension: string): string {
  const bare = extension.trim().toLowerCase().replace(/^\.+/, "")
  return SERVABLE_EXTENSIONS.includes(bare) ? bare : FALLBACK_MEDIA_EXTENSION
}

export function imageMarker(file: string): string {
  return `[image:${file}]`
}

export function mediaStamp(date: Date): string {
  return utcStamp(date)
}

export function writeMedia(agentHome: string, extension: string, bytes: Buffer, now: Date | undefined): SavedImage {
  const directory = mediaDir(agentHome)
  mkdirSync(directory, { recursive: true })
  const id = `${mediaStamp(now ?? new Date())}-${randomBytes(3).toString("hex")}`
  const target = path.join(directory, `${id}.${extension}`)
  writeFileSync(target, bytes)
  return { id, path: target, bytes: bytes.byteLength }
}

export function saveImage(input: {
  agentHome: string
  contentType: string | undefined
  bytes: Buffer
  now?: Date
}): SavedImage {
  const type = imageType(input.contentType)
  if (type === undefined) throw new Error(`unsupported image type: ${input.contentType ?? "(none)"}`)
  if (input.bytes.byteLength === 0) throw new Error("image body is empty")
  if (input.bytes.byteLength > MAX_IMAGE_BYTES) throw new Error(`image is over the ${MAX_IMAGE_BYTES}-byte limit`)
  const extension = safeMediaExtension(EXTENSION_BY_TYPE[type] as string)
  return writeMedia(input.agentHome, extension, input.bytes, input.now)
}

export function mediaPath(agentHome: string, name: string): string | undefined {
  if (!MEDIA_NAME.test(name)) return undefined
  const directory = path.resolve(mediaDir(agentHome))
  const target = path.resolve(directory, name)
  return path.dirname(target) === directory ? target : undefined
}

export type ImageReadFailure = "missing" | "denied" | "not-an-image" | "empty" | "too-large" | "unreadable"

export type ImagePartRead = { ok: true; part: LlmContentPart } | { ok: false; reason: ImageReadFailure }

const IMAGE_ERRNO_REASON: Record<string, ImageReadFailure> = {
  ENOENT: "missing",
  ENOTDIR: "missing",
  ELOOP: "missing",
  EACCES: "denied",
  EPERM: "denied",
}

const IMAGE_FAILURE_MARKER: Record<ImageReadFailure, (file: string) => string> = {
  missing: (file) => `[image missing: ${file}]`,
  denied: (file) => `[image unreadable: ${file} (permission denied)]`,
  "not-an-image": (file) => `[image not an image: ${file}]`,
  empty: (file) => `[image empty: ${file}]`,
  "too-large": (file) => `[image too large: ${file}]`,
  unreadable: (file) => `[image unreadable: ${file}]`,
}

function imageReadFailure(error: unknown): ImageReadFailure {
  const code = typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined
  return typeof code === "string" ? (IMAGE_ERRNO_REASON[code] ?? "unreadable") : "unreadable"
}

export function imageFailureMarker(reason: ImageReadFailure, file: string): string {
  return IMAGE_FAILURE_MARKER[reason](file)
}

export function readImagePart(file: string): ImagePartRead {
  const mimeType = imageMimeType(file)
  if (mimeType === undefined) return { ok: false, reason: "not-an-image" }
  let size: number
  try {
    const info = statSync(file)
    if (!info.isFile()) return { ok: false, reason: "not-an-image" }
    size = info.size
  } catch (error) {
    return { ok: false, reason: imageReadFailure(error) }
  }
  if (size === 0) return { ok: false, reason: "empty" }
  if (size > MAX_IMAGE_BYTES) return { ok: false, reason: "too-large" }
  let data: Buffer
  try {
    data = readFileSync(file)
  } catch (error) {
    return { ok: false, reason: imageReadFailure(error) }
  }
  if (data.byteLength === 0) return { ok: false, reason: "empty" }
  if (data.byteLength > MAX_IMAGE_BYTES) return { ok: false, reason: "too-large" }
  return { ok: true, part: { type: "image", mimeType, dataBase64: data.toString("base64") } }
}

export function imageMarkerPaths(text: string): string[] {
  const paths: string[] = []
  for (const match of text.matchAll(IMAGE_MARKER)) {
    const raw = (match[1] ?? "").trim()
    if (raw !== "") paths.push(raw)
  }
  return paths
}

export function expandImageText(text: string): string | LlmContentPart[] {
  const paths = imageMarkerPaths(text)
  if (paths.length === 0) return text
  const images: LlmContentPart[] = []
  const missing: string[] = []
  for (const file of paths) {
    if (!path.isAbsolute(file)) {
      missing.push(imageFailureMarker("missing", file))
      continue
    }
    const read = readImagePart(file)
    if (read.ok) images.push(read.part)
    else missing.push(imageFailureMarker(read.reason, file))
  }
  const remainder = text
    .replace(IMAGE_MARKER, " ")
    .split("\n")
    .map((line) => line.replace(/[ \t]{2,}/g, " ").trim())
    .filter((line) => line !== "")
    .join("\n")
  const prose = [remainder, ...missing].filter((line) => line !== "").join("\n")
  const parts: LlmContentPart[] = []
  if (prose !== "") parts.push({ type: "text", text: prose })
  parts.push(...images)
  return parts
}

export function withImageParts(message: LlmMessage): LlmMessage {
  if (message.role !== "user" || typeof message.content !== "string") return message
  const content = expandImageText(message.content)
  return typeof content === "string" ? message : { ...message, content }
}

export function createImageLlm(base: LlmClient): LlmClient {
  const stream = base.completeStream
  const withImages = (request: LlmCompleteRequest): LlmCompleteRequest => ({
    ...request,
    messages: request.messages.map(withImageParts),
  })
  return {
    model: base.model,
    complete: (request) => base.complete(withImages(request)),
    ...(stream === undefined
      ? {}
      : { completeStream: (request: LlmCompleteRequest, onDelta: LlmDelta) => stream.call(base, withImages(request), onDelta) }),
  }
}

export type ViewableImage = { path: string } | { error: string }

function resolvedThroughExisting(target: string): string {
  let current = target
  const missing: string[] = []
  for (;;) {
    try {
      const real = realpathSync(current)
      return missing.length === 0 ? real : path.join(real, ...missing)
    } catch {
      const parent = path.dirname(current)
      if (parent === current) return path.resolve(target)
      missing.unshift(path.basename(current))
      current = parent
    }
  }
}

export function viewableImage(raw: string, agentHome: string): ViewableImage {
  if (raw === "") return { error: "view_image requires path" }
  if (!path.isAbsolute(raw)) return { error: `view_image needs an absolute path: ${raw}` }
  const target = path.resolve(raw)
  let real: string | undefined
  try {
    real = realpathSync(target)
  } catch {
    real = undefined
  }
  const probe = real ?? resolvedThroughExisting(target)
  const roots = [agentHome, ...VIEW_ROOTS]
  const allowed = roots.some((root) => containedInclusive(realOrResolvedSync(root), probe))
  if (!allowed) {
    return { error: `view_image refuses ${target}: it must live under ${path.resolve(agentHome)} or /tmp` }
  }
  if (real === undefined) return { error: `view_image cannot read ${target}: no such file` }
  const mimeType = imageMimeType(target)
  if (mimeType === undefined) return { error: `view_image refuses ${target}: only PNG, JPEG and WebP are supported` }
  let size: number
  try {
    const info = statSync(real)
    if (!info.isFile()) return { error: `view_image cannot read ${target}: it is not a file` }
    size = info.size
  } catch {
    return { error: `view_image cannot read ${target}: no such file` }
  }
  if (size <= 0) return { error: `view_image cannot read ${target}: the file is empty` }
  if (size > MAX_IMAGE_BYTES) {
    return { error: `view_image refuses ${target}: ${size} bytes is over the ${MAX_IMAGE_BYTES}-byte limit` }
  }
  return { path: target }
}
