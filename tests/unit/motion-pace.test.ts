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

function tokens(): Map<string, string> {
  const root = between(read("src/web/public/styles.css"), ":root {", "}")
  const found = new Map<string, string>()
  for (const match of root.matchAll(/(--[a-z0-9-]+):\s*([^;]+);/g)) {
    if (!found.has(match[1])) found.set(match[1], match[2].trim())
  }
  return found
}

function ms(map: Map<string, string>, name: string): number {
  const value = map.get(name) ?? ""
  assert.match(value, /^\d+ms$/, `${name} is a millisecond token, got ${value}`)
  return Number.parseFloat(value)
}

test("the shared motion registers keep hover quick and structure at a moderate pace", () => {
  const map = tokens()
  const fast = ms(map, "--motion-fast")
  const base = ms(map, "--motion-base")
  const slow = ms(map, "--motion-slow")
  assert.ok(fast >= 100 && fast <= 180, `hover and glyph feedback stays in the 120-180ms band, got ${fast}ms`)
  assert.ok(base >= 180 && base <= 260, `a structural move lands in the 180-260ms band, got ${base}ms`)
  assert.ok(slow >= 200 && slow <= 300, `a block arrival lands in the 200-300ms band, got ${slow}ms`)
  assert.ok(fast < base && base < slow, "the three registers stay ordered")
})

test("the phone drawer, the rail and the preview slide on the structural register with ease-out", () => {
  const styles = read("src/web/public/styles.css")
  const rail = read("src/web/public/rail.css")
  const preview = read("src/web/public/preview.css")
  const phone = mediaBody(styles, "(max-width: 900px)")
  const expected = "transform var(--motion-base) var(--ease-out), visibility var(--motion-base)"
  const closed = "transform var(--motion-fast) var(--ease-out), visibility 0s linear var(--motion-fast)"
  assert.equal(block(phone, ".aside").match(/transition:\s*([^;]+);/)?.[1]?.trim(), closed)
  assert.equal(block(phone, "body.panel-open .aside").match(/transition:\s*([^;]+);/)?.[1]?.trim(), "transform var(--motion-base) var(--ease-out), visibility 0s")
  assert.equal(block(phone, ".panel-backdrop").match(/transition:\s*([^;]+);/)?.[1]?.trim(), "opacity var(--motion-fast) var(--ease-out), visibility 0s linear var(--motion-fast)")
  assert.equal(block(phone, "body.panel-open .panel-backdrop").match(/transition:\s*([^;]+);/)?.[1]?.trim(), "opacity var(--motion-base) var(--ease-out), visibility 0s")
  assert.equal(block(mediaBody(styles, "(min-width: 901px)"), ".aside").match(/transition:\s*([^;]+);/)?.[1]?.trim(), expected)
  assert.match(
    block(mediaBody(styles, "(min-width: 901px)"), ".page").match(/transition:\s*([^;]+);/)?.[1] ?? "",
    /^grid-template-columns var\(--motion-base\) var\(--ease-out\)$/,
  )
  assert.match(rail, /transition: padding var\(--motion-base\) var\(--ease-out\), transform var\(--motion-base\) var\(--ease-out\), visibility var\(--motion-base\);/)
  assert.match(block(preview, ".preview-panel").match(/transition:\s*([^;]+);/)?.[1] ?? "", /^transform var\(--motion-base\) var\(--ease-out\)$/)
  const narrowPreview = mediaBody(preview, "(max-width: 919px)")
  assert.equal(block(narrowPreview, ".preview-panel").match(/transition:\s*([^;]+);/)?.[1]?.trim(), closed)
  assert.equal(block(narrowPreview, ".preview-panel.is-open").match(/transition:\s*([^;]+);/)?.[1]?.trim(), "transform var(--motion-base) var(--ease-out), visibility 0s")
})

test("the composer morph stays measured on both widths", () => {
  const map = tokens()
  const desk = ms(map, "--composer-morph-desk-box") + ms(map, "--composer-morph-desk-travel") + ms(map, "--composer-morph-desk-name")
  const phone = ms(map, "--composer-morph-phone-box") + ms(map, "--composer-morph-phone-travel")
  const field = ms(map, "--composer-morph-field")
  assert.ok(ms(map, "--composer-morph-phone-box") >= 150, "the phone box segment is long enough to read")
  assert.ok(ms(map, "--composer-morph-phone-travel") >= 220, "the phone travel segment is long enough to follow")
  assert.ok(field >= 320 && field <= 480, `the field height settles on a longer beat, got ${field}ms`)
  assert.ok(phone >= 380 && phone <= 500, `the phone morph totals a longer beat, got ${phone}ms`)
  assert.ok(desk >= 560 && desk <= 720, `the desktop morph totals a longer score, got ${desk}ms`)
})

test("the preview sheet waits out its own close slide before hiding", () => {
  const map = tokens()
  const fast = ms(map, "--motion-fast")
  const base = ms(map, "--motion-base")
  const source = read("src/web/public/preview.js")
  const slide = /const PREVIEW_SLIDE_MS = (\d+)/.exec(source)
  assert.ok(slide !== null, "preview.js names its slide wait")
  const wait = Number(slide[1])
  assert.equal(wait, fast, `the close hide wait ${wait}ms matches the fast register ${fast}ms`)
  assert.ok(wait <= base, `the hide wait ${wait}ms does not outlive the structural register ${base}ms`)
  assert.match(source, /closeDelay: previewReduced\(doc\) \? 0 : PREVIEW_SLIDE_MS/)
})
