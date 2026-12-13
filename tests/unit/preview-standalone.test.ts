import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

function read(file: string): string {
  return readFileSync(path.join(repoRoot, file), "utf8")
}

function between(source: string, from: string, to: string): string {
  const start = source.indexOf(from)
  const end = source.indexOf(to, start + from.length)
  assert.ok(start !== -1 && end !== -1, `${from} and ${to} do not bracket anything`)
  return source.slice(start, end)
}

function mediaBlock(source: string, query: string): string {
  const at = source.indexOf(`@media ${query}`)
  assert.notEqual(at, -1, `styles.css has no @media ${query}`)
  const open = source.indexOf("{", at)
  let depth = 0
  for (let index = open; index < source.length; index += 1) {
    if (source[index] === "{") depth += 1
    if (source[index] === "}") depth -= 1
    if (depth === 0) return source.slice(open + 1, index)
  }
  assert.fail(`@media ${query} never closes`)
}

function rule(source: string, selector: string): string {
  const at = source.indexOf(`${selector} {`)
  assert.notEqual(at, -1, `no ${selector} rule`)
  return source.slice(at, source.indexOf("}", at) + 1)
}

function section11(): string {
  const design = read("DESIGN.md")
  const from = design.indexOf("## 11. File reference preview")
  assert.notEqual(from, -1, "DESIGN has no §11")
  const next = design.indexOf("\n## ", from + 1)
  return next === -1 ? design.slice(from) : design.slice(from, next)
}

test("the panel head offers the open preview as a page of its own, beside the toggle", () => {
  const html = read("src/web/public/index.html")
  const link = /<a class="icon-btn preview-open-tab" id="preview-open-tab"[^>]*>/.exec(html)
  assert.ok(link, "the head carries no anchor for the standalone page")
  assert.match(link[0], /target="_blank"/, "a new tab is what the entry promises")
  assert.match(link[0], /rel="noopener noreferrer"/, "the opener keeps no handle on ctrl's window")
  assert.match(link[0], /aria-label="在新标签页打开"/, "an icon-only control is named for assistive tech")
  const head = between(html, 'id="preview-panel-name"', 'id="preview-max"')
  assert.match(head, /id="preview-open-tab"/, "the link sits between the name and the 全屏 toggle")
  assert.match(head, /data-icon="external"/, "boot paints the external glyph into the host")
  assert.equal(html.split('id="preview-open-tab"').length - 1, 1, "one entry, one id")
})

test("the glyph is an 18x18 body in a 24x24 frame, currentColor only", async () => {
  const sheet = read("src/web/public/icons.js")
  assert.match(sheet, /^ {2}"external": "/m, "icons.js carries the external glyph")
  const url = new URL("../../src/web/public/icons.js", import.meta.url).href
  const icons = (await import(url)) as { iconMarkup: (name: string, className?: string) => string }
  const markup = icons.iconMarkup("external")
  assert.notEqual(markup, "", "the entry renders")
  assert.match(markup, /viewBox="0 0 24 24" width="18" height="18"/)
  assert.match(markup, /stroke-width="1\.5"/)
  assert.match(markup, /currentColor/)
  assert.equal(/fill="(?!none|currentColor)/.test(markup), false, "nothing but currentColor paints")
  assert.match(sheet, /"refresh":/, "refresh stays the reload control's glyph")
})

test("the entry is the .icon-btn target every head control is, on a pointer and a thumb", () => {
  const styles = read("src/web/public/styles.css")
  const base = rule(styles, ".icon-btn")
  assert.match(base, /width: 40px;/)
  assert.match(base, /height: 40px;/)
  const phone = rule(mediaBlock(styles, "(max-width: 900px)"), ".icon-btn")
  assert.match(phone, /width: 44px;/, "a phone grows the same chip to a 44px target")
  assert.match(phone, /height: 44px;/)
  const html = read("src/web/public/index.html")
  assert.match(html, /<a class="icon-btn preview-open-tab"/, "the anchor wears the shared chip, so it inherits both sizes")
})

test("DESIGN §11 states the standalone page and the origin it does not share", () => {
  const section = section11()
  for (const phrase of [
    "在新标签页打开",
    "`external` glyph",
    'target="_blank"',
    'rel="noopener noreferrer"',
    "sandbox allow-scripts",
    "opaque origin",
    "localStorage",
    "allow-same-origin",
  ]) {
    assert.equal(section.includes(phrase), true, `§11 does not state ${phrase}`)
  }
  assert.equal(section.includes("40px target above 900px, 44px at or below it"), true, "the sizes are the ones .icon-btn declares")
})
