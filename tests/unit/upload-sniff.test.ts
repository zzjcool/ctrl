import assert from "node:assert/strict"
import { mkdtempSync, readdirSync, readFileSync } from "node:fs"
import type { IncomingMessage } from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import { Readable } from "node:stream"
import { test } from "node:test"
import { AUDIO_EXTENSIONS, SERVABLE_EXTENSIONS, attachmentKind } from "../../src/media/extensions.ts"
import { AttachmentError, resolveFileUpload, saveFile } from "../../src/media/files.ts"
import { MAX_IMAGE_BYTES } from "../../src/media/images.ts"
import { refineUploadTarget, sniffMediaExtension } from "../../src/media/sniff.ts"
import { saveUploadedFile } from "../../src/server/file-upload.ts"
import { HttpError } from "../../src/server/http.ts"
import { rmTreeSync } from "../support/scratch.ts"

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
  "base64",
)

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46])

const WEBP = Buffer.concat([Buffer.from("RIFF"), Buffer.from([0x10, 0, 0, 0]), Buffer.from("WEBPVP8 ")])

const WAV = Buffer.concat([Buffer.from("RIFF"), Buffer.from([0x24, 0, 0, 0]), Buffer.from("WAVEfmt ")])

const MP4 = Buffer.concat([
  Buffer.from([0, 0, 0, 0x18]),
  Buffer.from("ftypisom"),
  Buffer.from([0, 0, 2, 0]),
  Buffer.from("isomiso2mp41"),
  Buffer.from("video-body"),
])

const WEBM = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.from("webm-body")])

const PDF = Buffer.from("%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n")

const MP3 = Buffer.concat([Buffer.from("ID3"), Buffer.alloc(24, 1)])

const MPEG = Buffer.from([0xff, 0xfb, 0x90, 0x64, 0, 0, 0, 0])

const AAC = Buffer.from([0xff, 0xf1, 0x50, 0x80, 0x02, 0x1f, 0xfc, 0])

const OGG_VORBIS = Buffer.concat([Buffer.from("OggS"), Buffer.alloc(8, 1), Buffer.from("vorbis")])

const OGG_THEORA = Buffer.concat([Buffer.from("OggS"), Buffer.alloc(8, 1), Buffer.from("theora")])

const OGG_BARE = Buffer.concat([Buffer.from("OggS"), Buffer.alloc(8, 1)])

const FTYP_BOX = (brand: string): Buffer =>
  Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from(`ftyp${brand}`), Buffer.alloc(12)])

const MOV_BOX = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from("moov"), Buffer.alloc(8)])

const ZIP_HEAD = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00])

function workspace(): string {
  return mkdtempSync(path.join(tmpdir(), "ctrl-upload-sniff-"))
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

function padded(prefix: Buffer, size: number): Buffer {
  return Buffer.concat([prefix, Buffer.alloc(size - prefix.byteLength)])
}

function tarHead(): Buffer {
  const head = Buffer.alloc(262)
  head.write("ustar", 257, "latin1")
  return head
}

function captureError(run: () => unknown): unknown {
  try {
    run()
  } catch (error) {
    return error
  }
  return undefined
}

async function captureUploadError(run: () => Promise<unknown>): Promise<unknown> {
  try {
    await run()
  } catch (error) {
    return error
  }
  return undefined
}

test("sniffMediaExtension recognizes images, documents and archives", () => {
  assert.equal(sniffMediaExtension(PNG), "png")
  assert.equal(sniffMediaExtension(JPEG), "jpg")
  assert.equal(sniffMediaExtension(WEBP), "webp")
  assert.equal(sniffMediaExtension(WAV), "wav")
  assert.equal(sniffMediaExtension(PDF), "pdf")
  assert.equal(sniffMediaExtension(Buffer.from([0x1f, 0x8b, 0x08, 0])), "gz")
  assert.equal(sniffMediaExtension(tarHead()), "tar")
  assert.equal(sniffMediaExtension(ZIP_HEAD), "zip")
  for (const extension of ["zip", "docx", "xlsx", "pptx"]) {
    assert.equal(sniffMediaExtension(ZIP_HEAD, extension), extension)
  }
  assert.equal(sniffMediaExtension(Buffer.from([0x50, 0x4b, 0x05, 0x06])), "zip")
  assert.equal(sniffMediaExtension(Buffer.from([0x50, 0x4b, 0x07, 0x08])), "zip")
  assert.equal(sniffMediaExtension(Buffer.from("<svg xmlns=\"http://x\"/>")), undefined)
  assert.equal(sniffMediaExtension(Buffer.from("plain text")), undefined)
  assert.equal(sniffMediaExtension(Buffer.alloc(0)), undefined)
  assert.equal(sniffMediaExtension(WEBP), "webp", "webp is checked before wav")
  assert.equal(sniffMediaExtension(JPEG), "jpg", "jpeg is not mistaken for an mp3 frame")
})

test("sniffMediaExtension recognizes video and audio containers", () => {
  assert.equal(sniffMediaExtension(MP4), "mp4")
  assert.equal(sniffMediaExtension(FTYP_BOX("isom")), "mp4")
  assert.equal(sniffMediaExtension(FTYP_BOX("M4V ")), "m4v")
  assert.equal(sniffMediaExtension(FTYP_BOX("qt  ")), "mov")
  assert.equal(sniffMediaExtension(FTYP_BOX("3gp4")), "3gp")
  assert.equal(sniffMediaExtension(FTYP_BOX("M4A ")), "m4a")
  assert.equal(sniffMediaExtension(FTYP_BOX("M4B ")), "m4a")
  assert.equal(sniffMediaExtension(MOV_BOX), "mov")
  assert.equal(sniffMediaExtension(WEBM), "webm")
  assert.equal(sniffMediaExtension(OGG_VORBIS), "ogg")
  assert.equal(sniffMediaExtension(OGG_VORBIS, "ogv"), "ogg")
  assert.equal(sniffMediaExtension(OGG_THEORA), "ogv")
  assert.equal(sniffMediaExtension(OGG_BARE, "ogv"), "ogv")
  assert.equal(sniffMediaExtension(OGG_BARE, "ogg"), "ogg")
  assert.equal(sniffMediaExtension(OGG_BARE), "ogv")
  assert.equal(sniffMediaExtension(MP3), "mp3")
  assert.equal(sniffMediaExtension(MPEG), "mp3")
  assert.equal(sniffMediaExtension(AAC), "aac")
  assert.equal(sniffMediaExtension(Buffer.from("fLaC\0\0\0\0", "latin1")), "flac")
  assert.equal(sniffMediaExtension(WAV), "wav")
  assert.equal(AUDIO_EXTENSIONS.every((extension) => SERVABLE_EXTENSIONS.includes(extension)), true)
  assert.equal(AUDIO_EXTENSIONS.every((extension) => attachmentKind(extension) === "binary"), true)
})

test("refineUploadTarget keeps safe declarations and corrects strong mismatches", () => {
  const jpgAsPng = refineUploadTarget({ extension: "png", kind: "image" }, JPEG)
  assert.deepEqual(jpgAsPng, { extension: "jpg", kind: "image" })
  assert.deepEqual(
    refineUploadTarget({ extension: "png", kind: "image" }, Buffer.from("x")),
    { extension: "png", kind: "image" },
  )
  assert.deepEqual(
    refineUploadTarget({ extension: "mp4", kind: "video" }, WEBM),
    { extension: "webm", kind: "video" },
  )
  assert.deepEqual(
    refineUploadTarget({ extension: "mp4", kind: "video" }, MP4),
    { extension: "mp4", kind: "video" },
  )
  assert.deepEqual(
    refineUploadTarget({ extension: "mp4", kind: "video" }, Buffer.from("fake")),
    { extension: "mp4", kind: "video" },
  )
  assert.deepEqual(
    refineUploadTarget({ extension: "md", kind: "text" }, PNG),
    { extension: "png", kind: "image" },
  )
  assert.deepEqual(
    refineUploadTarget({ extension: "md", kind: "text" }, Buffer.from("# notes")),
    { extension: "md", kind: "text" },
  )
  assert.deepEqual(
    refineUploadTarget({ extension: "bin", kind: "binary" }, PDF),
    { extension: "pdf", kind: "binary" },
  )
  assert.deepEqual(
    refineUploadTarget({ extension: "bin", kind: "binary" }, MP4),
    { extension: "mp4", kind: "video" },
  )
  assert.deepEqual(
    refineUploadTarget({ extension: "bin", kind: "binary" }, MP3),
    { extension: "mp3", kind: "binary" },
  )
  assert.deepEqual(
    refineUploadTarget({ extension: "docx", kind: "binary" }, ZIP_HEAD),
    { extension: "docx", kind: "binary" },
  )
  assert.deepEqual(
    refineUploadTarget({ extension: "pdf", kind: "binary" }, PNG),
    { extension: "png", kind: "image" },
  )
  assert.deepEqual(
    refineUploadTarget({ extension: "pdf", kind: "binary" }, Buffer.from("not a pdf")),
    { extension: "pdf", kind: "binary" },
  )
  assert.deepEqual(
    refineUploadTarget({ extension: "bin", kind: "binary" }, Buffer.from("unknown")),
    { extension: "bin", kind: "binary" },
  )
})

test("resolveFileUpload errors carry upload codes and params", () => {
  const extensionError = captureError(() => resolveFileUpload("clip.avi", "video/x-msvideo")) as AttachmentError
  assert.equal(extensionError instanceof AttachmentError, true)
  assert.equal(extensionError.status, 415)
  assert.equal(extensionError.code, "upload.unsupportedVideo")
  assert.deepEqual(extensionError.params, [".avi"])
  assert.equal(extensionError.message, "unsupported video format: avi")
  const mimeError = captureError(() => resolveFileUpload("clip", "video/x-msvideo")) as AttachmentError
  assert.equal(mimeError.status, 415)
  assert.equal(mimeError.code, "upload.unsupportedVideo")
  assert.deepEqual(mimeError.params, ["video/x-msvideo"])
  assert.equal(mimeError.message, "unsupported video format: video/x-msvideo")
  const custom = new AttachmentError(400, "plain", "upload.custom", ["a", "b"])
  assert.equal(custom.status, 400)
  assert.equal(custom.message, "plain")
  assert.equal(custom.code, "upload.custom")
  assert.deepEqual(custom.params, ["a", "b"])
})

test("saveFile sniffs no-extension and temp-named files", () => {
  const home = workspace()
  try {
    const png = saveFile({ agentHome: home, name: "screenshot", bytes: PNG, contentType: "" })
    assert.equal(png.kind, "image")
    assert.equal(path.extname(png.path), ".png")
    const pdf = saveFile({ agentHome: home, name: "upload.tmp", bytes: PDF, contentType: "" })
    assert.equal(pdf.kind, "binary")
    assert.equal(path.extname(pdf.path), ".pdf")
    const mp4 = saveFile({ agentHome: home, name: "upload.tmp", bytes: MP4, contentType: "application/octet-stream" })
    assert.equal(mp4.kind, "video")
    assert.equal(path.extname(mp4.path), ".mp4")
    const webm = saveFile({ agentHome: home, name: "clip", bytes: WEBM, contentType: "" })
    assert.equal(webm.kind, "video")
    assert.equal(path.extname(webm.path), ".webm")
    const mp3 = saveFile({ agentHome: home, name: "track", bytes: MP3, contentType: "" })
    assert.equal(mp3.kind, "binary")
    assert.equal(path.extname(mp3.path), ".mp3")
    const corrected = saveFile({ agentHome: home, name: "old.jpg", bytes: PNG })
    assert.equal(corrected.kind, "image")
    assert.equal(path.extname(corrected.path), ".png")
    const wrongMime = saveFile({ agentHome: home, name: "clip", bytes: MP4, contentType: "video/webm" })
    assert.equal(wrongMime.kind, "video")
    assert.equal(path.extname(wrongMime.path), ".mp4")
    assert.deepEqual(uploadDirs(home).some((name) => name.startsWith(".upload-")), false)
  } finally {
    rmTreeSync(home)
  }
})

test("saveFile reports upload.empty, upload.tooLarge and upload.invalidVideo codes", () => {
  const home = workspace()
  try {
    const empty = captureError(() => saveFile({ agentHome: home, name: "empty.md", bytes: Buffer.alloc(0) })) as AttachmentError
    assert.equal(empty.status, 400)
    assert.equal(empty.code, "upload.empty")
    assert.match(empty.message, /empty/)
    const tooLarge = captureError(() =>
      saveFile({ agentHome: home, name: "big.png", bytes: Buffer.alloc(MAX_IMAGE_BYTES + 1, 1) }),
    ) as AttachmentError
    assert.equal(tooLarge.status, 413)
    assert.equal(tooLarge.code, "upload.tooLarge")
    assert.deepEqual(tooLarge.params, [String(MAX_IMAGE_BYTES)])
    assert.equal(tooLarge.message, `file is over the ${MAX_IMAGE_BYTES}-byte limit`)
    const invalid = captureError(() =>
      saveFile({ agentHome: home, name: "fake.mp4", bytes: Buffer.from("not a video") }),
    ) as AttachmentError
    assert.equal(invalid.status, 415)
    assert.equal(invalid.code, "upload.invalidVideo")
    assert.equal(invalid.message, "invalid video content")
    const mismatch = captureError(() =>
      saveFile({ agentHome: home, name: "fake.webm", bytes: MP4 }),
    ) as AttachmentError
    assert.equal(mismatch.status, 415)
    assert.equal(mismatch.code, "upload.invalidVideo")
    assert.deepEqual(uploadDirs(home), [])
  } finally {
    rmTreeSync(home)
  }
})

test("saveUploadedFile stores empty-MIME files by sniffing without temp residue", async () => {
  const home = workspace()
  try {
    const png = await saveUploadedFile(uploadRequest([PNG]), { agentHome: home, name: "dropped", contentType: "" })
    assert.equal(png.kind, "image")
    assert.equal(path.extname(png.path), ".png")
    assert.deepEqual(readFileSync(png.path), PNG)
    const pdf = await saveUploadedFile(uploadRequest([PDF]), {
      agentHome: home,
      name: "upload.tmp",
      contentType: "application/octet-stream",
    })
    assert.equal(pdf.kind, "binary")
    assert.equal(path.extname(pdf.path), ".pdf")
    const mp4 = await saveUploadedFile(uploadRequest([MP4]), { agentHome: home, name: "clip", contentType: "" })
    assert.equal(mp4.kind, "video")
    assert.equal(path.extname(mp4.path), ".mp4")
    const webm = await saveUploadedFile(uploadRequest([WEBM]), {
      agentHome: home,
      name: "upload.tmp",
      contentType: "application/octet-stream",
    })
    assert.equal(webm.kind, "video")
    assert.equal(path.extname(webm.path), ".webm")
    const mp3 = await saveUploadedFile(uploadRequest([MP3]), { agentHome: home, name: "track", contentType: "" })
    assert.equal(mp3.kind, "binary")
    assert.equal(path.extname(mp3.path), ".mp3")
    assert.equal(uploadDirs(home).length, 5)
    assert.equal(uploadDirs(home).some((name) => name.startsWith(".upload-")), false)
  } finally {
    rmTreeSync(home)
  }
})

test("saveUploadedFile refuses oversized unknown pngs and accepts sized unknown mp4s", async () => {
  const home = workspace()
  try {
    const oversizedPng = padded(PNG, MAX_IMAGE_BYTES + 1)
    const pngError = (await captureUploadError(() =>
      saveUploadedFile(uploadRequest([oversizedPng]), {
        agentHome: home,
        name: "upload.tmp",
        contentType: "application/octet-stream",
      }),
    )) as HttpError
    assert.equal(pngError instanceof HttpError, true)
    assert.equal(pngError.status, 413)
    assert.equal(pngError.body?.code, "upload.tooLarge")
    assert.deepEqual(pngError.body?.params, [String(MAX_IMAGE_BYTES)])
    assert.equal(pngError.message, `file is over the ${MAX_IMAGE_BYTES}-byte limit`)
    assert.equal(uploadDirs(home).some((name) => name.startsWith(".upload-")), false)
    const sizedMp4 = padded(MP4, MAX_IMAGE_BYTES + 1)
    const saved = await saveUploadedFile(uploadRequest([sizedMp4]), {
      agentHome: home,
      name: "upload.tmp",
      contentType: "application/octet-stream",
    })
    assert.equal(saved.kind, "video")
    assert.equal(saved.bytes, sizedMp4.byteLength)
    assert.equal(path.extname(saved.path), ".mp4")
    assert.equal(uploadDirs(home).some((name) => name.startsWith(".upload-")), false)
  } finally {
    rmTreeSync(home)
  }
})

test("saveUploadedFile maps empty, forged, unsupported and preflight failures to coded errors", async () => {
  const home = workspace()
  try {
    const empty = (await captureUploadError(() =>
      saveUploadedFile(uploadRequest([]), { agentHome: home, name: "empty", contentType: "" }),
    )) as HttpError
    assert.equal(empty.status, 400)
    assert.equal(empty.body?.code, "upload.empty")
    assert.equal(empty.message, "file body is empty")
    const forged = (await captureUploadError(() =>
      saveUploadedFile(uploadRequest([Buffer.from("not a video")]), {
        agentHome: home,
        name: "fake.mp4",
        contentType: "video/mp4",
      }),
    )) as HttpError
    assert.equal(forged.status, 415)
    assert.equal(forged.body?.code, "upload.invalidVideo")
    assert.equal(forged.message, "invalid video content")
    const unsupported = (await captureUploadError(() =>
      saveUploadedFile(uploadRequest([MP4]), { agentHome: home, name: "clip.avi", contentType: "video/x-msvideo" }),
    )) as HttpError
    assert.equal(unsupported.status, 415)
    assert.equal(unsupported.body?.code, "upload.unsupportedVideo")
    assert.deepEqual(unsupported.body?.params, [".avi"])
    const overPreflight = (await captureUploadError(() =>
      saveUploadedFile(uploadRequest([PNG], { "content-length": String(MAX_IMAGE_BYTES + 1) }), {
        agentHome: home,
        name: "shot.png",
        contentType: "image/png",
      }),
    )) as HttpError
    assert.equal(overPreflight.status, 413)
    assert.equal(overPreflight.body?.code, "upload.tooLarge")
    assert.deepEqual(overPreflight.body?.params, [String(MAX_IMAGE_BYTES)])
    assert.deepEqual(uploadDirs(home), [])
  } finally {
    rmTreeSync(home)
  }
})
