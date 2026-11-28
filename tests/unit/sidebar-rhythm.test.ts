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

test("the rail column gives its leftover height to the scroll area, not to the space under the footer", () => {
  const aside = forSelector(".aside")
  assert.equal(aside.get("display"), "flex", "the rail is a column of what it holds, not a grid that stretches its middle")
  assert.equal(aside.get("flex-direction"), "column")
  assert.equal(aside.get("grid-template-rows"), undefined, "a minmax(0, 1fr) row is what held the footer down the rail and left 317px of nothing above it")
  assert.equal(forSelector(".aside-scroll").get("flex"), "1 1 auto", "the scroll area is the one box that grows, so the footer lands on the rail's bottom pad")
  assert.equal(forSelector(".aside-foot").get("flex"), "0 0 auto", "the footer neither grows nor shrinks, so its rows keep their 44px under any content")
  assert.equal(forSelector(".aside-foot").get("margin-top"), "var(--space-6)", "one fixed step under the last block, whatever the viewport is")
  assert.equal(forSelector(".aside-foot").get("border-top"), "0", "a rule in the middle of that gap decorates the footer")
  assert.equal(forSelector(".aside-scroll").get("overflow-y"), "auto", "long content still scrolls instead of spilling out of the rail")
  assert.equal(forSelector(".aside-scroll").get("display"), "flex", "the rail's sections are a column, so the last one can be pushed down to the footer")
  assert.equal(forSelector(".aside-scroll").get("flex-direction"), "column")
  const row = merged((rule) => rule.selectors.includes(".aside-scroll > .side-block"))
  assert.equal(row.get("flex"), "0 0 auto", "a rail section keeps its own height, so a long rail scrolls instead of squashing its rows")
  const last = merged((rule) => rule.selectors.includes(".aside-scroll > .side-block:last-of-type"))
  assert.equal(last.get("margin-top"), "auto", "the last group takes the leftover height as one step above the footer")
})

function tokenPx(name: string): number {
  const declared = new RegExp(`${name}:\\s*(\\d+(?:\\.\\d+)?)px`).exec(styles)
  assert.ok(declared !== null, `styles.css must declare ${name}`)
  return Number(declared[1])
}

function lengthPx(value: string, where: string): number {
  if (/^(?:\d+(?:\.\d+)?px|0)$/.test(value)) return Number.parseFloat(value)
  const token = /^var\((--[a-z0-9-]+)\)$/.exec(value)
  assert.ok(token !== null, `${where} must use a --space-* token or a px length, not ${value}`)
  return tokenPx(token[1])
}

function verticals(shorthand: string | undefined, where: string): [number, number] {
  const parts = (shorthand ?? "").split(/\s+/).filter((part) => part.length > 0)
  assert.ok(parts.length > 0, `${where} declares no padding`)
  const first = lengthPx(parts[0], where)
  if (parts.length === 1) return [first, first]
  if (parts.length === 2) return [first, first]
  return [first, lengthPx(parts[2], where)]
}

function flexParts(shorthand: string | undefined, where: string): { grow: number; shrink: number } {
  const parts = (shorthand ?? "").split(/\s+/).filter((part) => part.length > 0)
  assert.ok(parts.length >= 2, `${where} declares no flex shorthand`)
  return { grow: Number.parseFloat(parts[0]), shrink: Number.parseFloat(parts[1]) }
}

const MEASURED_390x844 = { height: 844, head: 65.77, content: 380, foot: 148 }

function lastGroupAnchored(): boolean {
  const scroll = forSelector(".aside-scroll")
  const last = merged((rule) => rule.selectors.includes(".aside-scroll > .side-block:last-of-type"))
  return scroll.get("display") === "flex" && scroll.get("flex-direction") === "column" && last.get("margin-top") === "auto"
}

interface RailColumn {
  scrollBox: number
  scrollBoxBottom: number
  scrollContent: number
  lastBlockBottom: number
  footTop: number
  footBottom: number
  underFooter: number
  step: number
}

function railColumn(input: { height: number; head: number; content: number; foot: number }): RailColumn {
  const aside = forSelector(".aside")
  const scroll = forSelector(".aside-scroll")
  const foot = forSelector(".aside-foot")
  const [padTop, padBottom] = verticals(aside.get("padding"), ".aside")
  const [, scrollPadBottom] = verticals(scroll.get("padding"), ".aside-scroll")
  const gap = lengthPx(foot.get("margin-top") ?? "0", ".aside-foot")
  const scrollFlex = flexParts(scroll.get("flex"), ".aside-scroll")
  assert.equal(flexParts(foot.get("flex"), ".aside-foot").grow, 0, "the footer is never the box that grows")
  const slack = input.height - padTop - padBottom - input.head - input.content - gap - input.foot
  const grown = slack > 0 ? slack * scrollFlex.grow : 0
  const shrunk = slack < 0 ? slack * scrollFlex.shrink : 0
  const scrollBox = input.content + grown + shrunk
  assert.ok(scrollBox >= 0, `the scroll box computes to ${scrollBox}px, so min-height 0 no longer holds`)
  const scrollBoxBottom = padTop + input.head + scrollBox
  const anchored = lastGroupAnchored() && slack > 0
  const lastBlockBottom = anchored ? scrollBoxBottom - scrollPadBottom : scrollBoxBottom - scrollPadBottom - (scrollBox - input.content)
  const footTop = scrollBoxBottom + gap
  const footBottom = footTop + input.foot
  return {
    scrollBox,
    scrollBoxBottom,
    scrollContent: input.content,
    lastBlockBottom,
    footTop,
    footBottom,
    underFooter: input.height - footBottom,
    step: footTop - lastBlockBottom,
  }
}

test("the footer bottom reaches the rail's bottom pad at 390x844", () => {
  const column = railColumn(MEASURED_390x844)
  assert.ok(
    column.underFooter <= 16,
    `footer bottom → rail bottom is ${column.underFooter.toFixed(2)}px at 390x844: the leftover height pools under the footer instead of being taken by the scroll area, so the footer floats ${(column.underFooter - 16).toFixed(2)}px above the rail's bottom pad`,
  )
  assert.ok(column.underFooter >= 0, `footer bottom → rail bottom is ${column.underFooter.toFixed(2)}px, so the footer hangs past the rail`)
})

test("the memory block keeps one 32px step above the pinned footer, not a 200px hole", () => {
  const column = railColumn(MEASURED_390x844)
  assert.ok(
    column.step >= 24 && column.step <= 40,
    `memory bottom → footer top is ${column.step.toFixed(2)}px at 390x844, the rail keeps one --space-6 breath here`,
  )
  assert.equal(Math.round(column.step), 32, "the breath above the footer is the --space-6 token, not whatever height is left over")
})

test("long rail content scrolls inside the rail and the footer keeps its pad", () => {
  const column = railColumn({ ...MEASURED_390x844, content: 2863 })
  const scroll = forSelector(".aside-scroll")
  assert.equal(scroll.get("overflow-y"), "auto", "a rail whose content outgrows it scrolls inside the rail")
  assert.equal(scroll.get("min-height"), "0", "the scroll box shrinks below its content, which is what keeps the footer on its pad")
  assert.ok(
    column.scrollContent > column.scrollBox,
    `the scroll box is ${column.scrollBox.toFixed(2)}px for ${column.scrollContent}px of content, so the sections scroll inside it`,
  )
  assert.equal(column.footTop - column.scrollBoxBottom, 32, "the clipped scroll box ends one --space-6 step above the footer top")
  assert.ok(
    column.scrollBoxBottom <= column.footTop,
    `the scroll box ends at ${column.scrollBoxBottom.toFixed(2)}px and the footer starts at ${column.footTop.toFixed(2)}px, so nothing scrolls across the footer`,
  )
  assert.equal(column.underFooter, 16, "a full rail still leaves the footer on the rail's bottom pad")
})

test("the three footer rows stay whole 44px boxes and the rail's three groups still fold", () => {
  assert.equal(forSelector(".aside-foot").get("flex"), "0 0 auto", "the footer cannot be squeezed, so a long rail never pushes its rows off the bottom")
  assert.equal(Number.parseFloat(forSelector(".side-row").get("min-height") ?? "0"), TAP_FLOOR, "记忆 / 设置 / dev keep the 44px floor")
  for (const id of ["open-memory", "settings-toggle", "dev-mode-toggle"]) {
    assert.ok(html.includes(`id="${id}"`), `${id} is one of the three footer rows`)
  }
  assert.equal((html.match(/data-menu-trigger="/g) ?? []).length, 3, "worker / 变更 / memory still fold from three titles")
  assert.equal((html.match(/data-menu-panel="/g) ?? []).length, 3, "each folded title still owns its panel")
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
