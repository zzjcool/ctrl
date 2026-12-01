import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

const css = readFileSync(path.join(repoRoot, "src/web/public/styles.css"), "utf8")

const appJs = readFileSync(path.join(repoRoot, "src/web/public/app.js"), "utf8")

const RULE = /([^{}]*)\{([^{}]*)\}/g

const RAW_PIXEL = /(?<![\w-])\d+(?:\.\d+)?px/i

interface CssRule {
  selector: string
  body: string
}

function cssRules(sheet: string): CssRule[] {
  const rules: CssRule[] = []
  for (const match of sheet.matchAll(RULE)) rules.push({ selector: (match[1] ?? "").trim(), body: match[2] ?? "" })
  return rules
}

function ruleBody(sheet: string, selector: string): string {
  const found = cssRules(sheet).filter((rule) => rule.selector === selector)
  assert.ok(found.length >= 1, `styles.css must declare ${selector}`)
  return found[0].body
}

function declarations(body: string): { property: string; value: string }[] {
  const found: { property: string; value: string }[] = []
  for (const part of body.split(";")) {
    const colon = part.indexOf(":")
    if (colon <= 0) continue
    const property = part.slice(0, colon).trim()
    const value = part.slice(colon + 1).trim()
    if (property === "" || value === "") continue
    found.push({ property, value })
  }
  return found
}

function declared(body: string, property: string): string {
  const hit = declarations(body).filter((declaration) => declaration.property === property)
  assert.equal(hit.length, 1, `expected exactly one ${property} declaration, found ${hit.length}`)
  return hit[0].value
}

function tokenPixels(name: string): number {
  const match = new RegExp(`--${name}:\\s*(\\d+)px`).exec(css)
  assert.ok(match, `styles.css must declare --${name} in whole pixels`)
  return Number(match[1])
}

function firstPixels(value: string): number {
  const match = RAW_PIXEL.exec(value)
  assert.ok(match, `${value} carries no pixel length`)
  return Number.parseFloat(match[0])
}

function sliceFrom(source: string, marker: string, until: string): string {
  const start = source.indexOf(marker)
  assert.ok(start >= 0, `app.js is missing ${marker}`)
  const end = source.indexOf(until, start)
  assert.ok(end > start, `app.js is missing ${until} after ${marker}`)
  return source.slice(start, end)
}

const buildRowSource = sliceFrom(appJs, "function buildRow(event)", "function recordOf(event)")

const buildThinkingSource = sliceFrom(appJs, "function buildThinking()", "function setThinkingOpen(")

const bootRowSource = sliceFrom(appJs, "function bootRow(index)", "function fillBootRows(")

test("the timeline row is one track, so the message takes the row's whole width", () => {
  const row = ruleBody(css, ".row")
  const columns = declared(row, "grid-template-columns")
  assert.equal(columns, "minmax(0, 1fr)", "the row holds one track, and the body is what fills it")
  assert.doesNotMatch(columns, /var\(--time-col\)/, "a clock column charges every message for the width of its clock")
  assert.equal(declared(row, "display"), "grid", "the clock is a row of the same grid, not a column of it")
  assert.equal(declared(ruleBody(css, ".row-body"), "min-width"), "0")
  assert.doesNotMatch(row, /grid-template-areas|grid-auto-flow:\s*column/, "nothing may move the clock out of source order")
})

test("no rule keeps a clock track, and the token that sized it is gone from both sides", () => {
  assert.doesNotMatch(css, /--time-col\s*:/, "a token nothing references must not stay declared")
  assert.doesNotMatch(css, /var\(--time-col\)/, "a leftover reference leaves a row two-track again")
  const leftovers = cssRules(css)
    .filter((rule) => rule.selector.includes(".row-time"))
    .filter((rule) => rule.selector.includes(":has"))
    .map((rule) => rule.selector)
  assert.deepEqual(leftovers, [], "the single-track row needs no exception for a row that draws no clock")
})

test("the day separator and the boot skeleton ride the row's own single track", () => {
  for (const selector of [".sep", ".boot-row"]) {
    const columns = declared(ruleBody(css, selector), "grid-template-columns")
    assert.equal(columns, "minmax(0, 1fr)", `${selector} stands in for a row, so it is one track too`)
    assert.doesNotMatch(columns, /var\(--time-col\)/, `${selector} must not keep a clock track the row dropped`)
  }
})

test("the clock is a line under the message, on its left edge, one space step below it", () => {
  assert.equal(firstPixels(declared(ruleBody(css, ".row"), "gap")), tokenPixels("space-1"), "the clock hugs the message it belongs to")
  const time = ruleBody(css, ".row-time")
  assert.equal(declared(time, "text-align"), "left", "a line under the message starts where the message starts")
  assert.equal(declared(time, "font-size"), "var(--text-micro)")
  assert.doesNotMatch(time, /padding-top/, "a line under the body needs no leading of its own")
})

test("a user, an agent and a thinking row all append the clock after the body", () => {
  for (const [name, source] of [
    ["buildRow", buildRowSource],
    ["buildThinking", buildThinkingSource],
  ] as const) {
    assert.match(source, /time\.className = "row-time"/, `${name} builds the clock line`)
    assert.match(source, /row\.append\(body, time\)/, `${name} appends the body first and the clock under it`)
  }
  assert.doesNotMatch(appJs, /row\.append\(time, body\)/, "a clock appended before the body paints above the message")
})

test("the boot skeleton draws its bars first and the clock's bar under them", () => {
  assert.match(bootRowSource, /row\.append\(body, el\("span", "skeleton-line"\)\)/)
  assert.doesNotMatch(bootRowSource, /row\.appendChild\(el\("span", "skeleton-line"\)\)/)
})
