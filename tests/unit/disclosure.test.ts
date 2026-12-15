import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { appSources } from "./app-source.ts"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const styles = readFileSync(path.join(repoRoot, "src/web/public/styles.css"), "utf8")
const appJs = appSources()
const mermaidJs = readFileSync(path.join(repoRoot, "src/web/public/mermaid.js"), "utf8")

interface Rule {
  selector: string
  declarations: string
}

interface Declaration {
  property: string
  value: string
}

function cssRules(source: string): Rule[] {
  const text = source.replace(/\/\*[\s\S]*?\*\//g, "")
  const rules: Rule[] = []
  const contexts: string[] = []
  let buffer = ""
  let index = 0
  while (index < text.length) {
    const char = text[index]
    if (char === "{") {
      const selector = buffer.trim()
      buffer = ""
      if (selector.startsWith("@")) {
        contexts.push(selector)
        index += 1
        continue
      }
      const end = text.indexOf("}", index)
      rules.push({ selector, declarations: text.slice(index + 1, end) })
      index = end + 1
      continue
    }
    if (char === "}") {
      contexts.pop()
      buffer = ""
      index += 1
      continue
    }
    buffer += char
    index += 1
  }
  return rules
}

function declarations(body: string): Declaration[] {
  const found: Declaration[] = []
  for (const part of body.split(";")) {
    const trimmed = part.trim()
    if (trimmed === "") continue
    const colon = trimmed.indexOf(":")
    if (colon <= 0) continue
    found.push({ property: trimmed.slice(0, colon).trim(), value: trimmed.slice(colon + 1).trim() })
  }
  return found
}

function valuesOf(selector: string, property: string): string[] {
  const values: string[] = []
  for (const rule of cssRules(styles)) {
    if (!rule.selector.split(",").map((part) => part.trim()).includes(selector)) continue
    for (const declaration of declarations(rule.declarations)) {
      if (declaration.property === property) values.push(declaration.value)
    }
  }
  return values
}

const ICON_GLYPH_CODES = [0x25b2, 0x25b6, 0x25b8, 0x25bc, 0x25be, 0x25c0, 0x2303, 0x2304, 0x25cf, 0x25cb, 0xd7, 0x2715]

function glyphFindings(source: string, file: string): string[] {
  const findings: string[] = []
  source.split("\n").forEach((line, index) => {
    for (const char of line) {
      const code = char.codePointAt(0) ?? 0
      if (!ICON_GLYPH_CODES.includes(code)) continue
      findings.push(`${file}:${index + 1}: U+${code.toString(16).toUpperCase().padStart(4, "0")}`)
    }
  })
  return findings
}

function sliceIn(source: string, marker: string, until: string): string {
  const start = source.indexOf(marker)
  assert.ok(start >= 0, `app.js is missing ${marker}`)
  const end = source.indexOf(until, start)
  assert.ok(end > start, `app.js is missing ${until} after ${marker}`)
  return source.slice(start, end)
}

function sliceFrom(marker: string, until: string): string {
  return sliceIn(appJs, marker, until)
}

test("the shared disclosure carries the one row track the three boxes share", () => {
  assert.deepEqual(valuesOf(".disclosure-track", "display"), ["grid"])
  assert.deepEqual(valuesOf(".disclosure-track", "grid-template-rows"), ["0fr"])
  assert.deepEqual(valuesOf(".disclosure-track", "transition"), ["grid-template-rows var(--motion-base) ease"])
  assert.deepEqual(valuesOf(".disclosure-track", "max-height"), [])
  assert.deepEqual(valuesOf('.disclosure[data-disclosure-open="true"] .disclosure-track', "grid-template-rows"), ["1fr"])
  assert.deepEqual(valuesOf(".disclosure[open] .disclosure-track", "grid-template-rows"), ["1fr"])
  assert.deepEqual(valuesOf(".disclosure-clip", "min-height"), ["0"])
  assert.deepEqual(valuesOf(".disclosure-clip", "overflow"), ["hidden"])
  assert.deepEqual(valuesOf(".disclosure", "min-width"), ["0"])
})

test("the shared head and label carry the row every disclosure opens with", () => {
  assert.deepEqual(valuesOf(".disclosure-head", "display"), ["flex"])
  assert.deepEqual(valuesOf(".disclosure-head", "align-items"), ["center"])
  assert.deepEqual(valuesOf(".disclosure-head", "gap"), ["var(--space-2)"])
  assert.deepEqual(valuesOf(".disclosure-head", "list-style"), ["none"])
  assert.deepEqual(valuesOf(".disclosure-head", "cursor"), ["pointer"])
  assert.deepEqual(valuesOf(".disclosure-head:focus-visible", "outline"), ["2px solid var(--accent)"])
  assert.deepEqual(valuesOf(".disclosure-head:focus-visible", "outline-offset"), ["2px"])
  assert.deepEqual(valuesOf(".disclosure-label", "padding"), ["var(--space-2) var(--space-3)"])
  assert.deepEqual(valuesOf(".disclosure-label", "font-family"), ["var(--font-mono)"])
  assert.deepEqual(valuesOf(".disclosure-label", "font-size"), ["var(--text-micro)"])
  assert.deepEqual(valuesOf(".disclosure-label", "color"), ["var(--fg-faint)"])
})

test("the shared mark turns at the fast register and only via an open state", () => {
  assert.deepEqual(valuesOf(".disclosure-mark", "transition"), ["transform var(--motion-fast) ease"])
  assert.deepEqual(valuesOf('.disclosure[data-disclosure-open="true"] .disclosure-mark', "transform"), ["rotate(180deg)"])
  assert.deepEqual(valuesOf(".disclosure[open] .disclosure-mark", "transform"), ["rotate(180deg)"])
  assert.deepEqual(valuesOf(".disclosure-mark", "transform"), [])
})

test("the shared body is the one capped scrolling region, with one escape hatch", () => {
  assert.deepEqual(valuesOf(".disclosure-body", "margin"), ["0"])
  assert.deepEqual(valuesOf(".disclosure-body", "padding"), ["var(--space-3)"])
  assert.deepEqual(valuesOf(".disclosure-body", "overflow"), ["auto"])
  assert.deepEqual(valuesOf(".disclosure-body", "overflow-x"), [])
  assert.deepEqual(valuesOf(".disclosure-body", "font-family"), ["var(--font-mono)"])
  assert.deepEqual(valuesOf(".disclosure-body", "font-size"), ["var(--text-small)"])
  assert.deepEqual(valuesOf(".disclosure-body", "max-height"), [])
  assert.deepEqual(valuesOf(".disclosure-cap-tool", "max-height"), ["var(--clamp-tool)"])
  assert.deepEqual(valuesOf('.disclosure[data-disclosure-uncapped="true"] .disclosure-body', "max-height"), ["none"])
  assert.deepEqual(valuesOf('.disclosure[data-disclosure-uncapped="true"] .disclosure-body', "overflow"), ["visible"])
})

test("no disclosure rule keeps a timer, a text glyph or a generated marker of its own", () => {
  const shared = cssRules(styles).filter((rule) => rule.selector.includes("disclosure"))
  assert.ok(shared.length > 0, "the shared class family is missing")
  const generated = shared.filter((rule) =>
    declarations(rule.declarations).some((declaration) => declaration.property === "content"),
  )
  assert.deepEqual(generated.map((rule) => rule.selector), [])
  const animated = shared.filter((rule) =>
    declarations(rule.declarations).some((declaration) => declaration.property === "animation"),
  )
  assert.deepEqual(animated.map((rule) => rule.selector), [])
  const text = shared.map((rule) => `${rule.selector} {${rule.declarations}}`).join("\n")
  assert.deepEqual(glyphFindings(text, "styles.css"), [])
})

test("the shared state attribute never borrows a component's business attribute", () => {
  for (const selector of [".disclosure[data-state", ".disclosure[data-mermaid-state", ".disclosure[data-reader-open"]) {
    assert.equal(
      styles.includes(selector),
      false,
      `${selector}] would collide with the attribute that already means something else`,
    )
  }
})

test("the tool card joins the family and loses its text glyph triangle", () => {
  assert.doesNotMatch(styles, /\.tool-out summary::before/)
  assert.doesNotMatch(styles, /\.tool-out\[open\] summary::before/)
  assert.doesNotMatch(styles, /\.tool-out summary::-webkit-details-marker/)

  const family = sliceFrom("function createArgsNodes() {", "const cardOf = new WeakMap()")
  assert.match(family, /el\("div", "tool-out disclosure"\)/)
  assert.match(family, /el\("button", "disclosure-label disclosure-head"\)/)
  assert.match(family, /iconMarkup\("chevron-down", "disclosure-mark"\)/)
  assert.match(family, /el\("pre", "tool-pre disclosure-body disclosure-cap-tool", ""\)/)
  assert.match(family, /details\.append\(summary, track\)/)
  assert.match(family, /mode: "track"/)
  assert.match(family, /el\("div", "disclosure-track"\)/)
  assert.match(family, /el\("div", "disclosure-clip"\)/)
  assert.equal(/\.open\s*=/.test(family), false, "the card opens through the shared disclosure, not details.open")
  assert.deepEqual(glyphFindings(family, "app.js"), [])

  const job = sliceFrom("function createJobCard(name) {", "function registerJob")
  assert.match(job, /const output = createOutputNodes\(truncatedEl\)/)
  assert.match(job, /const \{ details, summary, track, pre \} = output/)
  assert.match(job, /mode: "track"/)
  assert.match(job, /root\.append\(head, body, details\)/)
  assert.deepEqual(glyphFindings(job, "app.js"), [])
})

test("the mermaid fence keeps its four states and joins through its label row only", () => {
  for (const state of ["pending", "done", "unavailable", "invalid"]) {
    assert.ok(styles.includes(`.fence-mermaid[data-mermaid-state="${state}"]`), state)
  }
  for (const selector of [".fence-mermaid {", ".mermaid-diagram {", ".fence-note {"]) {
    assert.ok(styles.includes(selector), selector)
  }
  const note = sliceFrom("function mermaidNote(host, text) {", "function mermaidSkeleton(host) {")
  assert.match(note, /el\("p", "fence-note disclosure-label", text\)/)
  const skeleton = sliceFrom("function noteSkeleton(label) {", "function oneLine(text) {")
  assert.match(skeleton, /el\("p", "fence-note disclosure-label"\)/)
  assert.equal(/disclosure-track|disclosure-head|disclosure-mark/.test(sliceIn(mermaidJs, "const MERMAID_CDN", "\nexport {")), false)
})

test("the tool card hands its arguments to a two column grid", () => {
  assert.deepEqual(valuesOf(".tool-args", "grid-template-columns"), ["max-content minmax(0, 1fr)"])
  assert.deepEqual(valuesOf(".tool-args", "column-gap"), ["var(--space-2)"])
  assert.deepEqual(valuesOf(".tool-args", "align-items"), ["baseline"])
  assert.deepEqual(
    valuesOf(".tool-arg", "display"),
    ["contents", "inline"],
    "the pair flattens into the grid, and becomes inline text behind the two line clamp on a phone",
  )
  assert.deepEqual(valuesOf(".tool-arg-key", "margin-right"), ["var(--space-2)"])
  assert.deepEqual(
    valuesOf(".tool-arg-val", "font-size"),
    ["var(--text-small)", "var(--text-micro)"],
    "the phone keeps the twelve pixel density the clamp was measured against",
  )
  assert.deepEqual(valuesOf(".tool-arg-key", "color"), ["var(--fg-faint)"])
  assert.deepEqual(valuesOf(".tool-arg-val", "color"), ["var(--fg-body)"])
})
