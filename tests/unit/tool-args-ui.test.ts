import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const appJs = readFileSync(path.join(repoRoot, "src/web/public/app.js"), "utf8")
const styles = readFileSync(path.join(repoRoot, "src/web/public/styles.css"), "utf8")

function sliceFrom(marker: string, until: string): string {
  const start = appJs.indexOf(marker)
  assert.ok(start >= 0, `app.js is missing ${marker}`)
  const end = appJs.indexOf(until, start)
  assert.ok(end > start, `app.js is missing ${until} after ${marker}`)
  return appJs.slice(start, end)
}

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "")
}

function mediaBody(source: string, query: string): string {
  const opener = new RegExp(`@media\\s*\\(\\s*${query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*\\)\\s*\\{`)
  const match = opener.exec(source)
  assert.ok(match, `styles.css has no @media (${query}) block`)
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
  const pattern = new RegExp(`(?:^|[}\\n])\\s*${selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*\\{([^{}]*)\\}`)
  const match = pattern.exec(source)
  assert.ok(match, `styles.css is missing the ${selector} rule`)
  return match[1]
}

function declarations(rule: string): string {
  return rule.replace(/\s+/g, " ").trim()
}

function has(rule: string, property: string, value: string): boolean {
  return new RegExp(`(?:^|;)\\s*${property}\\s*:\\s*${value}(?:\\s*;|\\s*$)`).test(declarations(rule))
}

const narrowStyles = stripComments(styles)
const narrowArgs = ruleBody(mediaBody(narrowStyles, "max-width: 620px"), ".tool-args")
const desktopArgs = ruleBody(withoutMedia(narrowStyles), ".tool-args")

const argsSource = sliceFrom("const ARG_PRIORITY = [", "\nfunction createCard(")
const fillCallSource = sliceFrom("function fillCall(card, data, ts) {", "function finishCard(card, data, ts) {")

class FakeNode {
  tagName: string
  className = ""
  textContent = ""
  title = ""
  hidden = false
  children: FakeNode[] = []

  constructor(tag: string) {
    this.tagName = tag
  }

  append(...nodes: FakeNode[]): void {
    for (const node of nodes) this.children.push(node)
  }

  replaceChildren(...nodes: FakeNode[]): void {
    this.children = nodes
  }
}

function fakeEl(tag: string, className?: string, text?: string): FakeNode {
  const node = new FakeNode(tag)
  if (className) node.className = className
  if (text !== undefined && text !== null) node.textContent = String(text)
  return node
}

const makeFillCall = new Function(
  "el",
  "oneLine",
  "toDate",
  "updateDuration",
  `${argsSource}\n${fillCallSource}\nreturn fillCall`,
) as (
  el: (tag: string, className?: string, text?: string) => FakeNode,
  oneLine: (text: unknown) => string,
  toDate: (value: unknown) => Date | null,
  updateDuration: (card: unknown) => void,
) => (card: unknown, data: unknown, ts: unknown) => void

type FakeCard = {
  nameEl: { textContent: string }
  argsEl: FakeNode
  callTs: number | null
  resultTs: number | null
}

function fakeCard(): FakeCard {
  const card: FakeCard = { nameEl: { textContent: "" }, argsEl: new FakeNode("div"), callTs: null, resultTs: null }
  card.argsEl.hidden = true
  return card
}

const fillCall = makeFillCall(fakeEl, (text: unknown) => String(text ?? "").replace(/\s+/g, " ").trim(), () => null, () => {})

test("fillCall fills the arguments node with key and value pairs", () => {
  const card = fakeCard()
  fillCall(card, { name: "bash", args: { cmd: "ls -la", path: "/tmp", id: "abc", extra: "z" } }, 1_700_000_000_000)

  assert.equal(card.nameEl.textContent, "bash")
  assert.equal(card.argsEl.hidden, false)
  assert.equal(card.argsEl.title, "cmd: ls -la  ·  path: /tmp  ·  id: abc  ·  extra: z")
  assert.equal(card.argsEl.children.length, 4, "three keys and a counter")

  const first = card.argsEl.children[0]
  assert.equal(first?.className, "tool-arg")
  assert.equal(first?.children[0]?.className, "tool-arg-key")
  assert.equal(first?.children[0]?.textContent, "cmd")
  assert.equal(first?.children[1]?.className, "tool-arg-val")
  assert.equal(first?.children[1]?.textContent, "ls -la")
})

test("the title carries every key even though the grid shows three", () => {
  const card = fakeCard()
  const long = "x".repeat(400)
  fillCall(card, { name: "bash", args: { cmd: long, path: "/a", id: "b", extra: "c", url: "d" } }, 1_700_000_000_000)

  assert.equal(card.argsEl.children.length, 4, "three keys and a counter")
  assert.match(card.argsEl.title, /url: d/, "the clamped keys still survive on the title")
  assert.match(card.argsEl.title, new RegExp(`cmd: ${"x".repeat(220)}`))
  assert.doesNotMatch(card.argsEl.title, /x{221}/)

  const value = card.argsEl.children[0]?.children[1]?.textContent ?? ""
  assert.equal(value.length, 220, "the value column keeps the same character budget")

  const counter = card.argsEl.children[3]
  assert.equal(counter?.children[0]?.textContent, "", "the counter leaves the key column empty so values stay aligned")
  assert.equal(counter?.children[1]?.textContent, "+2")
})

test("a call without arguments leaves the arguments node hidden", () => {
  const card = fakeCard()
  fillCall(card, { name: "bash", args: {} }, 1_700_000_000_000)

  assert.equal(card.argsEl.hidden, true)
  assert.equal(card.argsEl.children.length, 0)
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
