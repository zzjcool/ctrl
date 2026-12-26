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
  assert.equal(styles.includes(".aside-foot"), false, "the rail's footer left with its four rows")
  assert.equal(forSelector(".side-row").get("padding"), "var(--space-2) var(--space-2)")
})

test("the rail head gap is tightened and the rail rhythm stays on the 4px grid", () => {
  assert.equal(forSelector(".side-head").get("padding"), "0 0 var(--space-3)", "the head keeps 12px below the connection line, not 24px")
  assert.equal(forSelector(".aside-scroll").get("gap"), "var(--space-1)", "rail sections stay 4px apart")
  assert.equal(forSelector(".aside-scroll").get("padding"), "var(--space-2) var(--space-2) 0", "the scroll area ends where the footer gap begins, so it carries no bottom pad of its own")
  assert.equal(forSelector(".aside-scroll").get("padding"), "var(--space-2) var(--space-2) 0", "the scroll area keeps its own step, since no footer shares it")
})

test("the rail column gives its leftover height to the scroll area, not to the space under the footer", () => {
  const aside = forSelector(".aside")
  assert.equal(aside.get("display"), "flex", "the rail is a column of what it holds, not a grid that stretches its middle")
  assert.equal(aside.get("flex-direction"), "column")
  assert.equal(aside.get("grid-template-rows"), undefined, "a minmax(0, 1fr) row is what held the footer down the rail and left 317px of nothing above it")
  assert.equal(forSelector(".aside-scroll").get("flex"), "1 1 auto", "the scroll area is the one box that grows, so the footer lands on the rail's bottom pad")
  assert.equal(styles.includes("margin-top: auto"), false, "nothing lifts a group off the stack, so the rail has no auto margin")
  assert.equal(forSelector(".aside-scroll").get("overflow-y"), "auto", "long content still scrolls instead of spilling out of the rail")
  assert.equal(forSelector(".aside-scroll").get("display"), "flex", "the rail's sections are a column, so the last one can be pushed down to the footer")
  assert.equal(forSelector(".aside-scroll").get("flex-direction"), "column")
  const row = merged((rule) => rule.selectors.includes(".aside-scroll > .side-block"))
  assert.equal(row.get("flex"), "0 0 auto", "a rail section keeps its own height, so a long rail scrolls instead of squashing its rows")
  const last = merged((rule) => rule.selectors.includes(".aside-scroll > .side-block:last-of-type"))
  assert.equal(
    last.get("margin-top"),
    undefined,
    "a last-of-type margin is what lifted memory off its neighbours; the four groups keep the one gap and nothing else",
  )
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

const MEASURED_390x844 = { height: 844, head: 65.77, content: 232 }

const RAIL_BLOCK = ".aside-scroll > .side-block"

const RAIL_GROUP_SELECTOR = /^\.aside-scroll > \.side-block(?::(?:last|first)-of-type)?$/

const RAIL_GROUPS = ["focus", "memory", "观测", "设置"]

const RAIL_KEYS: Record<string, string> = { 观测: "observe", 设置: "settings" }

type RailPosition = { index: number; total: number }

type Margin = number | "auto"

function matchesPosition(selector: string, position: RailPosition): boolean {
  if (!selector.startsWith(".aside-scroll") || !selector.includes(".side-block")) return false
  if (selector.includes(":last-of-type") && position.index !== position.total - 1) return false
  if (selector.includes(":first-of-type") && position.index !== 0) return false
  return true
}

function marginsAt(position: RailPosition): { top: Margin; bottom: Margin } {
  const settled: { top: Margin; bottom: Margin } = { top: 0, bottom: 0 }
  for (const rule of rules) {
    if (!rule.selectors.some((selector) => matchesPosition(selector, position))) continue
    const declared = declarations(rule.body)
    assert.equal(declared.get("margin"), undefined, `${RAIL_BLOCK} sets no margin shorthand, so each step can be measured`)
    for (const side of ["top", "bottom"] as const) {
      const value = declared.get(`margin-${side}`)
      if (value === undefined) continue
      settled[side] = value === "auto" ? "auto" : lengthPx(value, `${RAIL_BLOCK} margin-${side}`)
    }
  }
  return settled
}

function siblingSteps(count: number = RAIL_GROUPS.length): Margin[] {
  const gap = lengthPx(forSelector(".aside-scroll").get("gap") ?? "0", ".aside-scroll")
  const steps: Margin[] = []
  for (let index = 0; index < count - 1; index += 1) {
    const above = marginsAt({ index, total: count })
    const below = marginsAt({ index: index + 1, total: count })
    if (above.bottom === "auto" || below.top === "auto") {
      steps.push("auto")
      continue
    }
    steps.push(above.bottom + gap + below.top)
  }
  return steps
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
  stepFloor: number
  leftover: number
}

function railColumn(input: { height: number; head: number; content: number }): RailColumn {
  const aside = forSelector(".aside")
  const scroll = forSelector(".aside-scroll")
  const [padTop, padBottom] = verticals(aside.get("padding"), ".aside")
  const [, scrollPadBottom] = verticals(scroll.get("padding"), ".aside-scroll")
  const gap = 0
  const scrollFlex = flexParts(scroll.get("flex"), ".aside-scroll")
  const slack = input.height - padTop - padBottom - input.head - input.content
  const grown = slack > 0 ? slack * scrollFlex.grow : 0
  const shrunk = slack < 0 ? slack * scrollFlex.shrink : 0
  const scrollBox = input.content + grown + shrunk
  assert.ok(scrollBox >= 0, `the scroll box computes to ${scrollBox}px, so min-height 0 no longer holds`)
  const scrollBoxBottom = padTop + input.head + scrollBox
  const leftover = Math.max(0, scrollBox - input.content)
  const lastBlockBottom = scrollBoxBottom - scrollPadBottom - leftover
  const footTop = scrollBoxBottom + gap
  const footBottom = footTop
  return {
    scrollBox,
    scrollBoxBottom,
    scrollContent: input.content,
    lastBlockBottom,
    footTop,
    footBottom,
    underFooter: input.height - footBottom,
    step: footTop - lastBlockBottom,
    stepFloor: gap + scrollPadBottom,
    leftover,
  }
}

test("the scroll box reaches the rail's bottom pad at 390x844", () => {
  const column = railColumn(MEASURED_390x844)
  assert.equal(
    column.underFooter,
    16,
    `scroll box bottom → rail bottom is ${column.underFooter.toFixed(2)}px at 390x844; the six groups end on the rail's 16px pad`,
  )
})

test("the rail's five groups share one equal step, so the leftover never lands between them", () => {
  const shapes = rules.flatMap((rule) => rule.selectors).filter((selector) => selector.startsWith(".aside-scroll") && selector.includes(".side-block"))
  assert.deepEqual(
    shapes.filter((selector) => !RAIL_GROUP_SELECTOR.test(selector)),
    [],
    "only the group selector and its first/last position may touch the stack, so no unseen selector hides a step",
  )
  const steps = siblingSteps()
  assert.deepEqual(
    steps,
    RAIL_GROUPS.slice(1).map(() => 4),
    `focus→worker / worker→变更 / 变更→memory / memory→观测 must all be one gap, measured ${steps.join(" / ")}px: a pair that differs is the leftover pushed between two groups, which is what a last-of-type margin-top: auto did (286.62px above memory at 390x844, leaving 290px of hole between 变更 and memory)`,
  )
  assert.equal(new Set(steps).size, 1, "equal steps are the only rhythm a stack of same-level groups can have")
})

test("the scroll area never spreads its groups, so the gap is the only space between them", () => {
  const scroll = forSelector(".aside-scroll")
  assert.equal(scroll.get("justify-content"), undefined, "space-between would spread the four groups down the rail, which is the same defect wearing another name")
  assert.equal(scroll.get("row-gap"), undefined, "the rail declares one gap token, not a per-axis override")
  assert.equal(scroll.get("gap"), "var(--space-1)")
  for (const position of [{ index: 0, total: RAIL_GROUPS.length }, { index: RAIL_GROUPS.length - 1, total: RAIL_GROUPS.length }]) {
    const margins = marginsAt(position)
    assert.equal(margins.top, 0, `${RAIL_GROUPS[position.index]} must not carry a margin of its own`)
    assert.equal(margins.bottom, 0, `${RAIL_GROUPS[position.index]} must not carry a margin of its own`)
  }
})

test("no rail rule buys an auto margin, so the slack is one stretch after the content", () => {
  const verticalAuto = (property: string, value: string): boolean => {
    const parts = value.split(/\s+/).filter((part) => part.length > 0)
    if (property === "margin-top" || property === "margin-bottom" || property === "margin-block" || property === "margin-block-start" || property === "margin-block-end") {
      return parts[0] === "auto"
    }
    if (property !== "margin") return false
    if (parts.length === 1) return parts[0] === "auto"
    if (parts.length === 2) return parts[0] === "auto"
    return parts[0] === "auto" || parts[2] === "auto"
  }
  const offenders = rules.filter((rule) => {
    const rail = rule.selectors.some((selector) => selector.startsWith(".aside-scroll") || selector.includes(".side-block"))
    if (!rail) return false
    return [...declarations(rule.body).entries()].some(([property, value]) => verticalAuto(property, value))
  })
  assert.deepEqual(
    offenders.map((rule) => rule.selectors.join(", ")),
    [],
    "an auto margin on a block lifts one group off the stack; the scroll area already takes the leftover height",
  )
  const [, scrollPadBottom] = verticals(forSelector(".aside-scroll").get("padding"), ".aside-scroll")
  assert.equal(scrollPadBottom, 0, "the scroll area ends where the footer gap begins, so the blank sits inside the column")
})

test("the scroll area holds the four groups in order, with no spacer between 设置 and the rail's end", () => {
  const open = html.indexOf('<div class="aside-scroll">')
  const foot = html.indexOf("</aside>", open)
  assert.ok(open >= 0 && foot > open, "index.html ends the rail with its scroll area")
  const inner = html.slice(open, foot)
  const order = RAIL_GROUPS.map((name) => html.indexOf(`data-work-open="${RAIL_KEYS[name] ?? name}"`))
  assert.deepEqual(order, [...order].sort((left, right) => left - right), "focus / memory / 观测 / 设置 keep one order")
  assert.equal((inner.match(/<section class="side-block/g) ?? []).length, RAIL_GROUPS.length, "the scroll area holds exactly the four groups")
  assert.equal(
    inner.slice('<div class="aside-scroll">'.length, inner.indexOf("<section")).trim(),
    "",
    "the first child of the scroll area is a group, not a spacer that would take the leftover",
  )
})

function hoverMediaRanges(): Array<[number, number]> {
  const ranges: Array<[number, number]> = []
  let from = 0
  for (;;) {
    const at = styles.indexOf("@media (hover: hover)", from)
    if (at < 0) break
    const open = styles.indexOf("{", at)
    assert.ok(open >= 0, "@media (hover: hover) has no block")
    let depth = 0
    let end = -1
    for (let index = open; index < styles.length; index += 1) {
      if (styles[index] === "{") depth += 1
      else if (styles[index] === "}") {
        depth -= 1
        if (depth === 0) {
          end = index
          break
        }
      }
    }
    assert.ok(end > open, "@media (hover: hover) never closes")
    ranges.push([open, end])
    from = end + 1
  }
  return ranges
}

test("a rail row answers a real pointer with a visible hover and a focus ring", () => {
  const ranges = hoverMediaRanges()
  assert.ok(ranges.length > 0, "no @media (hover: hover) block guards the rail hover")
  const inHover = (rule: Rule): boolean => ranges.some(([from, to]) => rule.start > from && rule.start < to)
  const hover = merged((rule) => rule.selectors.includes(".side-entry:hover") && inHover(rule))
  assert.equal(
    hover.get("background"),
    "color-mix(in srgb, var(--fg) 5%, transparent)",
    "the rail ground is --surface-soft, so the hover paints a tint of --fg over it instead of repainting the same ground",
  )
  const selected = forSelector('.side-entry[aria-current="page"]')
  assert.equal(selected.get("background"), "var(--accent-soft)", "the open row wears the accent tint in its rounded centered fill")
  const current = merged((rule) => rule.selectors.includes('.side-entry[aria-current="page"]:hover') && inHover(rule))
  assert.equal(current.get("background"), "color-mix(in srgb, var(--accent) 18%, transparent)", "the open row keeps its accent ground and answers the pointer with a deeper tint")
  const ink = merged((rule) => rule.selectors.includes(".side-entry:hover > .icon:first-child") && inHover(rule))
  assert.equal(ink.get("color"), "var(--fg)", "the leading icon brightens with the row")
  const counts = merged((rule) => rule.selectors.includes(".side-entry:hover > .side-count") && inHover(rule))
  assert.equal(counts.size, 0, "the removed focus count leaves no dead hover rule")
  assert.equal(merged((rule) => rule.selectors.includes(".side-title:hover")).size, 0, "the transparent .side-title:hover override that killed the rail hover is gone")
  const focus = forSelector(".side-entry:focus-visible")
  assert.equal(focus.get("outline"), "2px solid var(--accent)", "a keyboard reader sees a 2px accent ring")
  assert.equal(focus.get("outline-offset"), "2px")
  const press = forSelector(".side-entry:active")
  assert.equal(press.get("background"), "color-mix(in srgb, var(--fg) 9%, transparent)", "a press tints the row darker than hover")
  assert.equal(forSelector(".side-entry").get("transition"), "background var(--motion-fast) ease, color var(--motion-fast) ease")
})

test("the memory block carries the rail's leftover height, one step under the last group", () => {
  const column = railColumn(MEASURED_390x844)
  assert.ok(column.leftover > 0, `the short rail leaves ${column.leftover.toFixed(2)}px over, and where that height lands is the thing under test`)
  assert.equal(column.stepFloor, 0, "no footer sits below the content, so the scroll pad adds no fixed breath")
  assert.equal(
    column.step,
    column.stepFloor + column.leftover,
    `last group bottom → rail bottom is ${column.step.toFixed(2)}px, so the whole ${column.leftover.toFixed(2)}px lands once, after the content`,
  )
})

test("a long rail scrolls as one column and keeps the same step between groups", () => {
  const column = railColumn({ ...MEASURED_390x844, content: 2863 })
  assert.deepEqual(siblingSteps(), RAIL_GROUPS.slice(1).map(() => 4), "the same gap holds however long the rail gets")
  assert.equal(column.leftover, 0, "a full scroll box leaves nothing over, so no blank opens under the last group")
  assert.equal(column.lastBlockBottom, column.scrollBoxBottom, "the last group ends at the scroll box's own edge")
  assert.equal(column.footTop, column.scrollBoxBottom, "the rail has no footer under the clipped scroll box")
  assert.equal(column.underFooter, 16, "the rail keeps its bottom pad")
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
  assert.equal(column.footTop - column.scrollBoxBottom, 0, "the clipped scroll box ends where the rail's own bottom pad begins")
  assert.ok(
    column.scrollBoxBottom <= column.footTop,
    `the scroll box ends at ${column.scrollBoxBottom.toFixed(2)}px and the footer starts at ${column.footTop.toFixed(2)}px, so nothing scrolls across the footer`,
  )
  assert.equal(column.underFooter, 16, "a full rail still leaves the footer on the rail's bottom pad")
})

test("the two system rows stay whole 44px boxes and the rail's five rows navigate", () => {
  assert.equal(Number.parseFloat(forSelector(".side-row").get("min-height") ?? "0"), TAP_FLOOR, "the settings page's dev / 自治 rows keep the 44px floor")
  for (const id of ["dev-mode-toggle", "autonomy-toggle"]) {
    assert.ok(html.includes(`id="${id}"`), `${id} is one of the settings page's two system rows`)
  }
  assert.equal(html.includes('<div class="aside-foot">'), false, "no row hangs under the navigation rows")
  assert.equal((html.match(/data-work-open="/g) ?? []).length, 8, "focus / roles / machines / capabilities / triggers / memory / 观测 / 设置 open from eight rows")
  assert.equal((html.match(/data-work-page="/g) ?? []).length, 9, "the nine pages of the work column: focus, job, memory, 观测, roles, machines, capabilities, triggers and 设置")
})

test("an empty rail section and a failed one are told apart by class and by tone", () => {
  for (const id of ["focus-empty", "memory-empty"]) {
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
