import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const webDir = path.join(repoRoot, "src/web/public")

function sourceOf(name: string): string {
  return readFileSync(path.join(webDir, name), "utf8")
}

function ruleBody(source: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  const pattern = new RegExp(`(?:^|[}\\n])\\s*${escaped}\\s*\\{([^{}]*)\\}`)
  const match = pattern.exec(source)
  assert.ok(match, `${selector} is missing a rule`)
  return match[1] as string
}

function declaration(rule: string, property: string): string | null {
  const escaped = property.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  const match = new RegExp(`(?:^|;)\\s*${escaped}\\s*:\\s*([^;]+)`).exec(rule.replace(/\s+/g, " "))
  return match === null ? null : (match[1] as string).trim()
}

const styles = sourceOf("styles.css")
const ui = sourceOf("ui.css")
const preview = sourceOf("preview.css")
const prose = sourceOf("prose.css")
const revamp = sourceOf("revamp.css")

const CARD_SHELLS: Array<[string, string, string]> = [
  ["styles.css", styles, ".tool"],
  ["styles.css", styles, ".fence"],
  ["styles.css", styles, ".user-image"],
  ["styles.css", styles, ".user-file"],
  ["ui.css", ui, ".row-view-image .view-image-block"],
  ["preview.css", preview, ".preview-card"],
]

test("every conversation card drops its outline and paints the card fill", () => {
  for (const [sheet, source, selector] of CARD_SHELLS) {
    const rule = ruleBody(source, selector)
    const border = declaration(rule, "border")
    assert.ok(border === "0" || border === "none", `${sheet} ${selector} drops its outline, got ${border}`)
    assert.equal(declaration(rule, "background"), "var(--card-bg)", `${sheet} ${selector} paints the card fill`)
    assert.equal(declaration(rule, "box-shadow"), null, `${sheet} ${selector} casts no shadow`)
  }
})

test("each card has a stepped fill for its inner rows instead of a hairline", () => {
  const output = ruleBody(styles, ".tool-out")
  assert.equal(declaration(output, "border-top"), "0")
  assert.equal(declaration(output, "background"), "var(--card-bg-hover)")
  const pre = ruleBody(styles, ".tool-pre")
  assert.equal(declaration(pre, "background"), "transparent")
  const label = ruleBody(styles, ".fence-lang")
  assert.equal(declaration(label, "border-bottom"), null)
  assert.equal(declaration(label, "background"), "var(--card-bg-hover)")
  const note = ruleBody(styles, ".fence-note")
  assert.equal(declaration(note, "border-bottom"), null)
  assert.equal(declaration(note, "background"), "var(--card-bg-hover)")
  const done = ruleBody(styles, '.fence-mermaid[data-mermaid-state="done"]')
  assert.equal(declaration(done, "background"), "var(--card-bg-hover)")
  const html = ruleBody(styles, '.fence-html[data-html-state="ok"]')
  assert.equal(declaration(html, "background"), "var(--card-bg-hover)")
})

test("hover steps the card fill and never lifts or shadows it", () => {
  assert.match(
    revamp,
    /@media\s*\(hover: hover\)\s*\{[\s\S]*?\.tool:hover\s*\{\s*background: var\(--card-bg-hover\);\s*\}/,
    "the tool card steps to the hover fill inside a hover media query",
  )
  assert.doesNotMatch(revamp, /\.tool:hover\s*\{[^}]*(?:transform|box-shadow|translate|scale)/)
  assert.equal(declaration(ruleBody(styles, ".user-image:hover"), "background"), "var(--card-bg-hover)")
  assert.equal(declaration(ruleBody(preview, ".preview-card:hover"), "background"), "var(--card-bg-hover)")
  assert.doesNotMatch(preview, /\.preview-card:hover\s*\{[^}]*(?:transform|box-shadow|translate|scale)/)
})

test("the previewed file cards sit on the page ground, not inside another fill", () => {
  assert.equal(declaration(ruleBody(preview, '.fence-preview[data-preview-state="ok"]'), "border-color"), null)
  assert.equal(declaration(ruleBody(preview, '.fence-preview[data-preview-state="ok"]'), "background"), "transparent")
})

test("the phone table rows become filled cards with no outline", () => {
  const match = /@media\s*\(max-width: 620px\)\s*\{([\s\S]*?)\n\}/.exec(prose)
  assert.ok(match !== null, "prose.css keeps its phone block")
  const row = ruleBody(match[1] as string, ".row-body tr")
  assert.equal(declaration(row, "border"), "0")
  assert.equal(declaration(row, "background"), "var(--card-bg)")
  assert.equal(declaration(row, "border-radius"), "var(--radius-sm)")
})
