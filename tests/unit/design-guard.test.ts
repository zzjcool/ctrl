import assert from "node:assert/strict"
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const publicDir = path.join(repoRoot, "src/web/public")

export interface Violation {
  file: string
  line: number
  rule: string
  value: string
}

const GRADIENT_RULE = "DESIGN.md §2.3: no gradients (linear, radial, conic, text, mask)"
const COLOR_RULE = "DESIGN.md §7: a raw color literal belongs only in the :root token block"
const FONT_RULE = "DESIGN.md §7: font-size must use a --text-* token"
const RADIUS_RULE = "DESIGN.md §4: border-radius must be var(--radius-*) or one of 8/12/16/24/40px"
const SPACING_RULE = "DESIGN.md §5: every spacing value is a 4px multiple or a --space-* token"
const GLYPH_RULE = "DESIGN.md §6.3: a text glyph is not an icon"
const ICON_RULE = "DESIGN.md §6.2: an icon is an 18x18 body in a transparent 24x24 frame, stroke-width 1.5, currentColor"
const MOTION_RULE = "DESIGN.md §8.5: a transition or animation duration is a var(--motion-*) token"
const CLAMP_RULE = "DESIGN.md §7: max-height is var(--clamp-*) or none"
const VARIABLE_RULE = "DESIGN.md §7: a var(--x) reference must be declared in :root or a theme block"

function lineStarts(text: string): number[] {
  const starts = [0]
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] === "\n") starts.push(index + 1)
  }
  return starts
}

function lineOf(starts: number[], offset: number): number {
  let low = 0
  let high = starts.length - 1
  while (low < high) {
    const middle = Math.ceil((low + high) / 2)
    if (starts[middle] <= offset) low = middle
    else high = middle - 1
  }
  return low + 1
}

export function violationText(violation: Violation): string {
  return `${violation.rule} — ${violation.file}:${violation.line}: ${violation.value}`
}

function reportOf(violations: Violation[]): string {
  return ["DESIGN.md violations:", ...violations.map(violationText)].join("\n")
}

export function stripCssComments(source: string): string {
  let out = ""
  let index = 0
  while (index < source.length) {
    if (source[index] === "/" && source[index + 1] === "*") {
      let end = index + 2
      while (end < source.length && !(source[end] === "*" && source[end + 1] === "/")) end += 1
      const stop = Math.min(end + 2, source.length)
      out += source.slice(index, stop).replace(/[^\n]/g, " ")
      index = stop
      continue
    }
    out += source[index]
    index += 1
  }
  return out
}

function skipString(text: string, start: number): number {
  const quote = text[start]
  let index = start + 1
  while (index < text.length) {
    if (text[index] === "\\") {
      index += 2
      continue
    }
    if (text[index] === quote) return index + 1
    index += 1
  }
  return text.length
}

function skipParens(text: string, start: number): number {
  let depth = 0
  let index = start
  while (index < text.length) {
    const char = text[index]
    if (char === '"' || char === "'") {
      index = skipString(text, index)
      continue
    }
    if (char === "(") depth += 1
    if (char === ")") {
      depth -= 1
      if (depth === 0) return index + 1
    }
    index += 1
  }
  return text.length
}

export interface Declaration {
  property: string
  value: string
  line: number
  ancestors: string[]
}

export function scanCssDeclarations(css: string): Declaration[] {
  const text = stripCssComments(css)
  const starts = lineStarts(text)
  const declarations: Declaration[] = []
  const ancestors: string[] = []
  let statementStart = 0
  let index = 0

  const settle = (end: number): void => {
    const from = statementStart
    statementStart = end + 1
    const raw = text.slice(from, end)
    const colon = raw.indexOf(":")
    if (colon <= 0) return
    const lead = raw.length - raw.trimStart().length
    const property = raw.slice(lead, colon).trim()
    const value = raw.slice(colon + 1).trim()
    if (property === "" || value === "") return
    if (property.startsWith("@") || /\s/.test(property)) return
    declarations.push({ property, value, line: lineOf(starts, from + lead), ancestors: [...ancestors] })
  }

  while (index < text.length) {
    const char = text[index]
    if (char === '"' || char === "'") {
      index = skipString(text, index)
      continue
    }
    if (char === "(") {
      index = skipParens(text, index)
      continue
    }
    if (char === "{") {
      ancestors.push(text.slice(statementStart, index).trim())
      statementStart = index + 1
      index += 1
      continue
    }
    if (char === ";") {
      settle(index)
      index += 1
      continue
    }
    if (char === "}") {
      settle(index)
      ancestors.pop()
      index += 1
      continue
    }
    index += 1
  }
  return declarations
}

const TOKEN_SELECTOR = /^:root(?:\[data-palette=(?:"(?:terracotta|forest|dusk)"|terracotta|forest|dusk)\])?(?:\[data-theme=(?:"(?:light|dark)"|light|dark)\]|:not\(\[data-theme=(?:"light"|light)\]\))?$/

function isTokenBlock(declaration: Declaration): boolean {
  const own = declaration.ancestors[declaration.ancestors.length - 1]
  if (own === undefined || own.startsWith("@")) return false
  return own.split(",").every((part) => TOKEN_SELECTOR.test(part.trim()))
}

const GRADIENT_PATTERN = /(?:repeating-)?(?:linear|radial|conic)-gradient/gi

export function gradientViolations(source: string, file: string): Violation[] {
  const text = stripCssComments(source)
  const starts = lineStarts(text)
  const violations: Violation[] = []
  for (const match of text.matchAll(GRADIENT_PATTERN)) {
    violations.push({ file, line: lineOf(starts, match.index ?? 0), rule: GRADIENT_RULE, value: match[0] })
  }
  return violations
}

const HEX_COLOR = /#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{4}|[0-9a-fA-F]{3})(?![0-9a-zA-Z_-])/g
const FUNCTION_COLOR = /\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch)\(/gi

export function colorLiterals(value: string): string[] {
  const found: string[] = []
  for (const match of value.matchAll(HEX_COLOR)) found.push(match[0])
  for (const match of value.matchAll(FUNCTION_COLOR)) found.push(match[0])
  return found
}

export function colorViolations(css: string, file: string): Violation[] {
  const violations: Violation[] = []
  for (const declaration of scanCssDeclarations(css)) {
    if (isTokenBlock(declaration)) continue
    if (colorLiterals(declaration.value).length === 0) continue
    violations.push({
      file,
      line: declaration.line,
      rule: COLOR_RULE,
      value: `${declaration.property}: ${declaration.value}`,
    })
  }
  return violations
}

export function textColorViolations(source: string, file: string): Violation[] {
  const starts = lineStarts(source)
  const violations: Violation[] = []
  const seen = new Set<number>()
  const patterns = [HEX_COLOR, FUNCTION_COLOR]
  for (const pattern of patterns) {
    for (const match of source.matchAll(pattern)) {
      const offset = match.index ?? 0
      if (seen.has(offset)) continue
      seen.add(offset)
      violations.push({ file, line: lineOf(starts, offset), rule: COLOR_RULE, value: match[0] })
    }
  }
  return violations.sort((left, right) => left.line - right.line)
}

export function fontValueOk(value: string): boolean {
  const text = value.trim()
  return /^var\(--text-[a-z0-9-]+\)$/.test(text) || text === "inherit"
}

export function fontSizeViolations(css: string, file: string): Violation[] {
  const violations: Violation[] = []
  for (const declaration of scanCssDeclarations(css)) {
    if (declaration.property !== "font-size") continue
    if (isTokenBlock(declaration)) continue
    if (fontValueOk(declaration.value)) continue
    violations.push({
      file,
      line: declaration.line,
      rule: FONT_RULE,
      value: `${declaration.property}: ${declaration.value}`,
    })
  }
  return violations
}

const RADIUS_STEPS = [8, 12, 16, 24, 40]
const RADIUS_PROPERTY = /^border(?:-(?:top|bottom|start|end)-(?:left|right|start|end))?-radius$/
const PX_VALUE = /^([+-]?(?:\d+\.?\d*|\.\d+))px$/i
const SCALED_VALUE = /^([+-]?(?:\d+\.?\d*|\.\d+))([a-z%]+)$/i

export function splitValues(value: string): string[] {
  const parts: string[] = []
  let current = ""
  let depth = 0
  for (const char of value) {
    if (char === "(") depth += 1
    if (char === ")") depth = Math.max(0, depth - 1)
    if (/\s/.test(char) && depth === 0) {
      if (current !== "") parts.push(current)
      current = ""
      continue
    }
    current += char
  }
  if (current !== "") parts.push(current.trim())
  return parts.filter((part) => part !== "")
}

export function radiusPartOk(part: string): boolean {
  if (part === "0" || part === "inherit") return true
  if (/^var\(--radius-[a-z0-9-]+\)$/.test(part)) return true
  const pixels = PX_VALUE.exec(part)
  if (pixels === null) return false
  return RADIUS_STEPS.includes(Number(pixels[1]))
}

export function radiusValueOk(value: string): boolean {
  const parts = splitValues(value.trim())
  if (parts.length === 0) return false
  return parts.every(radiusPartOk)
}

export function radiusViolations(css: string, file: string): Violation[] {
  const violations: Violation[] = []
  for (const declaration of scanCssDeclarations(css)) {
    if (!RADIUS_PROPERTY.test(declaration.property)) continue
    if (radiusValueOk(declaration.value)) continue
    violations.push({
      file,
      line: declaration.line,
      rule: RADIUS_RULE,
      value: `${declaration.property}: ${declaration.value}`,
    })
  }
  return violations
}

const SPACING_PROPERTY =
  /^(?:padding|margin)(?:-(?:top|right|bottom|left|block|inline|block-start|block-end|inline-start|inline-end))?$|^(?:row-gap|column-gap|gap)$/

function onGrid(value: number): boolean {
  if (!Number.isFinite(value)) return false
  return Number.isInteger(value / 4)
}

function calcOk(part: string): boolean {
  const inner = part.slice("calc(".length, -1).replace(/var\(--space-[a-z0-9-]+\)/g, "8px")
  for (const match of inner.matchAll(/([+-]?(?:\d+\.?\d*|\.\d+))([a-z%]*)/gi)) {
    const amount = Number(match[1])
    const unit = (match[2] ?? "").toLowerCase()
    if (unit === "") continue
    if (unit === "px") {
      if (!onGrid(amount)) return false
      continue
    }
    if (amount !== 0) return false
  }
  return true
}

export function spacingPartOk(part: string): boolean {
  if (part === "0" || part === "auto" || part === "inherit") return true
  if (/^var\(--space-[a-z0-9-]+\)$/.test(part)) return true
  if (part.startsWith("calc(") && part.endsWith(")")) return calcOk(part)
  const pixels = PX_VALUE.exec(part)
  if (pixels !== null) return onGrid(Number(pixels[1]))
  const scaled = SCALED_VALUE.exec(part)
  if (scaled !== null) return Number(scaled[1]) === 0
  return /^[+-]?0+(?:\.0+)?$/.test(part)
}

export function spacingValueOk(value: string): boolean {
  const parts = splitValues(value.trim())
  if (parts.length === 0) return false
  return parts.every(spacingPartOk)
}

export function spacingViolations(css: string, file: string): Violation[] {
  const violations: Violation[] = []
  for (const declaration of scanCssDeclarations(css)) {
    if (!SPACING_PROPERTY.test(declaration.property)) continue
    if (isTokenBlock(declaration)) continue
    if (spacingValueOk(declaration.value)) continue
    violations.push({
      file,
      line: declaration.line,
      rule: SPACING_RULE,
      value: `${declaration.property}: ${declaration.value}`,
    })
  }
  return violations
}

const MOTION_PROPERTY = /^(?:-webkit-)?(?:transition|animation)(?:-duration)?$/
const MOTION_OFF_SWITCH = "@media (prefers-reduced-motion"
const DURATION_LITERAL = /(\d*\.?\d+)(ms|s)(?![a-z0-9-])/gi

export function motionValueOk(value: string): boolean {
  for (const match of value.matchAll(DURATION_LITERAL)) {
    if (Number(match[1]) !== 0) return false
  }
  return true
}

function isMotionOffSwitch(declaration: Declaration): boolean {
  return declaration.ancestors.some((ancestor) => ancestor.startsWith(MOTION_OFF_SWITCH))
}

export function motionViolations(css: string, file: string): Violation[] {
  const violations: Violation[] = []
  for (const declaration of scanCssDeclarations(css)) {
    if (!MOTION_PROPERTY.test(declaration.property)) continue
    if (isMotionOffSwitch(declaration)) continue
    if (motionValueOk(declaration.value)) continue
    violations.push({
      file,
      line: declaration.line,
      rule: MOTION_RULE,
      value: `${declaration.property}: ${declaration.value}`,
    })
  }
  return violations
}

const CLAMP_PROPERTY = /^(?:max-height|max-block-size)$/
const CLAMP_VALUE = /^(?:none|var\(--clamp-[a-z0-9-]+\))$/

export function clampValueOk(value: string): boolean {
  return CLAMP_VALUE.test(value.trim())
}

export function clampViolations(css: string, file: string): Violation[] {
  const violations: Violation[] = []
  for (const declaration of scanCssDeclarations(css)) {
    if (!CLAMP_PROPERTY.test(declaration.property)) continue
    if (clampValueOk(declaration.value)) continue
    violations.push({
      file,
      line: declaration.line,
      rule: CLAMP_RULE,
      value: `${declaration.property}: ${declaration.value}`,
    })
  }
  return violations
}

const VARIABLE_USE = /var\(\s*(--[a-z0-9-]+)/g
const RUNTIME_TOKEN_LIMIT = 5
const SYSTEM_DARK_ANCESTOR = /^@media \(prefers-color-scheme: dark\)/
const DARK_ATTRIBUTE = /\[data-theme=(?:"dark"|dark)\]/

export type Palette = "light" | "system dark" | "pinned dark"

const PALETTES: Palette[] = ["light", "system dark", "pinned dark"]

const RUNTIME_TOKENS: { name: string; reason: string }[] = []

export function declaredTokens(css: string): Record<Palette, Map<string, string>> {
  const base = new Map<string, string>()
  const systemDark = new Map<string, string>()
  const pinnedDark = new Map<string, string>()
  for (const declaration of scanCssDeclarations(css)) {
    if (!declaration.property.startsWith("--")) continue
    if (!isTokenBlock(declaration)) continue
    const own = declaration.ancestors[declaration.ancestors.length - 1] ?? ""
    const block = declaration.ancestors.some((ancestor) => SYSTEM_DARK_ANCESTOR.test(ancestor))
      ? systemDark
      : DARK_ATTRIBUTE.test(own)
        ? pinnedDark
        : base
    block.set(declaration.property, declaration.value)
  }
  return {
    light: new Map(base),
    "system dark": new Map([...base, ...systemDark]),
    "pinned dark": new Map([...base, ...pinnedDark]),
  }
}

export function undeclaredVariableViolations(css: string, file: string): Violation[] {
  const palettes = declaredTokens(css)
  const runtime = new Set(RUNTIME_TOKENS.map((token) => token.name))
  const text = stripCssComments(css)
  const starts = lineStarts(text)
  const found = new Map<string, { line: number; count: number; missing: Palette[] }>()
  for (const match of text.matchAll(VARIABLE_USE)) {
    const name = match[1]
    if (runtime.has(name)) continue
    const missing = PALETTES.filter((palette) => !palettes[palette].has(name))
    if (missing.length === 0) continue
    const hit = found.get(name)
    if (hit === undefined) {
      found.set(name, { line: lineOf(starts, match.index ?? 0), count: 1, missing })
      continue
    }
    hit.count += 1
  }
  return [...found.entries()].map(([name, hit]) => ({
    file,
    line: hit.line,
    rule: VARIABLE_RULE,
    value: `var(${name}) referenced ${hit.count === 1 ? "once" : `${hit.count} times`}, declared in no ${hit.missing.join(" / ")} palette`,
  }))
}

const ICON_GLYPHS = [
  { code: 0x2630, char: "\u2630", name: "U+2630 TRIGRAM FOR HEAVEN" },
  { code: 0x2715, char: "\u2715", name: "U+2715 MULTIPLICATION X" },
  { code: 0x00d7, char: "\u00d7", name: "U+00D7 MULTIPLICATION SIGN" },
  { code: 0xff0b, char: "\uff0b", name: "U+FF0B FULLWIDTH PLUS SIGN" },
  { code: 0x2299, char: "\u2299", name: "U+2299 CIRCLED DOT OPERATOR" },
  { code: 0x2304, char: "\u2304", name: "U+2304 DOWN ARROWHEAD" },
  { code: 0x25b2, char: "\u25b2", name: "U+25B2 BLACK UP-POINTING TRIANGLE" },
  { code: 0x25b6, char: "\u25b6", name: "U+25B6 BLACK RIGHT-POINTING TRIANGLE" },
  { code: 0x25b8, char: "\u25b8", name: "U+25B8 BLACK RIGHT-POINTING SMALL TRIANGLE" },
  { code: 0x25bc, char: "\u25bc", name: "U+25BC BLACK DOWN-POINTING TRIANGLE" },
  { code: 0x25be, char: "\u25be", name: "U+25BE BLACK DOWN-POINTING SMALL TRIANGLE" },
  { code: 0x25c0, char: "\u25c0", name: "U+25C0 BLACK LEFT-POINTING TRIANGLE" },
]

export function glyphViolations(source: string, file: string): Violation[] {
  const violations: Violation[] = []
  source.split("\n").forEach((line, index) => {
    for (const glyph of ICON_GLYPHS) {
      if (!line.includes(glyph.char)) continue
      violations.push({ file, line: index + 1, rule: GLYPH_RULE, value: `${glyph.name}: ${line.trim()}` })
    }
  })
  return violations
}

function clip(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim()
  return flat.length <= 80 ? flat : `${flat.slice(0, 77)}...`
}

const MARKUP_LITERAL = /"((?:[^"\\\n]|\\.)*)"|'((?:[^'\\\n]|\\.)*)'|`((?:[^`\\]|\\.)*)`/g
const GEOMETRY = /<(?:path|circle|rect|line|polyline|polygon)\b/
const PAINT = /\b(?:fill|stroke)="([^"\\]*)"/g

export function markupLiterals(source: string): { body: string; offset: number }[] {
  const found: { body: string; offset: number }[] = []
  for (const match of source.matchAll(MARKUP_LITERAL)) {
    const raw = match[1] ?? match[2] ?? match[3] ?? ""
    if (!raw.includes("<")) continue
    found.push({ body: raw.replace(/\\(.)/g, "$1"), offset: match.index ?? 0 })
  }
  return found
}

function bodyIsFramedAt18(body: string): boolean {
  if (/\bwidth="18"/.test(body) && /\bheight="18"/.test(body)) return true
  return /translate\(\s*3(?:px)?[\s,]+3(?:px)?\s*\)/.test(body)
}

function paintViolations(body: string): string[] {
  const bad: string[] = []
  for (const match of body.matchAll(PAINT)) {
    const paint = match[1] ?? ""
    if (paint === "currentColor" || paint === "none" || paint === "") continue
    bad.push(match[0])
  }
  return bad
}

export function iconViolations(source: string | undefined, file: string): Violation[] {
  if (source === undefined) {
    return [{ file, line: 1, rule: ICON_RULE, value: "icons.js is missing; DESIGN.md §6.1 vendors the Reicon path data there" }]
  }
  const starts = lineStarts(source)
  const violations: Violation[] = []
  const literals = markupLiterals(source)
  const frames = literals.filter((literal) => literal.body.includes("<svg"))
  const entries = literals.filter((literal) => !literal.body.includes("<svg") && GEOMETRY.test(literal.body))
  if (frames.length === 0 && entries.length === 0) {
    return [
      {
        file,
        line: 1,
        rule: ICON_RULE,
        value: "no icon markup found; every icon is a 24x24 frame, viewBox=\"0 0 24 24\", carrying an 18x18 body",
      },
    ]
  }
  if (frames.length === 0) {
    violations.push({
      file,
      line: 1,
      rule: ICON_RULE,
      value: "no <svg> frame found; every icon is a 24x24 frame, viewBox=\"0 0 24 24\", carrying an 18x18 body",
    })
  }
  for (const frame of frames) {
    const line = lineOf(starts, frame.offset)
    if (!/\bviewBox="0 0 24 24"/.test(frame.body)) {
      violations.push({ file, line, rule: ICON_RULE, value: `frame without viewBox="0 0 24 24": ${clip(frame.body)}` })
    }
    if (!bodyIsFramedAt18(frame.body)) {
      violations.push({
        file,
        line,
        rule: ICON_RULE,
        value: `frame does not declare the 18x18 body, add width="18" height="18" or transform="translate(3 3)": ${clip(frame.body)}`,
      })
    }
  }
  if (entries.length === 0) {
    violations.push({ file, line: 1, rule: ICON_RULE, value: "no icon markup found; every entry carries its own path data" })
  }
  for (const entry of entries) {
    const line = lineOf(starts, entry.offset)
    const stroked = /\bstroke-width="1\.5"/.test(entry.body)
    const filled = /\bfill="currentColor"/.test(entry.body)
    if (!stroked && !filled) {
      violations.push({
        file,
        line,
        rule: ICON_RULE,
        value: `entry with neither stroke-width="1.5" nor fill="currentColor": ${clip(entry.body)}`,
      })
    }
    for (const paint of paintViolations(entry.body)) {
      violations.push({ file, line, rule: ICON_RULE, value: `entry paints a color that is not currentColor: ${paint}` })
    }
  }
  return violations
}

export function inlineStyleViolations(source: string, file: string): Violation[] {
  const starts = lineStarts(source)
  const violations: Violation[] = []
  const check = (pattern: RegExp, rule: string, accept: (value: string) => boolean): void => {
    for (const match of source.matchAll(pattern)) {
      const value = (match[match.length - 1] ?? "").trim()
      if (accept(value)) continue
      const offset = (match.index ?? 0) + match[0].indexOf(match[match.length - 1] ?? "")
      violations.push({ file, line: lineOf(starts, offset), rule, value })
    }
  }
  check(/\bfont-size\s*:\s*([^;'"`}\n]+)/g, FONT_RULE, fontValueOk)
  check(/\bfontSize\s*(?:=|:)\s*["'`]([^"'`\n]*)["'`]/g, FONT_RULE, fontValueOk)
  check(/\bborder-radius\s*:\s*([^;'"`}\n]+)/g, RADIUS_RULE, radiusValueOk)
  check(/\bborderRadius\s*(?:=|:)\s*["'`]([^"'`\n]*)["'`]/g, RADIUS_RULE, radiusValueOk)
  check(/\b(?:padding|margin)(?:-[a-z-]+)?\s*:\s*([^;'"`}\n]+)/g, SPACING_RULE, spacingValueOk)
  check(/\b(?:row-gap|column-gap|gap)\s*:\s*([^;'"`}\n]+)/g, SPACING_RULE, spacingValueOk)
  check(/\b(?:padding|margin)(?:[A-Z][A-Za-z]*)?\s*(?:=|:)\s*["'`]([^"'`\n]*)["'`]/g, SPACING_RULE, spacingValueOk)
  check(/\b(?:gap|rowGap|columnGap)\s*(?:=|:)\s*["'`]([^"'`\n]*)["'`]/g, SPACING_RULE, spacingValueOk)
  return violations.sort((left, right) => left.line - right.line)
}

function readPublic(name: string): string | undefined {
  const full = path.join(publicDir, name)
  return existsSync(full) ? readFileSync(full, "utf8") : undefined
}

function requirePublic(name: string): string {
  const source = readPublic(name)
  assert.ok(source !== undefined, `src/web/public/${name} is missing`)
  return source
}

function fixture(name: string, content: string): string {
  const directory = mkdtempSync(path.join(tmpdir(), "design-guard-"))
  const full = path.join(directory, name)
  writeFileSync(full, content, "utf8")
  return full
}

function fixtureSource(name: string, content: string): string {
  return readFileSync(fixture(name, content), "utf8")
}

test("the token block is the only place a raw color may live", () => {
  const sheet = fixtureSource(
    "bad.css",
    [
      ":root { --bg: #FFFFFF; --line: rgba(0, 0, 0, 0.4); }",
      ".card { background: #ffffff; }",
      ".row { border-color: rgb(10, 10, 10); }",
      ".shadow { box-shadow: 0 1px 2px hsl(0, 0%, 0%); }",
    ].join("\n"),
  )
  const violations = colorViolations(sheet, "bad.css")
  assert.deepEqual(
    violations.map((violation) => violation.line),
    [2, 3, 4],
  )
  assert.match(violationText(violations[0]), /DESIGN\.md §7/)
  assert.match(violationText(violations[0]), /#ffffff/)
  const clean = fixtureSource("clean.css", ":root { --bg: #FFFFFF } .card { background: var(--bg) }")
  assert.deepEqual(colorViolations(clean, "clean.css"), [])
  const dark = fixtureSource(
    "dark.css",
    [
      ":root { --bg: #FFFFFF; }",
      "@media (prefers-color-scheme: dark) {",
      "  :root { --bg: #000000; --line: rgba(255, 255, 255, 0.1); }",
      "}",
      "@media (max-width: 900px) {",
      "  .a { color: #ffffff; }",
      "}",
    ].join("\n"),
  )
  assert.deepEqual(
    colorViolations(dark, "dark.css").map((violation) => violation.line),
    [6],
  )
})

test("an attribute-scoped :root holds tokens, but its descendants do not", () => {
  const pinned = fixtureSource(
    "pinned.css",
    [
      ':root[data-theme="dark"] { --bg: #000000; }',
      ':root:not([data-theme="light"]) { --bg: #000000; }',
      ':root[data-theme="dark"] .card { color: #ffffff; }',
      ':root[data-theme="dark"] .card .inner { border-color: rgba(255, 255, 255, 0.4); }',
    ].join("\n"),
  )
  const violations = colorViolations(pinned, "pinned.css")
  assert.deepEqual(
    violations.map((violation) => violation.line),
    [3, 4],
    "only the :root blocks may carry raw colors; a descendant painted from them is still a violation",
  )
  const denied = fixtureSource(
    "denied.css",
    [':root[data-theme="dark"] .card, :root { color: #ffffff; }'].join("\n"),
  )
  assert.equal(colorViolations(denied, "denied.css").length, 1, "one offending selector in a list is still a violation")
})

test("only the :root forms DESIGN.md names may open a token block", () => {
  const unauthorized = fixtureSource("unauthorized.css", [
    ':root[data-anything="x"] { --bg: #000000; }',
    ":root:hover { --bg: #000000; }",
    ':root[data-theme="purple"] { --bg: #000000; }',
    ':root[data-theme="dark"] { --bg: #000000; }',
    ':root:not([data-theme="light"]) { --bg: #000000; }',
    ':root[data-palette="nope"] { --bg: #000000; }',
    ':root[data-palette="candy"] { --bg: #000000; }',
    ':root[data-palette="terracotta"] { --bg: #000000; }',
    ':root[data-palette="terracotta"][data-theme="dark"] { --bg: #000000; }',
  ].join("\n"))
  const lines = colorViolations(unauthorized, "unauthorized.css").map((violation) => violation.line)
  assert.deepEqual(lines, [1, 2, 3, 6, 7], "an attribute or pseudo-class DESIGN.md does not name must not buy a token block")
})

test("an id selector that looks like a short hex is not a color", () => {
  const sheet = fixtureSource("ids.css", "#abc { color: var(--fg) }\n#fff { color: var(--fg) }")
  assert.deepEqual(colorViolations(sheet, "ids.css"), [])
})

test("a commented-out rule is not read as a rule", () => {
  const sheet = fixtureSource("commented.css", "a { /* border-radius: 50%; */ color: var(--fg) }")
  assert.deepEqual(radiusViolations(sheet, "commented.css"), [])
  assert.deepEqual(spacingViolations(sheet, "commented.css"), [])
})

test("a gradient is reported wherever it is written", () => {
  const sheet = fixtureSource(
    "gradient.css",
    [".a { background: linear-gradient(#fff, #000); }", ".b { background: radial-gradient(circle, var(--fg), var(--bg)); }", ".c { background: repeating-linear-gradient(90deg, var(--line) 0 1px); }", ".d { background: conic-gradient(var(--bg), var(--fg)); }"].join("\n"),
  )
  const violations = gradientViolations(sheet, "gradient.css")
  assert.deepEqual(
    violations.map((violation) => violation.line),
    [1, 2, 3, 4],
  )
  assert.match(violationText(violations[0]), /DESIGN\.md §2\.3/)
  assert.equal(violations[0].value, "linear-gradient")
  assert.deepEqual(gradientViolations(fixtureSource("plain.css", ".a { background: var(--bg) }"), "plain.css"), [])
})

test("a font size off the token table is reported", () => {
  const sheet = fixtureSource(
    "font.css",
    [":root { --text-body: 16px; }", ".a { font-size: 16px; }", ".b { font-size: var(--text-micro); }", ".c { font-size: 1.2em; }"].join("\n"),
  )
  const violations = fontSizeViolations(sheet, "font.css")
  assert.deepEqual(
    violations.map((violation) => `${violation.line}:${violation.value}`),
    ["2:font-size: 16px", "4:font-size: 1.2em"],
  )
  assert.match(violationText(violations[0]), /DESIGN\.md §7/)
})

test("a radius off the 8/12/16/24/40 scale is reported, a pill is reported", () => {
  const sheet = fixtureSource(
    "radius.css",
    [
      ".a { border-radius: 8px }",
      ".b { border-radius: var(--radius-md) }",
      ".c { border-radius: 50% }",
      ".d { border-radius: 10px }",
      ".e { border-radius: 8px 12px 16px 24px }",
      ".f { border-radius: 8px 2px 0 0 }",
      ".g { border-radius: 0 }",
    ].join("\n"),
  )
  const violations = radiusViolations(sheet, "radius.css")
  assert.deepEqual(
    violations.map((violation) => violation.line),
    [3, 4, 6],
  )
  assert.match(violationText(violations[0]), /DESIGN\.md §4/)
  assert.match(violationText(violations[1]), /10px/)
})

test("a spacing value off the 4px grid is reported, a token and a negative multiple are not", () => {
  const sheet = fixtureSource(
    "space.css",
    [
      ":root { --space-2: 8px; }",
      ".a { padding: 12px 16px }",
      ".b { gap: 10px }",
      ".c { margin-top: -8px }",
      ".d { padding: 0 auto }",
      ".e { margin: 0 0 var(--space-2) 0 }",
      ".f { padding: calc(var(--space-2) + 4px) }",
      ".g { padding: 1.5em }",
      ".h { padding: calc(50% - 8px) }",
      ".i { padding: 0em 0% }",
    ].join("\n"),
  )
  const violations = spacingViolations(sheet, "space.css")
  assert.deepEqual(
    violations.map((violation) => violation.line),
    [3, 8, 9],
  )
  assert.match(violationText(violations[0]), /DESIGN\.md §5/)
})

test("a motion duration that is not a --motion-* token is reported, zero is not", () => {
  const sheet = fixtureSource(
    "motion.css",
    [
      ":root { --motion-fast: 120ms; --motion-pulse: 1.5s; }",
      ".a { transition: transform 120ms ease; }",
      ".b { transition: opacity var(--motion-fast) ease, visibility var(--motion-fast); }",
      ".c { transition: none; }",
      ".d { transition: transform 0s; }",
      ".e { animation: job-pulse 1.5s ease-in-out infinite; }",
      ".f { animation: job-pulse var(--motion-pulse) ease-in-out infinite; }",
      ".g { transition-duration: 200ms; }",
      "@media (prefers-reduced-motion: reduce) {",
      "  * { transition-duration: 0s !important; }",
      "  .page { transition: none; }",
      "}",
    ].join("\n"),
  )
  const violations = motionViolations(sheet, "motion.css")
  assert.deepEqual(
    violations.map((violation) => `${violation.line}:${violation.value}`),
    ["2:transition: transform 120ms ease", "6:animation: job-pulse 1.5s ease-in-out infinite", "8:transition-duration: 200ms"],
  )
  assert.match(violationText(violations[0]), /DESIGN\.md §8\.5/)
})

test("a max-height that is not a --clamp-* token or none is reported", () => {
  const sheet = fixtureSource(
    "clamp.css",
    [
      ":root { --clamp-tool: 340px; }",
      ".a { max-height: 240px; }",
      ".b { max-height: var(--clamp-tool); }",
      ".c { max-height: none; }",
      ".d { max-height: min(80vh, 760px); }",
      ".e { max-height: 3.2em; }",
      ".f { min-height: 46px; }",
    ].join("\n"),
  )
  const violations = clampViolations(sheet, "clamp.css")
  assert.deepEqual(
    violations.map((violation) => `${violation.line}:${violation.value}`),
    ["2:max-height: 240px", "5:max-height: min(80vh, 760px)", "6:max-height: 3.2em"],
  )
  assert.match(violationText(violations[0]), /DESIGN\.md §7/)
})

test("the skeleton line stands still under prefers-reduced-motion", () => {
  const declarations = scanCssDeclarations(requirePublic("styles.css"))
  const still = declarations.filter(
    (declaration) =>
      declaration.property === "animation" &&
      declaration.ancestors.includes("@media (prefers-reduced-motion: reduce)") &&
      declaration.ancestors[declaration.ancestors.length - 1] === ".skeleton-line",
  )
  assert.deepEqual(
    still.map((declaration) => declaration.value),
    ["none"],
    "the loading skeleton must stop breathing when the user asks for less motion",
  )
})

test("an embedded card settles into its measured height instead of snapping the transcript", () => {
  const declarations = scanCssDeclarations(requirePublic("styles.css"))
  const own = (selector: string, property: string, inside?: string) =>
    declarations
      .filter((declaration) => declaration.property === property)
      .filter((declaration) => (declaration.ancestors[declaration.ancestors.length - 1] ?? "") === selector)
      .filter((declaration) =>
        inside === undefined
          ? !declaration.ancestors.some((ancestor) => ancestor.startsWith(MOTION_OFF_SWITCH))
          : declaration.ancestors.includes(inside),
      )
      .map((declaration) => declaration.value)
  const frame = ".fence-html .html-frame"
  assert.deepEqual(
    own(frame, "transition"),
    ["height var(--motion-base) ease-out, opacity var(--motion-fast) ease"],
    "§8.5: a row settling is the structural register and the fade in is the fast one",
  )
  assert.deepEqual(own(frame, "opacity"), ["0"], "a frame its document has not measured is not shown")
  assert.deepEqual(own(frame, "pointer-events"), ["none"], "an invisible frame must not eat a click")
  assert.deepEqual(own(`${frame}[data-html-measured="true"]`, "opacity"), ["1"])
  assert.deepEqual(own(`${frame}[data-html-measured="true"]`, "pointer-events"), ["auto"])
  assert.deepEqual(
    own(frame, "transition", "@media (prefers-reduced-motion: reduce)"),
    ["none"],
    "the row settles in one step when the user asks for less motion",
  )
  assert.match(
    requirePublic("html.js"),
    /const HTML_HEIGHT_LIMIT = 12000\n/,
    "the cap on a document's own height is a safety bound, not part of the reveal",
  )
})

test("a text glyph standing in for an icon is reported with its line", () => {
  const markup = fixtureSource(
    "icons.html",
    ["<button>save</button>", '<button aria-label="close">\u2715</button>', "<span>\u2630</span>", "<span>\u00d7</span>", "<span>\uff0b</span>", "<span>\u2299</span>", "<span>\u2304</span>"].join("\n"),
  )
  const violations = glyphViolations(markup, "icons.html")
  assert.deepEqual(
    violations.map((violation) => violation.line),
    [2, 3, 4, 5, 6, 7],
  )
  assert.match(violationText(violations[0]), /DESIGN\.md §6\.3/)
  assert.match(violationText(violations[0]), /U\+2715/)
  assert.deepEqual(glyphViolations("<p>\u4e2d\u6587</p>\n<svg></svg>", "icons.html"), [])
})

test("an icon sheet is read frame by frame and entry by entry", () => {
  const sheet = fixtureSource(
    "icons.js",
    [
      "const ICONS = {",
      '  ok: \'<path d="M1 1h2" fill="currentColor"/>\',',
      '  stroked: \'<polyline points="1 1 2 2" stroke="currentColor" stroke-width="1.5"></polyline>\',',
      '  plain: \'<path d="M1 1h2"/>\',',
      '  hued: \'<path d="M1 1h2" fill="#123456" stroke-width="1.5"/>\',',
      "}",
      "export function markup(body) {",
      '  return `<span class="icon"><svg viewBox="0 0 24 24" width="18" height="18" fill="none">${body}</svg></span>`',
      "}",
    ].join("\n"),
  )
  const violations = iconViolations(sheet, "icons.js")
  assert.deepEqual(
    violations.map((violation) => violation.line),
    [4, 5],
  )
  assert.match(violationText(violations[0]), /stroke-width/)
  assert.match(violationText(violations[1]), /currentColor/)
  const wrongFrame = fixtureSource(
    "frame.js",
    ["const a = '<path d=\"M1 1h2\" fill=\"currentColor\"/>'", 'const frame = `<svg viewBox="0 0 16 16"><path d="M0 0h1"/></svg>`'].join("\n"),
  )
  const frameViolations = iconViolations(wrongFrame, "frame.js")
  assert.deepEqual(
    frameViolations.map((violation) => violation.line),
    [2, 2],
  )
  assert.match(violationText(frameViolations[0]), /viewBox/)
  assert.match(violationText(frameViolations[1]), /18x18/)
  const empty = iconViolations(fixtureSource("empty-icons.js", "export const ICONS = {}\n"), "empty-icons.js")
  assert.equal(empty.length, 1)
  assert.match(violationText(empty[0]), /no icon markup/)
  const missingFile = iconViolations(undefined, "src/web/public/icons.js")
  assert.equal(missingFile.length, 1)
  assert.match(violationText(missingFile[0]), /icons\.js is missing/)
})

test("inline styles written from javascript obey the same rules", () => {
  const source = fixtureSource(
    "inline.js",
    [
      'const a = "padding: 10px"',
      'const b = "padding: 12px"',
      'element.style.fontSize = "13px"',
      'element.style.fontSize = "var(--text-body)"',
      'element.style.borderRadius = "50%"',
      "const d = `gap: 4px`",
    ].join("\n"),
  )
  const violations = inlineStyleViolations(source, "inline.js")
  assert.deepEqual(
    violations.map((violation) => violation.line),
    [1, 3, 5],
  )
})

const MARKUP_SINK_RULE = "DESIGN.md §9: a web renderer builds nodes, never markup"
const MARKUP_SINKS = ["innerHTML", "outerHTML", "insertAdjacentHTML", "document.write", "srcdoc"]

interface MarkupSinkExemption {
  file: string
  sink: string
  limit: number
  reason: string
}

const MARKUP_SINK_EXEMPTIONS: MarkupSinkExemption[] = [
  {
    file: "src/web/public/html.js",
    sink: "srcdoc",
    limit: 1,
    reason:
      "DESIGN.md §10: an embedded document reaches the frame as a property of an iframe whose sandbox was fixed before the string landed, and the string is the message source parsed once in markdown.js — not a renderer composing markup",
  },
]

function markupSinkExempt(file: string, sink: string, seen: number): boolean {
  const entry = MARKUP_SINK_EXEMPTIONS.find((item) => item.file === file && item.sink === sink)
  return entry !== undefined && seen <= entry.limit
}

export function markupSinkViolations(source: string, file: string): Violation[] {
  const starts = lineStarts(source)
  const violations: Violation[] = []
  for (const sink of MARKUP_SINKS) {
    let at = source.indexOf(sink)
    let seen = 0
    while (at >= 0) {
      seen += 1
      if (!markupSinkExempt(file, sink, seen)) {
        violations.push({ file, line: lineOf(starts, at), rule: MARKUP_SINK_RULE, value: sink })
      }
      at = source.indexOf(sink, at + sink.length)
    }
  }
  return violations.sort((left, right) => left.line - right.line)
}

function publicFiles(extension: string): { file: string; source: string }[] {
  const names = readdirSync(publicDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(extension))
    .map((entry) => entry.name)
    .sort()
  assert.ok(names.length > 0, `src/web/public carries no ${extension} file`)
  return names.map((name) => ({
    file: `src/web/public/${name}`,
    source: readFileSync(path.join(publicDir, name), "utf8"),
  }))
}

function violationsAcross(files: { file: string; source: string }[], find: (source: string, file: string) => Violation[]): Violation[] {
  return files.flatMap((file) => find(file.source, file.file))
}

test("every src/web/public stylesheet paints no gradient", () => {
  const violations = violationsAcross(publicFiles(".css"), gradientViolations)
  assert.deepEqual(violations.map(violationText), [], reportOf(violations))
})

function channelsOf(hex: string): number[] {
  return [1, 3, 5].map((start) => Number.parseInt(hex.slice(start, start + 2), 16))
}

test("--fail is the strongest neutral ink of a theme, never a second accent", () => {
  const palettes = declaredTokens(requirePublic("styles.css"))
  const ink: Record<Palette, string> = { light: "#000000", "system dark": "#ffffff", "pinned dark": "#ffffff" }
  for (const palette of PALETTES) {
    const fail = palettes[palette].get("--fail")
    assert.equal(fail, ink[palette], `the ${palette} --fail is ${fail}`)
    assert.notEqual(fail, palettes[palette].get("--accent"), `the ${palette} --fail must not fall back to the accent`)
    const channels = channelsOf(String(fail))
    assert.ok(
      Math.max(...channels) - Math.min(...channels) <= 2,
      `§2.2: the ${palette} --fail introduces a second hue (${fail}); state is weight and opacity, not a new hue`,
    )
  }
})

test("every src/web/public stylesheet keeps its raw colors inside the token block", () => {
  const violations = violationsAcross(publicFiles(".css"), colorViolations)
  assert.deepEqual(violations.map(violationText), [], reportOf(violations))
})

test("every src/web/public script paints no gradient and no raw color", () => {
  const violations = violationsAcross(publicFiles(".js"), (source, file) => [
    ...gradientViolations(source, file),
    ...textColorViolations(source, file),
  ])
  assert.deepEqual(violations.map(violationText), [], reportOf(violations))
})

test("every src/web/public stylesheet types with the --text-* tokens", () => {
  const violations = violationsAcross(publicFiles(".css"), fontSizeViolations)
  assert.deepEqual(violations.map(violationText), [], reportOf(violations))
})

test("the transcript reads on --text-read and its headings on --text-title", () => {
  const styled = scanCssDeclarations(requirePublic("styles.css"))
  const valuesOf = (selector: string): string[] =>
    styled
      .filter((declaration) => declaration.property === "font-size")
      .filter((declaration) => declaration.ancestors[declaration.ancestors.length - 1] === selector)
      .map((declaration) => declaration.value)
  assert.deepEqual(valuesOf(".row-body"), ["var(--text-read)"], "§3.2: the row body reads on --text-read")
  assert.deepEqual(valuesOf(".row-body .prose"), ["var(--text-read)"], "§3.2: markdown prose reads on --text-read")
  assert.deepEqual(valuesOf(".row-body h2"), ["var(--text-title)"], "§3.2: a markdown h2 is a title, not a browser default")
})

test("only --text-read answers a media query, and --text-body keeps its 16px floor", () => {
  const styled = scanCssDeclarations(requirePublic("styles.css"))
  const stepDown = styled
    .filter((declaration) => declaration.property.startsWith("--text-"))
    .filter((declaration) => declaration.ancestors.some((ancestor) => ancestor.startsWith("@media")))
  assert.deepEqual(
    stepDown.map((declaration) => `${declaration.ancestors.join(" ")} | ${declaration.property}: ${declaration.value}`),
    ["@media (max-width: 620px) :root | --text-read: 15px"],
    "§7: reading text is the only type token a width query may redeclare",
  )
  const palettes = declaredTokens(requirePublic("styles.css"))
  for (const palette of PALETTES) {
    assert.equal(
      palettes[palette].get("--text-body"),
      "16px",
      `the ${palette} --text-body is not 16px; that px is the floor iOS Safari needs before it zooms a focused input`,
    )
  }
})

test("every src/web/public stylesheet rounds to the radius scale", () => {
  const violations = violationsAcross(publicFiles(".css"), radiusViolations)
  assert.deepEqual(violations.map(violationText), [], reportOf(violations))
})

test("every src/web/public stylesheet spaces on the 4px grid", () => {
  const violations = violationsAcross(publicFiles(".css"), spacingViolations)
  assert.deepEqual(violations.map(violationText), [], reportOf(violations))
})

test("every src/web/public stylesheet moves on the --motion-* tokens", () => {
  const violations = violationsAcross(publicFiles(".css"), motionViolations)
  assert.deepEqual(violations.map(violationText), [], reportOf(violations))
})

test("every src/web/public stylesheet caps with --clamp-* or none", () => {
  const violations = violationsAcross(publicFiles(".css"), clampViolations)
  assert.deepEqual(violations.map(violationText), [], reportOf(violations))
})

test("every token stylesheet declares the variables it references, in all three palettes", () => {
  const violations = ["styles.css", "palettes.css"].flatMap((name) => undeclaredVariableViolations(requirePublic(name), `src/web/public/${name}`))
  assert.deepEqual(violations.map(violationText), [], reportOf(violations))
})

test("the accent token DESIGN.md names carries its documented value in all three palettes", () => {
  const palettes = declaredTokens(requirePublic("styles.css"))
  assert.equal(palettes.light.get("--accent"), "#0071e3", "the light accent is DESIGN.md §7's #0071E3")
  assert.equal(palettes["system dark"].get("--accent"), "#0a84ff", "the system dark accent is DESIGN.md §7's #0A84FF")
  assert.equal(palettes["pinned dark"].get("--accent"), "#0a84ff", "the pinned dark accent is DESIGN.md §7's #0A84FF")
})

test("a var() no palette declares is reported once, with its use count and its first line", () => {
  const sheet = fixtureSource(
    "vars.css",
    [
      ":root { --bg: #ffffff; --accent: #0071e3; }",
      "@media (prefers-color-scheme: dark) {",
      '  :root:not([data-theme="light"]) { --bg: #000000; --accent: #0a84ff; }',
      "}",
      ':root[data-theme="dark"] { --bg: #000000; --accent: #0a84ff; }',
      ".a { color: var(--accent); background: var(--bg); }",
      ".b { color: var(--ghost); }",
      ".c { border-color: var(--ghost); }",
      ".d { fill: var( --accent-soft ); }",
      ".e { color: var(--ghost, #ffffff); }",
    ].join("\n"),
  )
  const violations = undeclaredVariableViolations(sheet, "vars.css")
  assert.deepEqual(
    violations.map((violation) => `${violation.line}:${violation.value}`),
    [
      "7:var(--ghost) referenced 3 times, declared in no light / system dark / pinned dark palette",
      "9:var(--accent-soft) referenced once, declared in no light / system dark / pinned dark palette",
    ],
    "a fallback in var() hides a missing token at exactly the call site this guard exists to catch",
  )
  assert.match(violationText(violations[0]), /DESIGN\.md §7/)
})

test("a token missing from only one palette is still a hole", () => {
  const lightOnly = fixtureSource(
    "light-hole.css",
    [
      ":root { --bg: #ffffff; }",
      "@media (prefers-color-scheme: dark) {",
      '  :root:not([data-theme="light"]) { --accent: #0a84ff; }',
      "}",
      ':root[data-theme="dark"] { --accent: #0a84ff; }',
      ".a { color: var(--accent); }",
    ].join("\n"),
  )
  assert.deepEqual(
    undeclaredVariableViolations(lightOnly, "light-hole.css").map((violation) => violation.value),
    ["var(--accent) referenced once, declared in no light palette"],
    "both dark blocks agreeing is not enough; the light palette has to resolve the reference too",
  )
  const pinnedOnly = fixtureSource(
    "pinned-only.css",
    [
      ":root { --bg: #ffffff; }",
      "@media (prefers-color-scheme: dark) {",
      '  :root:not([data-theme="light"]) { --bg: #000000; }',
      "}",
      ':root[data-theme="dark"] { --accent: #0a84ff; }',
      ".card { color: var(--accent); }",
    ].join("\n"),
  )
  assert.deepEqual(
    undeclaredVariableViolations(pinnedOnly, "pinned-only.css").map((violation) => violation.value),
    ["var(--accent) referenced once, declared in no light / system dark palette"],
    "a token that only the pinned dark block declares leaves the other two palettes without it",
  )
})

test("a runtime token is whitelisted by literal name with a stated reason, never by wildcard", () => {
  assert.ok(
    RUNTIME_TOKENS.length <= RUNTIME_TOKEN_LIMIT,
    `the runtime whitelist holds ${RUNTIME_TOKENS.length} names, past the ${RUNTIME_TOKEN_LIMIT}-name ceiling; the sheet is not supposed to depend on JavaScript for its palette`,
  )
  const names = new Set<string>()
  for (const token of RUNTIME_TOKENS) {
    assert.match(token.name, /^--[a-z0-9-]+$/, `${token.name} is not one literal custom property name`)
    assert.ok(!names.has(token.name), `${token.name} is whitelisted twice`)
    names.add(token.name)
    assert.ok(token.reason.trim().length >= 24, `${token.name} is whitelisted without a usable reason: ${JSON.stringify(token.reason)}`)
  }
})

test("every src/web/public script keeps inline typography, radius and spacing on the tokens", () => {
  const violations = violationsAcross(publicFiles(".js"), inlineStyleViolations)
  assert.deepEqual(violations.map(violationText), [], reportOf(violations))
})

test("src/web/public/index.html draws no text glyph as an icon", () => {
  const violations = glyphViolations(requirePublic("index.html"), "src/web/public/index.html")
  assert.deepEqual(violations.map(violationText), [], reportOf(violations))
})

test("no src/web/public sheet or script draws a text glyph as an icon", () => {
  const violations = [
    ...violationsAcross(publicFiles(".css"), glyphViolations),
    ...violationsAcross(publicFiles(".js"), glyphViolations),
  ]
  assert.deepEqual(violations.map(violationText), [], reportOf(violations))
})

test("the rail's open mark is the current row, never a generated glyph", () => {
  const styles = requirePublic("styles.css")
  const generated = scanCssDeclarations(styles).filter(
    (declaration) =>
      declaration.property === "content" &&
      declaration.value !== '""' &&
      declaration.value !== "none" &&
      (declaration.ancestors[declaration.ancestors.length - 1] ?? "").includes(".side-title"),
  )
  assert.deepEqual(
    generated.map((declaration) => `${declaration.line}: content: ${declaration.value}`),
    [],
    "§6.3: the rail's open mark is an icon, not a character the sheet writes for itself",
  )
  assert.equal(styles.includes("details > .side-title"), false, "the rail sections are buttons, so no <details> rail rule survives")
  assert.equal(styles.includes("details[open] > .side-title"), false, "the dead <details> chevron turn is gone with it")
  assert.equal(styles.includes(".side-chevron"), false, "boot replaces a data-icon host with .icon, so a class kept only on the host is dead")
  const html = requirePublic("index.html")
  assert.equal(html.includes("side-chevron"), false, "index.html must not carry a class the hydration throws away")
  assert.equal(
    (html.match(/class="icon" data-icon="chevron-down"/g) ?? []).length,
    0,
    "the settings page holds the sixth work page, so the 返回 chevron it used to carry is gone with the drawer",
  )
  assert.equal(
    html.slice(html.indexOf('<div class="aside-scroll">'), html.indexOf("</aside>")).includes('data-icon="chevron-down"'),
    false,
    "the rail is navigation now: no row carries a disclosure mark",
  )
  const shared = (declarations: Declaration[], selector: string, property: string) => declarations
    .filter((declaration) => declaration.property === property)
    .filter((declaration) => (declaration.ancestors[declaration.ancestors.length - 1] ?? "") === selector)
    .map((declaration) => declaration.value)
  const scan = scanCssDeclarations(styles)
  assert.deepEqual(
    shared(scan, ".side-menu-trigger .icon", "transition"),
    [],
    "§8.5: a chevron turning left with the chevron; a navigation row has no mark to turn",
  )
  assert.deepEqual(shared(scan, ".side-menu.is-open .side-menu-trigger .icon", "transform"), [])
  assert.deepEqual(shared(scan, ".side-entry", "cursor"), ["pointer"], "a rail row is a navigation button")
})

test("src/web/public/icons.js frames every icon as an 18x18 body inside 24x24", () => {
  const violations = iconViolations(readPublic("icons.js"), "src/web/public/icons.js")
  assert.deepEqual(violations.map(violationText), [], reportOf(violations))
})

test("the scan covers every top level stylesheet and script, never a vendor directory", () => {
  const scripts = publicFiles(".js").map((file) => file.file)
  const sheets = publicFiles(".css").map((file) => file.file)
  assert.ok(scripts.includes("src/web/public/card.js"), `card.js must be scanned, got ${scripts.join(", ")}`)
  assert.ok(scripts.includes("src/web/public/html.js"), `html.js must be scanned, got ${scripts.join(", ")}`)
  assert.ok(scripts.includes("src/web/public/app.js"))
  assert.ok(sheets.includes("src/web/public/styles.css"))
  assert.deepEqual(
    [...scripts, ...sheets].filter((file) => file.includes("/vendor/")),
    [],
    "vendored libraries are third party code, not a file this contract governs",
  )
})

test("the card renderer builds nodes instead of markup", () => {
  const violations = markupSinkViolations(requirePublic("card.js"), "src/web/public/card.js")
  assert.deepEqual(violations.map(violationText), [], reportOf(violations))
})

test("the embedded html renderer keeps its one markup sink declared and bounded", () => {
  const file = "src/web/public/html.js"
  assert.deepEqual(markupSinkViolations(requirePublic("html.js"), file).map(violationText), [])
  const twice = fixtureSource(
    "html-fixture.js",
    ['frame.srcdoc = one', 'frame.srcdoc = two', 'box.innerHTML = three'].join("\n"),
  )
  const violations = markupSinkViolations(twice, file)
  assert.deepEqual(
    violations.map((violation) => `${violation.line}:${violation.value}`),
    ["2:srcdoc", "3:innerHTML"],
    "the declared srcdoc is one, and nothing else is allowed in the same file",
  )
  for (const exemption of MARKUP_SINK_EXEMPTIONS) {
    assert.ok(exemption.reason.length > 40, `the ${exemption.sink} exemption carries a written reason`)
    assert.ok(exemption.limit > 0)
    assert.equal(exemption.file.includes("*"), false, "an exemption names one literal file")
    assert.ok(existsSync(path.join(publicDir, path.basename(exemption.file))), `${exemption.file} exists`)
  }
})

test("a markup sink is reported wherever it appears in a renderer", () => {
  const source = fixtureSource(
    "sink.js",
    [
      "const a = 1",
      'box.innerHTML = "<b>x</b>"',
      "host.insertAdjacentHTML('beforeend', value)",
      "const copy = node.outerHTML",
      'document.write(text)',
      "node.textContent = value",
    ].join("\n"),
  )
  const violations = markupSinkViolations(source, "sink.js")
  assert.deepEqual(
    violations.map((violation) => `${violation.line}:${violation.value}`),
    ["2:innerHTML", "3:insertAdjacentHTML", "4:outerHTML", "5:document.write"],
  )
  assert.match(violationText(violations[0]), /DESIGN\.md §9/)
  assert.deepEqual(markupSinkViolations("node.textContent = value\nnode.appendChild(child)", "clean.js"), [])
})
