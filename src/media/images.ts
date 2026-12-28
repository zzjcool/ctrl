import { randomBytes } from "node:crypto"
import { mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs"
import path from "node:path"
import type { LlmClient, LlmCompleteRequest, LlmContentPart, LlmDelta, LlmMessage } from "../engine/durable.ts"
import { containedInclusive, realOrResolvedSync } from "../util/path.ts"
import { FALLBACK_MEDIA_EXTENSION, SERVABLE_EXTENSIONS } from "./extensions.ts"
import { IMAGE_MARKER, imageMarker, imageMarkerPaths, isViewImageNote } from "../shared/media-markers.ts"
import {
  imageOmittedPlaceholder,
  resolveImageKeepRecent,
  selectRetainedImages,
  withoutAttachmentMarkers,
} from "../shared/image-retention.ts"
import { utcStamp } from "../shared/strings.ts"
import { attachmentReferenceName, mediaMetaForFile, writeMediaMeta } from "./names.ts"

export { imageMarker, imageMarkerPaths }

export const MEDIA_DIR = "media"

export const MAX_IMAGE_BYTES = 5 * 1024 * 1024

export const IMAGE_CACHE_CONTROL = "public, max-age=31536000, immutable"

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

export const VIEW_ROOTS = ["/tmp"]

interface SavedImage {
  id: string
  path: string
  bytes: number
  originalName?: string
  displayName?: string
}

function mediaDir(agentHome: string): string {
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
  name?: string
}): SavedImage {
  const type = imageType(input.contentType)
  if (type === undefined) throw new Error(`unsupported image type: ${input.contentType ?? "(none)"}`)
  if (input.bytes.byteLength === 0) throw new Error("image body is empty")
  if (input.bytes.byteLength > MAX_IMAGE_BYTES) throw new Error(`image is over the ${MAX_IMAGE_BYTES}-byte limit`)
  const extension = safeMediaExtension(EXTENSION_BY_TYPE[type] as string)
  const saved = writeMedia(input.agentHome, extension, input.bytes, input.now)
  const meta = writeMediaMeta({
    agentHome: input.agentHome,
    storedName: path.basename(saved.path),
    rawName: input.name,
    extension,
    kind: "image",
    bytes: input.bytes.byteLength,
    ...(input.now === undefined ? {} : { now: input.now }),
  })
  return { ...saved, originalName: meta.originalName, displayName: meta.displayName }
}

export function mediaPath(agentHome: string, name: string): string | undefined {
  if (!MEDIA_NAME.test(name)) return undefined
  const directory = path.resolve(mediaDir(agentHome))
  const target = path.resolve(directory, name)
  return path.dirname(target) === directory ? target : undefined
}

type ImageReadFailure = "missing" | "denied" | "not-an-image" | "empty" | "too-large" | "unreadable"

type ImagePartRead = { ok: true; part: LlmContentPart } | { ok: false; reason: ImageReadFailure }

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

export function expandImageTextWithPolicy(
  text: string,
  keepImage: (file: string, ordinal: number) => boolean,
): string | LlmContentPart[] {
  const paths = imageMarkerPaths(text)
  if (paths.length === 0) return text
  const images: LlmContentPart[] = []
  const missing: string[] = []
  let ordinal = -1
  const replaced = text.replace(new RegExp(IMAGE_MARKER.source, "g"), (whole, raw: string) => {
    const file = String(raw ?? "").trim()
    if (file === "") return whole
    ordinal += 1
    if (!keepImage(file, ordinal)) return ` ${imageOmittedPlaceholder(file, "view_image")} `
    const meta = path.isAbsolute(file) ? mediaMetaForFile(file) : undefined
    if (!path.isAbsolute(file)) {
      missing.push(imageFailureMarker("missing", file))
      return " "
    }
    const read = readImagePart(file)
    if (read.ok) {
      images.push(read.part)
      if (meta !== undefined) missing.push(`[image attachment: ${attachmentReferenceName(meta)} (${file})]`)
    } else {
      const failure = imageFailureMarker(read.reason, file)
      missing.push(meta === undefined ? failure : `${failure} (${attachmentReferenceName(meta)})`)
    }
    return " "
  })
  const remainder = replaced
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

export function expandImageText(text: string): string | LlmContentPart[] {
  return expandImageTextWithPolicy(text, () => true)
}

export interface ImageRetentionOptions {
  env?: NodeJS.ProcessEnv
  keepRecent?: number | (() => number)
}

export function retentionCountOf(options: ImageRetentionOptions = {}): number {
  if (typeof options.keepRecent === "function") return options.keepRecent()
  if (typeof options.keepRecent === "number") return options.keepRecent
  return resolveImageKeepRecent(options.env)
}

function currentTurnStartIndex(messages: readonly LlmMessage[]): number {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index]?.role === "assistant") return index + 1
  }
  return 0
}

function latestUserIndex(messages: readonly LlmMessage[]): number {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message?.role !== "user") continue
    if (typeof message.content === "string" && isViewImageNote(message.content)) continue
    return index
  }
  return -1
}

function mergeAdjacentText(parts: LlmContentPart[]): LlmContentPart[] {
  const merged: LlmContentPart[] = []
  for (const part of parts) {
    const previous = merged[merged.length - 1]
    if (part.type === "text" && previous?.type === "text") {
      merged[merged.length - 1] = { type: "text", text: `${previous.text}\n${part.text}` }
      continue
    }
    merged.push(part)
  }
  return merged
}

export function withImageRetention(
  messages: readonly LlmMessage[],
  keepRecent: number,
  expandUserText: (
    text: string,
    keepImage: (file: string, ordinal: number) => boolean,
  ) => string | LlmContentPart[] = expandImageTextWithPolicy,
): LlmMessage[] {
  const turnStart = currentTurnStartIndex(messages)
  const latestUser = latestUserIndex(messages)
  const inCurrentTurn = (index: number): boolean => index >= turnStart || index === latestUser
  const occurrences: Array<{ messageIndex: number; currentTurn: boolean }> = []
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]
    if (message === undefined) continue
    if (typeof message.content === "string") {
      if (message.role !== "user") continue
      for (const match of message.content.matchAll(new RegExp(IMAGE_MARKER.source, "g"))) {
        if ((match[1] ?? "").trim() === "") continue
        occurrences.push({ messageIndex: index, currentTurn: inCurrentTurn(index) })
      }
      continue
    }
    for (const part of message.content) {
      if (part.type !== "image") continue
      occurrences.push({ messageIndex: index, currentTurn: inCurrentTurn(index) })
    }
  }
  if (occurrences.length === 0) {
    return messages.map((message, index) => {
      if (message.role !== "user" || typeof message.content !== "string") return message
      const expanded = expandUserText(message.content, () => false)
      if (typeof expanded === "string" && expanded === message.content) return message
      return { ...message, content: expanded }
    })
  }
  const kept = selectRetainedImages(occurrences, keepRecent)
  let cursor = 0
  return messages.map((message, index) => {
    if (typeof message.content === "string") {
      if (message.role !== "user") return message
      const markerCount = imageMarkerPaths(message.content).length
      const base = cursor
      cursor += markerCount
      const expanded = expandUserText(message.content, (_file, ordinal) => kept[base + ordinal] === true)
      if (typeof expanded === "string" && expanded === message.content) return message
      return { ...message, content: expanded }
    }
    let changed = false
    const parts: LlmContentPart[] = []
    for (const part of message.content) {
      if (part.type !== "image") {
        parts.push(part)
        continue
      }
      const keep = kept[cursor] === true
      cursor += 1
      if (keep) {
        parts.push(part)
        continue
      }
      changed = true
      parts.push({ type: "text", text: imageOmittedPlaceholder(part.mimeType, "view_image") })
    }
    if (!changed) return message
    return { ...message, content: mergeAdjacentText(parts) }
  })
}

export function omitAttachmentMarkersInMessages(messages: readonly LlmMessage[]): LlmMessage[] {
  return messages.map((message) => {
    if (typeof message.content === "string") {
      const next = withoutAttachmentMarkers(message.content)
      return next === message.content ? message : { ...message, content: next }
    }
    let changed = false
    const parts: LlmContentPart[] = []
    for (const part of message.content) {
      if (part.type === "text") {
        const next = withoutAttachmentMarkers(part.text)
        if (next !== part.text) changed = true
        parts.push(next === part.text ? part : { type: "text", text: next })
        continue
      }
      changed = true
      parts.push({ type: "text", text: imageOmittedPlaceholder(part.mimeType, "view_image") })
    }
    if (!changed) return message
    return { ...message, content: mergeAdjacentText(parts) }
  })
}

export function isSummarizationRequest(request: Pick<LlmCompleteRequest, "messages">): boolean {
  const first = request.messages[0]
  if (first?.role !== "system") return false
  const text =
    typeof first.content === "string"
      ? first.content
      : first.content
          .filter((part): part is { type: "text"; text: string } => part.type === "text")
          .map((part) => part.text)
          .join("")
  return text.trimStart().startsWith("You are a context summarization assistant.")
}

export function createImageLlm(base: LlmClient, options: ImageRetentionOptions = {}): LlmClient {
  const stream = base.completeStream
  const withImages = (request: LlmCompleteRequest): LlmCompleteRequest => ({
    ...request,
    messages: withImageRetention(request.messages, retentionCountOf(options)),
  })
  return {
    model: base.model,
    complete: (request) => base.complete(withImages(request)),
    ...(stream === undefined
      ? {}
      : { completeStream: (request: LlmCompleteRequest, onDelta: LlmDelta) => stream.call(base, withImages(request), onDelta) }),
  }
}

type ViewableImage = { path: string } | { error: string }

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
