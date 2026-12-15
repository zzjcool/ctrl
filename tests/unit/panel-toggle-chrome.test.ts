import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const rawStyles = readFileSync(path.join(repoRoot, "src/web/public/styles.css"), "utf8")
const styles = rawStyles.replace(/\/\*[\s\S]*?\*\//g, "")

interface ParsedRule {
  selectors: string[]
  body: string
  media: string | null
}

function closingBrace(source: string, open: number): number {
  let depth = 0
  for (let index = open; index < source.length; index += 1) {
    if (source[index] === "{") depth += 1
    else if (source[index] === "}") {
      depth -= 1
      if (depth === 0) return index
    }
  }
  assert.fail("a block never closes")
}

function parseBlock(source: string, media: string | null, out: ParsedRule[]): void {
  let prelude = ""
  let index = 0
  while (index < source.length) {
    const char = source[index]
    if (char === "{") {
      const end = closingBrace(source, index)
      const head = prelude.trim().replace(/\s+/g, " ")
      const inner = source.slice(index + 1, end)
      if (head.startsWith("@media")) {
        parseBlock(inner, head, out)
      } else if (head.startsWith("@") || head.length === 0) {
        out.push({ selectors: [], body: "", media })
      } else {
        out.push({
          selectors: head
            .split(",")
            .map((part) => part.trim())
            .filter((part) => part.length > 0),
          body: inner,
          media,
        })
      }
      prelude = ""
      index = end + 1
      continue
    }
    if (char === ";") {
      prelude = ""
      index += 1
      continue
    }
    prelude += char
    index += 1
  }
}

function parseRules(source: string): ParsedRule[] {
  const rules: ParsedRule[] = []
  parseBlock(source, null, rules)
  return rules.filter((rule) => rule.selectors.length > 0)
}

function declarations(body: string): Map<string, string> {
  const found = new Map<string, string>()
  for (const part of body.split(";")) {
    const colon = part.indexOf(":")
    if (colon < 0) continue
    const name = part.slice(0, colon).trim()
    const value = part.slice(colon + 1).replace(/\s+/g, " ").trim()
    if (name.length === 0) continue
    found.set(name, value)
  }
  return found
}

function px(value: string | undefined, label: string): number {
  assert.ok(value !== undefined, `${label} is missing`)
  const match = /^(-?\d+(?:\.\d+)?)px$/.exec(value)
  assert.ok(match !== null, `${label} is not a pixel length, got: ${value}`)
  return Number.parseFloat(match[1] as string)
}

const rules = parseRules(styles)

const isToggleSelector = (selector: string): boolean =>
  selector === ".panel-toggle" || selector.startsWith(".panel-toggle") || selector.endsWith(" .panel-toggle")

const toggleRules = rules.filter((rule) => rule.selectors.some(isToggleSelector))

function mergedToggleDeclarations(media: string | null): Map<string, string> {
  const merged = new Map<string, string>()
  for (const rule of toggleRules) {
    if (rule.media !== null && rule.media !== media) continue
    if (!rule.selectors.some((selector) => selector === ".panel-toggle")) continue
    for (const [name, value] of declarations(rule.body)) merged.set(name, value)
  }
  return merged
}

test("the rail toggle wears the soft surface only under the pointer", () => {
  const painted = toggleRules.filter(
    (rule) => declarations(rule.body).get("background") === "var(--surface-soft)",
  )

  assert.ok(painted.length > 0, "the toggle lost its hover feedback")

  for (const rule of painted) {
    for (const selector of rule.selectors) {
      assert.match(
        selector,
        /:hover$/,
        `${selector} paints the soft chip while resting; the desktop rail is expanded by default, so aria-expanded="true" is its resting state and cannot own a surface`,
      )
    }
  }
})

test("no state of the toggle paints a background of its own", () => {
  const stateful = toggleRules.filter((rule) =>
    rule.selectors.some((selector) => selector.includes('aria-expanded="true"') || selector.includes("body.panel-open")),
  )

  for (const rule of stateful) {
    const declared = declarations(rule.body)
    assert.equal(
      declared.get("background"),
      undefined,
      `${rule.selectors.join(", ")} gives the toggle a state surface; hover is the only paint the box may take`,
    )
    assert.equal(
      declared.get("background-color"),
      undefined,
      `${rule.selectors.join(", ")} gives the toggle a state surface; hover is the only paint the box may take`,
    )
  }
})

test("the resting toggle is transparent and takes the muted ink", () => {
  const rest = mergedToggleDeclarations(null)
  assert.equal(rest.get("background"), "transparent", "the resting toggle must not carry a fill")
  assert.equal(rest.get("color"), "var(--fg-muted)", "the resting glyph is muted, not accent")
})

test("the desktop toggle centres its glyph in its own box", () => {
  const desktop = mergedToggleDeclarations("@media (min-width: 901px)")

  assert.equal(desktop.get("display"), "inline-flex", "the desktop toggle must be shown")
  assert.equal(desktop.get("align-items"), "center", "the glyph has to sit on the box's vertical centre")
  assert.equal(desktop.get("justify-content"), "center", "the glyph has to sit on the box's horizontal centre")
})

test("the 32px toggle still offers a 44px press target", () => {
  const desktop = mergedToggleDeclarations("@media (min-width: 901px)")
  const width = px(desktop.get("width"), "the toggle's width")
  const height = px(desktop.get("height"), "the toggle's height")

  assert.equal(width, 32, "the drawn box stays 32px so it does not read as a second control band")
  assert.equal(height, 32, "the drawn box stays 32px so it does not read as a second control band")

  const reach = rules.filter(
    (rule) => rule.media === "@media (min-width: 901px)" && rule.selectors.includes(".panel-toggle::after"),
  )
  assert.equal(reach.length, 1, "the desktop toggle needs exactly one press pad")

  const pad = declarations((reach[0] as ParsedRule).body)
  assert.equal(pad.get("content"), '""', "a press pad without content never draws")
  assert.equal(pad.get("position"), "absolute", "the press pad must leave the flow")
  assert.equal(desktop.get("position"), "relative", "the press pad is anchored to the toggle itself")

  const inset = pad.get("inset")
  assert.ok(inset !== undefined, "the press pad is missing its inset")
  const parts = inset.split(" ").map((part) => px(part, `the press pad's inset step ${part}`))
  const steps = parts.length === 1 ? [parts[0], parts[0], parts[0], parts[0]] : parts
  assert.equal(steps.length, 4, `the press pad's inset is not a box, got: ${inset}`)

  const grownWidth = width - (steps[1] as number) - (steps[3] as number)
  const grownHeight = height - (steps[0] as number) - (steps[2] as number)
  assert.ok(grownWidth >= 44, `the press target is ${grownWidth}px wide, a thumb needs 44`)
  assert.ok(grownHeight >= 44, `the press target is ${grownHeight}px tall, a thumb needs 44`)
})

test("the phone hump stays off the desktop toggle", () => {
  const base = rules.filter((rule) => rule.media === null && rule.selectors.includes(".bar-hump"))
  assert.equal(base.length, 1, "styles.css must give the bar hump one resting rule")
  assert.equal(
    declarations((base[0] as ParsedRule).body).get("display"),
    "none",
    "an unpositioned hump svg falls into the flex row at its intrinsic size and paints black over the bar",
  )

  const phone = rules.filter(
    (rule) => rule.media === "@media (max-width: 900px)" && rule.selectors.includes(".bar-hump"),
  )
  assert.equal(phone.length, 1, "the phone toggle keeps its hump")
  assert.equal(declarations((phone[0] as ParsedRule).body).get("display"), "block", "the phone turns the hump back on")
})

test("the glyph frame keeps the 18-in-24 icon centred", () => {
  const glyph = rules.filter((rule) => rule.media === null && rule.selectors.includes(".toggle-glyph"))
  assert.equal(glyph.length, 1, "styles.css must keep exactly one .toggle-glyph rule")

  const declared = declarations((glyph[0] as ParsedRule).body)
  assert.equal(declared.get("display"), "inline-flex")
  assert.equal(declared.get("align-items"), "center")
  assert.equal(declared.get("justify-content"), "center")
})
