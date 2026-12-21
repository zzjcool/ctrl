import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

function read(file: string): string {
  return readFileSync(path.join(repoRoot, file), "utf8")
}

function between(source: string, start: string, end: string): string {
  const from = source.indexOf(start)
  assert.notEqual(from, -1, `${start} is missing`)
  const to = source.indexOf(end, from + start.length)
  assert.notEqual(to, -1, `${end} is missing after ${start}`)
  return source.slice(from, to)
}

function mediaBody(source: string, query: string): string {
  const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  const opener = new RegExp(`@media ${escaped} \\{`, "g")
  let out = ""
  for (const match of source.matchAll(opener)) {
    const start = (match.index ?? 0) + match[0].length
    let depth = 1
    let index = start
    while (index < source.length && depth > 0) {
      if (source[index] === "{") depth += 1
      else if (source[index] === "}") depth -= 1
      index += 1
    }
    out += source.slice(start, index - 1)
  }
  return out
}

function block(source: string, selector: string): string {
  return between(source, `${selector} {`, "}")
}

test("the phone sheet opens slower than it closes and the scrim fades on the same clocks", () => {
  const styles = read("src/web/public/styles.css")
  const phone = mediaBody(styles, "(max-width: 900px)")
  const aside = block(phone, ".aside")
  const openAside = block(phone, "body.panel-open .aside")
  const backdrop = block(phone, ".panel-backdrop")
  const openBackdrop = block(phone, "body.panel-open .panel-backdrop")
  assert.match(aside, /transition: transform var\(--motion-fast\) var\(--ease-out\), visibility 0s linear var\(--motion-fast\);/)
  assert.match(openAside, /transition: transform var\(--motion-base\) var\(--ease-out\), visibility 0s;/)
  assert.match(backdrop, /opacity: 0;/)
  assert.match(backdrop, /visibility: hidden;/)
  assert.match(backdrop, /pointer-events: none;/)
  assert.match(backdrop, /background: var\(--scrim\);/)
  assert.match(backdrop, /transition: opacity var\(--motion-fast\) var\(--ease-out\), visibility 0s linear var\(--motion-fast\);/)
  assert.match(openBackdrop, /opacity: 1;/)
  assert.match(openBackdrop, /visibility: visible;/)
  assert.match(openBackdrop, /pointer-events: auto;/)
  assert.match(openBackdrop, /transition: opacity var\(--motion-base\) var\(--ease-out\), visibility 0s;/)
  assert.equal(backdrop.includes("transition:") && /(?:height|top|width)/.test(backdrop.slice(backdrop.indexOf("transition:"))), false)
})

test("the phone preview sheet slides down from the bottom and hands hidden to the visibility gate", () => {
  const preview = read("src/web/public/preview.css")
  const sheet = read("src/web/public/sheet.css")
  const narrow = mediaBody(preview, "(max-width: 919px)")
  const panel = block(narrow, ".preview-panel")
  const openPanel = block(narrow, ".preview-panel.is-open")
  const shared = mediaBody(sheet, "(max-width: 919px)")
  assert.match(shared, /\.preview-panel\.sheet:not\(\.is-open\) \{\n {4}transform: translateY\(101%\);\n {2}\}/)
  assert.match(panel, /visibility: hidden;/)
  assert.match(panel, /pointer-events: none;/)
  assert.match(panel, /transition: transform var\(--motion-fast\) var\(--ease-out\), visibility 0s linear var\(--motion-fast\);/)
  assert.match(openPanel, /visibility: visible;/)
  assert.match(openPanel, /pointer-events: auto;/)
  assert.match(openPanel, /transition: transform var\(--motion-base\) var\(--ease-out\), visibility 0s;/)
  assert.match(block(preview, ".preview-panel.is-open"), /transform: none;/)
})

test("reduced motion switches both sheets and the scrim without a slide or delayed visibility", () => {
  const styles = read("src/web/public/styles.css")
  const preview = read("src/web/public/preview.css")
  const reduced = mediaBody(styles, "(prefers-reduced-motion: reduce)")
  assert.match(reduced, /\.page,\n {2}\.aside,\n {2}\.panel-backdrop \{\n {4}transition: none;\n {2}\}/)
  assert.match(preview, /@media \(prefers-reduced-motion: reduce\) \{\n {2}\.preview-panel \{\n {4}transition: none;\n {2}\}\n\}/)
})
