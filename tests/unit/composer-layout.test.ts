import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { appSources } from "./app-source.ts"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const styles = readFileSync(path.join(repoRoot, "src/web/public/styles.css"), "utf8")
const html = readFileSync(path.join(repoRoot, "src/web/public/index.html"), "utf8")
const icons = readFileSync(path.join(repoRoot, "src/web/public/icons.js"), "utf8")
const appJs = appSources()

interface Rule {
  selectors: string[]
  declarations: string
}

function withoutMediaBlocks(source: string): string {
  let out = ""
  let cursor = 0
  const opener = /@media\s*[^{]+\{/g
  for (let match = opener.exec(source); match; match = opener.exec(source)) {
    const start = match.index
    let depth = 1
    let index = opener.lastIndex
    while (index < source.length && depth > 0) {
      if (source[index] === "{") depth += 1
      else if (source[index] === "}") depth -= 1
      index += 1
    }
    out += source.slice(cursor, start)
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
      selectors: match[1].split(",").map((selector) => selector.replace(/\s+/g, " ").trim()).filter((selector) => selector.length > 0),
      declarations,
    })
  }
  return parsed
}

function declared(selector: string): string[] {
  const body = withoutMediaBlocks(styles)
  return rules(body)
    .filter((rule) => rule.selectors.includes(selector))
    .map((rule) => rule.declarations.replace(/\s+/g, " ").trim())
}

function valueOf(declarations: string[], property: string): string | undefined {
  for (const declaration of declarations) {
    const match = new RegExp(`(?:^|;)\\s*${property}\\s*:\\s*([^;]+)`).exec(declaration)
    if (match?.[1] !== undefined) return match[1].trim()
  }
  return undefined
}

const spaceTokens = (() => {
  const found = new Map<string, number>()
  for (const match of withoutMediaBlocks(styles).matchAll(/(--space-[a-z0-9-]+)\s*:\s*(\d+(?:\.\d+)?)px\s*;/g)) {
    found.set(match[1], Number(match[2]))
  }
  return found
})()

function pxIn(value: string | undefined): number | undefined {
  if (value === undefined) return undefined
  const token = /var\((--space-[a-z0-9-]+)\)/.exec(value)
  if (token !== null) return spaceTokens.get(token[1])
  const px = /(-?\d+(?:\.\d+)?)px/.exec(value)
  return px?.[1] === undefined ? undefined : Number(px[1])
}

function pixels(declarations: string[], property: string): number | undefined {
  return pxIn(valueOf(declarations, property))
}

function boxInset(declarations: string[], kind: "padding" | "margin"): [number, number, number, number] | undefined {
  const sides = ["top", "right", "bottom", "left"].map((side) => pixels(declarations, `${kind}-${side}`))
  if (sides.every((side) => side !== undefined)) return sides as [number, number, number, number]
  const shorthand = valueOf(declarations, kind)
  if (shorthand === undefined) return undefined
  const values = shorthand.split(/\s+/).filter((part) => part !== "").map((part) => (/^[+-]?0+(?:\.0+)?$/.test(part) ? 0 : pxIn(part)))
  if (values.some((value) => value === undefined)) return undefined
  const [top, right = top, bottom = top, left = right] = values as number[]
  if (top === undefined || right === undefined || bottom === undefined || left === undefined) return undefined
  return [top, right, bottom, left]
}

function elementBody(source: string, className: string): string | undefined {
  const open = new RegExp(`<([a-z]+)[^>]*class="${className}"[^>]*>`).exec(source)
  if (open === null) return undefined
  const name = String(open[1])
  const start = open.index
  const tag = new RegExp(`<(/?)${name}\\b[^>]*>`, "g")
  tag.lastIndex = start
  let depth = 0
  for (let match = tag.exec(source); match; match = tag.exec(source)) {
    depth += match[1] === "/" ? -1 : 1
    if (depth === 0) return source.slice(start, match.index + match[0].length)
  }
  return undefined
}

test("the composer is a column: the field takes the width and the toolbar is a row under it", () => {
  const line = declared(".composer-line")
  assert.ok(line.length > 0, ".composer-line has no base rule")
  assert.equal(valueOf(line, "display"), "block", `the band stacks the field over the toolbar, got: ${line.join(" | ")}`)
  assert.equal(
    valueOf(line, "position"),
    undefined,
    `the band anchors nothing now that the toolbar sits in the flow, got: ${line.join(" | ")}`,
  )
  const band = boxInset(line, "padding")
  assert.ok(band !== undefined, `.composer-line carries the band's own inset, got: ${line.join(" | ")}`)
  assert.ok(band[0] > 0 && band[1] > 0, `the field is inset from the box's edge, got ${band.join("/")}`)

  const input = declared(".composer-input")
  assert.ok(input.length > 0, ".composer-input has no base rule")
  assert.equal(valueOf(input, "display"), "block", `the field is the whole row, got: ${input.join(" | ")}`)
  assert.equal(valueOf(input, "width"), "100%", `the field takes the whole row, got: ${input.join(" | ")}`)
  const field = boxInset(input, "padding")
  assert.ok(field !== undefined, `.composer-input declares its own inset, got: ${input.join(" | ")}`)
  assert.equal(
    field[1],
    field[3],
    `the field reserves no strip on one side: right ${field[1]}px against left ${field[3]}px`,
  )
  const minHeight = pixels(input, "min-height")
  assert.ok(minHeight !== undefined, `.composer-input declares its single line floor, got: ${input.join(" | ")}`)
  assert.equal(minHeight, 32, `an empty field is ${minHeight}px tall`)

  const row = declared(".composer-row")
  assert.ok(row.length > 0, ".composer-row has no base rule")
  assert.equal(valueOf(row, "position"), undefined, `the toolbar is in the flow, got: ${row.join(" | ")}`)
  assert.equal(valueOf(row, "right"), undefined, `nothing pins the toolbar's right edge, got: ${row.join(" | ")}`)
  assert.equal(valueOf(row, "bottom"), undefined, `nothing pins the toolbar's bottom edge, got: ${row.join(" | ")}`)
  assert.equal(valueOf(row, "display"), "flex", `the toolbar is one row of controls, got: ${row.join(" | ")}`)
  assert.equal(valueOf(row, "align-items"), "center", `the controls ride the toolbar's middle line, got: ${row.join(" | ")}`)

  const send = declared(".btn-send")
  const sendHeight = pixels(send, "height")
  const icon = declared(".icon-btn")
  const iconWidth = pixels(icon, "width")
  const iconHeight = pixels(icon, "height")
  const toolbar = pixels(row, "min-height")
  const gap = pixels(row, "gap")
  assert.ok(
    sendHeight !== undefined && toolbar !== undefined,
    `.btn-send and the toolbar declare their sizes, got: ${send.join(" | ")} | ${row.join(" | ")}`,
  )
  assert.ok(iconWidth !== undefined && iconHeight !== undefined, `the image button declares its box, got: ${icon.join(" | ")}`)
  assert.equal(valueOf(icon, "border"), "0", `the image button is a ghost at rest, got: ${icon.join(" | ")}`)
  assert.equal(iconWidth, iconHeight, `the image button is square: ${iconWidth}x${iconHeight}`)
  assert.equal(iconWidth, sendHeight, `the image button matches the send button's height: ${iconWidth} against ${sendHeight}`)
  assert.ok(gap !== undefined, `.composer-row declares its gap, got: ${row.join(" | ")}`)
  assert.ok(
    toolbar >= Math.max(sendHeight, iconHeight),
    `a ${toolbar}px band cannot hold a ${Math.max(sendHeight, iconHeight)}px control`,
  )
  assert.equal(valueOf(send, "margin-left"), "auto", `the send control closes the toolbar's right end, got: ${send.join(" | ")}`)
})

test("the send control is a labeled button floored at 76px, carrying one mark and no stop state", () => {
  const send = declared(".btn-send")
  const minWidth = pixels(send, "min-width")
  const height = pixels(send, "height")
  assert.ok(minWidth !== undefined && height !== undefined, `.btn-send has no floor size, got: ${send.join(" | ")}`)
  assert.equal(minWidth, 76, `the send target is at least ${minWidth}px wide; it is a word now, so the wider control is its floor`)
  assert.equal(valueOf(send, "width"), undefined, "a fixed width crops the word, so the button takes its content instead")
  assert.equal(height, 40, `the send target is ${height}px tall; it rides the toolbar's 42px band`)
  assert.equal(
    valueOf(send, "padding"),
    "0 var(--space-3)",
    `a labeled button keeps its inner padding, got: ${send.join(" | ")}`,
  )

  assert.match(html, /id="send"[\s\S]*?class="send-mark"[\s\S]*?data-icon="arrow-up"/, "the send state needs the arrow mark")
  assert.match(html, /id="send"[\s\S]*?id="send-label">发送</, "the label stays in the button as its accessible name")
  assert.equal(/class="stop-mark"/.test(html), false, "the stop mark left with the stop state")

  assert.match(icons, /^\s{2}"arrow-up":/m, "icons.js must still vendor the arrow")

  const label = declared(".btn-send-label")
  assert.equal(valueOf(label, "position"), "relative", `the label is read on the button, not clipped off it: ${label.join(" | ")}`)
  assert.equal(/clip-path/.test(label.join(" ")), false, "a visible label is never clipped")
  assert.match(
    valueOf(label, "min-width") ?? "",
    /^[\d.]+em$/,
    `the label reserves its width in em so it follows the type: ${label.join(" | ")}`,
  )
  assert.equal(valueOf(label, "text-align"), "center", `the reserved space is split evenly around the word: ${label.join(" | ")}`)

  const stop = declared(".stop-button")
  assert.ok(stop.length > 0, ".stop-button has no base rule")
  assert.equal(pixels(stop, "width"), 32, "the stop icon button is a 32px square on the 4px grid")
  assert.equal(pixels(stop, "height"), 32, "the stop icon button is a 32px square on the 4px grid")
  assert.equal(valueOf(stop, "margin-left"), "auto", "it is pinned to the row's right end")
  const clock = declared(".status-clock")
  assert.equal(valueOf(clock, "margin-left"), undefined, "the status cells keep their compact left flow")
  assert.match(html, /id="stop-button"[^>]*aria-label="停止"[^>]*title="停止"[^>]*><span class="icon" data-icon="stop"/, "the stop control is an icon button with an accessible name and no visible word")
  assert.equal(/>停止</.test(html.slice(html.indexOf('id="stop-button"'), html.indexOf('id="stop-button"') + 180)), false, "the icon button carries no visible 停止 text")
  assert.equal(/is-stop/.test(styles), false, "nothing switches the send button into a stop any more")
})

test("the send label never changes, because a send never waits for the turn", () => {
  assert.doesNotMatch(appJs, /sendLabel/, "no script repaints the label")
  assert.match(html, /id="send-label">发送</, "index.html carries the label as its one word")
})

test("the keyboard hint is a footnote under the box, not a line inside the surface it describes", () => {
  const box = elementBody(html, "composer-box")
  assert.ok(box !== undefined, "the composer box is missing from index.html")
  assert.doesNotMatch(
    box,
    /id="composer-hint"/,
    "the hint sits under the box; inside, it would ride the field it describes and cost the field its width",
  )

  const form = elementBody(html, "composer")
  assert.ok(form !== undefined, "the composer form is missing from index.html")
  assert.match(form, /id="composer-hint">Enter 发送/, "the hint stays in the composer's DOM, still naming the chord")

  const hint = declared(".composer-hint")
  assert.ok(hint.length > 0, ".composer-hint has no base rule")
  assert.equal(valueOf(hint, "text-align"), "center", `the footnote is centred under the box, got: ${hint.join(" | ")}`)
  assert.equal(valueOf(hint, "position"), undefined, `the footnote is in the flow, got: ${hint.join(" | ")}`)
  assert.equal(valueOf(hint, "justify-self"), undefined, `the footnote is not a grid item of the box, got: ${hint.join(" | ")}`)
})

test("the box packs its three bands against the bottom edge it grows from", () => {
  const box = declared(".composer-box")
  assert.ok(box.length > 0, ".composer-box has no base rule")
  assert.equal(valueOf(box, "display"), "grid", `the property below only means anything on a grid box, got: ${box.join(" | ")}`)
  assert.equal(
    valueOf(box, "align-content"),
    "end",
    `the box grows upward from its bottom edge, so a height mid-flight must pack the bands against that edge rather than the top, or the toolbar hangs under the border, got: ${box.join(" | ")}`,
  )
})

test("the footnote costs a row under the box and reserves no strip for a control", () => {
  const hint = declared(".composer-hint")
  assert.ok(hint.length > 0, ".composer-hint has no base rule")
  const margin = boxInset(hint, "margin")
  assert.ok(margin !== undefined, `.composer-hint declares its distance from the box, got: ${hint.join(" | ")}`)
  assert.ok(margin[0] > 0, `the footnote is clear of the box's edge, got ${margin[0]}px`)
  assert.equal(margin[1], margin[3], `the footnote is centred: right ${margin[1]}px against left ${margin[3]}px`)

  const box = declared(".composer-box")
  assert.ok(box.length > 0, ".composer-box has no base rule")
  assert.equal(valueOf(box, "padding"), "0", `each band carries its own inset, so the box writes none, got: ${box.join(" | ")}`)
  assert.equal(
    valueOf(box, "grid-template-rows"),
    "auto auto auto",
    `the panel, the field band and the queue stack in that order, got: ${box.join(" | ")}`,
  )
  assert.equal(valueOf(declared(".composer-line"), "grid-row"), "2", "the field band is the box's second row, under the run panel")
  assert.equal(valueOf(declared(".queue-bar"), "grid-row"), "3", "the queue sits under the field band")
})
