import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { appSources, moduleText } from "./app-source.ts"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const styles = readFileSync(path.join(repoRoot, "src/web/public/styles.css"), "utf8")
const toolCss = readFileSync(path.join(repoRoot, "src/web/public/tool-stream.css"), "utf8")
const appJs = appSources()
const cardsJs = moduleText("cards.js")
const detailJs = moduleText("tool-card-detail.js")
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
  assert.ok(start >= 0, `source is missing ${marker}`)
  const end = source.indexOf(until, start)
  assert.ok(end > start, `source is missing ${until} after ${marker}`)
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

test("the tool card drops the inline disclosure and opens a detail modal from its detail action", () => {
  assert.doesNotMatch(styles, /\.tool-out summary::before/)
  assert.doesNotMatch(styles, /\.tool-out\[open\] summary::before/)
  assert.doesNotMatch(styles, /\.tool-out summary::-webkit-details-marker/)
  assert.doesNotMatch(toolCss, /summary::before|::-webkit-details-marker/)
  assert.doesNotMatch(toolCss, /\.tool-out(?![-\w])/)
  assert.doesNotMatch(toolCss, /\.disclosure/)

  const shell = sliceIn(cardsJs, "function createActions() {", "const cardOf = new WeakMap()")
  assert.match(shell, /el\("button", "tool-act", t\("tools\.details"\)\)/)
  assert.match(shell, /detailBtn\.dataset\.toolAct = "detail"/)
  assert.match(shell, /detailBtn\.addEventListener\("click", \(\) => openToolDetail\(card, shell\.detailBtn\)\)/)
  assert.match(shell, /el\("div", "tool-body"\)/)
  assert.match(shell, /el\("div", "tool-out-row"\)/)
  assert.match(shell, /el\("span", "tool-out-text", ""\)/)
  assert.match(shell, /root\.append\(head, body, foot\)/)
  assert.equal(
    /tool-out disclosure|disclosure-head|disclosure-track|disclosure-clip|disclosure-mark|disclosure-body|createDisclosure|createArgsNodes|createOutputNodes|tool-args-wrap|"pre", "tool-pre"|tool-arg-key|tool-arg-val/.test(shell),
    false,
    "cards.js no longer builds the inline disclosure or argument grid",
  )
  assert.equal(/details\.open|\.open\s*=/.test(shell), false, "the card opens through the detail modal, not details.open")
  assert.deepEqual(glyphFindings(shell, "cards.js"), [])

  const job = sliceIn(cardsJs, "function createJobCard(name) {", "function createCardFor(name) {")
  assert.match(job, /createShell\(name, "job"\)/)
  assert.equal(/createOutputNodes|disclosure|root\.append\(head, body, details\)/.test(job), false)
  assert.deepEqual(glyphFindings(job, "cards.js"), [])

  assert.match(detailJs, /makeNode\(doc, "div", "tool-detail-overlay"\)/)
  assert.match(detailJs, /makeNode\(doc, "div", "tool-detail-dialog"\)/)
  assert.match(detailJs, /dialog\.setAttribute\("role", "dialog"\)/)
  assert.match(detailJs, /dialog\.setAttribute\("aria-modal", "true"\)/)
  assert.match(toolCss, /\.tool-detail-overlay\s*\{[^}]*position:\s*fixed/)
  assert.match(toolCss, /\.tool-detail-overlay\s*\{[^}]*inset:\s*0/)
  assert.match(toolCss, /\.tool-detail-dialog\s*\{[^}]*max-height:\s*var\(--clamp-drawer\)/)
})

test("the B card reduced motion block still drops stream animation and transition", () => {
  const calm = /@media \(prefers-reduced-motion: reduce\) \{([\s\S]*?)\n\}/.exec(toolCss)
  assert.ok(calm !== null, "tool-stream.css keeps a reduced motion block")
  assert.match(calm[1] as string, /\.tool,\s*\.tool-stream-dot\s*\{[\s\S]*transition:\s*none/)
  assert.match(calm[1] as string, /\.tool-stream-dot\s*\{[\s\S]*animation:\s*none/)
  assert.match(calm[1] as string, /\.tool-stream-dot\s*\{[\s\S]*opacity:\s*0\.6/)
  assert.match(calm[1] as string, /\.tool-stream-dot\s*\{[\s\S]*transform:\s*none/)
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

test("the B tool card replaces the inline argument grid with one single-line value", () => {
  assert.match(cardsJs, /el\("div", "tool-args-line"\)/)
  assert.match(cardsJs, /el\("span", "tool-args-value", ""\)/)
  assert.equal(/"tool-arg"|"tool-arg-key"|"tool-arg-val"|"tool-args-wrap"|"tool-args"|"tool-pre"/.test(cardsJs), false)
  assert.equal(/\.tool-args(?![-\w])|\.tool-arg(?![-\w])|\.tool-arg-key|\.tool-arg-val/.test(toolCss), false)
  const argsLine = /\.tool-args-line\s*\{([^}]*)\}/.exec(toolCss)?.[1] ?? ""
  const argsValue = /\.tool-args-value\s*\{([^}]*)\}/.exec(toolCss)?.[1] ?? ""
  assert.match(argsLine, /height:\s*var\(--space-tool-row-height\)/)
  assert.match(argsLine, /overflow:\s*hidden/)
  assert.match(argsValue, /white-space:\s*nowrap/)
  assert.match(argsValue, /text-overflow:\s*ellipsis/)
  assert.match(argsValue, /color:\s*var\(--fg-dim\)/)
  const body = /\.tool > \.tool-body\s*\{([^}]*)\}/.exec(toolCss)?.[1] ?? ""
  assert.match(body, /grid-template-columns:\s*44px minmax\(0, 1fr\)/)
  assert.match(body, /grid-template-rows:\s*var\(--space-tool-row-height\) var\(--space-tool-output-height\)/)
  assert.match(body, /row-gap:\s*var\(--space-tool-hairline-gap-top\)/)
})
