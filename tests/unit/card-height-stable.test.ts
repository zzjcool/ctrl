import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { moduleText } from "./app-source.ts"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const cards = moduleText("cards.js")
const frameCss = readFileSync(path.join(repoRoot, "src/web/public/tool-stream.css"), "utf8")
const previewCss = readFileSync(path.join(repoRoot, "src/web/public/preview.css"), "utf8")

function slice(marker: string, until: string): string {
  const start = cards.indexOf(marker)
  assert.ok(start >= 0, `cards.js is missing ${marker}`)
  const end = cards.indexOf(until, start)
  assert.ok(end > start, `cards.js is missing ${until} after ${marker}`)
  return cards.slice(start, end)
}

function ruleBody(source: string, selector: string): string {
  for (const match of source.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const heads = (match[1] ?? "").split(",").map((part) => part.trim())
    if (heads.includes(selector)) return match[2] ?? ""
  }
  assert.fail(`missing rule ${selector}`)
}

function has(rule: string, property: string, value: string): boolean {
  const flat = rule.replace(/\s+/g, " ").trim()
  const pattern = value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  return new RegExp(`(?:^|;)\\s*${property}\\s*:\\s*${pattern}(?:\\s*;|\\s*$)`).test(flat)
}

function rules(selector: RegExp): { head: string; body: string }[] {
  const found: { head: string; body: string }[] = []
  for (const match of frameCss.matchAll(/([^{}]*)\{([^{}]*)\}/g)) {
    const head = (match[1] ?? "").trim()
    if (!selector.test(head)) continue
    found.push({ head, body: match[2] ?? "" })
  }
  return found
}

test("the card mounts head, body and foot before any result and never changes layout inline", () => {
  const shell = slice("function createShell(name, extraClass) {", "function createCard(name) {")
  assert.match(shell, /const head = el\("div", "tool-head"\)/)
  assert.match(shell, /const body = el\("div", "tool-body"\)/)
  assert.match(shell, /const foot = el\("div", "tool-foot"\)/)
  assert.match(shell, /root\.append\(head, body, foot\)/)
  assert.match(shell, /const outRow = el\("div", "tool-out-row"\)/)
  assert.match(shell, /body\.append\(argsLabel, argsLineEl, outLabel, outRow\)/)
  assert.equal(/resultInto|finishCard|fillCall|scheduleTaskMeasure/.test(shell), false, "the shell needs no result to lay out")

  for (const [label, start, until] of [
    ["plain", "function createCard(name) {", "const cardOf = new WeakMap()"],
    ["job", "function createJobCard(name) {", "function createCardFor(name) {"],
  ] as const) {
    const build = slice(start, until)
    assert.match(build, /createShell\(name,/, `the ${label} card builds from the shared shell`)
    assert.equal(/resultInto|finishCard|scheduleTaskMeasure|requestAnimationFrame/.test(build), false, `the ${label} card needs no result to lay the skeleton out`)
    assert.equal(/root\.append\(head, body, details\)|details\.hidden|details\.style/.test(build), false, `the ${label} card has no separate disclosure to open`)
  }
  assert.equal(/\.style\./.test(cards), false, "cards.js never writes an inline style or display change")
  assert.equal(/has-media/.test(cards), false, "media cards stay in the one fixed frame")
  assert.match(slice("function createCard(name) {", "const cardOf = new WeakMap()"), /createShell\(name, ""\)/)
  assert.match(slice("function createJobCard(name) {", "function createCardFor(name) {"), /createShell\(name, "job"\)/)
})

test("the B card is a fixed 120px grid with 24/4/64/0/20 rows and 36px output rows in every state", () => {
  const frame = ruleBody(frameCss, ".tool")
  assert.ok(has(frame, "height", "var(--space-tool-card-height)"))
  assert.ok(has(frame, "display", "grid"))
  assert.ok(has(frame, "grid-template-columns", "minmax(0, 1fr)"))
  assert.ok(has(frame, "grid-template-rows", "var(--space-tool-head-height) var(--space-tool-head-gap) var(--space-tool-body-height) var(--space-tool-foot-gap) var(--space-tool-foot-height)"))
  assert.ok(has(frame, "row-gap", "0"))
  assert.ok(has(frame, "padding", "var(--space-tool-pad-top) var(--space-tool-pad-x) var(--space-tool-pad-bottom)"))
  assert.ok(has(frame, "overflow", "hidden"))
  assert.ok(has(ruleBody(frameCss, ".tool > .tool-head"), "height", "var(--space-tool-head-height)"))
  assert.ok(has(ruleBody(frameCss, ".tool > .tool-body"), "grid-template-rows", "var(--space-tool-row-height) var(--space-tool-output-height)"))
  assert.ok(has(ruleBody(frameCss, ".tool > .tool-body"), "grid-template-columns", "44px minmax(0, 1fr)"))
  assert.ok(has(ruleBody(frameCss, ".tool > .tool-body"), "row-gap", "var(--space-tool-hairline-gap-top)"))
  assert.ok(has(ruleBody(frameCss, ".tool > .tool-foot"), "height", "var(--space-tool-foot-height)"))

  const outRows = rules(/\.tool-out-row/)
  assert.equal(outRows.length, 1, "the output row has one base rule and no state override")
  assert.ok(has(outRows[0]?.body ?? "", "height", "var(--space-tool-output-height)"))
  assert.ok(has(outRows[0]?.body ?? "", "overflow", "hidden"))
  assert.equal(/data-state|\[hidden\]|\[open\]|height:\s*auto/.test(outRows[0]?.head ?? ""), false)
  assert.equal(/\.tool-out(?![-\w])/.test(frameCss), false, "the old collapsing output disclosure is gone")
  assert.equal(/\[data-detail-open|\.tool-out\[open\]|\.tool-out\s+summary/.test(frameCss), false)
  const rootRules = rules(/^\.tool(?:\[[^\]]*\])?(?:\.[\w-]+)?$/)
  for (const rule of rootRules) {
    if (rule.head === ".tool") continue
    assert.equal(has(rule.body, "height", "auto"), false, `${rule.head} cannot grow the card`)
    assert.equal(/grid-template-rows/.test(rule.body), false, `${rule.head} cannot rewrite the fixed rows`)
  }
  const narrow = /@media \(max-width: 620px\) \{([\s\S]*?)\n\}/.exec(frameCss)
  assert.ok(narrow !== null)
  assert.equal(/\.tool\s*\{[^}]*height:/.test(narrow[1] as string), false, "the phone keeps the 120px frame")
})

test("preview and image cards have no has-media escape hatch", () => {
  assert.equal(frameCss.includes("has-media"), false)
  assert.equal(frameCss.includes(".tool-preview"), false)
  assert.equal(frameCss.includes(".tool-image"), false)
  assert.equal(/\.tool:not\(/.test(frameCss), false)
  assert.equal(/\.tool-preview|\.tool-image/.test(previewCss), false, "preview.css no longer paints card-specific media layouts")
  assert.match(previewCss, /\.preview-panel\s*\{/, "preview.css still carries the panel rules")
})

test("the job card reserves no toggle row and never measures height", () => {
  const build = slice("function createJobCard(name) {", "function createCardFor(name) {")
  assert.match(build, /toggle: null/)
  assert.equal(/toggle\.style|toggle\.hidden|measureJobTask|scheduleTaskMeasure/.test(build), false)
  assert.equal(/\.style\.visibility|\.style\.display/.test(cards), false)
  assert.match(cards, /function measureJobTask\(\) \{\}/)
  assert.equal(/card\.toggle/.test(cards), false)
  const toggle = slice("function toggleJobTask(card, force) {", "function outputIsTruncated(output) {")
  assert.match(toggle, /openToolDetail\(card, card\.taskEl\)/)
  assert.equal(/\.style|classList|card\.toggle|toggle\.style|toggle\.hidden/.test(toggle), false)
  assert.equal(/toggle/.test(frameCss), false)
})
