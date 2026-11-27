import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const styles = readFileSync(path.join(repoRoot, "src/web/public/styles.css"), "utf8")
const html = readFileSync(path.join(repoRoot, "src/web/public/index.html"), "utf8")
const icons = readFileSync(path.join(repoRoot, "src/web/public/icons.js"), "utf8")
const appJs = readFileSync(path.join(repoRoot, "src/web/public/app.js"), "utf8")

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

function paddingRight(declarations: string[]): number | undefined {
  const own = pixels(declarations, "padding-right")
  if (own !== undefined) return own
  const shorthand = valueOf(declarations, "padding")
  if (shorthand === undefined) return undefined
  const parts = shorthand.split(/\s+/).filter((part) => part !== "")
  const second = parts[1] ?? parts[0]
  return pxIn(second)
}

function fieldOfBlock(source: string, className: string): string | undefined {
  const pattern = new RegExp(`<[a-z]+[^>]*class="${className}"[\\s\\S]*?</form>`)
  return pattern.exec(source)?.[0]
}

test("the composer input fills the row and its action buttons float inside the right end", () => {
  const line = declared(".composer-line")
  assert.ok(line.length > 0, ".composer-line has no base rule")
  assert.equal(valueOf(line, "position"), "relative", `the line must anchor the floating buttons, got: ${line.join(" | ")}`)
  assert.equal(valueOf(line, "display"), "block", `the line must not put the input in a flex row beside the buttons, got: ${line.join(" | ")}`)

  const input = declared(".composer-input")
  assert.ok(input.length > 0, ".composer-input has no base rule")
  assert.equal(valueOf(input, "display"), "block", `the input is the row now, got: ${input.join(" | ")}`)
  assert.equal(valueOf(input, "width"), "100%", `the input must take the whole row, got: ${input.join(" | ")}`)

  const row = declared(".composer-row")
  assert.ok(row.length > 0, ".composer-row has no base rule")
  assert.equal(valueOf(row, "position"), "absolute", `the buttons float inside the input, got: ${row.join(" | ")}`)
  const right = pixels(row, "right")
  const bottom = pixels(row, "bottom")
  assert.ok(right !== undefined, `.composer-row must pin its right edge inside the input, got: ${row.join(" | ")}`)
  assert.ok(bottom !== undefined, `.composer-row must pin its bottom edge so growing text never drags the buttons with it, got: ${row.join(" | ")}`)

  const send = declared(".btn-send")
  const sendWidth = pixels(send, "width")
  const sendHeight = pixels(send, "height")
  const attachWidth = pixels(declared(".btn-attach"), "width") ?? pixels(declared(".icon-btn"), "width")
  const gap = pixels(row, "gap")
  assert.ok(sendWidth !== undefined && sendHeight !== undefined, `.btn-send must be a fixed icon button, got: ${send.join(" | ")}`)
  assert.ok(attachWidth !== undefined, "the image button lost its declared width")
  assert.ok(gap !== undefined, `.composer-row must declare its gap, got: ${row.join(" | ")}`)

  const reserved = right + sendWidth + gap + attachWidth + gap
  const rightPadding = paddingRight(input)
  assert.ok(rightPadding !== undefined, `.composer-input must reserve the button strip on the right, got: ${input.join(" | ")}`)
  assert.ok(
    rightPadding >= reserved,
    `the input reserves ${rightPadding}px of right padding for a ${reserved}px button strip, so text runs under the icons`,
  )

  const minHeight = pixels(input, "min-height")
  assert.ok(minHeight !== undefined, `.composer-input must declare its single line height, got: ${input.join(" | ")}`)
  assert.ok(
    minHeight >= sendHeight + bottom * 2,
    `a ${minHeight}px input cannot hold a ${sendHeight}px button with a ${bottom}px inset above and below it`,
  )
})

test("the send control is a fixed 40px icon button carrying both state marks", () => {
  const send = declared(".btn-send")
  const width = pixels(send, "width")
  const height = pixels(send, "height")
  assert.ok(width !== undefined && height !== undefined, `.btn-send has no fixed size, got: ${send.join(" | ")}`)
  assert.equal(width, 40, `the send target is ${width}px wide; the composer's controls share one 40/32px scale`)
  assert.equal(height, 40, `the send target is ${height}px tall; it is inset inside the 48px field`)
  assert.equal(valueOf(send, "padding"), "0", `an icon button carries no label padding, got: ${send.join(" | ")}`)

  assert.match(html, /id="send"[\s\S]*?class="send-mark"[\s\S]*?data-icon="arrow-up"/, "the send state needs the arrow mark")
  assert.match(html, /id="send"[\s\S]*?class="stop-mark"[\s\S]*?data-icon="stop"/, "the stop state needs the stop mark")
  assert.match(html, /id="send"[\s\S]*?id="send-label">发送</, "the label stays in the button as its accessible name")

  assert.match(icons, /^\s{2}"arrow-up":/m, "icons.js must still vendor the arrow")
  assert.match(icons, /^\s{2}"stop":/m, "icons.js must vendor the stop mark the button switches to")

  const stopMark = declared(".stop-mark")
  assert.equal(valueOf(stopMark, "display"), "none", `the stop mark waits for the stop state, got: ${stopMark.join(" | ")}`)
  const stopState = declared(".btn-send.is-stop .stop-mark")
  assert.equal(valueOf(stopState, "display"), "inline-flex", `the stop state shows the stop mark, got: ${stopState.join(" | ")}`)
  const sendState = declared(".btn-send.is-stop .send-mark")
  assert.equal(valueOf(sendState, "display"), "none", `the stop state hides the arrow, got: ${sendState.join(" | ")}`)
})

test("the send label is its own span, so repainting the state never wipes the icons", () => {
  assert.match(appJs, /sendLabel: document\.getElementById\("send-label"\)/, "app.js must resolve the label span")
  assert.match(appJs, /els\.sendLabel\.textContent = label/, "the label span carries the state text")
  assert.match(html, /id="send-label">发送</, "index.html must start the label in its send state")
})

test("the keyboard hint stays inside the composer surface", () => {
  const box = fieldOfBlock(html, "composer-box")
  assert.ok(box !== undefined, "the composer box is missing from index.html")
  assert.match(box, /id="composer-hint"/, "the hint must stay in the composer DOM")
  assert.match(box, /Shift\+Enter 发送/, "the hint must still name the send chord")

  const hint = declared(".composer-hint")
  assert.ok(hint.length > 0, ".composer-hint has no base rule")
  assert.equal(valueOf(hint, "justify-self"), "end", `the hint sits under the input, flush right, got: ${hint.join(" | ")}`)
})

test("the hint floats on the input's row instead of costing a second one", () => {
  const line = declared(".composer-line")
  const hint = declared(".composer-hint")
  assert.ok(line.length > 0, ".composer-line has no base rule")
  assert.ok(hint.length > 0, ".composer-hint has no base rule")

  const cell = valueOf(line, "grid-area")
  assert.equal(cell, "1 / 1", `the line takes the composer box's only cell, got: ${line.join(" | ")}`)
  assert.equal(
    valueOf(hint, "grid-area"),
    cell,
    `the hint must share that cell instead of opening a row of its own, got: ${hint.join(" | ")}`,
  )

  const strip = paddingRight(declared(".composer-input"))
  const offset = pixels(hint, "margin-right")
  assert.ok(strip !== undefined, "the input lost the right padding that reserves the button strip")
  assert.equal(offset, strip, `the hint ends where the input's text ends (${strip}px), so it never sits under the buttons; got ${offset}px`)

  const typed = declared(".composer-box:has(.composer-input:not(:placeholder-shown)) .composer-hint")
  assert.equal(valueOf(typed, "visibility"), "hidden", `the hint yields to text the user is typing, got: ${typed.join(" | ")}`)
})
