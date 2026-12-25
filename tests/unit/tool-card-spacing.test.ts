import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const webDir = path.join(repoRoot, "src/web/public")
const styles = readFileSync(path.join(webDir, "styles.css"), "utf8")
const toolCss = readFileSync(path.join(webDir, "tool-stream.css"), "utf8")

function token(name: string): string {
  const match = new RegExp(`--${name}:\\s*([^;]+);`).exec(styles)
  assert.ok(match, `missing --${name}`)
  return (match[1] ?? "").trim()
}

function px(name: string, seen = new Set<string>()): number {
  assert.equal(seen.has(name), false, `token cycle at --${name}`)
  seen.add(name)
  const value = token(name)
  const direct = /^(\d+)px$/.exec(value)
  if (direct) return Number(direct[1])
  const ref = /^var\(--([a-z0-9-]+)\)$/.exec(value)
  if (ref) return px(ref[1] ?? "", seen)
  const calc = /^calc\(var\(--([a-z0-9-]+)\) \* (\d+) \+ var\(--([a-z0-9-]+)\)\)$/.exec(value)
  if (calc) return px(calc[1] ?? "", seen) * Number(calc[2]) + px(calc[3] ?? "", seen)
  assert.fail(`unsupported token value --${name}: ${value}`)
}

function ruleBody(selector: string): string {
  for (const match of toolCss.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const heads = (match[1] ?? "").split(",").map((part) => part.trim())
    if (heads.includes(selector)) return (match[2] ?? "").replace(/\s+/g, " ").trim()
  }
  assert.fail(`missing rule ${selector}`)
}

function declaration(rule: string, property: string): string | undefined {
  const match = new RegExp(`(?:^|;)\\s*${property}\\s*:\\s*([^;]+)`).exec(rule)
  return match?.[1]?.trim()
}

test("the tool card rhythm tokens are one 4px-grid source that sums to 120px", () => {
  assert.equal(px("space-tool-pad-top"), 8)
  assert.equal(px("space-tool-pad-bottom"), 4)
  assert.equal(px("space-tool-pad-x"), 16)
  assert.equal(px("space-tool-pad-x-narrow"), 12)
  assert.equal(px("space-tool-head-height"), 24)
  assert.equal(px("space-tool-row-height"), 20)
  assert.equal(px("space-tool-row-gap"), 8)
  assert.equal(px("space-tool-gap"), 8)
  assert.equal(px("space-tool-body-height"), 48)
  assert.equal(px("space-tool-foot-height"), 20)
  assert.equal(px("space-tool-action-height"), 20)
  assert.equal(px("space-tool-card-height"), 120)

  const total =
    px("space-tool-pad-top") +
    px("space-tool-head-height") +
    px("space-tool-gap") +
    px("space-tool-body-height") +
    px("space-tool-gap") +
    px("space-tool-foot-height") +
    px("space-tool-pad-bottom")
  assert.equal(total, px("space-tool-card-height"), "the tool card tracks and padding add up to the fixed 120px frame")
  assert.equal(px("space-tool-row-gap"), px("space-tool-gap"), "the parameter/output gap shares the 8px rhythm")
  assert.ok(px("space-tool-row-gap") >= 8, "the parameter/output gap is at least 8px")
  assert.equal((px("space-tool-body-height") - px("space-tool-row-gap")) / 2, px("space-tool-row-height"))
  assert.equal(px("space-tool-pad-bottom"), 4, "the reclaimed bottom padding is one 4px step")
})

test("the B card CSS consumes only the rhythm tokens for its frame and row spacing", () => {
  const frame = ruleBody(".tool")
  assert.equal(declaration(frame, "height"), "var(--space-tool-card-height)")
  assert.equal(declaration(frame, "grid-template-rows"), "var(--space-tool-head-height) var(--space-tool-body-height) var(--space-tool-foot-height)")
  assert.equal(declaration(frame, "row-gap"), "var(--space-tool-gap)")
  assert.equal(declaration(frame, "padding"), "var(--space-tool-pad-top) var(--space-tool-pad-x) var(--space-tool-pad-bottom)")

  const head = ruleBody(".tool > .tool-head")
  assert.equal(declaration(head, "height"), "var(--space-tool-head-height)")
  const body = ruleBody(".tool > .tool-body")
  assert.equal(declaration(body, "grid-template-rows"), "var(--space-tool-row-height) var(--space-tool-row-height)")
  assert.equal(declaration(body, "row-gap"), "var(--space-tool-row-gap)")
  const foot = ruleBody(".tool > .tool-foot")
  assert.equal(declaration(foot, "height"), "var(--space-tool-foot-height)")
  const actions = ruleBody(".tool-act")
  assert.equal(declaration(actions, "height"), "var(--space-tool-action-height)")
  const args = ruleBody(".tool-args-line")
  assert.equal(declaration(args, "height"), "var(--space-tool-row-height)")
  const out = ruleBody(".tool-out-row")
  assert.equal(declaration(out, "height"), "var(--space-tool-row-height)")
  assert.equal(declaration(out, "border-top"), "1px solid var(--line)")
})

test("the phone breakpoint keeps the rhythm and swaps only horizontal padding", () => {
  const narrow = /@media \(max-width: 620px\) \{([\s\S]*?)\n\}/.exec(toolCss)
  assert.ok(narrow)
  const block = (narrow[1] ?? "").replace(/\s+/g, " ")
  assert.match(block, /\.tool \{ padding: var\(--space-tool-pad-top\) var\(--space-tool-pad-x-narrow\) var\(--space-tool-pad-bottom\); \}/)
  assert.equal(/\.tool \{[^}]*height:/.test(block), false)
})
