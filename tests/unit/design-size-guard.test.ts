import assert from "node:assert/strict"
import { readdirSync, readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import {
  isTokenBlock,
  reportOf,
  scanCssDeclarations,
  splitValues,
  violationText,
  type Violation,
} from "../support/design-css.ts"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const publicDir = path.join(repoRoot, "src/web/public")
const design = readFileSync(path.join(repoRoot, "DESIGN.md"), "utf8")

function publicFiles(extension: string): { file: string; source: string }[] {
  const names = readdirSync(publicDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(extension))
    .map((entry) => entry.name)
    .sort()
  assert.ok(names.length > 0, `src/web/public carries no ${extension} file`)
  return names.map((name) => ({ file: `src/web/public/${name}`, source: readFileSync(path.join(publicDir, name), "utf8") }))
}

const sheets = publicFiles(".css")
const scripts = publicFiles(".js")

const SIZE_RULE = "DESIGN.md §5: a size is a 4px multiple, a percentage, a keyword or a token"
const TOKEN_ALIVE_RULE = "DESIGN.md §7: a declared token is read somewhere or listed in a token table"

const SIZE_PROPERTY = /^(?:width|height|min-width|min-height|max-width|max-height|inline-size|block-size|flex-basis)$/
const SIZE_KEYWORD = /^(?:auto|none|fit-content|min-content|max-content|stretch|inherit|initial|unset)$/
const SIZE_TOKEN = /^var\(--[a-z0-9-]+\)$/
const SIZE_FUNCTION = /^(?:calc|min|max|clamp)\(/
const SIZE_PIXELS = /^([+-]?(?:\d+\.?\d*|\.\d+))px$/i
const SIZE_PERCENT = /^[+-]?(?:\d+\.?\d*|\.\d+)%$/

export function sizePartOk(part: string): boolean {
  if (SIZE_KEYWORD.test(part)) return true
  if (SIZE_TOKEN.test(part)) return true
  if (SIZE_FUNCTION.test(part)) return true
  if (/^[+-]?0+(?:\.0+)?$/.test(part)) return true
  if (SIZE_PERCENT.test(part)) return true
  const pixels = SIZE_PIXELS.exec(part)
  if (pixels === null) return false
  return Number(pixels[1]) % 4 === 0
}

export function sizeValueOk(value: string): boolean {
  const parts = splitValues(value.trim())
  if (parts.length === 0) return false
  return parts.every(sizePartOk)
}

export function sizeViolations(css: string, file: string): Violation[] {
  const violations: Violation[] = []
  for (const declaration of scanCssDeclarations(css)) {
    if (!SIZE_PROPERTY.test(declaration.property)) continue
    if (isTokenBlock(declaration)) continue
    const off = splitValues(declaration.value).filter((part) => !sizePartOk(part))
    if (off.length === 0) continue
    violations.push({ file, line: declaration.line, rule: SIZE_RULE, value: `${declaration.property}: ${declaration.value}` })
  }
  return violations
}

export function sizeKeyOf(violation: Violation): string {
  const colon = violation.value.indexOf(": ")
  const property = violation.value.slice(0, colon)
  const value = violation.value.slice(colon + 2)
  const off = splitValues(value).filter((part) => !sizePartOk(part))
  return `${violation.file} ${property} ${off.join(" ")}`
}

export const GRANDFATHERED_SIZES = new Map<string, number>([
  ["src/web/public/styles.css height 18px", 2],
  ["src/web/public/styles.css height 1px", 2],
  ["src/web/public/styles.css height 30px", 1],
  ["src/web/public/styles.css height 42px", 1],
  ["src/web/public/styles.css height 5px", 1],
  ["src/web/public/styles.css height 6px", 6],
  ["src/web/public/styles.css max-width 18ch", 1],
  ["src/web/public/styles.css min-height 30px", 3],
  ["src/web/public/styles.css min-height 38px", 1],
  ["src/web/public/styles.css min-height 42px", 2],
  ["src/web/public/styles.css min-width 2.5em", 1],
  ["src/web/public/styles.css width 18px", 1],
  ["src/web/public/styles.css width 1px", 1],
  ["src/web/public/styles.css width 5px", 2],
  ["src/web/public/styles.css width 6px", 6],
  ["src/web/public/ui.css height 10px", 1],
  ["src/web/public/work.css height 10px", 1],
  ["src/web/public/work.css height 2px", 1],
  ["src/web/public/work.css max-width 12ch", 1],
  ["src/web/public/work.css min-height 2.3em", 1],
  ["src/web/public/work.css width 10px", 1],
  ["src/web/public/work.css width 3.6em", 1],
])

export const GRANDFATHERED_SIZE_ENTRIES = 22
export const GRANDFATHERED_SIZE_TOTAL = 38

function measuredSizes(): Map<string, number> {
  const measured = new Map<string, number>()
  for (const sheet of sheets) {
    for (const violation of sizeViolations(sheet.source, sheet.file)) {
      const key = sizeKeyOf(violation)
      measured.set(key, (measured.get(key) ?? 0) + 1)
    }
  }
  return measured
}

export function newSizeViolations(measured: Map<string, number>, baseline: Map<string, number>): string[] {
  const report: string[] = []
  for (const [key, count] of measured) {
    const recorded = baseline.get(key)
    if (recorded === undefined) report.push(`${key} is written ${count} ${count === 1 ? "time" : "times"} and is not in the baseline`)
    else if (count > recorded) report.push(`${key} is written ${count} times, baseline records ${recorded}`)
  }
  return report.sort()
}

export function staleSizes(measured: Map<string, number>, baseline: Map<string, number>): string[] {
  const report: string[] = []
  for (const [key, recorded] of baseline) {
    const actual = measured.get(key)
    if (actual === undefined) report.push(`${key}: recorded ${recorded} but not written any more — drop the entry`)
    else if (recorded > actual) report.push(`${key}: recorded ${recorded}, now ${actual} — rewrite the entry to ${actual}`)
  }
  return report.sort()
}

test("a size off the 4px grid is reported, a percentage and a token are not", () => {
  const source = [
    ":root { --width-row: 56px; }",
    ".a { width: 10px; }",
    ".b { height: 44px; }",
    ".c { min-width: 50%; }",
    ".d { flex-basis: var(--space-4); }",
    ".e { flex-basis: 88px; }",
    ".f { max-height: none; }",
    ".g { width: calc(100% - 8px); }",
    ".h { width: 3.5em; }",
    ".i { height: 1px; }",
  ].join("\n")
  const violations = sizeViolations(source, "size.css")
  assert.deepEqual(
    violations.map((violation) => `${violation.line}:${violation.value}`),
    ["2:width: 10px", "9:width: 3.5em", "10:height: 1px"],
    "a bare size is a §5 spacing decision; 44 and 88 are on the grid and a token or a percentage is exempt",
  )
  assert.match(violationText(violations[0]), /DESIGN\.md §5/)
  assert.deepEqual(sizeKeyOf(violations[0]), "size.css width 10px")
})

test("no stylesheet writes a size the baseline does not already record", () => {
  const report = newSizeViolations(measuredSizes(), GRANDFATHERED_SIZES)
  assert.deepEqual(report, [], ["a new off-grid size:", ...report].join("\n"))
})

test("the size baseline only shrinks", () => {
  const report = staleSizes(measuredSizes(), GRANDFATHERED_SIZES)
  assert.deepEqual(report, [], ["the baseline moved:", ...report].join("\n"))
  const fixtures = new Map<string, number>([
    ["a.css width 10px", 2],
    ["a.css height 1px", 1],
  ])
  const baseline = new Map<string, number>([
    ["a.css width 10px", 1],
    ["a.css height 1px", 3],
    ["a.css width 3px", 1],
  ])
  assert.deepEqual(newSizeViolations(fixtures, baseline), ["a.css width 10px is written 2 times, baseline records 1"])
  assert.deepEqual(staleSizes(fixtures, baseline), [
    "a.css height 1px: recorded 3, now 1 — rewrite the entry to 1",
    "a.css width 3px: recorded 1 but not written any more — drop the entry",
  ])
})

test("the size baseline may not grow", () => {
  const total = [...GRANDFATHERED_SIZES.values()].reduce((sum, count) => sum + count, 0)
  assert.deepEqual(
    { entries: GRANDFATHERED_SIZES.size, total },
    { entries: GRANDFATHERED_SIZE_ENTRIES, total: GRANDFATHERED_SIZE_TOTAL },
    "every baseline line is a promise: fix the number, or lower the entries, before raising these",
  )
})

function declaredTokenNames(): string[] {
  const names = new Set<string>()
  for (const sheet of sheets) {
    if (sheet.file.endsWith("/styles.css") || sheet.file.endsWith("/palettes.css")) {
      for (const declaration of scanCssDeclarations(sheet.source)) {
        if (declaration.property.startsWith("--") && isTokenBlock(declaration)) names.add(declaration.property)
      }
    }
  }
  return [...names].sort()
}

function tokenIsRead(name: string): boolean {
  const use = new RegExp(`var\\(\\s*${name}\\s*[,)]`)
  const corpus = [...sheets, ...scripts].map((file) => file.source).join("\n")
  if (use.test(corpus)) return true
  return scripts.some((script) => script.source.includes(`"${name}"`) || script.source.includes(`'${name}'`))
}

export function tokenIsRegistered(name: string, text = design): boolean {
  return text.split("\n").some((line) => line.startsWith("|") && line.includes(`\`${name}\``))
}

test("every declared token is read somewhere or listed in a DESIGN.md token table", () => {
  const names = declaredTokenNames()
  assert.ok(names.length > 50, `only ${names.length} tokens were read, so this guard would pass on nothing`)
  const dead = names.filter((name) => !tokenIsRead(name) && !tokenIsRegistered(name))
  assert.deepEqual(
    dead.map((name) => `${TOKEN_ALIVE_RULE} — ${name}`),
    [],
    "delete the token, use it, or list it in the token table that owns its scale",
  )
  assert.equal(tokenIsRead("--never-read"), false, "no sheet or script reads a name nothing declares")
  assert.equal(tokenIsRegistered("--never-read"), false, "and no token table lists it either")
  assert.equal(tokenIsRead("--space-3"), true, "--space-3 is read by a rule")
  assert.equal(tokenIsRegistered("--clamp-tool"), true, "--clamp-tool is listed in the §7 clamp table")
})

test("the token tables are read as tables, never as prose", () => {
  const proseOnly = "the ink token `--fg-faint` is mentioned here, but no table lists it"
  const listed = "| `--fg-faint` | `16px` | a row |"
  assert.equal(tokenIsRegistered("--fg-faint", proseOnly), false)
  assert.equal(tokenIsRegistered("--fg-faint", listed), true)
})

test("a stylesheet still in scope is scanned for sizes", () => {
  assert.ok(sheets.length > 1, `only ${sheets.length} stylesheet was scanned`)
  assert.deepEqual(
    sheets.filter((sheet) => sheet.file.includes("/vendor/")).map((sheet) => sheet.file),
    [],
    "vendored code is not a file this contract governs",
  )
})
