import { randomBytes } from "node:crypto"
import { mkdirSync } from "node:fs"
import { open, rename, unlink } from "node:fs/promises"
import type { IncomingMessage } from "node:http"
import path from "node:path"
import type { AttachmentKind } from "../media/extensions.ts"
import { AttachmentError, fileMaxBytes, resolveFileUpload } from "../media/files.ts"
import type { ResolvedUpload } from "../media/files.ts"
import { MEDIA_DIR, mediaStamp } from "../media/images.ts"
import { writeMediaMeta } from "../media/names.ts"
import { refineUploadTarget } from "../media/sniff.ts"
import { looksLikeVideo } from "../media/video.ts"
import { HttpError } from "./http.ts"

export interface SavedUpload {
  id: string
  path: string
  bytes: number
  kind: AttachmentKind
  originalName: string
  displayName: string
}

export interface UploadOptions {
  agentHome: string
  name: string
  contentType?: string
}

interface StreamedUpload {
  target: ResolvedUpload
  head: Buffer
  bytes: number
}

const HEAD_BYTES = 64

async function readHead(file: string): Promise<Buffer> {
  const handle = await open(file, "r")
  try {
    const buffer = Buffer.alloc(12)
    const { bytesRead } = await handle.read(buffer, 0, 12, 0)
    return buffer.subarray(0, bytesRead)
  } finally {
    await handle.close()
  }
}

function uploadFailure(error: unknown): never {
  if (error instanceof AttachmentError) {
    const body: Record<string, unknown> = { code: error.code ?? "upload.invalid" }
    if (error.params !== undefined) body.params = error.params
    throw new HttpError(error.status, error.message, body)
  }
  throw error
}

function resolveUploadTarget(options: UploadOptions): ResolvedUpload {
  try {
    return resolveFileUpload(options.name, options.contentType)
  } catch (error) {
    return uploadFailure(error)
  }
}

function initialLimit(target: ResolvedUpload): number {
  if (target.kind === "image") return fileMaxBytes("image")
  if (target.kind === "video" || target.extension === "bin") return fileMaxBytes("video")
  return fileMaxBytes(target.kind)
}

function tooLargeError(limit: number): HttpError {
  return new HttpError(413, `file is over the ${limit}-byte limit`, {
    code: "upload.tooLarge",
    params: [String(limit)],
  })
}

function collectHead(store: Buffer, length: number, chunk: Buffer): number {
  if (length >= HEAD_BYTES) return length
  const take = Math.min(HEAD_BYTES - length, chunk.byteLength)
  chunk.copy(store, length, 0, take)
  return length + take
}

async function streamUpload(
  request: IncomingMessage,
  tempPath: string,
  initial: ResolvedUpload,
): Promise<StreamedUpload> {
  const store = Buffer.alloc(HEAD_BYTES)
  let headLength = 0
  let target = initial
  let limit = initialLimit(target)
  let refined = false
  let bytes = 0
  const handle = await open(tempPath, "wx")
  try {
    for await (const chunk of request) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string)
      const next = bytes + buffer.byteLength
      headLength = collectHead(store, headLength, buffer)
      if (!refined && headLength >= HEAD_BYTES) {
        target = refineUploadTarget(target, store.subarray(0, headLength))
        limit = fileMaxBytes(target.kind)
        refined = true
      }
      if (next > limit) throw tooLargeError(limit)
      await handle.write(buffer)
      bytes = next
    }
  } finally {
    await handle.close()
  }
  const head = store.subarray(0, headLength)
  if (!refined) {
    target = refineUploadTarget(target, head)
    limit = fileMaxBytes(target.kind)
  }
  if (bytes > limit) throw tooLargeError(limit)
  return { target, head, bytes }
}

export async function saveUploadedFile(request: IncomingMessage, options: UploadOptions): Promise<SavedUpload> {
  const initial = resolveUploadTarget(options)
  const preflight = initialLimit(initial)
  const declared = Number.parseInt(String(request.headers?.["content-length"] ?? ""), 10)
  if (Number.isFinite(declared) && declared > preflight) throw tooLargeError(preflight)
  const directory = path.join(options.agentHome, MEDIA_DIR)
  mkdirSync(directory, { recursive: true })
  const tempPath = path.join(directory, `.upload-${randomBytes(6).toString("hex")}.tmp`)
  try {
    const streamed = await streamUpload(request, tempPath, initial)
    const { target, head, bytes } = streamed
    if (bytes === 0) throw new HttpError(400, "file body is empty", { code: "upload.empty" })
    if (target.kind === "video") {
      const validationHead = head.byteLength >= 12 ? head.subarray(0, 12) : await readHead(tempPath)
      if (!looksLikeVideo(target.extension, validationHead)) {
        throw new HttpError(415, "invalid video content", { code: "upload.invalidVideo" })
      }
    }
    const id = `${mediaStamp(new Date())}-${randomBytes(3).toString("hex")}`
    const finalPath = path.join(directory, `${id}.${target.extension}`)
    await rename(tempPath, finalPath)
    const meta = writeMediaMeta({
      agentHome: options.agentHome,
      storedName: path.basename(finalPath),
      rawName: options.name,
      extension: target.extension,
      kind: target.kind,
      bytes,
      ...(options.contentType === undefined ? {} : { contentType: options.contentType }),
    })
    return { id, path: finalPath, bytes, kind: target.kind, originalName: meta.originalName, displayName: meta.displayName }
  } catch (error) {
    await unlink(tempPath).catch(() => undefined)
    throw error
  }
}
