import assert from "node:assert/strict"
import { readdirSync, readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const publicDir = path.join(repoRoot, "src/web/public")
const styles = readFileSync(path.join(publicDir, "styles.css"), "utf8")
const html = readFileSync(path.join(publicDir, "index.html"), "utf8")

const sheets = readdirSync(publicDir)
  .filter((name) => name.endsWith(".css"))
  .sort()
  .map((name) => ({ file: name, source: readFileSync(path.join(publicDir, name), "utf8") }))

interface Rule {
  selectors: string[]
  declarations: string
}

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "")
}

function rules(source: string): Rule[] {
  const parsed: Rule[] = []
  const rule = /([^{}]+)\{([^{}]*)\}/g
  for (let match = rule.exec(stripComments(source)); match; match = rule.exec(stripComments(source))) {
    const declarations = match[2]
    if (declarations === undefined) continue
    const selectors = match[1]
      .split(",")
      .map((selector) => selector.replace(/\s+/g, " ").trim())
      .filter((selector) => selector.length > 0)
    parsed.push({ selectors, declarations })
  }
  return parsed
}

function declarationsFor(source: string, selector: string): string[] {
  return rules(source)
    .filter((rule) => rule.selectors.includes(selector))
    .flatMap((rule) => rule.declarations.split(";").map((declaration) => declaration.trim()).filter((declaration) => declaration.length > 0))
}

function valueOf(source: string, selector: string, property: string): string | undefined {
  const found = declarationsFor(source, selector)
    .map((declaration) => {
      const colon = declaration.indexOf(":")
      if (colon < 0) return { property: "", value: "" }
      return { property: declaration.slice(0, colon).trim(), value: declaration.slice(colon + 1).trim() }
    })
    .filter((declaration) => declaration.property === property)
  return found.length === 0 ? undefined : found[found.length - 1].value
}

function numericValue(source: string, selector: string, property: string): number | undefined {
  const value = valueOf(source, selector, property)
  if (value === undefined) return undefined
  const found = /^(\d+)$/.exec(value)
  return found === null ? undefined : Number(found[1])
}

function sheetFor(selector: string): string {
  const found = sheets.find((sheet) => declarationsFor(sheet.source, selector).length > 0)
  assert.ok(found, `some sheet styles ${selector}`)
  return found.source
}

function mediaBlock(source: string, query: string): string {
  const opener = new RegExp(`@media\\s*${query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*\\{`)
  const match = opener.exec(source)
  assert.ok(match, `styles.css carries a ${query} block`)
  let depth = 1
  let index = match.index + match[0].length
  while (index < source.length && depth > 0) {
    if (source[index] === "{") depth += 1
    else if (source[index] === "}") depth -= 1
    index += 1
  }
  return source.slice(match.index + match[0].length, index - 1)
}

test("the toast host is a floating layer, not a row the composer pushes open", () => {
  const position = valueOf(sheetFor(".toast"), ".toast", "position")
  assert.ok(position !== undefined, "styles.css gives .toast a position: an unpositioned host is back in the form's flow")
  assert.ok(
    position === "absolute" || position === "fixed",
    `.toast is position: ${position}; an in-flow toast changes the timeline's height every time it appears`,
  )
})

test("every later rule that touches the host's position keeps it out of flow", () => {
  for (const sheet of sheets) {
    for (const declaration of declarationsFor(sheet.source, ".toast")) {
      if (!/^position\s*:/.test(declaration)) continue
      const value = declaration.slice(declaration.indexOf(":") + 1).trim()
      assert.ok(
        value === "absolute" || value === "fixed",
        `${sheet.file} sets .toast ${declaration}; a static or relative host re-enters the flow`,
      )
    }
  }
})

test("the composer box is the floating layer's containing block and the layer hangs off its top edge", () => {
  assert.equal(
    valueOf(styles, ".composer-box", "position"),
    "relative",
    "an absolute toast needs a positioned ancestor, or it resolves against the page instead of the composer",
  )
  assert.equal(valueOf(sheetFor(".toast"), ".toast", "bottom"), "100%", "bottom: 100% puts the layer's bottom edge on the composer box's top edge")
  assert.equal(valueOf(sheetFor(".toast"), ".toast", "top"), undefined, "a toast anchored by top would grow downward into the composer")
  assert.equal(valueOf(sheetFor(".toast"), ".toast", "inset"), undefined, "an inset toast spans the page instead of the composer's column")
})

test("the layer spans the composer box and spends no gutter of its own", () => {
  assert.equal(valueOf(sheetFor(".toast"), ".toast", "left"), "0", "the box's padding box is already the column, so the layer inherits its width")
  assert.equal(valueOf(sheetFor(".toast"), ".toast", "right"), "0")
  assert.equal(valueOf(sheetFor(".toast"), ".toast", "max-width"), undefined, "a max-width lets the layer drift off the composer's edges")
})

test("the layer does not bill the timeline for its own height", () => {
  const margin = valueOf(sheetFor(".toast"), ".toast", "margin")
  assert.ok(margin !== undefined, ".toast names its margin so the gap is not an implicit flow offset")
  const parts = margin.split(/\s+/)
  assert.equal(parts[0], "0", `the floating host keeps a zero top margin; ${margin} is the flow margin that used to push the timeline`)
})

test("the layer's z-index sits over the jump pill and under every drawer", () => {
  const toast = numericValue(sheetFor(".toast"), ".toast", "z-index")
  const dock = numericValue(styles, ".jump-dock", "z-index")
  const drawer = numericValue(styles, ".drawer", "z-index")
  assert.ok(toast !== undefined, ".toast has no z-index, so a drawer's scrim can bury a message")
  assert.ok(dock !== undefined, ".jump-dock has no z-index")
  assert.ok(drawer !== undefined, ".drawer has no z-index")
  assert.ok(toast > dock, `the toast ${toast} is under the jump pill ${dock}: a message must not hide behind a control`)
  assert.ok(toast < drawer, `the toast ${toast} is over the drawer ${drawer}: a message must never cover a dialog`)
})

test("the floating host still honours its hidden attribute", () => {
  assert.equal(
    valueOf(sheetFor(".toast[hidden]"), ".toast[hidden]", "display"),
    "none",
    "a display on .toast outranks the hidden attribute's UA rule, so the host needs its own hidden rule",
  )
})

test("the layer never becomes a click shield over the timeline", () => {
  assert.equal(valueOf(sheetFor(".toast"), ".toast", "pointer-events"), "none", "the empty width around an entry passes clicks through")
  const entry = sheetFor(".toast-entry")
  assert.equal(valueOf(entry, ".toast-entry", "pointer-events"), "auto", "the entry itself is the only thing that takes a click")
})

test("an entry is one row, so three entries are three rows and never more", () => {
  const entry = sheetFor(".toast-entry")
  assert.equal(
    valueOf(entry, ".toast-entry", "white-space"),
    "nowrap",
    "a wrapping entry makes the layer taller than the three rows DESIGN.md §8.10 budgets",
  )
  assert.equal(valueOf(entry, ".toast-entry", "text-overflow"), "ellipsis", "a clipped entry says so instead of ending mid-glyph")
  assert.equal(valueOf(entry, ".toast-entry", "overflow"), "hidden", "ellipsis needs overflow: hidden to clip")
})

test("no breakpoint re-anchors the layer: it rides the box at every width", () => {
  const found = sheetFor(".toast")
  const blocks = [...stripComments(found).matchAll(/@media\s*([^{]+)\{/g)].map((match) => match[1].trim())
  for (const query of blocks) {
    const block = mediaBlock(found, query)
    for (const declaration of declarationsFor(block, ".toast")) {
      assert.fail(`@media ${query} sets .toast ${declaration}; the layer is anchored by the box, not by a width`)
    }
  }
})

test("the host is the composer box's last child, so bottom: 100% measures that box", () => {
  const form = html.indexOf('id="composer"')
  const box = html.indexOf('id="composer-box"')
  const queue = html.indexOf('id="queue-bar"')
  const host = html.indexOf('id="toast"')
  const hint = html.indexOf('id="composer-hint"')
  const close = html.indexOf("</form>", host)
  assert.ok(form >= 0 && box > form, "the composer form declares its box")
  assert.ok(queue > box && host > queue, "the host follows the box's last row, so it is a child of .composer-box")
  assert.ok(hint > host, "the host sits before the hint, which is the form's own row below the box")
  assert.ok(close > host, "the host stays inside the composer that anchors it")
})
