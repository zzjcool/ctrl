import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const styles = readFileSync(path.join(repoRoot, "src/web/public/styles.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "")
const html = readFileSync(path.join(repoRoot, "src/web/public/index.html"), "utf8")

type Rule = { start: number; selectors: string[]; body: string }

function collectRules(source: string): Rule[] {
  const found: Rule[] = []
  const open: number[] = []
  for (let index = 0; index < source.length; index += 1) {
    if (source[index] === "{") {
      open.push(index)
      continue
    }
    if (source[index] !== "}") continue
    const start = open.pop()
    if (start === undefined) continue
    const body = source.slice(start + 1, index)
    if (body.includes("{")) continue
    let begin = start - 1
    while (begin >= 0 && source[begin] !== "}" && source[begin] !== "{") begin -= 1
    const prelude = source.slice(begin + 1, start)
    found.push({
      start,
      selectors: prelude
        .split(",")
        .map((part) => part.replace(/\s+/g, " ").trim())
        .filter((part) => part.length > 0),
      body,
    })
  }
  return found
}

function declarations(body: string): Map<string, string> {
  const found = new Map<string, string>()
  for (const chunk of body.split(";")) {
    const colon = chunk.indexOf(":")
    if (colon <= 0) continue
    found.set(chunk.slice(0, colon).trim().toLowerCase(), chunk.slice(colon + 1).trim())
  }
  return found
}

const rules = collectRules(styles)

function merged(filter: (rule: Rule) => boolean): Map<string, string> {
  const found = new Map<string, string>()
  for (const rule of rules) {
    if (!filter(rule)) continue
    for (const [property, value] of declarations(rule.body)) found.set(property, value)
  }
  return found
}

function forSelector(selector: string): Map<string, string> {
  const found = merged((rule) => rule.selectors.includes(selector))
  assert.ok(found.size > 0, `no ${selector} rule in styles.css`)
  return found
}

function mediaRange(query: string): [number, number] {
  const start = styles.indexOf(`@media ${query}`)
  assert.ok(start >= 0, `no @media ${query} in styles.css`)
  const open = styles.indexOf("{", start)
  let depth = 0
  for (let index = open; index < styles.length; index += 1) {
    if (styles[index] === "{") depth += 1
    else if (styles[index] === "}") {
      depth -= 1
      if (depth === 0) return [open, index]
    }
  }
  assert.fail(`@media ${query} never closes`)
}

function inMedia(query: string, selector: string): Map<string, string> {
  const [from, to] = mediaRange(query)
  const found = merged((rule) => rule.start > from && rule.start < to && rule.selectors.includes(selector))
  assert.ok(found.size > 0, `${selector} is missing from @media ${query}`)
  return found
}

const TAP_FLOOR = 44

function assertTapFloor(where: string, map: Map<string, string>): void {
  const height = map.get("min-height")
  assert.ok(height !== undefined, `${where} declares no min-height, so its tap target collapses`)
  assert.equal(Number.parseFloat(height), TAP_FLOOR, `${where} min-height is ${height}, the phone floor is ${TAP_FLOOR}px`)
}

test("every rail row reaches the same 44px tap floor the settings drawer uses", () => {
  assert.equal(forSelector(".side-title").get("min-height"), "44px", "a rail section title must be tappable")
  assert.equal(forSelector(".side-row").get("min-height"), "44px", "记忆 and 设置 must be tappable")
  assert.equal(forSelector(".status-switch").get("min-height"), "44px", "the dev row must be tappable")
  assert.equal(forSelector(".focus-input").get("min-height"), "44px", "the focus field must be tappable")
  const close = inMedia("(max-width: 900px)", ".side-close")
  assertTapFloor(".side-close", close)
  assert.equal(Number.parseFloat(close.get("min-width") ?? "0"), TAP_FLOOR, "the close button must be as wide as it is tall")
})

test("the dev row pads on the 8px step instead of inheriting the drawer's 12px", () => {
  const dev = forSelector(".status-switch")
  assert.equal(dev.get("padding"), "var(--space-2) var(--space-2)", "the dev row must not carry a 12px vertical pad")
  assert.equal(forSelector(".aside-foot").get("gap"), "0", "each footer row owns a 44px box, so a gap would only push them apart")
  assert.equal(forSelector(".side-row").get("padding"), "var(--space-2) var(--space-2)")
})

test("the rail head gap is tightened and the rail rhythm stays on the 4px grid", () => {
  assert.equal(forSelector(".side-head").get("padding"), "0 0 var(--space-3)", "the head keeps 12px below the connection line, not 24px")
  assert.equal(forSelector(".aside-scroll").get("gap"), "var(--space-1)", "rail sections stay 4px apart")
  assert.equal(forSelector(".aside-scroll").get("padding"), "var(--space-2) var(--space-2) 0", "the scroll area ends where the footer gap begins, so it carries no bottom pad of its own")
  assert.equal(forSelector(".aside-foot").get("padding"), "var(--space-2) var(--space-2) var(--space-2)")
})

test("the rail footer follows its content instead of hanging on a stretching row", () => {
  const aside = forSelector(".aside")
  assert.equal(aside.get("display"), "flex", "the rail is a column of what it holds, not a grid that stretches its middle")
  assert.equal(aside.get("flex-direction"), "column")
  assert.equal(aside.get("grid-template-rows"), undefined, "a minmax(0, 1fr) row is what held the footer down the rail and left 317px of nothing above it")
  assert.equal(forSelector(".aside-scroll").get("flex"), "0 1 auto", "the scroll area takes its content height and shrinks only when it must")
  assert.equal(forSelector(".aside-foot").get("flex"), "0 0 auto")
  assert.equal(forSelector(".aside-foot").get("margin-top"), "var(--space-6)", "one fixed step under the last block, whatever the viewport is")
  assert.equal(forSelector(".aside-foot").get("border-top"), "0", "a rule in the middle of that gap decorates the footer")
  assert.equal(forSelector(".aside-scroll").get("overflow-y"), "auto", "long content still scrolls instead of spilling out of the rail")
})

test("an empty rail section and a failed one are told apart by class and by tone", () => {
  for (const id of ["focus-empty", "worker-empty", "proposal-empty", "memory-empty"]) {
    const element = new RegExp(`<p class="([^"]*)" id="${id}"`).exec(html)
    assert.ok(element !== null, `${id} is missing from index.html`)
    const classes = element[1].split(/\s+/)
    assert.ok(classes.includes("panel-empty"), `${id} must carry the empty-state class`)
    assert.equal(classes.includes("panel-note"), false, `${id} must not reuse the class that carries errors`)
    assert.equal(classes.includes("is-fail"), false, `${id} is not a failure`)
  }

  const error = /<p class="([^"]*)" id="focus-error"/.exec(html)
  assert.ok(error !== null, "focus-error is missing from index.html")
  assert.match(error[1], /\bis-fail\b/, "the failure line keeps the failure class")

  const empty = forSelector(".panel-empty")
  const note = forSelector(".panel-note")
  assert.equal(empty.get("color"), "var(--fg-faint)", "the empty state is the faintest ink")
  assert.equal(note.get("color"), "var(--fg-muted)", "a note keeps the secondary ink")
  assert.notEqual(empty.get("color"), note.get("color"), "the empty state must not read as an error note")
  assert.ok(
    Number.parseFloat(empty.get("line-height") ?? "0") > Number.parseFloat(note.get("line-height") ?? "1"),
    "the empty state breathes with a looser line than the error line",
  )
  assert.equal(forSelector(".panel-note.is-fail").get("color"), "var(--fail)", "only a failure paints the fail ink")
})
