import { readFileSync, statSync } from "node:fs"
import path from "node:path"
import type { LlmClient, LlmCompleteRequest, LlmContentPart, LlmDelta, LlmMessage } from "../engine/durable.ts"
import { VIDEO_EXTENSIONS, attachmentKind, bareExtension } from "./extensions.ts"
import type { AttachmentKind } from "./extensions.ts"
import { refineUploadTarget } from "./sniff.ts"
import {
  UNSUPPORTED_VIDEO_EXTENSIONS,
  VIDEO_MAX_BYTES,
  looksLikeVideo,
  videoExtensionForMime,
  videoMimeType,
} from "./video.ts"
import {
  MAX_IMAGE_BYTES,
  expandImageTextWithPolicy,
  imageMimeType,
  isSummarizationRequest,
  omitAttachmentMarkersInMessages,
  retentionCountOf,
  safeMediaExtension,
  withImageRetention,
  writeMedia,
} from "./images.ts"
import type { ImageRetentionOptions } from "./images.ts"
import { attachmentReferenceName, mediaMetaForFile, writeMediaMeta } from "./names.ts"
import type { MediaMetaRecord } from "./names.ts"

export { VIDEO_MAX_BYTES } from "./video.ts"

export const FILE_MAX_BYTES = 25 * 1024 * 1024

export const FILE_TEXT_MAX_BYTES = 256 * 1024

const FILE_MARKER = /\[file:([^\[\]\r\n]+)\]/g

const TEXT_CONTENT_TYPE = "text/plain; charset=utf-8"

const FALLBACK_CONTENT_TYPE = "application/octet-stream"

const MARKER_LINE = /[ \t]{2,}/g

interface SavedFile {
  id: string
  path: string
  bytes: number
  kind: AttachmentKind
  originalName: string
  displayName: string
}

interface MediaRepresentation {
  contentType: string
  disposition: "inline" | "attachment"
}

export class AttachmentError extends Error {
  readonly status: number
  readonly code: string | undefined
  readonly params: string[] | undefined
  constructor(status: number, message: string, code?: string, params?: string[]) {
    super(message)
    this.name = "AttachmentError"
    this.status = status
    this.code = code
    this.params = params
  }
}

export interface ResolvedUpload {
  extension: string
  kind: AttachmentKind
}

export function resolveFileUpload(name: string, contentType?: string): ResolvedUpload {
  const rawExtension = bareExtension(name)
  const header = typeof contentType === "string" ? contentType.split(";")[0]?.trim().toLowerCase() ?? "" : ""
  const declaredVideo = header.startsWith("video/")
  const mimeExtension = videoExtensionForMime(contentType)
  if (rawExtension !== undefined && UNSUPPORTED_VIDEO_EXTENSIONS.includes(rawExtension)) {
    throw new AttachmentError(415, `unsupported video format: ${rawExtension}`, "upload.unsupportedVideo", [`.${rawExtension}`])
  }
  if (declaredVideo && mimeExtension === undefined) {
    throw new AttachmentError(415, `unsupported video format: ${header}`, "upload.unsupportedVideo", [header])
  }
  let extension: string
  if (rawExtension !== undefined && VIDEO_EXTENSIONS.includes(rawExtension)) {
    extension = rawExtension
  } else if (mimeExtension !== undefined) {
    extension = mimeExtension
  } else {
    extension = safeMediaExtension(path.extname(name))
  }
  return { extension, kind: attachmentKind(extension) }
}

export function fileKindFor(name: string): AttachmentKind | undefined {
  const extension = bareExtension(name)
  return extension === undefined ? undefined : attachmentKind(extension)
}

export function fileMaxBytes(kind: AttachmentKind): number {
  if (kind === "image") return MAX_IMAGE_BYTES
  if (kind === "video") return VIDEO_MAX_BYTES
  return FILE_MAX_BYTES
}

export function saveFile(input: {
  agentHome: string
  name: string
  bytes: Buffer
  now?: Date
  contentType?: string
}): SavedFile {
  const resolved = resolveFileUpload(input.name, input.contentType)
  const { extension, kind } = refineUploadTarget(resolved, input.bytes.subarray(0, 64))
  if (input.bytes.byteLength === 0) throw new AttachmentError(400, "file body is empty", "upload.empty")
  const limit = fileMaxBytes(kind)
  if (input.bytes.byteLength > limit) {
    throw new AttachmentError(413, `file is over the ${limit}-byte limit`, "upload.tooLarge", [String(limit)])
  }
  const namedExtension = bareExtension(input.name)
  const strictMismatch =
    resolved.kind === "video" &&
    (namedExtension === "webm" || namedExtension === "ogv") &&
    resolved.extension !== extension
  if (kind === "video" && (strictMismatch || !looksLikeVideo(extension, input.bytes.subarray(0, 12)))) {
    throw new AttachmentError(415, "invalid video content", "upload.invalidVideo")
  }
  const saved = writeMedia(input.agentHome, extension, input.bytes, input.now)
  const meta = writeMediaMeta({
    agentHome: input.agentHome,
    storedName: path.basename(saved.path),
    rawName: input.name,
    extension,
    kind,
    bytes: input.bytes.byteLength,
    ...(input.contentType === undefined ? {} : { contentType: input.contentType }),
    ...(input.now === undefined ? {} : { now: input.now }),
  })
  return { ...saved, kind, originalName: meta.originalName, displayName: meta.displayName }
}

export function mediaRepresentation(file: string): MediaRepresentation {
  const extension = bareExtension(path.basename(file))
  const kind: AttachmentKind = extension === undefined ? "binary" : attachmentKind(extension)
  if (kind === "image") {
    const image = imageMimeType(file)
    if (image !== undefined) return { contentType: image, disposition: "inline" }
  }
  if (kind === "video" && extension !== undefined) {
    const mime = videoMimeType(extension)
    if (mime !== undefined) return { contentType: mime, disposition: "inline" }
  }
  return {
    contentType: kind === "text" ? TEXT_CONTENT_TYPE : FALLBACK_CONTENT_TYPE,
    disposition: "attachment",
  }
}

export function mediaContentType(file: string): string {
  return mediaRepresentation(file).contentType
}

export function mediaDisposition(file: string): "inline" | "attachment" {
  return mediaRepresentation(file).disposition
}

export function readTextPart(file: string): LlmContentPart | string {
  const meta = mediaMetaForFile(file)
  const originalName = meta?.originalName ?? path.basename(file)
  const extension = bareExtension(originalName) ?? bareExtension(path.basename(file))
  const isVideo = extension !== undefined && VIDEO_EXTENSIONS.includes(extension)
  let info: ReturnType<typeof statSync>
  try {
    info = statSync(file)
  } catch {
    return `[file missing: ${file}]`
  }
  if (!info.isFile()) return `[file missing: ${file}]`
  if (isVideo) {
    if (meta !== undefined) return `[video attachment: ${attachmentReferenceName(meta)} (${file}, ${info.size} bytes)]`
    return `[video attachment: ${file} (${info.size} bytes)]`
  }
  if (info.size <= 0) return `[file missing: ${file}]`
  const kind = extension === undefined ? "binary" : attachmentKind(extension)
  if (kind !== "text") {
    const label = meta === undefined ? file : `${attachmentReferenceName(meta)} (${file})`
    const suffix = extension === undefined ? "binary" : `${kind}, .${extension}`
    return `[file attachment: ${label} (${info.size} bytes, ${suffix})]`
  }
  if (info.size > FILE_TEXT_MAX_BYTES) return meta === undefined ? `[file too large: ${file}]` : `[file too large: ${attachmentReferenceName(meta)} (${file})]`
  let text: string
  try {
    text = readFileSync(file, "utf8")
  } catch {
    return `[file missing: ${file}]`
  }
  if (meta === undefined) return { type: "text", text: `--- ${originalName} ---\n${text}` }
  return { type: "text", text: `--- ${originalName} ---\npath: ${file}\n${text}` }
}
function fileMarkerPaths(text: string): string[] {
  const paths: string[] = []
  for (const match of text.matchAll(FILE_MARKER)) {
    const raw = (match[1] ?? "").trim()
    if (raw !== "") paths.push(raw)
  }
  return paths
}

function expandFileText(text: string): string | LlmContentPart[] {
  const paths = fileMarkerPaths(text)
  if (paths.length === 0) return text
  const files: LlmContentPart[] = []
  const notes: string[] = []
  for (const file of paths) {
    const part = path.isAbsolute(file) ? readTextPart(file) : `[file missing: ${file}]`
    if (typeof part === "string") notes.push(part)
    else files.push(part)
  }
  const remainder = text
    .replace(FILE_MARKER, " ")
    .split("\n")
    .map((line) => line.replace(MARKER_LINE, " ").trim())
    .filter((line) => line !== "")
    .join("\n")
  const prose = [remainder, ...notes].filter((line) => line !== "").join("\n")
  const parts: LlmContentPart[] = []
  if (prose !== "") parts.push({ type: "text", text: prose })
  parts.push(...files)
  return parts
}

export function expandAttachmentTextWithPolicy(
  text: string,
  keepImage: (file: string, ordinal: number) => boolean,
): string | LlmContentPart[] {
  const images = expandImageTextWithPolicy(text, keepImage)
  if (typeof images === "string") return expandFileText(images)
  const parts: LlmContentPart[] = []
  for (const part of images) {
    if (part.type !== "text") {
      parts.push(part)
      continue
    }
    const files = expandFileText(part.text)
    if (typeof files === "string") {
      if (files !== "") parts.push({ type: "text", text: files })
      continue
    }
    parts.push(...files)
  }
  return parts
}

export function expandAttachmentText(text: string): string | LlmContentPart[] {
  return expandAttachmentTextWithPolicy(text, () => true)
}

export function withAttachmentParts(message: LlmMessage): LlmMessage {
  if (message.role !== "user" || typeof message.content !== "string") return message
  const content = expandAttachmentText(message.content)
  return typeof content === "string" ? message : { ...message, content }
}

export function createAttachmentLlm(base: LlmClient, options: ImageRetentionOptions = {}): LlmClient {
  const stream = base.completeStream
  const withAttachments = (request: LlmCompleteRequest): LlmCompleteRequest => {
    if (isSummarizationRequest(request)) {
      return { ...request, messages: omitAttachmentMarkersInMessages(request.messages) }
    }
    const messages = withImageRetention(
      request.messages,
      retentionCountOf(options),
      (text, keepImage) => expandAttachmentTextWithPolicy(text, keepImage),
    )
    return { ...request, messages }
  }
  return {
    model: base.model,
    complete: (request) => base.complete(withAttachments(request)),
    ...(stream === undefined
      ? {}
      : {
          completeStream: (request: LlmCompleteRequest, onDelta: LlmDelta) =>
            stream.call(base, withAttachments(request), onDelta),
        }),
  }
}
