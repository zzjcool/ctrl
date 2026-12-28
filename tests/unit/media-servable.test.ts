import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import {
  BLOCKED_EXTENSIONS,
  EXECUTABLE_EXTENSIONS,
  FALLBACK_MEDIA_EXTENSION,
  IMAGE_EXTENSIONS,
  SERVABLE_EXTENSIONS,
  TEXT_EXTENSIONS,
  VIDEO_EXTENSIONS,
  attachmentKind,
} from "../../src/media/extensions.ts"
import { mediaPath, safeMediaExtension } from "../../src/media/images.ts"
import { AttachmentError, mediaDisposition, mediaRepresentation, saveFile } from "../../src/media/files.ts"
import { VIDEO_MIME_BY_EXTENSION } from "../../src/media/video.ts"
import { contentDisposition } from "../../src/server/media-routes.ts"
import { rmTreeSync } from "../support/scratch.ts"

const STAMP = "20240304T050607Z-abcdef"

function videoBytes(extension: string): Buffer {
  if (extension === "webm") return Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0, 0, 0, 0])
  if (extension === "ogv") return Buffer.from("OggS\0\0\0\0")
  if (extension === "mov") return Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from("moov"), Buffer.alloc(8)])
  return Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from("ftypisom"), Buffer.alloc(8)])
}

function stored(home: string, extension: string): string {
  const bytes = attachmentKind(extension) === "video" ? videoBytes(extension) : Buffer.from("x")
  const saved = saveFile({ agentHome: home, name: `payload.${extension}`, bytes })
  assert.equal(path.extname(saved.path), `.${extension}`, extension)
  assert.equal(mediaPath(home, path.basename(saved.path)), saved.path, `${extension} must open once stored`)
  return path.basename(saved.path)
}

test("every extension the writer keeps is one the media route serves", () => {
  const home = mkdtempSync(path.join(tmpdir(), "ctrl-servable-"))
  try {
    for (const extension of VIDEO_EXTENSIONS) assert.equal(SERVABLE_EXTENSIONS.includes(extension), true, extension)
    for (const extension of SERVABLE_EXTENSIONS) stored(home, extension)
    for (const extension of [...BLOCKED_EXTENSIONS, ...EXECUTABLE_EXTENSIONS]) {
      const saved = saveFile({ agentHome: home, name: `payload.${extension}`, bytes: Buffer.from("x") })
      assert.equal(path.extname(saved.path), `.${FALLBACK_MEDIA_EXTENSION}`, extension)
      assert.equal(saved.kind, "binary", extension)
      assert.equal(mediaPath(home, path.basename(saved.path)), saved.path, `${extension} lands somewhere it opens`)
    }
  } finally {
    rmTreeSync(home)
  }
})

test("the media name is the servable list, not a second regex", () => {
  const home = path.join(tmpdir(), "ctrl-servable-home")
  for (const extension of SERVABLE_EXTENSIONS) {
    assert.notEqual(mediaPath(home, `${STAMP}.${extension}`), undefined, extension)
  }
  for (const extension of [...BLOCKED_EXTENSIONS, ...EXECUTABLE_EXTENSIONS, "gif", "sh2", "", "a"]) {
    assert.equal(mediaPath(home, `${STAMP}.${extension}`), undefined, extension)
  }
})

test("the writer's one gate never names something the route would refuse", () => {
  for (const candidate of [...BLOCKED_EXTENSIONS, ...EXECUTABLE_EXTENSIONS, "gif", "averylongextension", "", "."]) {
    const extension = safeMediaExtension(candidate)
    assert.equal(SERVABLE_EXTENSIONS.includes(extension), true, candidate)
  }
})

test("one table decides both the stored type and whether the browser opens it inline", () => {
  for (const extension of SERVABLE_EXTENSIONS) {
    const file = `/home/media/${STAMP}.${extension}`
    const representation = mediaRepresentation(file)
    const kind = attachmentKind(extension)
    if (kind === "image") {
      assert.match(representation.contentType, /^image\//, extension)
      assert.equal(representation.disposition, "inline", extension)
      assert.equal(contentDisposition(file), `inline; filename="${STAMP}.${extension}"`, extension)
      continue
    }
    if (kind === "video") {
      assert.equal(representation.contentType, VIDEO_MIME_BY_EXTENSION[extension], extension)
      assert.equal(representation.disposition, "inline", extension)
      assert.equal(contentDisposition(file), `inline; filename="${STAMP}.${extension}"`, extension)
      continue
    }
    const text = kind === "text"
    assert.equal(representation.contentType, text ? "text/plain; charset=utf-8" : "application/octet-stream", extension)
    assert.equal(representation.disposition, "attachment", extension)
    assert.equal(contentDisposition(file), `attachment; filename="${STAMP}.${extension}"`, extension)
  }
  for (const extension of IMAGE_EXTENSIONS) {
    assert.equal(mediaDisposition(`/m/${STAMP}.${extension}`), "inline", extension)
  }
  for (const extension of TEXT_EXTENSIONS) {
    assert.equal(mediaDisposition(`/m/${STAMP}.${extension}`), "attachment", extension)
  }
  assert.equal(mediaRepresentation(`/m/${STAMP}.html`).contentType, "text/plain; charset=utf-8")
  assert.equal(mediaDisposition(`/m/${STAMP}.html`), "attachment")
  assert.equal(mediaRepresentation(`/m/${STAMP}.svg`).contentType, "application/octet-stream")
})

test("a video needs matching magic bytes, its mime type and an inline disposition", () => {
  const home = mkdtempSync(path.join(tmpdir(), "ctrl-servable-video-"))
  try {
    const saved = saveFile({ agentHome: home, name: "clip.mp4", bytes: videoBytes("mp4") })
    assert.equal(saved.kind, "video")
    assert.equal(path.extname(saved.path), ".mp4")
    assert.equal(mediaRepresentation(saved.path).contentType, "video/mp4")
    assert.equal(mediaDisposition(saved.path), "inline")
    assert.match(contentDisposition(saved.path), /^inline; filename="[^"]+"; filename\*=UTF-8''clip\.mp4$/)
    for (const extension of VIDEO_EXTENSIONS) {
      const valid = saveFile({ agentHome: home, name: `clip.${extension}`, bytes: videoBytes(extension) })
      assert.equal(valid.kind, "video", extension)
      assert.equal(mediaRepresentation(valid.path).contentType, VIDEO_MIME_BY_EXTENSION[extension], extension)
    }
    assert.throws(
      () => saveFile({ agentHome: home, name: "bad.mp4", bytes: Buffer.from("not a video") }),
      (error: unknown) => error instanceof AttachmentError && error.status === 415 && /invalid video content/.test(error.message),
    )
    assert.throws(
      () => saveFile({ agentHome: home, name: "bad.webm", bytes: Buffer.from("not a video") }),
      (error: unknown) => error instanceof AttachmentError && error.status === 415 && /invalid video content/.test(error.message),
    )
  } finally {
    rmTreeSync(home)
  }
})
