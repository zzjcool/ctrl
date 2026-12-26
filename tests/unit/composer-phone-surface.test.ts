import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const styles = readFileSync(path.join(repoRoot, "src/web/public/styles.css"), "utf8")
const revamp = readFileSync(path.join(repoRoot, "src/web/public/revamp.css"), "utf8")
const compact = readFileSync(path.join(repoRoot, "src/web/public/composer.css"), "utf8")
const design = readFileSync(path.join(repoRoot, "DESIGN.md"), "utf8")

type Block = { query: string; body: string }
type Rule = { selectors: string[]; declarations: string }

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "")
}

function normalize(selector: string): string {
  return selector.replace(/\s+/g, " ").trim()
}

function mediaBlocks(source: string): Block[] {
  const blocks: Block[] = []
  const opener = /@media\s*([^{]+)\{/g
  for (let match = opener.exec(source); match; match = opener.exec(source)) {
    let depth = 1
    let index = opener.lastIndex
    while (index < source.length && depth > 0) {
      if (source[index] === "{") depth += 1
      else if (source[index] === "}") depth -= 1
      index += 1
    }
    blocks.push({ query: match[1].trim(), body: source.slice(opener.lastIndex, index - 1) })
    opener.lastIndex = index
  }
  return blocks
}

function withoutMediaBlocks(source: string): string {
  let out = ""
  let cursor = 0
  const opener = /@media\s*[^{]+\{/g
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

function rules(body: string): Rule[] {
  const parsed: Rule[] = []
  const rule = /([^{}]+)\{([^{}]*)\}/g
  for (let match = rule.exec(body); match; match = rule.exec(body)) {
    const declarations = match[2]
    if (declarations === undefined) continue
    parsed.push({
      selectors: match[1].split(",").map(normalize).filter((selector) => selector.length > 0),
      declarations,
    })
  }
  return parsed
}

function mediaBlock(query: string): Block {
  const wanted = query.replace(/\s+/g, "")
  const block = mediaBlocks(stripComments(styles)).find(
    (entry) => entry.query.replace(/\s+/g, "") === wanted,
  )
  assert.ok(block !== undefined, `the @media ${query} block is missing`)
  return block
}

function declarationsFor(selector: string, body: string): string[] {
  const found: string[] = []
  for (const rule of rules(body)) {
    if (rule.selectors.includes(selector)) found.push(rule.declarations.replace(/\s+/g, " ").trim())
  }
  return found
}

function baseDeclarationsFor(selector: string): string[] {
  return declarationsFor(selector, withoutMediaBlocks(stripComments(styles)))
}

function declarationValue(declarations: string[], property: string): string | undefined {
  const pattern = new RegExp(`(?:^|;)\\s*${property}\\s*:\\s*([^;]+)`)
  for (const declaration of declarations) {
    const match = pattern.exec(declaration)
    if (match?.[1] !== undefined) return match[1].trim()
  }
  return undefined
}

const radiusTokens = (() => {
  const found = new Map<string, number>()
  for (const match of stripComments(styles).matchAll(/(--radius-[a-z0-9-]+)\s*:\s*(\d+(?:\.\d+)?)px\s*;/g)) {
    found.set(match[1], Number(match[2]))
  }
  return found
})()

const RADIUS_STEPS = [8, 12, 16, 20, 24, 40]

function resolvedRadius(declarations: string[]): number | undefined {
  const value = declarationValue(declarations, "border-radius")
  if (value === undefined) return undefined
  const token = /var\((--radius-[a-z0-9-]+)\)/.exec(value)
  if (token !== null) return radiusTokens.get(token[1])
  const px = /(\d+(?:\.\d+)?)px/.exec(value)
  return px?.[1] === undefined ? undefined : Number(px[1])
}

function composerBoxSelectorsIn(block: Block): Rule[] {
  return rules(block.body).filter((rule) =>
    rule.selectors.some((selector) => selector.includes(".composer-box")),
  )
}

const phoneBox = declarationsFor(".composer .composer-box", mediaBlock("(max-width: 900px)").body)

test("the phone composer is one flat surface, stated in one rule", () => {
  assert.equal(phoneBox.length, 1, `.composer .composer-box must be declared once inside @media (max-width: 900px), got: ${phoneBox.join(" | ")}`)

  const flat: Array<[string, string]> = [
    ["border", "0"],
    ["box-shadow", "none"],
    ["backdrop-filter", "none"],
    ["-webkit-backdrop-filter", "none"],
  ]
  for (const [property, expected] of flat) {
    const value = declarationValue(phoneBox, property)
    assert.equal(value, expected, `phone .composer-box must declare ${property}: ${expected} — a field with no elevation keeps no elevated affordance, got: ${phoneBox.join(" | ")}`)
  }
  assert.equal(
    declarationValue(phoneBox, "transition"),
    undefined,
    `a flat surface is not a still one: the phone box keeps the base transition and may not switch every transition off, got: ${phoneBox.join(" | ")}`,
  )
})

test("the phone composer's corner drops with the card instead of outliving it", () => {
  const phone = resolvedRadius(phoneBox)
  const desktop = resolvedRadius(baseDeclarationsFor(".composer-box"))

  assert.equal(desktop, 24, `the composer above 900px keeps the drawer rung, got: ${baseDeclarationsFor(".composer-box").join(" | ")}`)
  assert.ok(phone !== undefined, `phone .composer-box must state its own border-radius, got: ${phoneBox.join(" | ")}`)
  assert.ok(RADIUS_STEPS.includes(phone), `phone .composer-box radius ${phone}px must stay on the radius scale ${RADIUS_STEPS.join("/")}`)
  assert.notEqual(phone, desktop, "a box that gave up its border, shadow and blur cannot keep the drawer's corner")
  assert.ok(phone < desktop, `the phone field takes a rung below the card's ${desktop}px, got: ${phone}px`)
  assert.equal(phone, 16, `the phone field is the panel rung (--radius-md), got: ${phone}px`)
  assert.match(phoneBox.join(" "), /border-radius:\s*var\(--radius-md\)/, `the phone radius must be the token, not a literal, got: ${phoneBox.join(" | ")}`)
})

test("nothing inside the 900px block hands the composer its card back", () => {
  const block = mediaBlock("(max-width: 900px)")
  const offenders: string[] = []
  for (const rule of composerBoxSelectorsIn(block)) {
    for (const declaration of rule.declarations.split(";").map((entry) => entry.trim()).filter((entry) => entry.length > 0)) {
      const [property = "", rawValue = ""] = declaration.split(":")
      const name = property.trim()
      const value = rawValue.trim()
      const elevated = /^(?:-webkit-)?(?:box-shadow|backdrop-filter)$/.test(name)
      const drawnBorder = /^border(?:-(?:top|right|bottom|left|width|color|style))?$/.test(name)
      if (elevated && value !== "none") offenders.push(`${rule.selectors.join(", ")} { ${declaration} }`)
      if (drawnBorder && !/^0(?:px)?$/.test(value)) offenders.push(`${rule.selectors.join(", ")} { ${declaration} }`)
      if (name === "border-radius" && !/^var\(--radius-[a-z0-9-]+\)$/.test(value)) offenders.push(`${rule.selectors.join(", ")} { ${declaration} }`)
    }
  }
  assert.deepEqual(offenders, [], `the phone composer may only be flat: ${offenders.join(" | ")}`)

  const focus = declarationsFor(".composer-box:focus-within", block.body)
  assert.ok(focus.length > 0, ".composer-box:focus-within has no phone rule")
  assert.equal(declarationValue(focus, "outline"), "0", `focus on a phone marks the field with its fill, not an accent ring, got: ${focus.join(" | ")}`)
  assert.equal(
    declarationValue(focus, "background"),
    undefined,
    `the focused field may not fill its own box: a box-shaped fill is the block the bar's hump has to survive, got: ${focus.join(" | ")}`,
  )
  const band = declarationsFor(".composer-box:focus-within .composer-line", block.body)
  assert.ok(band.length > 0, "the phone field has no focus rule on the band inside its box")
  assert.match(
    band.join(" "),
    /background:\s*color-mix\(in srgb, var\(--fg\) 7%, var\(--surface-soft\)\)/,
    `focus on a phone deepens the band inside the box to 7%, got: ${band.join(" | ")}`,
  )
})

test("the phone focus ring paints above the bar so its bottom edge stays whole", () => {
  const phone = mediaBlocks(stripComments(revamp)).find((entry) => entry.query.replace(/\s+/g, "") === "(max-width:900px)")
  assert.ok(phone, "revamp.css needs a phone block for the focus ring")
  const box = rules(phone.body).find((rule) => rule.selectors.includes(".composer-box:focus-within"))
  assert.ok(box, "the phone block restates the focused composer box")
  assert.equal(declarationValue([box.declarations], "box-shadow"), "none", "the box's own shadow would paint under the bar")
  const ring = rules(phone.body).find((rule) => rule.selectors.includes(".composer-box:focus-within::after"))
  assert.ok(ring, "the phone draws the focus ring on a pseudo element")
  assert.equal(declarationValue([ring.declarations], "box-shadow"), "var(--rv-ring)")
  assert.equal(declarationValue([ring.declarations], "position"), "absolute")
  assert.equal(declarationValue([ring.declarations], "inset"), "0")
  assert.equal(declarationValue([ring.declarations], "border-radius"), "inherit")
  assert.equal(declarationValue([ring.declarations], "pointer-events"), "none")
  const z = Number(declarationValue([ring.declarations], "z-index"))
  assert.ok(z > 1, `the ring must paint above the phone bar's z-index 1, got ${String(z)}`)
})

test("the phone run panel keeps title, detail, clock and stop on one compact line from shared row tokens", () => {
  const phone = mediaBlocks(stripComments(compact)).find((entry) => entry.query.replace(/\s+/g, "") === "(max-width:620px)")
  assert.ok(phone, "composer.css needs a phone block for the run panel")
  assert.equal(rules(phone.body).some((rule) => rule.selectors.includes(".run-panel")), false, "the phone row is not restated; it consumes the shared row tokens")
  const rate = rules(phone.body).find((rule) => rule.selectors.includes(".status-rate"))
  assert.ok(rate, "the phone block still drops the inline rate")
  assert.match(rate.declarations, /display:\s*none/)
  const base = rules(withoutMediaBlocks(stripComments(styles))).find((rule) => rule.selectors.includes(".run-panel"))
  assert.ok(base, "styles.css carries the base run panel")
  assert.match(base.declarations, /flex-wrap:\s*nowrap/)
  assert.match(base.declarations, /display:\s*flex/)
  assert.match(base.declarations, /height:\s*var\(--space-run-row-height\)/)
  assert.match(stripComments(styles), /@media \(max-width:\s*620px\) \{\s*:root \{[^}]*--space-run-row-height:\s*32px;[^}]*--space-run-row-pad-x:\s*var\(--space-2\);/)
  assert.match(stripComments(styles), /@media \(max-width:\s*620px\) \{[\s\S]*?\.stop-button \{[^}]*width:\s*44px;[^}]*height:\s*44px;[^}]*min-width:\s*44px;[^}]*min-height:\s*44px;/)
  const detail = rules(withoutMediaBlocks(stripComments(compact))).find((rule) => rule.selectors.includes(".status-detail"))
  assert.ok(detail, "composer.css carries the detail rule")
  assert.match(detail.declarations, /flex:\s*0 1 auto/)
  assert.doesNotMatch(detail.declarations, /line-height/, "detail inherits the run row's line box")
  assert.match(detail.declarations, /text-overflow:\s*ellipsis/)
  const context = rules(phone.body).find((rule) => rule.selectors.includes(".status-context"))
  assert.ok(context, "the phone block clips the context cell rather than dropping its text")
  assert.match(context.declarations, /clip-path:\s*inset\(50%\)/)
  const clock = rules(withoutMediaBlocks(stripComments(styles))).find((rule) => rule.selectors.includes(".status-clock"))
  assert.ok(clock, "styles.css carries the base clock rule")
  assert.doesNotMatch(clock.declarations, /margin-left:\s*auto/, "no auto margin opens a hole before the clock")
  const stop = rules(withoutMediaBlocks(stripComments(styles))).find((rule) => rule.selectors.includes(".stop-button"))
  assert.ok(stop, "styles.css carries the base stop rule")
  assert.match(stop.declarations, /margin-left:\s*auto/)
})

test("DESIGN.md states the phone composer's corner rule this change implements", () => {
  assert.match(design, /The composer is 24 \(`--radius-lg`\) above 900px, not 40\./)
  assert.match(design, /Below 900px the composer is 16 \(`--radius-md`\) instead\./)
  assert.match(design, /On a\s+phone the field is one grey band inside a `--surface-soft` box/)
  assert.match(design, /`color-mix\(in srgb, var\(--fg\) 5%, var\(--surface-soft\)\)`\s+on the band/)
  assert.match(design, /no `box-shadow`, no `backdrop-filter`, no separate\s+`border-top`/)
  assert.match(design, /The\s+unfold is not a transition but the box's own measured flight \(§8\.5\)\./)
})
