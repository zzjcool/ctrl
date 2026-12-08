import { randomBytes } from "node:crypto"
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import path from "node:path"
import type { LlmClient, LlmCompleteRequest, LlmContentPart, LlmDelta, LlmMessage } from "../engine/durable.ts"
import { attachmentKind, bareExtension, blockedExtension } from "./extensions.ts"
import type { AttachmentKind } from "./extensions.ts"
import { MAX_IMAGE_BYTES, expandImageText, imageMimeType, mediaDir, mediaStamp } from "./images.ts"

export const FILE_MAX_BYTES = 25 * 1024 * 1024

export const FILE_TEXT_MAX_BYTES = 256 * 1024

export const FILE_MARKER = /\[file:([^\[\]\r\n]+)\]/g

const TEXT_CONTENT_TYPE = "text/plain; charset=utf-8"

const FALLBACK_CONTENT_TYPE = "application/octet-stream"

const MARKER_LINE = /[ \t]{2,}/g

export interface SavedFile {
  id: string
  path: string
  bytes: number
  kind: AttachmentKind
}

export function fileKindFor(name: string): AttachmentKind | undefined {
  const extension = bareExtension(name)
  return extension === undefined ? undefined : attachmentKind(extension)
}

export function fileMaxBytes(kind: AttachmentKind): number {
  return kind === "image" ? MAX_IMAGE_BYTES : FILE_MAX_BYTES
}

export function saveFile(input: { agentHome: string; name: string; bytes: Buffer; now?: Date }): SavedFile {
  const extension = bareExtension(input.name)
  if (extension === undefined) throw new Error(`unsupported file extension: ${input.name || "(none)"}`)
  const kind = attachmentKind(extension)
  if (input.bytes.byteLength === 0) throw new Error("file body is empty")
  const limit = fileMaxBytes(kind)
  if (input.bytes.byteLength > limit) throw new Error(`file is over the ${limit}-byte limit`)
  const directory = mediaDir(input.agentHome)
  mkdirSync(directory, { recursive: true })
  const id = `${mediaStamp(input.now ?? new Date())}-${randomBytes(3).toString("hex")}`
  const target = path.join(directory, `${id}.${extension}`)
  writeFileSync(target, input.bytes)
  return { id, path: target, bytes: input.bytes.byteLength, kind }
}

export function mediaContentType(file: string): string {
  const image = imageMimeType(file)
  if (image !== undefined) return image
  const extension = bareExtension(path.basename(file))
  if (extension === undefined || blockedExtension(extension)) return FALLBACK_CONTENT_TYPE
  return attachmentKind(extension) === "text" ? TEXT_CONTENT_TYPE : FALLBACK_CONTENT_TYPE
}

export function readTextPart(file: string): LlmContentPart | string {
  const extension = bareExtension(path.basename(file))
  if (extension === undefined || attachmentKind(extension) !== "text") return `[file missing: ${file}]`
  let info: ReturnType<typeof statSync>
  try {
    info = statSync(file)
  } catch {
    return `[file missing: ${file}]`
  }
  if (!info.isFile() || info.size <= 0) return `[file missing: ${file}]`
  if (info.size > FILE_TEXT_MAX_BYTES) return `[file too large: ${file}]`
  let text: string
  try {
    text = readFileSync(file, "utf8")
  } catch {
    return `[file missing: ${file}]`
  }
  return { type: "text", text: `--- ${path.basename(file)} ---\n${text}` }
}

export function fileMarkerPaths(text: string): string[] {
  const paths: string[] = []
  for (const match of text.matchAll(FILE_MARKER)) {
    const raw = (match[1] ?? "").trim()
    if (raw !== "") paths.push(raw)
  }
  return paths
}

export function expandFileText(text: string): string | LlmContentPart[] {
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

export function expandAttachmentText(text: string): string | LlmContentPart[] {
  const images = expandImageText(text)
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

export function withAttachmentParts(message: LlmMessage): LlmMessage {
  if (message.role !== "user" || typeof message.content !== "string") return message
  const content = expandAttachmentText(message.content)
  return typeof content === "string" ? message : { ...message, content }
}

export function createAttachmentLlm(base: LlmClient): LlmClient {
  const stream = base.completeStream
  const withAttachments = (request: LlmCompleteRequest): LlmCompleteRequest => ({
    ...request,
    messages: request.messages.map(withAttachmentParts),
  })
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
