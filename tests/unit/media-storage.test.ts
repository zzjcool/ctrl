import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import {
  MAX_IMAGE_BYTES,
  mediaPath,
  safeMediaExtension,
  saveImage,
  saveMediaFile,
} from "../../src/media/images.ts"

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
  "base64",
)

const HTML = Buffer.from("<!doctype html><script>alert(1)</script>", "utf8")

const EXECUTABLE_EXTENSIONS = [".html", ".htm", ".svg", ".svgz", ".xml", ".xhtml", ".js", ".mjs", ".cjs"]

const dirs: string[] = []

after(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function workspace(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "ctrl-media-storage-"))
  dirs.push(dir)
  return dir
}

test("an executable extension is rewritten to bin, keeping the bytes", () => {
  const home = workspace()
  for (const extension of [...EXECUTABLE_EXTENSIONS, ".HTML", ".Svg"]) {
    const saved = saveMediaFile({ agentHome: home, name: `payload${extension}`, bytes: HTML })
    assert.equal(path.extname(saved.path), ".bin", `${extension} must land as .bin`)
    assert.match(path.basename(saved.path), /^\d{8}T\d{6}Z-[0-9a-f]{6}\.bin$/)
    assert.equal(saved.id, path.basename(saved.path, ".bin"))
    assert.equal(saved.bytes, HTML.byteLength)
    assert.deepEqual(readFileSync(saved.path), HTML, "the payload itself is untouched")
    assert.equal(mediaPath(home, path.basename(saved.path)), saved.path, "the stored name is still a legal media name")
  }
})

test("a safe document extension survives, and an unknown one falls back to bin", () => {
  const home = workspace()
  const notes = saveMediaFile({ agentHome: home, name: "notes.md", bytes: HTML })
  assert.equal(path.extname(notes.path), ".md")
  assert.equal(mediaPath(home, path.basename(notes.path)), notes.path)

  const plain = saveMediaFile({ agentHome: home, name: "notes", bytes: HTML })
  assert.equal(path.extname(plain.path), ".bin")

  const nested = saveMediaFile({ agentHome: home, name: "../../etc/thing.exe", bytes: HTML })
  assert.equal(path.extname(nested.path), ".bin")
  assert.equal(path.dirname(nested.path), path.join(home, "media"), "a hostile name cannot pick the directory")

  const archive = saveMediaFile({ agentHome: home, name: "bundle.tar.gz", bytes: HTML })
  assert.equal(path.extname(archive.path), ".bin")
})

test("the extension decides the type, and every dangerous name maps to bin", () => {
  for (const extension of EXECUTABLE_EXTENSIONS) {
    assert.equal(safeMediaExtension(extension), "bin", extension)
    assert.equal(safeMediaExtension(extension.slice(1)), "bin", extension.slice(1))
    assert.equal(safeMediaExtension(extension.toUpperCase()), "bin", extension.toUpperCase())
  }
  assert.equal(safeMediaExtension(".png"), "png")
  assert.equal(safeMediaExtension("md"), "md")
  assert.equal(safeMediaExtension(".bin"), "bin")
  assert.equal(safeMediaExtension(""), "bin")
  assert.equal(safeMediaExtension("."), "bin")
  assert.equal(safeMediaExtension(".exe"), "bin")
  assert.equal(safeMediaExtension(".html.json"), "bin")
})

test("an image upload still lands under its own extension", () => {
  const home = workspace()
  const saved = saveImage({ agentHome: home, contentType: "image/png", bytes: PNG_1X1 })
  assert.equal(path.extname(saved.path), ".png")
  assert.equal(mediaPath(home, path.basename(saved.path)), saved.path)
})

test("empty and oversized media are refused before anything is written", () => {
  const home = workspace()
  assert.throws(() => saveMediaFile({ agentHome: home, name: "empty.md", bytes: Buffer.alloc(0) }), /empty/)
  assert.throws(
    () => saveMediaFile({ agentHome: home, name: "huge.md", bytes: Buffer.alloc(MAX_IMAGE_BYTES + 1, 1) }),
    /over the 5242880-byte limit/,
  )
})
