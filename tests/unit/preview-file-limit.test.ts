import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { PREVIEW_MAX_BYTES } from "../../src/server/preview-routes.ts"
import { HTML_SOURCE_LIMIT, htmlParse } from "../../src/web/public/markdown.js"
import { PREVIEW_FILE_LIMIT, previewSourceTooLarge } from "../../src/web/public/preview.js"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const previewSource = readFileSync(path.join(repoRoot, "src/web/public/preview.js"), "utf8")

test("the preview file path keeps its own ceiling instead of the embedded block's", () => {
  assert.equal(HTML_SOURCE_LIMIT, 64 * 1024, "a fenced html block is still capped at 64KB")
  assert.equal(PREVIEW_FILE_LIMIT, PREVIEW_MAX_BYTES, "the panel refuses at the ceiling the route serves")
  assert.notEqual(PREVIEW_FILE_LIMIT, HTML_SOURCE_LIMIT, "the two paths carry one ceiling each, not a shared one")
  assert.ok(PREVIEW_FILE_LIMIT > HTML_SOURCE_LIMIT, "the panel is never stricter than the route behind it")
})

test("a 300KB draft is refused as an embedded block and mounted as a preview file", () => {
  const draft = "a".repeat(300 * 1024)
  const embedded = htmlParse(draft)
  assert.equal(embedded.ok, false, "300KB is far over the 64KB an embedded block may carry")
  assert.match(String(embedded.note), /65536/, "the embedded note names its own ceiling")
  assert.equal(previewSourceTooLarge(draft), false, "the same document is an ordinary file for the panel")
})

test("a multibyte document is refused by its utf-8 bytes, not its character count", () => {
  const chinese = "中".repeat(Math.ceil(PREVIEW_FILE_LIMIT / 3))
  assert.ok(chinese.length < PREVIEW_FILE_LIMIT, "the string is still under the ceiling in characters")
  assert.equal(previewSourceTooLarge(chinese), true, "but over it once encoded as utf-8")
  const emoji = "😀".repeat(Math.floor(PREVIEW_FILE_LIMIT / 4) + 1)
  assert.ok(emoji.length < PREVIEW_FILE_LIMIT, "the emoji string is under the ceiling in UTF-16 units too")
  assert.equal(previewSourceTooLarge(emoji), true, "four utf-8 bytes per emoji cross the limit")
  assert.equal(previewSourceTooLarge("中".repeat(Math.floor(PREVIEW_FILE_LIMIT / 3))), false, "a payload under the byte ceiling still renders")
})

test("the preview ceiling is inclusive and one character past it is refused", () => {
  const atCeiling = "a".repeat(PREVIEW_FILE_LIMIT)
  const pastCeiling = "a".repeat(PREVIEW_FILE_LIMIT + 1)
  assert.equal(previewSourceTooLarge(atCeiling), false, "the ceiling itself still renders")
  assert.equal(previewSourceTooLarge(pastCeiling), true, "one character over is refused")
  assert.equal(previewSourceTooLarge("a".repeat(64 * 1024 + 1)), false, "the embedded limit no longer applies")
})

test("the two ceilings do not share one cache entry", () => {
  const draft = `<p>${"a".repeat(300 * 1024)}</p>`
  assert.equal(htmlParse(draft, PREVIEW_FILE_LIMIT).ok, true, "the file ceiling accepts the document")
  assert.equal(htmlParse(draft).ok, false, "the embedded ceiling still refuses the same text")
  assert.equal(htmlParse(draft, PREVIEW_FILE_LIMIT).ok, true, "neither answer is served from the other's entry")
})

test("the fetched document is measured by the file ceiling and not by markdown.js", () => {
  assert.equal(previewSource.includes("HTML_SOURCE_LIMIT"), false, "the file path reads no embed limit")
  assert.match(previewSource, /import \{ previewParse \} from "\.\/markdown\.js"/, "only the fence parser crosses over")
  assert.match(previewSource, /if \(previewSourceTooLarge\(source\)\) \{/, "previewLoad guards with the file ceiling")
  assert.match(previewSource, /t\("preview\.file-exceeds-0-1-bytes-server-preview-limit", \[PREVIEW_FILE_CEILING/, "the line names the real ceiling it hit")
  assert.equal(previewSource.includes("右栏放不下"), false, "the refusal no longer blames the column width")
})
