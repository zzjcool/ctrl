import assert from "node:assert/strict"
import { mkdtempSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import {
  MAX_IMAGE_BYTES,
  mediaPath,
  safeMediaExtension,
  saveImage,
} from "../../src/media/images.ts"
import { FILE_MAX_BYTES, saveFile } from "../../src/media/files.ts"
import { rmTreeSync } from "../support/scratch.ts"

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
  "base64",
)

const HTML = Buffer.from("<!doctype html><script>alert(1)</script>", "utf8")

const EXECUTABLE_EXTENSIONS = [".htm", ".svg", ".svgz", ".xml", ".xhtml", ".js", ".mjs", ".cjs"]

const dirs: string[] = []

after(() => {
  for (const dir of dirs.splice(0)) rmTreeSync(dir)
})

function workspace(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "ctrl-media-storage-"))
  dirs.push(dir)
  return dir
}

test("an executable extension is rewritten to bin, keeping the bytes", () => {
  const home = workspace()
  for (const extension of [...EXECUTABLE_EXTENSIONS, ".Svg"]) {
    const saved = saveFile({ agentHome: home, name: `payload${extension}`, bytes: HTML })
    assert.equal(path.extname(saved.path), ".bin", `${extension} must land as .bin`)
    assert.match(path.basename(saved.path), /^\d{8}T\d{6}Z-[0-9a-f]{6}\.bin$/)
    assert.equal(saved.id, path.basename(saved.path, ".bin"))
    assert.equal(saved.bytes, HTML.byteLength)
    assert.deepEqual(readFileSync(saved.path), HTML, "the payload itself is untouched")
    assert.equal(mediaPath(home, path.basename(saved.path)), saved.path, "the stored name is still a legal media name")
  }
})

test("an uploaded html page is kept as a text attachment with its html extension", () => {
  const home = workspace()
  const saved = saveFile({ agentHome: home, name: "page.html", bytes: HTML })
  assert.equal(saved.kind, "text")
  assert.equal(path.extname(saved.path), ".html")
  assert.match(path.basename(saved.path), /^\d{8}T\d{6}Z-[0-9a-f]{6}\.html$/)
  assert.equal(saved.id, path.basename(saved.path, ".html"))
  assert.equal(saved.bytes, HTML.byteLength)
  assert.deepEqual(readFileSync(saved.path), HTML)
  assert.equal(mediaPath(home, path.basename(saved.path)), saved.path)
})

test("a safe document extension survives, and an unknown one falls back to bin", () => {
  const home = workspace()
  const notes = saveFile({ agentHome: home, name: "notes.md", bytes: HTML })
  assert.equal(path.extname(notes.path), ".md")
  assert.equal(mediaPath(home, path.basename(notes.path)), notes.path)

  const plain = saveFile({ agentHome: home, name: "notes", bytes: HTML })
  assert.equal(path.extname(plain.path), ".bin")

  const nested = saveFile({ agentHome: home, name: "../../etc/thing.exe", bytes: HTML })
  assert.equal(path.extname(nested.path), ".bin")
  assert.equal(path.dirname(nested.path), path.join(home, "media"), "a hostile name cannot pick the directory")

  const archive = saveFile({ agentHome: home, name: "bundle.tar.gz", bytes: HTML })
  assert.equal(path.extname(archive.path), ".gz", "an archive is servable, so it keeps the extension it was uploaded with")
  assert.equal(mediaPath(home, path.basename(archive.path)), archive.path)
})

test("the extension decides the type, and every dangerous name maps to bin", () => {
  for (const extension of EXECUTABLE_EXTENSIONS) {
    assert.equal(safeMediaExtension(extension), "bin", extension)
    assert.equal(safeMediaExtension(extension.slice(1)), "bin", extension.slice(1))
    assert.equal(safeMediaExtension(extension.toUpperCase()), "bin", extension.toUpperCase())
  }
  assert.equal(safeMediaExtension(".png"), "png")
  assert.equal(safeMediaExtension("md"), "md")
  assert.equal(safeMediaExtension(".html"), "html")
  assert.equal(safeMediaExtension(".HTML"), "html")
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

test("empty media is refused, and the stored extension picks the ceiling", () => {
  const home = workspace()
  assert.throws(() => saveFile({ agentHome: home, name: "empty.md", bytes: Buffer.alloc(0) }), /empty/)
  assert.throws(
    () => saveFile({ agentHome: home, name: "huge.png", bytes: Buffer.alloc(MAX_IMAGE_BYTES + 1, 1) }),
    /over the 5242880-byte limit/,
  )
  assert.throws(
    () => saveFile({ agentHome: home, name: "huge.md", bytes: Buffer.alloc(FILE_MAX_BYTES + 1, 1) }),
    /over the 26214400-byte limit/,
  )
})
