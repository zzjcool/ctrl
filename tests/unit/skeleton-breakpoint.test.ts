import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

const css = readFileSync(path.join(repoRoot, "src/web/public/styles.css"), "utf8")

const RULE = /([^{}]*)\{([^{}]*)\}/g

const PHONE = "@media (max-width: 900px)"

interface CssRule {
  selector: string
  body: string
}

function blockBody(source: string, opener: string): string {
  const start = source.indexOf(opener)
  assert.ok(start >= 0, `styles.css must declare ${opener}`)
  const open = source.indexOf("{", start)
  assert.ok(open > start, `${opener} must open a block`)
  let depth = 0
  for (let index = open; index < source.length; index += 1) {
    if (source[index] === "{") depth += 1
    else if (source[index] === "}") {
      depth -= 1
      if (depth === 0) return source.slice(open + 1, index)
    }
  }
  assert.fail(`${opener} is never closed`)
}

function outsideBreakpoints(source: string): string {
  const openers = /@media[^{]*\{/g
  let out = ""
  let cursor = 0
  for (let match = openers.exec(source); match; match = openers.exec(source)) {
    out += source.slice(cursor, match.index)
    let depth = 1
    let index = openers.lastIndex
    while (index < source.length && depth > 0) {
      if (source[index] === "{") depth += 1
      else if (source[index] === "}") depth -= 1
      index += 1
    }
    cursor = index
    openers.lastIndex = index
  }
  return out + source.slice(cursor)
}

function rules(sheet: string): CssRule[] {
  const found: CssRule[] = []
  for (const match of sheet.matchAll(RULE)) {
    found.push({ selector: (match[1] ?? "").trim(), body: match[2] ?? "" })
  }
  return found
}

function ruleBody(sheet: string, selector: string): string {
  const found = rules(sheet).filter((rule) => rule.selector === selector)
  assert.equal(found.length, 1, `${selector} must be declared exactly once, found ${found.length}`)
  return found[0].body
}

function declared(body: string, property: string): string {
  const found: string[] = []
  for (const part of body.split(";")) {
    const colon = part.indexOf(":")
    if (colon <= 0) continue
    const name = part.slice(0, colon).trim()
    const value = part.slice(colon + 1).trim()
    if (name === property && value !== "") found.push(value)
  }
  assert.equal(found.length, 1, `expected exactly one ${property} declaration, found ${found.length}`)
  return found[0]
}

function rowSpan(value: string): { start: number; end: number } {
  const match = /^(\d+)(?:\s*\/\s*(\d+))?$/.exec(value)
  assert.ok(match, `grid-row ${value} must name whole rows`)
  const start = Number(match[1])
  return { start, end: match[2] === undefined ? start : Number(match[2]) }
}

const phone = blockBody(css, PHONE)

test("the phone breakpoint re-places the placeholder on a single row of the stage", () => {
  assert.ok(
    css.indexOf(PHONE) > css.indexOf(".boot-skeleton {"),
    "the breakpoint block has to come after the bare rule or the override loses the cascade",
  )
  const span = rowSpan(declared(ruleBody(phone, ".boot-skeleton"), "grid-row"))
  assert.equal(span.end, span.start + 1, "an open end line spans to the bottom of the stage and paints over the composer")
})

test("the placeholder starts on the row the timeline occupies in the same breakpoint", () => {
  const timeline = rowSpan(declared(ruleBody(phone, "#timeline"), "grid-row"))
  const skeleton = rowSpan(declared(ruleBody(phone, ".boot-skeleton"), "grid-row"))
  const composer = rowSpan(declared(ruleBody(phone, "#composer"), "grid-row"))
  assert.equal(
    skeleton.start,
    timeline.start,
    "the placeholder must follow the timeline row, not a row number written down once",
  )
  assert.notEqual(
    skeleton.start,
    composer.start,
    "below 900px the composer takes the row the desktop rule used to paint the placeholder over",
  )
})

test("the bare rule keeps the desktop order, where the timeline owns row 2", () => {
  const bare = outsideBreakpoints(css)
  assert.equal(
    declared(ruleBody(bare, ".boot-skeleton"), "grid-row"),
    "2 / 3",
    "above 900px the stage puts the timeline on row 2, so the placeholder spans it there",
  )
  assert.equal(declared(ruleBody(bare, ".timeline.is-booting + .boot-skeleton"), "visibility"), "visible")
})
