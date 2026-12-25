import assert from "node:assert/strict"
import { mkdtempSync, readdirSync, readFileSync } from "node:fs"
import type { IncomingMessage } from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import { Readable } from "node:stream"
import { test } from "node:test"
import { VIDEO_EXTENSIONS } from "../../src/media/extensions.ts"
import { AttachmentError, resolveFileUpload } from "../../src/media/files.ts"
import {
  VIDEO_MIME_BY_EXTENSION,
  VIDEO_MIME_TYPES,
  looksLikeVideo,
  videoExtensionForMime,
  videoMimeType,
} from "../../src/media/video.ts"
import { saveUploadedFile } from "../../src/server/file-upload.ts"
import { rmTreeSync } from "../support/scratch.ts"

const MP4_BYTES = Buffer.concat([
  Buffer.from([0, 0, 0, 0x18]),
  Buffer.from("ftypisom"),
  Buffer.from([0, 0, 2, 0]),
  Buffer.from("isomiso2mp41"),
  Buffer.from("video-body"),
])

const WEBM_BYTES = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.from("webm-body")])

function workspace(): string {
  return mkdtempSync(path.join(tmpdir(), "ctrl-video-media-"))
}

function uploadRequest(chunks: Array<Buffer | string>, headers: Record<string, string> = {}): IncomingMessage {
  return Object.assign(Readable.from(chunks), { method: "POST", headers, socket: {} }) as unknown as IncomingMessage
}

function uploadDirs(home: string): string[] {
  try {
    return readdirSync(path.join(home, "media")).sort()
  } catch {
    return []
  }
}

test("video mime types map both ways and unknown video types stay unknown", () => {
  assert.deepEqual(VIDEO_MIME_TYPES, VIDEO_MIME_BY_EXTENSION)
  assert.deepEqual(VIDEO_EXTENSIONS, ["mp4", "m4v", "mov", "webm", "3gp", "ogv"])
  assert.equal(videoMimeType("mp4"), "video/mp4")
  assert.equal(videoMimeType(".M4V"), "video/x-m4v")
  assert.equal(videoMimeType("mov"), "video/quicktime")
  assert.equal(videoMimeType("webm"), "video/webm")
  assert.equal(videoMimeType("3gp"), "video/3gpp")
  assert.equal(videoMimeType("ogv"), "video/ogg")
  assert.equal(videoMimeType("avi"), undefined)
  for (const extension of VIDEO_EXTENSIONS) {
    assert.equal(videoExtensionForMime(VIDEO_MIME_BY_EXTENSION[extension]), extension)
  }
  assert.equal(videoExtensionForMime("VIDEO/MP4; codecs=avc1"), "mp4")
  assert.equal(videoExtensionForMime("video/x-msvideo"), undefined)
  assert.equal(videoExtensionForMime("video/x-matroska"), undefined)
  assert.equal(videoExtensionForMime("text/plain"), undefined)
  assert.equal(videoExtensionForMime(undefined), undefined)
})

test("video magic accepts each supported container and rejects mismatches", () => {
  assert.equal(looksLikeVideo("mp4", Buffer.from([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70])), true)
  assert.equal(looksLikeVideo("m4v", MP4_BYTES.subarray(0, 12)), true)
  assert.equal(looksLikeVideo("3gp", MP4_BYTES.subarray(0, 12)), true)
  assert.equal(looksLikeVideo("mp4", Buffer.from("xxxxxxxxftyp")), false)
  assert.equal(looksLikeVideo("mp4", Buffer.from([0, 0, 0, 0x18])), false)
  for (const box of ["ftyp", "moov", "mdat", "wide", "free", "skip"]) {
    const head = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from(box), Buffer.alloc(4)])
    assert.equal(looksLikeVideo("mov", head), true, box)
  }
  const badBox = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from("junk"), Buffer.alloc(4)])
  assert.equal(looksLikeVideo("mov", badBox), false)
  assert.equal(looksLikeVideo("webm", WEBM_BYTES.subarray(0, 12)), true)
  assert.equal(looksLikeVideo("webm", Buffer.from([0, 0, 0, 0])), false)
  assert.equal(looksLikeVideo("ogv", Buffer.from("OggS\0\0\0\0")), true)
  assert.equal(looksLikeVideo("ogv", Buffer.from("OggX\0\0\0\0")), false)
  assert.equal(looksLikeVideo("avi", Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(8)])), false)
  assert.equal(looksLikeVideo("mp4", Buffer.alloc(0)), false)
})

test("file extension resolution uses video mime fallback and rejects unsupported video", () => {
  assert.deepEqual(resolveFileUpload("clip.mp4"), { extension: "mp4", kind: "video" })
  assert.deepEqual(resolveFileUpload("clip.WEBM", "video/webm"), { extension: "webm", kind: "video" })
  assert.deepEqual(resolveFileUpload("clip", "video/mp4"), { extension: "mp4", kind: "video" })
  assert.deepEqual(resolveFileUpload("clip.tmp", "video/quicktime"), { extension: "mov", kind: "video" })
  assert.deepEqual(resolveFileUpload("notes.md", "text/plain"), { extension: "md", kind: "text" })
  for (const name of ["clip.avi", "clip.mkv", "clip.flv", "clip.wmv", "clip.mpg", "clip.mpeg", "clip.rmvb"]) {
    assert.throws(
      () => resolveFileUpload(name),
      (error: unknown) =>
        error instanceof AttachmentError && error.status === 415 && /unsupported video format/.test(error.message),
      name,
    )
  }
  assert.throws(
    () => resolveFileUpload("clip.mp4", "video/x-msvideo"),
    (error: unknown) =>
      error instanceof AttachmentError && error.status === 415 && /unsupported video format/.test(error.message),
  )
  assert.throws(
    () => resolveFileUpload("clip", "video/x-matroska"),
    (error: unknown) =>
      error instanceof AttachmentError && error.status === 415 && /unsupported video format/.test(error.message),
  )
})

test("saveUploadedFile streams a valid video to a stamped media file with no temp residue", async () => {
  const home = workspace()
  try {
    const request = uploadRequest([MP4_BYTES.subarray(0, 10), MP4_BYTES.subarray(10)])
    const saved = await saveUploadedFile(request, { agentHome: home, name: "clip.mp4", contentType: "video/mp4" })
    assert.equal(saved.kind, "video")
    assert.equal(saved.bytes, MP4_BYTES.byteLength)
    assert.match(path.basename(saved.path), /^\d{8}T\d{6}Z-[0-9a-f]{6}\.mp4$/)
    assert.equal(path.basename(saved.path, ".mp4"), saved.id)
    assert.equal(path.dirname(saved.path), path.join(home, "media"))
    assert.deepEqual(readFileSync(saved.path), MP4_BYTES)
    assert.deepEqual(uploadDirs(home), [path.basename(saved.path)])
    const fallback = await saveUploadedFile(uploadRequest([WEBM_BYTES]), {
      agentHome: home,
      name: "clip",
      contentType: "video/webm",
    })
    assert.equal(fallback.kind, "video")
    assert.equal(path.extname(fallback.path), ".webm")
  } finally {
    rmTreeSync(home)
  }
})

test("saveUploadedFile rejects empty, invalid magic, unsupported and aborted uploads without residue", async () => {
  const home = workspace()
  try {
    await assert.rejects(
      saveUploadedFile(uploadRequest([]), { agentHome: home, name: "empty.mp4", contentType: "video/mp4" }),
      (error: unknown) => error instanceof Error && /empty/.test(error.message) && "status" in error && error.status === 400,
    )
    assert.deepEqual(uploadDirs(home), [])
    await assert.rejects(
      saveUploadedFile(uploadRequest([Buffer.from("not a video")]), {
        agentHome: home,
        name: "fake.mp4",
        contentType: "video/mp4",
      }),
      (error: unknown) =>
        error instanceof Error && /invalid video content/.test(error.message) && "status" in error && error.status === 415,
    )
    assert.deepEqual(uploadDirs(home), [])
    await assert.rejects(
      saveUploadedFile(uploadRequest([Buffer.from("x")]), {
        agentHome: home,
        name: "clip.avi",
        contentType: "video/x-msvideo",
      }),
      (error: unknown) =>
        error instanceof Error && /unsupported video format/.test(error.message) && "status" in error && error.status === 415,
    )
    assert.deepEqual(uploadDirs(home), [])
    const failing = new Readable({
      read() {
        this.push(MP4_BYTES.subarray(0, 8))
        this.destroy(new Error("client aborted"))
      },
    })
    const request = Object.assign(failing, { method: "POST", headers: {}, socket: {} }) as unknown as IncomingMessage
    await assert.rejects(
      saveUploadedFile(request, { agentHome: home, name: "clip.mp4", contentType: "video/mp4" }),
      /client aborted/,
    )
    assert.deepEqual(uploadDirs(home), [])
  } finally {
    rmTreeSync(home)
  }
})

test("saveUploadedFile refuses a declared size over the video limit before touching disk", async () => {
  const home = workspace()
  try {
    const request = uploadRequest([MP4_BYTES], { "content-length": String(100 * 1024 * 1024 + 1) })
    await assert.rejects(
      saveUploadedFile(request, { agentHome: home, name: "big.mp4", contentType: "video/mp4" }),
      (error: unknown) =>
        error instanceof Error &&
        /over the 104857600-byte limit/.test(error.message) &&
        "status" in error &&
        error.status === 413,
    )
    assert.deepEqual(uploadDirs(home), [])
  } finally {
    rmTreeSync(home)
  }
})
