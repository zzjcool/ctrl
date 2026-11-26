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

const fillCallSource = sliceFrom("function fillCall(card, data, ts) {", "function finishCard(card, data, ts) {")

const makeFillCall = new Function(
  "argsLine",
  "toDate",
  "updateDuration",
  `${fillCallSource}\nreturn fillCall`,
) as (
  argsLine: (args: unknown) => string,
  toDate: (value: unknown) => Date | null,
  updateDuration: (card: unknown) => void,
) => (card: unknown, data: unknown, ts: unknown) => void

type FakeCard = {
  nameEl: { textContent: string }
  argsEl: { textContent: string; title: string; hidden: boolean }
  callTs: number | null
  resultTs: number | null
}

function fakeCard(): FakeCard {
  return {
    nameEl: { textContent: "" },
    argsEl: { textContent: "", title: "", hidden: true },
    callTs: null,
    resultTs: null,
  }
}

test("fillCall assigns the argument line to the title so the full text survives a clamp", () => {
  assert.match(fillCallSource, /argsEl\.title\s*=/)
  assert.match(fillCallSource, /card\.argsEl\.textContent = line\n\s+card\.argsEl\.title = line\n/)
})

test("fillCall sets the same long line on textContent, title and unhides the node", () => {
  const long = "task: 实现两个功能：A) UI-only 自动合并（开关默认关）B) timeout_green（被杀但全绿不判失败）".repeat(4)
  const fillCall = makeFillCall(
    () => long,
    () => null,
    () => {},
  )
  const card = fakeCard()
  fillCall(card, { name: "write", args: { path: "x" } }, 1_700_000_000_000)

  assert.equal(card.nameEl.textContent, "write")
  assert.equal(card.argsEl.textContent, long)
  assert.equal(card.argsEl.title, long)
  assert.equal(card.argsEl.hidden, false)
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
