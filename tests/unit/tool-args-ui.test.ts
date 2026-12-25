import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { loadApp } from "./app-module.ts"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const toolCss = readFileSync(path.join(repoRoot, "src/web/public/tool-stream.css"), "utf8")
const styles = readFileSync(path.join(repoRoot, "src/web/public/styles.css"), "utf8")

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "")
}

function mediaBody(source: string, query: string): string {
  const opener = new RegExp(`@media\\s*\\(\\s*${query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*\\)\\s*\\{`)
  const match = opener.exec(source)
  assert.ok(match, `tool-stream.css has no @media (${query}) block`)
  const start = match.index + match[0].length
  let depth = 1
  let index = start
  while (index < source.length && depth > 0) {
    if (source[index] === "{") depth += 1
    else if (source[index] === "}") depth -= 1
    index += 1
  }
  assert.equal(depth, 0, `@media (${query}) has unbalanced braces`)
  return source.slice(start, index - 1)
}

function withoutMedia(source: string): string {
  const opener = /@media\s*[^{]+\{/g
  let out = ""
  let cursor = 0
  for (let match = opener.exec(source); match; match = opener.exec(source)) {
    let depth = 1
    let index = opener.lastIndex
    while (index < source.length && depth > 0) {
      if (source[index] === "{") depth += 1
      else if (source[index] === "}") depth -= 1
      index += 1
    }
    out += source.slice(cursor, match.index)
    cursor = index
    opener.lastIndex = index
  }
  return out + source.slice(cursor)
}

function ruleBody(source: string, selector: string): string {
  for (const match of source.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const heads = (match[1] ?? "").split(",").map((part) => part.trim())
    if (heads.includes(selector)) return match[2] ?? ""
  }
  assert.fail(`missing rule ${selector}`)
}

function declarations(rule: string): string {
  return rule.replace(/\s+/g, " ").trim()
}

function has(rule: string, property: string, value: string): boolean {
  const pattern = value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  return new RegExp(`(?:^|;)\\s*${property}\\s*:\\s*${pattern}(?:\\s*;|\\s*$)`).test(declarations(rule))
}

await loadApp()
const cards = (await import(new URL("../../src/web/public/cards.js", import.meta.url).href)) as Record<string, any>

const cleanTool = stripComments(toolCss)
const baseTool = withoutMedia(cleanTool)
const narrowTool = mediaBody(cleanTool, "max-width: 620px")
const cleanStyles = stripComments(styles)
const narrowArgs = ruleBody(mediaBody(cleanStyles, "max-width: 620px"), ".tool-args")
const desktopArgs = ruleBody(withoutMedia(cleanStyles), ".tool-args")

function fakeToolCard(name: string): Record<string, any> {
  const card = cards.createCard(name) as Record<string, any>
  return card
}

test("the B card argument row is one fixed 20px single-line row with ellipsis", () => {
  const line = ruleBody(baseTool, ".tool-args-line")
  assert.ok(has(line, "height", "var(--space-tool-row-height)"), `args line height got ${line}`)
  assert.ok(has(line, "line-height", "var(--space-tool-row-height)"), `args line height got ${line}`)
  assert.ok(has(line, "overflow", "hidden"), `args line clip got ${line}`)
  assert.ok(has(line, "min-width", "0"), `args line shrink got ${line}`)
  assert.ok(has(line, "position", "relative"), `args line position got ${line}`)
  const value = ruleBody(baseTool, ".tool-args-value")
  assert.ok(has(value, "height", "var(--space-tool-row-height)"), `args value height got ${value}`)
  assert.ok(has(value, "line-height", "var(--space-tool-row-height)"), `args value line-height got ${value}`)
  assert.ok(has(value, "overflow", "hidden"), `args value clip got ${value}`)
  assert.ok(has(value, "text-overflow", "ellipsis"), `args value ellipsis got ${value}`)
  assert.ok(has(value, "white-space", "nowrap"), `args value nowrap got ${value}`)
  assert.ok(has(value, "min-width", "0"), `args value shrink got ${value}`)
  assert.ok(has(value, "font-family", "var(--font-mono)"), `args value font got ${value}`)
  assert.ok(has(value, "font-size", "var(--text-micro)"), `args value size got ${value}`)
  assert.ok(has(value, "color", "var(--fg-dim)"), `args value color got ${value}`)
  assert.doesNotMatch(declarations(value), /height:\s*auto|white-space:\s*(?:normal|pre-wrap)|-webkit-line-clamp/)
  assert.equal(has(ruleBody(baseTool, ".tool"), "height", "var(--space-tool-card-height)"), true)
  assert.equal(has(ruleBody(baseTool, ".tool"), "overflow", "hidden"), true)
  assert.equal(/\.tool-args-(?:line|value)\s*\{[^}]*height:\s*auto/.test(baseTool), false)
  assert.equal(/\.tool-args-(?:line|value)\s*\{[^}]*white-space:\s*(?:normal|pre-wrap)/.test(baseTool), false)
})

test("the B card streams arguments in the same fixed 20px row", () => {
  const streamArgs = ruleBody(baseTool, ".tool-stream-args")
  assert.ok(has(streamArgs, "display", "none"), `stream args display got ${streamArgs}`)
  assert.ok(has(streamArgs, "height", "var(--space-tool-row-height)"), `stream args height got ${streamArgs}`)
  assert.ok(has(streamArgs, "line-height", "var(--space-tool-row-height)"), `stream args line-height got ${streamArgs}`)
  assert.ok(has(streamArgs, "overflow", "hidden"), `stream args clip got ${streamArgs}`)
  assert.ok(has(streamArgs, "white-space", "nowrap"), `stream args nowrap got ${streamArgs}`)
  assert.ok(has(streamArgs, "font-family", "var(--font-mono)"), `stream args font got ${streamArgs}`)
  assert.ok(has(streamArgs, "font-size", "var(--text-micro)"), `stream args size got ${streamArgs}`)
  assert.ok(has(streamArgs, "color", "var(--fg-dim)"), `stream args color got ${streamArgs}`)
  assert.ok(has(ruleBody(baseTool, ".tool.is-streaming .tool-args-value"), "display", "none"))
  assert.ok(has(ruleBody(baseTool, ".tool.is-streaming .tool-stream-args"), "display", "block"))
  const track = ruleBody(baseTool, ".tool-stream-track")
  assert.ok(has(track, "height", "var(--space-tool-row-height)"), `stream track height got ${track}`)
  assert.ok(has(track, "white-space", "nowrap"), `stream track nowrap got ${track}`)
  assert.ok(has(track, "font-family", "var(--font-mono)"), `stream track font got ${track}`)
  assert.ok(has(track, "color", "var(--fg-dim)"), `stream track color got ${track}`)
})

test("the B card body is a 20/36 output grid with an 8px hairline gap and 44px label column", () => {
  assert.match(cleanStyles, /--space-1:\s*4px;/)
  assert.match(cleanStyles, /--space-tool-hairline-gap-top:\s*var\(--space-2\);/)
  assert.match(cleanStyles, /--space-tool-hairline-gap-bottom:\s*var\(--space-2\);/)
  const body = ruleBody(baseTool, ".tool > .tool-body")
  assert.ok(has(body, "display", "grid"), `body display got ${body}`)
  assert.ok(has(body, "grid-template-columns", "44px minmax(0, 1fr)"), `body columns got ${body}`)
  assert.ok(has(body, "grid-template-rows", "var(--space-tool-row-height) var(--space-tool-output-height)"), `body rows got ${body}`)
  assert.ok(has(body, "row-gap", "var(--space-tool-hairline-gap-top)"), `body gap got ${body}`)
  assert.ok(has(body, "column-gap", "var(--space-3)"), `body column gap got ${body}`)
  assert.ok(has(body, "align-items", "center"), `body align got ${body}`)
  const label = ruleBody(baseTool, ".tool-row-label")
  assert.ok(has(label, "line-height", "var(--space-tool-row-height)"), `label line got ${label}`)
  assert.ok(has(label, "font-family", "var(--font-mono)"), `label font got ${label}`)
  assert.ok(has(label, "font-size", "var(--text-micro)"), `label size got ${label}`)
  assert.ok(has(label, "color", "var(--fg-faint)"), `label color got ${label}`)
  assert.ok(has(label, "white-space", "nowrap"), `label nowrap got ${label}`)
  const outLabel = ruleBody(baseTool, ".tool-row-label-out")
  assert.ok(has(outLabel, "border-top", "1px solid var(--line)"), `output label got ${outLabel}`)
  assert.ok(has(outLabel, "line-height", "calc(var(--space-tool-row-height) - 1px)"), `output label line got ${outLabel}`)
  const card = ruleBody(baseTool, ".tool")
  assert.ok(has(card, "height", "var(--space-tool-card-height)"), `card height got ${card}`)
  assert.ok(has(card, "grid-template-rows", "var(--space-tool-head-height) var(--space-tool-head-gap) var(--space-tool-body-height) var(--space-tool-foot-gap) var(--space-tool-foot-height)"), `card rows got ${card}`)
  assert.ok(has(card, "row-gap", "0"), `card gap got ${card}`)
  assert.ok(has(card, "overflow", "hidden"), `card clip got ${card}`)
})

test("the narrow B card keeps a 40px label column and single-line argument rows", () => {
  const body = ruleBody(narrowTool, ".tool > .tool-body")
  assert.ok(has(body, "grid-template-columns", "40px minmax(0, 1fr)"), `narrow columns got ${body}`)
  assert.ok(has(body, "column-gap", "var(--space-2)"), `narrow gap got ${body}`)
  const card = ruleBody(narrowTool, ".tool")
  assert.ok(has(card, "padding", "var(--space-tool-pad-top) var(--space-tool-pad-x-narrow) var(--space-tool-pad-bottom)"), `narrow padding got ${card}`)
  assert.equal(/\.tool\s*\{[^}]*height:/.test(narrowTool), false)
  assert.equal(/\.tool-args-(?:line|value)\s*\{[^}]*height:\s*auto/.test(narrowTool), false)
  assert.equal(/\.tool-args-(?:line|value)\s*\{[^}]*white-space:\s*(?:normal|pre-wrap)/.test(narrowTool), false)
})

test("fillCall applies the sorted priority argument line and caps values", () => {
  const args = { zeta: "z", extra: "e", url: "u", id: "i", task: "t", query: "q", path: "/p", cmd: "c" }
  const card = fakeToolCard("bash")
  cards.fillCall(card, { name: "bash", args }, "2026-01-01T00:00:00.000Z")
  assert.equal(card.nameEl.textContent, "bash")
  assert.equal(card.argsEl.textContent, "cmd: c  ·  path: /p  ·  query: q  ·  task: t  ·  id: i  ·  +3")
  assert.equal(card.argsEl.title, card.argsEl.textContent)
  assert.equal(card.argsEl.hidden, false)
  assert.equal(card.argsEl.children.length, 0)

  const unknown = fakeToolCard("bash")
  cards.fillCall(unknown, { name: "bash", args: { zeta: "z", alpha: "a", cmd: "c" } }, "2026-01-01T00:00:00.000Z")
  assert.equal(unknown.argsEl.textContent, "cmd: c  ·  alpha: a  ·  zeta: z")
})

test("argsLine and fillCall collapse newlines and cap values at 220 and scalar args at 300", () => {
  const long = "x".repeat(400)
  const card = fakeToolCard("bash")
  cards.fillCall(card, { name: "bash", args: { cmd: long, note: "line one\nline two" } }, "2026-01-01T00:00:00.000Z")
  assert.equal(card.argsEl.textContent, `cmd: ${"x".repeat(220)}  ·  note: line one line two`)
  assert.equal(card.argsEl.title, card.argsEl.textContent)
  assert.doesNotMatch(card.argsEl.title, /x{221}/)
  assert.equal(card.argsLineEl.children[0], card.argsEl)

  const scalar = fakeToolCard("bash")
  cards.fillCall(scalar, { name: "bash", args: "y".repeat(400) }, "2026-01-01T00:00:00.000Z")
  assert.equal(scalar.argsEl.textContent, "y".repeat(300))
  assert.equal(scalar.argsEl.textContent.length, 300)
})

test("fillCall stores pretty full arguments, keeps raw args and leaves empty args empty", () => {
  const args = { cmd: "ls", nested: { all: true, depth: 2 }, note: "line one\nline two" }
  const card = fakeToolCard("bash")
  cards.fillCall(card, { name: "bash", args }, "2026-01-01T00:00:00.000Z")
  assert.equal(card.argsEl.textContent, 'cmd: ls  ·  nested: {"all":true,"depth":2}  ·  note: line one line two')
  assert.equal(card.argsRaw, args)
  assert.equal(card.argsFullText, JSON.stringify(args, null, 2))
  assert.ok(card.argsFullText.includes('\n  "cmd": "ls"'))
  assert.ok(card.argsFullText.includes('\n  "nested": {'))
  assert.deepEqual(JSON.parse(card.argsFullText), args)

  const empty = fakeToolCard("bash")
  cards.fillCall(empty, { name: "bash", args: {} }, "2026-01-01T00:00:00.000Z")
  assert.equal(empty.argsEl.textContent, "")
  assert.equal(empty.argsEl.title, "")
  assert.equal(empty.argsFullText, "{}")

  const none = fakeToolCard("bash")
  cards.fillCall(none, { name: "bash", args: null }, "2026-01-01T00:00:00.000Z")
  assert.equal(none.argsEl.textContent, "")
  assert.equal(none.argsEl.title, "")
  assert.equal(none.argsFullText, "")
})

test("the narrow tool argument rule wraps instead of ellipsizing on a single line", () => {
  assert.doesNotMatch(declarations(narrowArgs), /white-space:\s*nowrap/)
  assert.doesNotMatch(declarations(narrowArgs), /text-overflow:\s*ellipsis/)
  assert.ok(!(has(narrowArgs, "white-space", "nowrap") && has(narrowArgs, "text-overflow", "ellipsis")))
  assert.ok(has(narrowArgs, "white-space", "pre-wrap"), `narrow .tool-args got ${declarations(narrowArgs)}`)
  assert.ok(has(narrowArgs, "overflow", "hidden"), `narrow .tool-args got ${declarations(narrowArgs)}`)
})

test("the narrow tool argument rule caps the text at two lines", () => {
  assert.match(narrowArgs, /-webkit-line-clamp/)
  assert.ok(has(narrowArgs, "-webkit-line-clamp", "2"), `narrow .tool-args got ${declarations(narrowArgs)}`)
  assert.ok(has(narrowArgs, "-webkit-box-orient", "vertical"), `narrow .tool-args got ${declarations(narrowArgs)}`)
  assert.ok(has(narrowArgs, "word-break", "break-word"), `narrow .tool-args got ${declarations(narrowArgs)}`)
})

test("the desktop tool argument rule still wraps without a line clamp", () => {
  assert.ok(desktopArgs.length > 0, ".tool-args has no base rule outside the media queries")
  assert.ok(has(desktopArgs, "white-space", "pre-wrap"), `desktop .tool-args got ${declarations(desktopArgs)}`)
  assert.ok(has(desktopArgs, "word-break", "break-word"), `desktop .tool-args got ${declarations(desktopArgs)}`)
  assert.doesNotMatch(declarations(desktopArgs), /-webkit-line-clamp/)
  assert.doesNotMatch(declarations(desktopArgs), /text-overflow:\s*ellipsis/)
  assert.ok(has(desktopArgs, "padding", "0 12px 8px"), `desktop .tool-args got ${declarations(desktopArgs)}`)
  assert.match(declarations(desktopArgs), /font-size:\s*var\(--text-micro\)/, `desktop .tool-args got ${declarations(desktopArgs)}`)
})
