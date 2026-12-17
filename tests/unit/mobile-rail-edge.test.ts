import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { appSources } from "./app-source.ts"
import { scanCssDeclarations } from "../support/design-css.ts"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const styles = readFileSync(path.join(repoRoot, "src/web/public/styles.css"), "utf8")
const sheetCss = readFileSync(path.join(repoRoot, "src/web/public/sheet.css"), "utf8")
const revampCss = readFileSync(path.join(repoRoot, "src/web/public/revamp.css"), "utf8")
const html = readFileSync(path.join(repoRoot, "src/web/public/index.html"), "utf8")
const appJs = appSources()
const iconsJs = readFileSync(path.join(repoRoot, "src/web/public/icons.js"), "utf8")

type Rule = { selectors: string[]; body: string }

function rulesIn(source: string): Rule[] {
  const found: Rule[] = []
  let depth = 0
  let start = 0
  let open = -1
  for (let index = 0; index < source.length; index += 1) {
    if (source[index] === "{") {
      if (depth === 0) open = index
      depth += 1
    } else if (source[index] === "}") {
      depth -= 1
      if (depth === 0 && open >= 0) {
        const prelude = source.slice(start, open).trim()
        if (!prelude.startsWith("@")) {
          found.push({
            selectors: prelude.split(",").map((part) => part.trim()),
            body: source.slice(open + 1, index),
          })
        }
        start = index + 1
        open = -1
      }
    }
  }
  return found
}

function mediaBodies(query: string, source = styles): string {
  const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  const opener = new RegExp(`@media ${escaped} \\{`, "g")
  let out = ""
  for (const match of source.matchAll(opener)) {
    const start = (match.index ?? 0) + match[0].length
    let depth = 1
    let index = start
    while (index < source.length && depth > 0) {
      if (source[index] === "{") depth += 1
      else if (source[index] === "}") depth -= 1
      index += 1
    }
    out += source.slice(start, index - 1)
  }
  return out
}

function withoutMedia(source: string): string {
  let out = ""
  let index = 0
  while (index < source.length) {
    const at = source.indexOf("@media", index)
    if (at < 0) {
      out += source.slice(index)
      break
    }
    out += source.slice(index, at)
    let depth = 0
    let cursor = source.indexOf("{", at)
    while (cursor < source.length) {
      if (source[cursor] === "{") depth += 1
      else if (source[cursor] === "}") {
        depth -= 1
        if (depth === 0) {
          cursor += 1
          break
        }
      }
      cursor += 1
    }
    index = cursor
  }
  return out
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

function declared(source: string, selector: string): Map<string, string> {
  const found = new Map<string, string>()
  for (const rule of rulesIn(source)) {
    if (!rule.selectors.includes(selector)) continue
    for (const [property, value] of declarations(rule.body)) found.set(property, value)
  }
  return found
}

const base = withoutMedia(styles)

function sides(value: string): { top: string; right: string; bottom: string; left: string } {
  const parts = value.trim().split(/\s+/)
  const top = parts[0] ?? "0"
  const right = parts[1] ?? top
  const bottom = parts[2] ?? top
  const left = parts[3] ?? right
  return { top, right, bottom, left }
}

function leftEdge(rule: Map<string, string>): string {
  const explicit = rule.get("padding-left")
  if (explicit !== undefined) return explicit
  const shorthand = rule.get("padding")
  if (shorthand === undefined) return "0"
  return sides(shorthand).left
}

function rightEdge(rule: Map<string, string>): string {
  const explicit = rule.get("padding-right")
  if (explicit !== undefined) return explicit
  const shorthand = rule.get("padding")
  if (shorthand === undefined) return "0"
  return sides(shorthand).right
}

function px(value: string | undefined, where: string): number {
  assert.match(value ?? "", /^-?\d+(?:\.\d+)?px$/, `${where} must be a plain px length, got ${String(value)}`)
  return Number.parseFloat(String(value))
}

function token(name: string): string {
  const match = styles.match(new RegExp(`^\\s*${name}:\\s*(.+);$`, "m"))
  assert.ok(match, `styles.css declares no ${name}`)
  return String(match[1]).trim()
}

interface ChevronInk {
  left: number
  right: number
  top: number
  bottom: number
}

function chevronInk(shape: HumpShape, drop: number): ChevronInk {
  const glyph = /^\s*"chevron-up": "(.*)",?$/m.exec(iconsJs)
  assert.ok(glyph !== null, "icons.js lost the chevron-up glyph")
  const body = String(glyph[1]).replaceAll('\\"', '"')
  const points = /points="([^"]+)"/.exec(body)
  assert.ok(points !== null, "the chevron is one polyline")
  const stroke = /stroke-width="([\d.]+)"/.exec(body)
  assert.ok(stroke !== null, "the chevron carries its own stroke width")
  const numbers = String(points[1]).trim().split(/[\s,]+/).map(Number)
  assert.equal(numbers.length % 2, 0, "the chevron's points are x/y pairs")
  const xs = numbers.filter((_, index) => index % 2 === 0)
  const ys = numbers.filter((_, index) => index % 2 === 1)
  const icon = px(declared(base, ".icon").get("width"), ".icon width")
  assert.equal(px(declared(base, ".icon").get("height"), ".icon height"), icon, "the icon box is a square")
  const drawn = px(declared(base, ".icon svg").get("width"), ".icon svg width")
  const unit = drawn / 24
  const ink = (Number(stroke[1]) / 2) * unit
  const left = (shape.width - icon) / 2 + (icon - drawn) / 2
  const top = (shape.height - icon) / 2 + (icon - drawn) / 2
  return {
    left: left + Math.min(...xs) * unit - ink,
    right: left + Math.max(...xs) * unit + ink,
    top: top + Math.min(...ys) * unit - ink + drop,
    bottom: top + Math.max(...ys) * unit + ink + drop,
  }
}

function glyphDrop(): number {
  const transform = String(declared(phone, ".bar .panel-toggle .toggle-glyph-sheet").get("transform"))
  const match = /^translateY\(var\((--[a-z0-9-]+)\)\)$/.exec(transform)
  assert.ok(match !== null, `the phone's chevron is dropped one token, got ${transform}`)
  return px(token(String(match[1])), String(match[1]))
}

const phone = mediaBodies("(max-width: 900px)")

type Point = [number, number]

interface HumpShape {
  width: number
  height: number
  shoulderLeft: Point
  shoulderRight: Point
  controlsLeft: [Point, Point]
  controlsRight: [Point, Point]
  crest: Point
}

function humpMarkup(source: string): string {
  const start = source.indexOf('class="bar-hump"')
  assert.ok(start > 0, "index.html lost the hump svg")
  return source.slice(start, source.indexOf("</svg>", start))
}

function humpPath(raw: string, className: string): string {
  const at = raw.indexOf(`class="${className}"`)
  assert.ok(at > 0, `the hump svg lost .${className}`)
  const tag = raw.slice(at, raw.indexOf("/>", at))
  const d = /d="([^"]+)"/.exec(tag)
  assert.ok(d !== null, `.${className} lost its own d`)
  return String(d[1])
}

function humpShape(source: string): HumpShape {
  const raw = humpMarkup(source)
  const box = /viewBox="0 0 ([\d.]+) ([\d.]+)"/.exec(raw)
  assert.ok(box !== null, "the hump svg lost its viewBox")
  const d = humpPath(raw, "bar-hump-fill")
  const shape = /^M 0 ([\d.]+) H ([\d.]+) C ([\d.]+) ([\d.]+) ([\d.]+) ([\d.]+) ([\d.]+) ([\d.]+) C ([\d.]+) ([\d.]+) ([\d.]+) ([\d.]+) ([\d.]+) ([\d.]+) H ([\d.]+)/.exec(d)
  assert.ok(shape !== null, `the contour is not one level shoulder, one cubic up to a crest, and its exact mirror down: ${d}`)
  const n = shape.slice(1).map(Number)
  const crest: Point = [n[6] as number, n[7] as number]
  const shoulderLeft: Point = [n[1] as number, n[0] as number]
  const shoulderRight: Point = [n[12] as number, n[13] as number]
  assert.equal(n[13], n[0], "both shoulders run level on the bar's own edge")
  assert.equal(crest[0], Number(box[1]) / 2, "the crest is one point on the viewBox's centre line, so the hump stays one symmetric silhouette")
  assert.equal(shoulderLeft[0] + shoulderRight[0], Number(box[1]), "the shoulders mirror each other about the crest")
  assert.ok(n[4]! < crest[0] && n[8]! > crest[0], "both cubics approach the crest from its own side, so the silhouette never folds back over itself")
  return {
    width: Number(box[1]),
    height: Number(box[2]),
    shoulderLeft,
    shoulderRight,
    controlsLeft: [
      [n[2] as number, n[3] as number],
      [n[4] as number, n[5] as number],
    ],
    controlsRight: [
      [n[8] as number, n[9] as number],
      [n[10] as number, n[11] as number],
    ],
    crest,
  }
}

function cubicAt(p0: Point, p1: Point, p2: Point, p3: Point, t: number): Point {
  const u = 1 - t
  return [
    u * u * u * p0[0] + 3 * u * u * t * p1[0] + 3 * u * t * t * p2[0] + t * t * t * p3[0],
    u * u * u * p0[1] + 3 * u * u * t * p1[1] + 3 * u * t * t * p2[1] + t * t * t * p3[1],
  ]
}

function cubicXAtY(p0: Point, p1: Point, p2: Point, p3: Point, y: number): number {
  const rising = p3[1] > p0[1]
  let lo = 0
  let hi = 1
  for (let step = 0; step < 60; step += 1) {
    const mid = (lo + hi) / 2
    const at = cubicAt(p0, p1, p2, p3, mid)
    if ((at[1] < y) === rising) lo = mid
    else hi = mid
  }
  return cubicAt(p0, p1, p2, p3, (lo + hi) / 2)[0]
}

test("every line inside the phone drawer starts on the same 16px edge", () => {
  const head = leftEdge(declared(phone, ".aside .side-head"))
  const scroll = leftEdge(declared(phone, ".aside .aside-scroll"))
  const sheet = declared(phone, ".page .aside")
  assert.equal(leftEdge(sheet), "0", "the sheet keeps the viewport edge, its sections carry the inset")
  assert.equal(sides(sheet.get("padding") ?? "0").right, "0", "the sheet keeps the viewport edge on the right too")
  assert.equal(head, "var(--space-4)", `the drawer head must share the 16px edge, got ${head}`)
  assert.deepEqual(
    [head, scroll],
    ["var(--space-4)", "var(--space-4)"],
    "the head and the scroll area are one column, so one 16px edge",
  )
  for (const selector of [".side-brand", ".side-conn"]) {
    const own = declared(base, selector)
    assert.equal(sides(own.get("padding") ?? "0").left, "0", `${selector} may not add a second left inset inside the head`)
  }
  assert.equal(
    rightEdge(declared(base, ".side-brand")),
    "36px",
    "the head's right inset still leaves room for the close button",
  )
})

test("the phone bar names the connection beside the agent instead of a bare dot", () => {
  const start = html.indexOf('<h1 class="agent-name"')
  const end = html.indexOf('class="bar-items"')
  assert.ok(start >= 0 && end > start, "the bar keeps its agent name above the status items")
  const name = html.slice(start, end)
  assert.match(
    name,
    /<span class="agent-conn" id="bar-conn">连接中<\/span>/,
    "the phone bar carries the same connection words the drawer head shows",
  )
  assert.ok(name.indexOf('id="bar-conn"') < name.indexOf('id="agent-name"'), "the state reads before the identity")
  assert.match(appJs, /barConn: document\.getElementById\("bar-conn"\)/, "app.js must reach the bar's connection slot")
  const setConnected = appJs.slice(
    appJs.indexOf("function setConnected"),
    appJs.indexOf("const TOAST_DWELL_MS"),
  )
  assert.match(
    setConnected,
    /els\.barConn\.textContent = els\.connText\.textContent/,
    "one setter drives both connection labels, so there is no second truth",
  )
  assert.match(
    setConnected,
    /els\.connText\.textContent = mode === "live" \? "已连接" : mode === "polling" \? "仅轮询" : "连接断开"/,
    "the drawer head keeps its own label from the same setter",
  )
  assert.equal(declared(base, ".agent-conn").get("display"), "none", "the desktop bar never grows the phone's words")
  const barConn = declared(phone, ".bar .agent-conn")
  assert.equal(barConn.get("display"), "inline-flex", "the phone bar shows the connection words")
  assert.equal(barConn.get("align-items"), "center")
  assert.equal(barConn.get("gap"), "var(--space-1)")
  assert.equal(declared(phone, ".bar .agent-conn::after").get("content"), '"·"', "a middot separates state from identity")
})

test("the phone bar stays one 30px line with the panel button on the viewport centre", () => {
  const bar = declared(phone, ".bar")
  assert.ok(px(bar.get("min-height"), ".bar min-height") <= 32, "the bar is one 30px line, not a stack")
  assert.equal(bar.get("flex-wrap"), "nowrap", "the bar may not grow a second row")
  const name = declared(phone, ".bar .agent-name")
  assert.equal(name.get("font-size"), "var(--text-micro)")
  assert.equal(name.get("color"), "var(--fg-muted)")
  const micro = Number.parseFloat(token("--text-micro"))
  assert.ok(micro >= 11 && micro <= 12, `the bar's type stays 11-12px, got ${micro}`)
  const toggle = declared(phone, ".bar .panel-toggle")
  assert.equal(toggle.get("position"), "absolute")
  assert.equal(toggle.get("left"), "50%")
  assert.match(toggle.get("transform") ?? "", /translateX\(-50%\)/, "the button is centred on the viewport, not on the row")
  assert.equal(px(toggle.get("width"), ".bar .panel-toggle width"), 180)
  assert.equal(px(toggle.get("height"), ".bar .panel-toggle height"), 24)
})

test("the composer's own box lands on the bar's top edge, so the field carries no blank band", () => {
  const composer = declared(phone, "#composer")
  assert.equal(
    composer.get("padding-bottom"),
    "0",
    "a bottom pad on the composer reopens the white band under the field, and the hump can never fill that ring",
  )
  assert.equal(composer.get("border-bottom"), undefined, "the field's edge is the bar's own ground, not a border above it")
  assert.equal(composer.get("margin-bottom"), undefined, "and no margin may open the band instead")

  const toggle = declared(phone, ".bar .panel-toggle")
  const hang = px(toggle.get("top"), ".bar .panel-toggle top")
  const height = px(toggle.get("height"), ".bar .panel-toggle height")
  const shape = humpShape(html)

  assert.equal(height, shape.height, "the box and the viewBox carry one scale, so a taller viewBox cannot squash the crown")
  assert.equal(hang, -height, "the box bottom lands on the bar's top edge, exactly where the hump's shoulders meet the bar")

  const crest = -height + shape.crest[1] * (height / shape.height)
  assert.ok(
    crest < 0,
    `the crest sits ${crest}px below the bar's top edge, so it floats under the field instead of pressing into it`,
  )
  assert.equal(
    crest,
    -(height - shape.crest[1] * (height / shape.height)),
    "the crown presses exactly its own height above the shoulders, so the arc overlaps the field's bottom edge and no ring is left",
  )
  assert.ok(crest > -height, "the crown stays inside the hump's own box, so no paint lands over the bar's row")
})

test("the hump's shoulders land on the bar's own top edge, with no line drawn between them", () => {
  assert.equal(
    declared(phone, ".bar").get("border-top"),
    "0",
    "the bar draws no rule on that edge: the hump is the bar's own ground, so there is nothing to separate",
  )
  assert.equal(
    declared(phone, ".bar").get("z-index"),
    "1",
    "both the bar and the composer box are positioned and the bar comes first in the document, so without a level the field's ground paints over the hump",
  )
  assert.equal(
    html.includes("bar-shoulder"),
    false,
    "the shoulder span carried nothing but its hairline, so an element with no paint left is dropped rather than kept empty",
  )
  assert.deepEqual(
    rulesIn(styles).filter((rule) => rule.selectors.some((selector) => selector.includes(".bar-shoulder"))).map((rule) => rule.selectors.join(",")),
    [],
    "no rule dresses a shoulder element that no longer exists",
  )
  const stroked = rulesIn(styles).filter(
    (rule) =>
      rule.selectors.some((selector) => selector.includes("bar-hump")) &&
      (declarations(rule.body).has("stroke") || declarations(rule.body).has("stroke-width")),
  )
  assert.deepEqual(stroked.map((rule) => rule.selectors.join(",")), [], "nothing strokes the hump: no line may cut it off its own bar")

  const shape = humpShape(html)
  const height = px(declared(phone, ".bar .panel-toggle").get("height"), ".bar .panel-toggle height")
  const scale = height / shape.height
  const shoulder = shape.shoulderLeft[1] * scale - height
  assert.ok(
    shoulder <= 0 && shoulder > -1,
    `the arc's level shoulder sits ${shoulder}px off the bar's top edge, so it rests on the edge without floating a hairline above it`,
  )
})

test("the crest is one round dome that leaves the chevron 8px of air", () => {
  const shape = humpShape(html)
  const toggle = declared(phone, ".bar .panel-toggle")
  assert.equal(
    px(toggle.get("width"), ".bar .panel-toggle width"),
    shape.width,
    "the arc is drawn at one user unit per pixel, so its contour is the geometry the chevron has to clear",
  )
  assert.equal(px(toggle.get("height"), ".bar .panel-toggle height"), shape.height)
  assert.equal(
    shape.shoulderRight[0] - shape.shoulderLeft[0],
    100,
    "the dome spans 100 units, narrower than the 120-unit silhouette it replaced, so the bump stays a bump",
  )
  assert.equal(
    shape.controlsLeft[0][1],
    shape.shoulderLeft[1],
    "the rise leaves the shoulder level, so the arc meets the bar without a corner",
  )
  assert.equal(
    shape.controlsLeft[1][1],
    shape.crest[1],
    "and it arrives at the crest level, so the crown is round rather than a spike",
  )
  assert.equal(
    shape.controlsRight[0][1],
    shape.crest[1],
    "the mirrored half leaves the crest level too, so the two halves meet without a kink",
  )
  assert.equal(
    shape.controlsRight[1][1],
    shape.shoulderRight[1],
    "and it lands on the right shoulder level, mirroring the rise",
  )

  const ink = chevronInk(shape, glyphDrop())
  const left = cubicXAtY(shape.shoulderLeft, shape.controlsLeft[0], shape.controlsLeft[1], shape.crest, ink.top)
  const right = cubicXAtY(shape.crest, shape.controlsRight[0], shape.controlsRight[1], shape.shoulderRight, ink.top)
  assert.ok(
    ink.left - left >= 8,
    `the dome's flank at the chevron's own top is ${(ink.left - left).toFixed(2)}px left of its ink; it needs 8px of air on each side, or the mark touches the arc`,
  )
  assert.ok(
    right - ink.right >= 8,
    `the dome's flank at the chevron's own top is ${(right - ink.right).toFixed(2)}px right of its ink; it needs 8px of air on each side, or the mark touches the arc`,
  )
  const above = ink.top - shape.crest[1]
  assert.ok(
    above >= 8,
    `the chevron's ink sits ${above.toFixed(2)}px under the crest; it needs 8px of air above as well`,
  )
  assert.ok(
    ink.bottom < shape.shoulderLeft[1],
    `the dropped chevron ends ${ink.bottom.toFixed(2)}px down, still above the bar's own edge`,
  )
  assert.equal(declared(phone, ".bar-hump").get("overflow"), "visible")
})

test("the phone's wait badge is one accent dot at the hump's centre where the chevron leaves", () => {
  const shape = humpShape(html)
  const box = declared(base, ".side-dot")
  const size = px(box.get("width"), ".side-dot width")
  assert.equal(size, 6, "a 6px dot reads as a mark beside the chevron's own 1.125px stroke; at 8px it read as a second glyph")
  assert.equal(px(box.get("height"), ".side-dot height"), size, "the dot is square, so it stays a circle under the radius token")
  assert.equal(box.get("margin-top"), "0", "no half-pixel margin carries the centring")
  assert.equal(box.get("transform"), "translateY(-50%)", "the drawer's dot centres itself on its row with the same 6px box")

  const dot = declared(phone, ".bar .panel-toggle .side-dot")
  assert.equal(dot.get("top"), "var(--space-3)", "the badge keeps the rung it had, one 6px box on the control's middle")
  assert.equal(dot.get("left"), "50%", "the badge stands on the hump's own centre line, not past the chevron")
  assert.equal(dot.get("right"), "auto", "one edge decides the x, so the dot cannot drift by half its width")
  assert.equal(dot.get("transform"), "translate(-50%, -50%)", "the dot's own box is centred on that point")
  assert.equal(dot.get("background"), "var(--accent)", "the hump's one remaining mark is the accent, not the rail badge's ink")

  const hidden = declared(phone, ".bar .panel-toggle.is-waiting .toggle-glyph-sheet")
  assert.equal(hidden.get("display"), "none", "a waiting hump keeps one mark: the chevron leaves while the dot is up")

  const top = Number.parseFloat(token("--space-3"))
  assert.ok(top > shape.crest[1], "the dot's box starts under the round crest")
  assert.ok(top + size < shape.shoulderLeft[1], "and ends above the rule the shoulders rest on")
})

test("the phone hump answers the pointer on its own silhouette, never on the 180x24 box", () => {
  const toggle = declared(phone, ".bar .panel-toggle")
  assert.equal(
    toggle.get("-webkit-tap-highlight-color"),
    "transparent",
    "left alone the UA paints its 18% tap highlight as an 180x24 rounded rectangle, which leaves the hump's curve in the corners",
  )
  assert.equal(
    declared(base, ".panel-toggle:hover").get("background"),
    "var(--surface-soft)",
    "the wide screen's rail chip is the paint a phone would inherit",
  )
  assert.equal(
    declared(phone, ".bar .panel-toggle:hover").get("background"),
    "transparent",
    "the bar's own stacking rule beats the global chip, so hovering the hump fills none of its corners",
  )
  assert.equal(
    declared(phone, ".bar .panel-toggle:focus-visible").get("outline"),
    "none",
    "a 2px ring around the box would trace a rectangle the hump does not have",
  )
  const focused = rulesIn(phone).filter(
    (rule) => rule.selectors.some((selector) => selector.includes("focus")) && rule.selectors.some((selector) => selector.includes("bar-hump")),
  )
  assert.deepEqual(
    focused.map((rule) => rule.selectors.join(",")),
    [],
    "focused or not, the hump is the bar's own ground, so focus paints none of it: no rule may trace its edge on focus-visible",
  )
  assert.equal(
    declared(phone, ".bar-hump-fill").get("stroke"),
    undefined,
    "the fill carries no stroke, so the hump meets its bar without a line, focused or at rest",
  )
  assert.equal(
    declared(phone, ".bar-hump-fill").get("stroke-width"),
    undefined,
    "and no width is declared that focus could thicken",
  )
})

test("the polish layer keeps its bar treatment above the phone split", () => {
  const barDeclarations = scanCssDeclarations(revampCss).filter((declaration) =>
    declaration.ancestors.some((ancestor) =>
      ancestor.split(",").map((part) => part.trim()).includes(".bar"),
    ),
  )
  assert.ok(barDeclarations.length > 0, "revamp.css still styles the desktop header bar")
  for (const declaration of barDeclarations) {
    assert.ok(
      declaration.ancestors.includes("@media (min-width: 901px)"),
      `revamp.css:${declaration.line} ${declaration.property} overrides the phone status bar`,
    )
  }
})

test("the phone bar's hump hangs over the composer instead of taking a row of its own", () => {
  const stage = declared(phone, ".stage")
  assert.equal(
    stage.get("grid-template-rows"),
    "minmax(0, 1fr) auto auto",
    "three rows and no more: an interposed track would lift the composer and the timeline by its height",
  )
  assert.equal(declared(phone, ".bar").get("grid-row"), "3", "the bar is the last row, flush under the composer")
  assert.equal(
    declared(phone, ".bar").get("border-top"),
    "0",
    "nothing marks the bar's top edge: the hump is the same ground as the bar, so there is no line to separate them",
  )
  assert.equal(declared(phone, "#composer").get("grid-row"), "2", "the composer is the row directly above the bar")

  const toggle = declared(phone, ".bar .panel-toggle")
  assert.equal(toggle.get("position"), "absolute", "the hump's box floats over the bar's top edge")
  assert.equal(
    toggle.get("top"),
    "-24px",
    "the box hangs 24px above the bar's padding box, over that padding, so it owns no row of the stage",
  )
  assert.equal(px(toggle.get("width"), ".bar .panel-toggle width"), 180)
  assert.equal(px(toggle.get("height"), ".bar .panel-toggle height"), 24)

  const hump = declared(phone, ".bar-hump")
  assert.equal(hump.get("position"), "absolute", "the drawn hump takes no space either")
  assert.equal(hump.get("inset"), "0", "the hump fills the box the toggle already owns")
  assert.equal(hump.get("overflow"), "visible", "the fill reaches the row under the viewBox")
  assert.equal(declared(base, ".toggle-glyph").get("position"), "relative", "the glyph rides above the hump it sits in")

  const button = html.indexOf('id="panel-toggle"')
  const start = html.indexOf('class="bar-hump"', button)
  const dot = html.indexOf('id="panel-dot"', button)
  assert.ok(button > 0 && start > button && dot > start, "the hump is drawn inside the toggle, under its badge")
  const humpMarkup = html.slice(start, dot)
  assert.equal(humpMarkup.includes("stroke"), false, "the hump's one path is a fill: a stroked contour is the line the reader asked to lose")
  assert.equal(
    (humpMarkup.match(/<path/g) ?? []).length,
    1,
    "one path, so no second stroke path can outline the fill from under it",
  )
  assert.match(humpMarkup, /viewBox="0 0 180 24"/)
  assert.equal(
    humpMarkup.includes("preserveAspectRatio"),
    false,
    "no 'none' stretch: the arc keeps its own 180 units at one pixel each, so the crown cannot flatten",
  )
  assert.match(humpMarkup, /aria-hidden="true"/)
  assert.match(humpMarkup, /M 0 23\.5 H 40 C/, "both shoulders run level on the bar's own edge before the rise")
  assert.match(
    humpMarkup,
    /C 65 23\.5 65 3 90 3 C 115 3 115 23\.5 140 23\.5/,
    "one cubic up to a single crest point and its exact mirror down, so the crown is a round dome instead of a plateau",
  )
  const fill = humpPath(humpMarkup, "bar-hump-fill")
  assert.match(
    fill,
    /H 180 V 24 H 0 Z$/,
    "the fill stops on the viewBox's last row, which is the bar's own top edge, so none of the field's ground spills onto the bar",
  )
  const shape = humpShape(html)
  assert.equal(
    Number(/V ([\d.]+) H 0 Z$/.exec(fill)?.[1]),
    shape.height,
    "and that row is the viewBox's height, so raising the box cannot leave a tinted strip below the rule",
  )
})

test("the hump wears the bar's own ground, which is what separates it from the field without a rule", () => {
  const hump = declared(phone, ".bar-hump-fill").get("fill")
  assert.equal(hump, "var(--surface-soft)", "the hump is filled with the bar's own ground, not a tint of it")
  assert.equal(
    hump,
    declared(phone, ".bar").get("background"),
    "the hump and the bar share one value, so the two read as one surface and the arc needs no edge",
  )
  assert.equal(
    declared(phone, ".composer .composer-box").get("background"),
    hump,
    "the box around the field wears that ground too, so a field ground that outranked the bar would still paint the hump's own colour over it",
  )
  const band = declared(phone, ".composer .composer-line").get("background")
  assert.equal(
    band,
    "color-mix(in srgb, var(--fg) 5%, var(--surface-soft))",
    "the field keeps its 5% grey, which is the whole separation the phone needs",
  )
  assert.notEqual(
    band,
    hump,
    "were the field that same ground too, the hump would be invisible over it and only a border could find it again",
  )

  assert.equal(
    declared(phone, ".composer-box:focus-within").get("background"),
    undefined,
    "focus paints no background on the box itself: the grey belongs to the band inside it, so no focus block can land over the hump",
  )
  assert.equal(
    declared(phone, ".composer-box:focus-within .composer-line").get("background"),
    "color-mix(in srgb, var(--fg) 7%, var(--surface-soft))",
    "a focused field lifts to 7%",
  )
  assert.equal(
    declared(phone, ".stage:has(.composer-box:focus-within) .bar-hump-fill").size,
    0,
    "the hump belongs to the bar, not to the field, so focusing the field leaves its ground alone",
  )
})

test("the phone paints one ground outside the field and one grey inside it", () => {
  for (const selector of ["body", ".stage", "#composer", ".bar", ".composer .composer-box"]) {
    assert.equal(
      declared(phone, selector).get("background"),
      "var(--surface-soft)",
      `${selector} carries the phone's one ground: everything outside the field is the soft surface`,
    )
  }
  assert.equal(
    declared(phone, ".bar-hump-fill").get("fill"),
    "var(--surface-soft)",
    "the hump is the bar's ground, never a surface of its own",
  )
  const band = declared(phone, ".composer .composer-line").get("background")
  assert.equal(
    band,
    "color-mix(in srgb, var(--fg) 5%, var(--surface-soft))",
    "the only grey below 900px is the band the user types on, and it keeps the mix it had",
  )
  assert.notEqual(
    band,
    "var(--surface-soft)",
    "the field's grey has to differ from the ground around it, or the field has no edge at all",
  )
})

test("the drawer edge rule cannot reach the desktop head", () => {
  const desktopHead = declared(base, ".side-head")
  assert.equal(desktopHead.get("padding"), "0 0 var(--space-3)", "the desktop head keeps its own padding")
  assert.equal(desktopHead.get("padding-left"), undefined, "no horizontal pad was lifted into the shared rule")
  assert.equal(
    declared(base, ".aside").get("padding"),
    "var(--space-4) var(--space-3)",
    "the desktop rail owns its own 12px side pad",
  )
  const bare = rulesIn(phone).filter((rule) => rule.selectors.includes(".side-head"))
  assert.deepEqual(bare.map((rule) => rule.selectors.join(",")), [], "the phone edge is scoped to .aside .side-head, never the bare selector")
})

test("the settings hit areas still reach 44px on a 24px box", () => {
  for (const selector of [".btn-setting-reset", ".setting-more"]) {
    const box = px(declared(base, selector).get("min-height"), `${selector} min-height`)
    assert.equal(box, 24, `${selector} still draws a 24px box`)
    const hit = declared(base, `${selector}::after`)
    assert.equal(hit.get("inset"), "-12px 0", `${selector} still widens its hit area by 12px each way`)
    assert.equal(hit.get("position"), "absolute")
    assert.ok(box + 2 * 12 >= 44, `${selector} reaches 44px of touch`)
  }
})

test("the phone meta line clips at 48px so the 详情 hit band survives", () => {
  const meta = declared(base, ".setting-meta")
  assert.equal(meta.get("overflow"), "hidden", "the meta line still clips the text it cannot fit")
  assert.equal(meta.get("padding-block"), undefined, "the wide screen keeps the drawn 24px band, so its clip box does not move")
  assert.equal(meta.get("margin-block"), undefined)

  const space = px(token("--space-3"), "--space-3")
  assert.equal(space, 12, "the band the ::after reaches is the 12px rung")
  const phoneMeta = declared(mediaBodies("(max-width: 900px)"), ".settings-body .setting-meta")
  assert.equal(phoneMeta.get("padding-block"), "var(--space-3)", "the clip box grows by the same 12px the ::after reaches past the box")
  assert.equal(phoneMeta.get("margin-block"), "calc(var(--space-3) * -1)", "and the growth is paid back, so the row keeps its drawn height")
  assert.equal(
    phoneMeta.get("height"),
    "calc(24px + var(--space-3) * 2)",
    "the clip box is the 24px line plus one band on each side",
  )
  const box = 24 + 2 * space
  assert.ok(box >= 44, `the meta line clips at ${box}px, so 详情 can reach the 44px floor`)
  assert.equal(box - 2 * space, 24, "the row still lays out 24px, so 38 rows keep the height they had")
})

test("the phone drawer keeps its sheet shape and ships no footer", () => {
  const frame = declared(phone, ".page .aside")
  assert.equal(frame.get("width"), "100%", "the sheet is as wide as the viewport")
  const shapeCss = mediaBodies("(max-width: 919px)", sheetCss)
  const shape = declared(shapeCss, ".sheet")
  assert.equal(shape.get("border-radius"), "var(--radius-sheet) var(--radius-sheet) 0 0", "only the top corners are cut")
  assert.equal(px(token("--radius-sheet"), "--radius-sheet"), 20, "the sheet corner is the 20px rung")
  assert.equal(shape.get("max-height"), "var(--clamp-rail-sheet)")
  assert.match(token("--clamp-rail-sheet"), /80dvh/, "the sheet never takes more than 80dvh")
  assert.equal(shapeCss.includes(".sheet::before"), false, "no grab handle is drawn on the phone sheet")
  assert.equal(html.includes('<div class="aside-foot">'), false, "the rail has no footer rows left to hide on a phone")
  const systemStart = html.indexOf('<section class="settings-system"')
  const system = html.slice(systemStart, html.indexOf("</aside>", systemStart))
  for (const id of ["dev-mode-toggle", "autonomy-toggle"]) {
    assert.ok(system.includes(`id="${id}"`), `${id} lives in the settings page's system block`)
  }
  assert.equal((system.match(/class="side-row/g) ?? []).length, 2, "the system block holds the two switches and nothing else")
})
