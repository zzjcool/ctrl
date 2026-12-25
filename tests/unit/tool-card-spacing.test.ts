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
  if (ref) return px(ref[1] ?? "", new Set(seen))
  if (!value.startsWith("calc(") || !value.endsWith(")")) assert.fail(`unsupported token value --${name}: ${value}`)
  const expanded = value.slice(5, -1).replace(/var\(--([a-z0-9-]+)\)/g, (_, refName: string) => `(${px(refName, new Set(seen))})`)
  assert.match(expanded, /^[\d\s+*().-]+$/)
  const result = Function(`"use strict"; return (${expanded})`)() as number
  assert.equal(Number.isFinite(result), true, `token --${name} is numeric`)
  return result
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
  assert.equal(px("space-tool-pad-top"), 4)
  assert.equal(px("space-tool-pad-bottom"), 4)
  assert.equal(px("space-tool-pad-x"), 16)
  assert.equal(px("space-tool-pad-x-narrow"), 12)
  assert.equal(px("space-tool-head-height"), 24)
  assert.equal(px("space-tool-head-gap"), 4)
  assert.equal(px("space-tool-row-height"), 20)
  assert.equal(px("space-tool-hairline-gap-top"), 8)
  assert.equal(px("space-tool-hairline-gap-bottom"), 8)
  assert.equal(px("space-tool-output-height"), 36)
  assert.equal(px("space-tool-body-height"), 64)
  assert.equal(px("space-tool-foot-gap"), 0)
  assert.equal(px("space-tool-foot-height"), 20)
  assert.equal(px("space-tool-action-height"), 20)
  assert.equal(px("space-tool-card-height"), 120)

  const total =
    px("space-tool-pad-top") +
    px("space-tool-head-height") +
    px("space-tool-head-gap") +
    px("space-tool-body-height") +
    px("space-tool-foot-gap") +
    px("space-tool-foot-height") +
    px("space-tool-pad-bottom")
  assert.equal(total, px("space-tool-card-height"), "the tracks and padding add up to the fixed 120px frame")
  assert.equal(px("space-tool-hairline-gap-top"), 8, "the parameter row sits 8px above the hairline")
  assert.equal(px("space-tool-hairline-gap-bottom"), 8, "the output row starts 8px below the hairline")
  assert.equal(px("space-tool-hairline-gap-top"), px("space-tool-hairline-gap-bottom"), "the hairline gaps are symmetric")
  assert.equal(px("space-tool-output-height"), px("space-tool-row-height") + px("space-tool-hairline-gap-bottom") * 2)
  assert.equal(
    px("space-tool-body-height"),
    px("space-tool-row-height") + px("space-tool-hairline-gap-top") + px("space-tool-output-height"),
  )
})

test("the B card CSS consumes only the rhythm tokens for its tracks and row spacing", () => {
  const frame = ruleBody(".tool")
  assert.equal(declaration(frame, "height"), "var(--space-tool-card-height)")
  assert.equal(
    declaration(frame, "grid-template-rows"),
    "var(--space-tool-head-height) var(--space-tool-head-gap) var(--space-tool-body-height) var(--space-tool-foot-gap) var(--space-tool-foot-height)",
  )
  assert.equal(declaration(frame, "row-gap"), "0")
  assert.equal(declaration(frame, "padding"), "var(--space-tool-pad-top) var(--space-tool-pad-x) var(--space-tool-pad-bottom)")

  const head = ruleBody(".tool > .tool-head")
  assert.equal(declaration(head, "grid-row"), "1")
  assert.equal(declaration(head, "height"), "var(--space-tool-head-height)")
  const body = ruleBody(".tool > .tool-body")
  assert.equal(declaration(body, "grid-row"), "3")
  assert.equal(declaration(body, "grid-template-rows"), "var(--space-tool-row-height) var(--space-tool-output-height)")
  assert.equal(declaration(body, "row-gap"), "var(--space-tool-hairline-gap-top)")
  const foot = ruleBody(".tool > .tool-foot")
  assert.equal(declaration(foot, "grid-row"), "5")
  assert.equal(declaration(foot, "height"), "var(--space-tool-foot-height)")
  const actions = ruleBody(".tool-act")
  assert.equal(declaration(actions, "height"), "var(--space-tool-action-height)")
  const args = ruleBody(".tool-args-line")
  assert.equal(declaration(args, "height"), "var(--space-tool-row-height)")
  const out = ruleBody(".tool-out-row")
  assert.equal(declaration(out, "height"), "var(--space-tool-output-height)")
  assert.equal(declaration(out, "padding-top"), "var(--space-tool-hairline-gap-bottom)")
  assert.equal(declaration(out, "padding-bottom"), "var(--space-tool-hairline-gap-bottom)")
  assert.equal(declaration(out, "border-top"), "1px solid var(--line)")
  const outLabel = ruleBody(".tool-row-label-out")
  assert.equal(declaration(outLabel, "align-self"), "start")
  assert.equal(declaration(outLabel, "padding-top"), "var(--space-tool-hairline-gap-bottom)")
})

test("the phone breakpoint keeps the rhythm and swaps only horizontal padding", () => {
  const narrow = /@media \(max-width: 620px\) \{([\s\S]*?)\n\}/.exec(toolCss)
  assert.ok(narrow)
  const block = (narrow[1] ?? "").replace(/\s+/g, " ")
  assert.match(block, /\.tool \{ padding: var\(--space-tool-pad-top\) var\(--space-tool-pad-x-narrow\) var\(--space-tool-pad-bottom\); \}/)
  assert.equal(/\.tool \{[^}]*height:/.test(block), false)
})
