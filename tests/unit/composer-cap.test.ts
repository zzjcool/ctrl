import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { appSources, moduleText, webDir } from "./app-source.ts"

interface ShapeRest {
  height: number
  attach: { left: number; top: number }
  send: { left: number; top: number }
}

const appJs = appSources()
const styles = readFileSync(path.join(webDir, "styles.css"), "utf8")
const constants = moduleText("constants.js")

interface CssRule {
  selector: string
  body: string
}

interface MediaBlock {
  query: string
  body: string
}

function functionSource(name: string): string {
  const marker = `function ${name}(`
  const at = appJs.indexOf(marker)
  assert.ok(at >= 0, `app.js is missing function ${name}`)
  const open = appJs.indexOf("{", at)
  let depth = 0
  for (let index = open; index < appJs.length; index += 1) {
    if (appJs[index] === "{") depth += 1
    if (appJs[index] === "}") depth -= 1
    if (depth === 0) return appJs.slice(at, index + 1)
  }
  assert.fail(`function ${name} never closes`)
}

function closeOf(source: string, open: number): number {
  let depth = 0
  for (let index = open; index < source.length; index += 1) {
    if (source[index] === "{") depth += 1
    if (source[index] === "}") depth -= 1
    if (depth === 0) return index
  }
  assert.fail("a block never closes")
}

function mediaBlocks(source: string): MediaBlock[] {
  const blocks: MediaBlock[] = []
  const opener = /@media\s*([^{]+)\{/g
  for (let match = opener.exec(source); match; match = opener.exec(source)) {
    const open = source.indexOf("{", match.index)
    const close = closeOf(source, open)
    blocks.push({ query: (match[1] ?? "").replace(/\s+/g, " ").trim(), body: source.slice(open + 1, close) })
    opener.lastIndex = close + 1
  }
  return blocks
}

function withoutMedia(source: string): string {
  let out = ""
  let cursor = 0
  const opener = /@media\s*[^{]+\{/g
  for (let match = opener.exec(source); match; match = opener.exec(source)) {
    const start = match.index
    const close = closeOf(source, source.indexOf("{", start))
    out += source.slice(cursor, start)
    cursor = close + 1
    opener.lastIndex = cursor
  }
  return out + source.slice(cursor)
}

function rulesOf(source: string): CssRule[] {
  const parsed: CssRule[] = []
  for (const match of source.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selector = (match[1] ?? "").replace(/\s+/g, " ").trim()
    const body = (match[2] ?? "").replace(/\s+/g, " ").trim()
    if (selector === "" || body === "" || selector.startsWith("@")) continue
    parsed.push({ selector, body })
  }
  return parsed
}

function selectorsOf(selector: string): string[] {
  return selector
    .split(",")
    .map((part) => part.replace(/\s+/g, " ").trim())
    .filter((part) => part !== "")
}

function bodiesFor(source: string, selector: string): string[] {
  return rulesOf(source)
    .filter((rule) => selectorsOf(rule.selector).includes(selector))
    .map((rule) => rule.body)
}

function valueOf(bodies: string[], property: string): string | undefined {
  for (const body of bodies) {
    for (const declaration of body.split(";")) {
      const colon = declaration.indexOf(":")
      if (colon <= 0) continue
      if (declaration.slice(0, colon).trim() !== property) continue
      return declaration.slice(colon + 1).trim()
    }
  }
  return undefined
}

const root = bodiesFor(withoutMedia(styles), ":root")

function token(name: string): string | undefined {
  return valueOf(root, name)
}

function resolvePixels(value: string): number | undefined {
  const text = value.trim()
  const reference = /^var\((--[a-z0-9-]+)\)$/.exec(text)
  if (reference) {
    const raw = token(reference[1] ?? "")
    return raw === undefined ? undefined : resolvePixels(raw)
  }
  if (!text.endsWith("px")) return undefined
  const size = Number.parseFloat(text)
  return Number.isFinite(size) ? size : undefined
}

function verticalPadding(bodies: string[]): { top: number; bottom: number } {
  const raw = valueOf(bodies, "padding")
  assert.ok(raw !== undefined, ".composer-input declares no padding")
  const parts = raw
    .split(/\s+/)
    .filter((part) => part !== "")
    .map((part) => resolvePixels(part))
  assert.ok(
    parts.length === 1 || parts.length === 2 || parts.length === 3 || parts.length === 4,
    `the field's padding shorthand has ${parts.length} sides: ${raw}`,
  )
  const top = parts[0]
  const bottom = parts.length === 1 ? parts[0] : parts.length === 2 ? parts[0] : parts[2]
  assert.ok(top !== undefined && bottom !== undefined, `the field's padding is not a pixel value: ${raw}`)
  return { top, bottom }
}

function capPixels(): number {
  const raw = token("--clamp-composer")
  assert.ok(raw !== undefined, ":root declares no --clamp-composer")
  assert.ok(raw.startsWith("calc(") && raw.endsWith(")"), `the composer cap is not a calc: ${raw}`)
  const terms = raw
    .slice(5, -1)
    .split("+")
    .map((term) => term.trim())
  assert.equal(terms.length, 3, `the cap is two lines plus the field's two paddings, got: ${raw}`)
  const scaled = /^2 \* ([\d.]+) \* var\(--text-body\)$/.exec(terms[0] ?? "")
  assert.ok(scaled, `the cap's first term is not two lines of body text: ${terms[0]}`)
  const lineHeight = Number.parseFloat(scaled[1] ?? "")
  const fontSize = resolvePixels("var(--text-body)")
  assert.ok(fontSize !== undefined, "--text-body is not a pixel value")
  let total = 2 * lineHeight * fontSize
  for (const term of terms.slice(1)) {
    const pad = resolvePixels(term)
    assert.ok(pad !== undefined, `the cap adds a padding that does not resolve to pixels: ${term}`)
    total += pad
  }
  return total
}

function inputMaxHeightReader(computed: string, fallback: number): (input: unknown) => number {
  const source = [functionSource("inputMaxHeight"), "return inputMaxHeight"].join("\n\n")
  const build = new Function("MAX_INPUT_HEIGHT", "getComputedStyle", source) as (
    max: number,
    style: (input: unknown) => { maxHeight: string },
  ) => (input: unknown) => number
  return build(fallback, () => ({ maxHeight: computed }))
}

interface Field {
  style: Record<string, string>
  scrollHeight: number
}

function autosized(field: Field, cap: number): number {
  const source = [functionSource("autosize"), "return autosize"].join("\n\n")
  const build = new Function("els", "inputMaxHeight", "composerShape", source) as (
    els: { input: Field },
    inputMaxHeight: (input: Field) => number,
    composerShape: { sync: () => void; snapshot: () => ShapeRest },
  ) => () => void
  let syncs = 0
  const run = build({ input: field }, () => cap, {
    sync: () => {
      syncs += 1
    },
    snapshot: () => ({ height: 0, line: 0, attach: { left: 0, top: 0 }, send: { left: 0, top: 0 } }),
  })
  run()
  return syncs
}

const inputBase = bodiesFor(withoutMedia(styles), ".composer-input")
const cap = capPixels()
const bodySize = resolvePixels("var(--text-body)") ?? 0
const lineHeight = Number.parseFloat(valueOf(inputBase, "line-height") ?? "")
const line = Number.isFinite(lineHeight) ? lineHeight * bodySize : 0

test("the composer cap is two lines of the field's own text plus its vertical padding", () => {
  assert.equal(
    valueOf(inputBase, "font-size"),
    "var(--text-body)",
    `.composer-input must type at the size the cap is written against, got: ${valueOf(inputBase, "font-size")}`,
  )
  assert.ok(Number.isFinite(lineHeight), `.composer-input declares no numeric line-height, got: ${lineHeight}`)
  const padding = verticalPadding(inputBase)
  assert.equal(
    cap,
    Number((2 * line + padding.top + padding.bottom).toFixed(4)),
    `the cap ${cap}px is not two ${line}px lines plus ${padding.top}+${padding.bottom}px of padding`,
  )
  assert.equal(
    valueOf(inputBase, "max-height"),
    "var(--clamp-composer)",
    `.composer-input must cap on the shared token, got: ${valueOf(inputBase, "max-height")}`,
  )
})

test("one token caps the field, so the phone and the desktop stop at the same height", () => {
  assert.equal(
    styles.split("--clamp-composer:").length - 1,
    1,
    "the cap is written once in :root; a second declaration would make one end cap elsewhere",
  )
  const blocks = mediaBlocks(styles)
  assert.ok(blocks.length > 0, "styles.css declares no media block at all")
  for (const block of blocks) {
    const field = bodiesFor(block.body, ".composer-input")
    assert.equal(
      valueOf(field, "max-height"),
      undefined,
      `@media ${block.query} re-caps .composer-input; both ends must read the :root token`,
    )
    assert.equal(
      block.body.includes("--clamp-composer"),
      false,
      `@media ${block.query} rewrites --clamp-composer; the cap cannot differ by width`,
    )
  }
  assert.notEqual(
    Math.round(cap),
    200,
    "the field grew to the bare 200px fallback, so the cap is not two lines of text",
  )
})

test("the field height is interpolated in the shape layer and reduced motion turns that interpolation off", () => {
  assert.equal(
    valueOf(inputBase, "transition"),
    undefined,
    "no CSS height transition may race the shape layer's field flight",
  )
  const shape = moduleText("composer-shape.js")
  assert.match(shape, /fieldMs: \(\) => motionTokenMs\(els\.composerBox, "--composer-morph-field"\)/, "the field flight reads the composer field token")
  assert.match(shape, /const options = \{ duration, easing: RESIZE_EASING, fill: "backwards" \}/, "the field flight is a single linear interpolation")
  assert.match(shape, /if \(deps\.reducedMotion\(\)/, "reduced motion skips the field flight")
  const reduced = mediaBlocks(styles).filter((block) => block.query.includes("prefers-reduced-motion: reduce"))
  assert.equal(reduced.length, 1, "styles.css must carry exactly one reduced-motion block")
  const body = reduced[0]?.body ?? ""
  assert.match(body, /transition-duration: 0s !important;/, "reduced motion still zeroes CSS transitions")
})

test("inputMaxHeight reads the computed max-height, so the 200px constant is only the fallback", () => {
  const source = functionSource("inputMaxHeight")
  assert.match(source, /getComputedStyle\(input\)\.maxHeight/, "the cap must come from the computed style")
  assert.equal(
    source.includes("style.maxHeight"),
    false,
    "reading the inline style measures what autosize just wrote, not the stylesheet's ceiling",
  )
  assert.equal(
    inputMaxHeightReader(`${cap}px`, 200)({}),
    cap,
    "the computed cap must win over the fallback",
  )
  assert.equal(inputMaxHeightReader("none", 200)({}), 200, "an uncapped field falls back to the constant")
  assert.equal(inputMaxHeightReader("", 200)({}), 200, "an unreadable max-height falls back to the constant")
  assert.match(constants, /MAX_INPUT_HEIGHT = 200/, "MAX_INPUT_HEIGHT stays the fallback, not the cap")
})

test("the field never flashes a scrollbar at the rounded two-line boundary and measures without a stale scrollbar", () => {
  const cap = capPixels()
  const reads: Array<{ overflow: string; height: string; scrollHeight: number }> = []
  let phase = 0
  const field = {
    style: { overflowY: "auto", height: "64.8px" },
    get scrollHeight() {
      reads.push({ overflow: String(this.style.overflowY), height: String(this.style.height), scrollHeight: phase === 0 ? cap + 0.2 : cap + 0.2 })
      return phase === 0 ? cap + 0.2 : cap + 0.2
    },
  }
  autosized(field as unknown as Field, cap)
  assert.equal(reads[0]?.overflow, "hidden", "the stale scrollbar is cleared before the content height is measured")
  assert.equal(reads[0]?.height, "auto", "the height is reset after the scrollbar is hidden and before measuring")
  assert.equal(field.style.height, `${cap}px`, "two rounded lines land on the cap")
  assert.equal(field.style.overflowY, "hidden", "the 0.2px scrollHeight rounding at two lines must not turn scrolling on")
  phase = 1
  const third = { style: { overflowY: "hidden", height: `${cap}px` }, scrollHeight: cap + 1.6 }
  autosized(third as unknown as Field, cap)
  assert.equal(third.style.overflowY, "auto", "a genuinely taller third line keeps its scrollbar")
})

test("the field grows line by line, then caps and scrolls its third line", () => {
  const padding = verticalPadding(inputBase)
  const box = (rows: number): number => Number((rows * line + padding.top + padding.bottom).toFixed(4))
  const lines = [
    { rows: 1, scrollHeight: box(1), height: `${box(1)}px`, overflow: "hidden" },
    { rows: 2, scrollHeight: box(2), height: `${cap}px`, overflow: "hidden" },
    { rows: 3, scrollHeight: box(3), height: `${cap}px`, overflow: "auto" },
  ]
  for (const expected of lines) {
    const field: Field = { style: {}, scrollHeight: expected.scrollHeight }
    const syncs = autosized(field, cap)
    assert.equal(syncs, 1, "every autosize must hand the height to the shape sync")
    assert.equal(
      field.style.height,
      expected.height,
      `${expected.rows} rows of ${expected.scrollHeight}px must stand ${expected.height} tall`,
    )
    assert.equal(field.style.overflowY, expected.overflow, `${expected.rows} rows must scroll: ${expected.overflow}`)
  }
  assert.equal(box(2), cap, "two rows must land exactly on the cap, so the second line does not scroll")
  assert.match(appJs, /const cap = inputMaxHeight\(input\)/, "autosize must cap on the stylesheet's ceiling")
  assert.match(appJs, /composerShape\.sync\(resting\)/, "autosize must still feed the shape, from the rectangle it held before resizing the field")
  assert.match(appJs, /const resting = composerShape\.snapshot\(\)/, "and it must hold that rectangle before the height changes")
})
