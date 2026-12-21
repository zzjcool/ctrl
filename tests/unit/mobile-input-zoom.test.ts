import assert from "node:assert/strict"
import { readdirSync, readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const publicDir = path.join(repoRoot, "src/web/public")
const stylesPath = "src/web/public/styles.css"
const stylesheets = readdirSync(publicDir)
  .filter((name) => name.endsWith(".css"))
  .sort()
  .map((name) => ({ file: `src/web/public/${name}`, source: readFileSync(path.join(publicDir, name), "utf8") }))
const styles = stylesheets.map((sheet) => sheet.source).join("\n")

const MIN_FONT_PX = 16

const TEXT_CONTROL_CLASSES = [
  ".composer-input",
  ".drawer-input",
  ".focus-input",
  ".focus-search-input",
  ".focus-reply-input",
  ".auth-input",
  ".setting-input",
  ".setting-select",
]

const TEXT_CONTROL_ELEMENTS = ["textarea", "select", "[contenteditable]"]

const NON_TEXT_INPUT_TYPES = [
  "checkbox",
  "radio",
  "range",
  "file",
  "color",
  "submit",
  "button",
  "reset",
  "image",
  "hidden",
]

interface Declaration {
  property: string
  value: string
  line: number
}

interface Rule {
  file: string
  selector: string
  line: number
  media: string | null
  declarations: Declaration[]
}

interface Finding {
  file: string
  selector: string
  rule: string
  line: number
  media: string | null
  value: string
  px: number | null
}

function lineIndex(source: string): (offset: number) => number {
  const starts = [0]
  for (let index = 0; index < source.length; index += 1) {
    if (source[index] === "\n") starts.push(index + 1)
  }
  return (offset: number): number => {
    let low = 0
    let high = starts.length - 1
    let answer = 0
    while (low <= high) {
      const mid = (low + high) >> 1
      if ((starts[mid] ?? 0) <= offset) {
        answer = mid
        low = mid + 1
      } else {
        high = mid - 1
      }
    }
    return answer + 1
  }
}

function parseStyles(file: string, source: string): Rule[] {
  const lineAt = lineIndex(source)
  const rules: Rule[] = []
  const skipBlanks = (from: number, stop: number): number => {
    let cursor = from
    while (cursor < stop) {
      if (source[cursor] === "/" && source[cursor + 1] === "*") {
        const end = source.indexOf("*/", cursor + 2)
        cursor = end === -1 || end > stop ? stop : end + 2
        continue
      }
      const char = source[cursor]
      if (char === " " || char === "\t" || char === "\n" || char === "\r") {
        cursor += 1
        continue
      }
      return cursor
    }
    return cursor
  }

  const closingBrace = (open: number, stop: number): number => {
    let depth = 0
    for (let cursor = open; cursor < stop; cursor += 1) {
      if (source[cursor] === "{") depth += 1
      else if (source[cursor] === "}") {
        depth -= 1
        if (depth === 0) return cursor
      }
    }
    return stop
  }

  const declarationsIn = (from: number, stop: number): Declaration[] => {
    const found: Declaration[] = []
    let depth = 0
    let quote = ""
    let segment = from
    for (let cursor = from; cursor <= stop; cursor += 1) {
      const char = source[cursor]
      if (quote !== "") {
        if (char === quote) quote = ""
        continue
      }
      if (char === '"' || char === "'") {
        quote = char
        continue
      }
      if (char === "(") {
        depth += 1
        continue
      }
      if (char === ")") {
        depth = Math.max(0, depth - 1)
        continue
      }
      if (char !== ";" && cursor !== stop) continue
      if (depth !== 0) continue
      const raw = source.slice(segment, cursor)
      segment = cursor + 1
      const colon = raw.indexOf(":")
      if (colon === -1) continue
      const property = raw.slice(0, colon).trim()
      if (property === "") continue
      const rest = raw.slice(colon + 1)
      const value = rest.trim()
      if (value === "") continue
      found.push({ property, value, line: lineAt(segment + colon + 1 + (rest.length - rest.trimStart().length)) })
    }
    return found
  }

  const walk = (from: number, stop: number, media: string | null): void => {
    let index = from
    while (index < stop) {
      index = skipBlanks(index, stop)
      if (index >= stop) return
      if (source[index] === "}") {
        index += 1
        continue
      }
      const brace = source.indexOf("{", index)
      if (brace === -1 || brace >= stop) return
      const prelude = source.slice(index, brace).trim()
      const close = closingBrace(brace, stop)
      if (prelude.startsWith("@")) {
        if (/^@media\b/.test(prelude)) walk(brace + 1, close, prelude.replace(/\s+/g, " "))
        index = close + 1
        continue
      }
      rules.push({
        file,
        selector: prelude,
        line: lineAt(index),
        media,
        declarations: declarationsIn(brace + 1, close),
      })
      index = close + 1
    }
  }

  walk(0, source.length, null)
  return rules
}

function splitTopLevel(text: string, separator: string): string[] {
  const parts: string[] = []
  let depth = 0
  let quote = ""
  let start = 0
  for (let index = 0; index <= text.length; index += 1) {
    const char = text[index]
    if (quote !== "") {
      if (char === quote) quote = ""
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      continue
    }
    if (char === "(" || char === "[") {
      depth += 1
      continue
    }
    if (char === ")" || char === "]") {
      depth = Math.max(0, depth - 1)
      continue
    }
    const atEnd = index === text.length
    if (!atEnd && char !== separator) continue
    if (depth !== 0) {
      if (atEnd) break
      continue
    }
    const part = text.slice(start, index).trim()
    if (part !== "") parts.push(part)
    start = index + 1
    if (atEnd) break
  }
  return parts
}

function subjectOf(selector: string): string {
  let depth = 0
  let quote = ""
  let cut = 0
  for (let index = 0; index < selector.length; index += 1) {
    const char = selector[index]
    if (quote !== "") {
      if (char === quote) quote = ""
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      continue
    }
    if (char === "(" || char === "[") {
      depth += 1
      continue
    }
    if (char === ")" || char === "]") {
      depth = Math.max(0, depth - 1)
      continue
    }
    if (depth === 0 && (char === " " || char === "\t" || char === "\n" || char === ">" || char === "+" || char === "~")) {
      cut = index + 1
    }
  }
  return selector.slice(cut).trim()
}

function withoutNegations(text: string): string {
  let out = ""
  let index = 0
  while (index < text.length) {
    const at = text.indexOf(":not(", index)
    if (at === -1) {
      out += text.slice(index)
      break
    }
    out += text.slice(index, at)
    let depth = 0
    let cursor = at + 4
    while (cursor < text.length) {
      const char = text[cursor]
      if (char === "(") depth += 1
      else if (char === ")") {
        depth -= 1
        if (depth === 0) {
          cursor += 1
          break
        }
      }
      cursor += 1
    }
    index = cursor
  }
  return out
}

function isTextControl(selector: string): boolean {
  const subject = subjectOf(selector)
  const positive = withoutNegations(subject)
  const typed = /\[\s*type\s*=\s*["']?([a-zA-Z]+)["']?\s*\]/.exec(positive)
  if (typed !== null && NON_TEXT_INPUT_TYPES.includes(String(typed[1]).toLowerCase())) return false
  if (positive.includes("contenteditable")) return true
  if (/(?:^|[^\w-])(?:input|textarea|select)(?![\w-])/.test(positive)) return true
  if (/(?:^|[^\w-])[a-z0-9_-]*[-_](?:input|textarea)(?![\w-])/.test(positive)) return true
  return TEXT_CONTROL_CLASSES.some((name) => positive.includes(name))
}

let tokenPx: Map<string, number> | null = null

function tokenPxOf(name: string): number | undefined {
  if (tokenPx === null) {
    tokenPx = new Map()
    for (const rule of rules) {
      for (const declaration of rule.declarations) {
        if (!declaration.property.startsWith("--text-")) continue
        const parsed = /(-?\d+(?:\.\d+)?)px/.exec(declaration.value)
        if (parsed !== null) tokenPx.set(declaration.property, Number(parsed[1]))
      }
    }
  }
  return tokenPx.get(name)
}

function fontSizePx(value: string): number | null {
  const token = /^var\((--[a-z-]+)\)$/.exec(value.trim())
  if (token !== null) return tokenPxOf(token[1]) ?? null
  const px = /(-?\d+(?:\.\d+)?)px/.exec(value)
  if (px !== null) return Number(px[1])
  const rem = /(-?\d+(?:\.\d+)?)rem/.exec(value)
  if (rem !== null) return Number(rem[1]) * 16
  const em = /(-?\d+(?:\.\d+)?)em/.exec(value)
  if (em !== null) return Number(em[1]) * 16
  return null
}

function fontSizeFindings(rules: Rule[]): Finding[] {
  const findings: Finding[] = []
  for (const rule of rules) {
    for (const declaration of rule.declarations) {
      if (declaration.property !== "font-size") continue
      for (const selector of splitTopLevel(rule.selector, ",")) {
        if (!isTextControl(selector)) continue
        findings.push({
          file: rule.file,
          selector,
          rule: rule.selector.replace(/\s+/g, " "),
          line: declaration.line,
          media: rule.media,
          value: declaration.value,
          px: fontSizePx(declaration.value),
        })
      }
    }
  }
  return findings
}

function describe(finding: Finding): string {
  const where = finding.media === null ? "top level" : `inside ${finding.media}`
  return `  ${finding.selector} -> font-size: ${finding.value} at ${finding.file}:${finding.line} (${where}, rule "${finding.rule}")`
}

const rules = stylesheets.flatMap((sheet) => parseStyles(sheet.file, sheet.source))
const findings = fontSizeFindings(rules)

test("the stylesheets give every text input at least 16px at every width", () => {
  assert.ok(findings.length > 0, `${stylesPath} declares no font-size for any text input`)
  const small = findings.filter((finding) => finding.px === null || finding.px < MIN_FONT_PX)
  assert.equal(
    small.length,
    0,
    `iOS Safari zooms the whole page when a focused control is under ${MIN_FONT_PX}px, ` +
      `which reads as "the page is wider than the screen, drag sideways":\n${small.map(describe).join("\n")}`,
  )
})

test("the 16px floor is declared outside every media query, so no width falls back to a smaller size", () => {
  const global = findings.filter((finding) => finding.media === null && finding.px !== null && finding.px >= MIN_FONT_PX)
  for (const name of [...TEXT_CONTROL_CLASSES, ...TEXT_CONTROL_ELEMENTS]) {
    const hit = global.filter((finding) => finding.selector === name)
    assert.ok(
      hit.length > 0,
      `${name} has no top-level font-size of ${MIN_FONT_PX}px or more; above the narrow media query it ` +
        `would fall back to a smaller size or to the browser default, and iOS Safari would zoom on focus`,
    )
  }
  const bareInput = global.filter((finding) => /^input\b/.test(finding.selector))
  assert.ok(
    bareInput.length > 0,
    `a bare input with no class falls back to the browser default (about 13.3px) and makes iOS Safari zoom on focus`,
  )
})

test("non-text inputs are out of scope and are not forced to 16px", () => {
  const excluded = findings.filter((finding) =>
    /\[\s*type\s*=\s*["']?(checkbox|radio|range|file|color|submit|button|reset|image|hidden)/i.test(withoutNegations(finding.selector)),
  )
  assert.deepEqual(
    excluded.map(describe),
    [],
    "checkbox, radio, range, file, color and button-like inputs are not text entry, so they are not the zoom trigger",
  )
})

test("the page never trades away pinch zoom to hide the symptom", () => {
  const source = `${styles}\n${readFileSync(path.join(repoRoot, "src/web/public/index.html"), "utf8")}`
  assert.doesNotMatch(source, /user-scalable\s*=\s*no/i, "user-scalable=no stops the user from zooming in to read")
  assert.doesNotMatch(source, /maximum-scale/i, "maximum-scale stops the user from zooming in to read")
  assert.doesNotMatch(source, /-webkit-text-size-adjust\s*:\s*none/i, "text-size-adjust does not address focus zoom")
})

test("the viewport meta trusts device-width and covers the safe area", () => {
  const html = readFileSync(path.join(repoRoot, "src/web/public/index.html"), "utf8")
  const metas = html.match(/<meta[^>]*name="viewport"[^>]*>/gi) ?? []
  assert.equal(metas.length, 1, `index.html must carry exactly one viewport meta, found ${metas.length}`)
  assert.match(
    String(metas[0]),
    /content="width=device-width, initial-scale=1, viewport-fit=cover"/,
    `the viewport meta must keep width=device-width, initial-scale=1 and add viewport-fit=cover, got: ${String(metas[0])}`,
  )
})

const scriptNames = readdirSync(publicDir)
  .filter((name) => name.endsWith(".js"))
  .sort()

const INLINE_FONT_PATTERNS = [
  /\.style\.fontSize\s*=/g,
  /\.style\.fontSize\s*\+=/g,
  /\.style\s*\[\s*["']font-size["']\s*\]\s*=/g,
  /\.setProperty\(\s*["']font-size["'][^)]*\)/g,
  /style\s*=\s*["'][^"']*font-size/g,
  /style\s*=\s*`[^`]*font-size/g,
]

test("no script sets an inline font-size, which would stand outside the gate", () => {
  const offenders: string[] = []
  for (const name of scriptNames) {
    const source = readFileSync(path.join(publicDir, name), "utf8")
    const lineAt = lineIndex(source)
    for (const pattern of INLINE_FONT_PATTERNS) {
      for (const match of source.matchAll(pattern)) {
        offenders.push(`  src/web/public/${name}:${lineAt(Number(match.index))}: ${String(match[0]).trim()}`)
      }
    }
  }
  assert.deepEqual(
    offenders,
    [],
    "an inline font-size on a control beats every stylesheet rule, so the 16px floor cannot see it; " +
      "set the size from a class instead:",
  )
})

test("every control a script creates carries a class that owns a 16px rule", () => {
  const created: { where: string; className: string }[] = []
  for (const name of scriptNames) {
    const source = readFileSync(path.join(publicDir, name), "utf8")
    const lineAt = lineIndex(source)
    for (const match of source.matchAll(/createElement\(\s*["'](?:input|textarea)["']\s*\)/g)) {
      const rest = source.slice(Number(match.index), Number(match.index) + 240)
      const className = /\.className\s*=\s*["'`]([^"'`]+)["'`]/.exec(rest)?.[1]
      const where = `src/web/public/${name}:${lineAt(Number(match.index))}`
      assert.ok(
        className !== undefined,
        `${where} builds a control with no class in the next 240 characters; without one the stylesheets cannot name it and the 16px floor is only the browser default`,
      )
      created.push({ where, className: String(className) })
    }
    for (const match of source.matchAll(/\bel\(\s*["'](?:input|textarea)["']\s*,\s*["'`]([^"'`]+)["'`]/g)) {
      created.push({ where: `src/web/public/${name}:${lineAt(Number(match.index))}`, className: String(match[1]) })
    }
  }
  assert.ok(created.length > 0, "no script creates a text control, so the class check has nothing to watch")
  const unowned: string[] = []
  for (const { where, className } of created) {
    const tokens = className.split(/\s+/).filter((part) => part !== "")
    const owned = tokens.some((token) =>
      findings.some(
        (finding) => finding.selector === `.${token}` && finding.media === null && finding.px !== null && finding.px >= MIN_FONT_PX,
      ),
    )
    if (!owned) unowned.push(`  ${where}: no class in "${className}" has a top-level ${MIN_FONT_PX}px font-size rule`)
  }
  assert.deepEqual(
    unowned,
    [],
    `a control built by a script must land on a rule that keeps iOS Safari from zooming:\n`,
  )
})

test("no markup hands a control an inline style that outranks the gate", () => {
  const html = readFileSync(path.join(repoRoot, "src/web/public/index.html"), "utf8")
  const tags = html.match(/<(?:input|textarea|select)\b[^>]*>/gi) ?? []
  assert.ok(tags.length > 0, "index.html declares no control, so the inline style check has nothing to watch")
  const styled = tags.filter((tag) => /\sstyle\s*=/i.test(tag))
  assert.deepEqual(
    styled,
    [],
    "an inline style on a control outranks every rule, including the 16px floor; style the control from a class:",
  )
})
