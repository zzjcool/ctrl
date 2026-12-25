import { randomBytes } from "node:crypto"
import { mkdirSync } from "node:fs"
import { open, rename, unlink } from "node:fs/promises"
import type { IncomingMessage } from "node:http"
import path from "node:path"
import type { AttachmentKind } from "../media/extensions.ts"
import { AttachmentError, fileMaxBytes, resolveFileUpload } from "../media/files.ts"
import { MEDIA_DIR, mediaStamp } from "../media/images.ts"
import { looksLikeVideo } from "../media/video.ts"
import { HttpError } from "./http.ts"

export interface SavedUpload {
  id: string
  path: string
  bytes: number
  kind: AttachmentKind
}

export interface UploadOptions {
  agentHome: string
  name: string
  contentType?: string
}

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

export async function saveUploadedFile(request: IncomingMessage, options: UploadOptions): Promise<SavedUpload> {
  let extension: string
  let kind: AttachmentKind
  try {
    const target = resolveFileUpload(options.name, options.contentType)
    extension = target.extension
    kind = target.kind
  } catch (error) {
    if (error instanceof AttachmentError) throw new HttpError(error.status, error.message)
    throw error
  }
  const limit = fileMaxBytes(kind)
  const declared = Number.parseInt(String(request.headers?.["content-length"] ?? ""), 10)
  if (Number.isFinite(declared) && declared > limit) {
    throw new HttpError(413, `file is over the ${limit}-byte limit`)
  }
  const directory = path.join(options.agentHome, MEDIA_DIR)
  mkdirSync(directory, { recursive: true })
  const tempPath = path.join(directory, `.upload-${randomBytes(6).toString("hex")}.tmp`)
  let bytes = 0
  try {
    const handle = await open(tempPath, "wx")
    try {
      for await (const chunk of request) {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string)
        bytes += buffer.byteLength
        if (bytes > limit) throw new HttpError(413, `file is over the ${limit}-byte limit`)
        await handle.write(buffer)
      }
    } finally {
      await handle.close()
    }
    if (bytes === 0) throw new HttpError(400, "file body is empty")
    if (kind === "video") {
      const head = await readHead(tempPath)
      if (!looksLikeVideo(extension, head)) throw new HttpError(415, "invalid video content")
    }
    const id = `${mediaStamp(new Date())}-${randomBytes(3).toString("hex")}`
    const finalPath = path.join(directory, `${id}.${extension}`)
    await rename(tempPath, finalPath)
    return { id, path: finalPath, bytes, kind }
  } catch (error) {
    await unlink(tempPath).catch(() => undefined)
    throw error
  }
}
