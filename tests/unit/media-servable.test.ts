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
  attachmentKind,
} from "../../src/media/extensions.ts"
import { mediaPath, safeMediaExtension } from "../../src/media/images.ts"
import { mediaDisposition, mediaRepresentation, saveFile } from "../../src/media/files.ts"
import { contentDisposition } from "../../src/server/media-routes.ts"
import { rmTreeSync } from "../support/scratch.ts"

const STAMP = "20240304T050607Z-abcdef"

function stored(home: string, extension: string): string {
  const saved = saveFile({ agentHome: home, name: `payload.${extension}`, bytes: Buffer.from("x") })
  assert.equal(path.extname(saved.path), `.${extension}`, extension)
  assert.equal(mediaPath(home, path.basename(saved.path)), saved.path, `${extension} must open once stored`)
  return path.basename(saved.path)
}

test("every extension the writer keeps is one the media route serves", () => {
  const home = mkdtempSync(path.join(tmpdir(), "ctrl-servable-"))
  try {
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
