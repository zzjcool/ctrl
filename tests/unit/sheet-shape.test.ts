import assert from "node:assert/strict"
import { readdirSync, readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const publicDir = path.join(repoRoot, "src/web/public")

function read(file: string): string {
  return readFileSync(path.join(repoRoot, file), "utf8")
}

function between(source: string, start: string, end: string): string {
  const from = source.indexOf(start)
  assert.notEqual(from, -1, `${start} is missing`)
  const to = source.indexOf(end, from + start.length)
  assert.notEqual(to, -1, `${end} is missing after ${start}`)
  return source.slice(from, to)
}

function mediaBody(source: string, query: string): string {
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

function block(source: string, selector: string): string {
  return between(source, `${selector} {`, "}")
}

function sheets(): Map<string, string> {
  const found = new Map<string, string>()
  for (const entry of readdirSync(publicDir)) {
    if (!entry.endsWith(".css")) continue
    found.set(path.join("src/web/public", entry), readFileSync(path.join(publicDir, entry), "utf8"))
  }
  return found
}

function tally(pattern: RegExp): string[] {
  const found: string[] = []
  for (const [file, source] of sheets()) {
    for (const match of source.matchAll(pattern)) found.push(`${file}:${match[0]}`)
  }
  return found
}

const sheetCss = "src/web/public/sheet.css"

const SHAPE = [
  "height: var(--clamp-rail-sheet);",
  "max-height: var(--clamp-rail-sheet);",
  "border-top: 1px solid var(--line-strong);",
  "border-radius: var(--radius-sheet) var(--radius-sheet) 0 0;",
  "overflow: hidden;",
  "padding-bottom: calc(var(--space-1) + env(safe-area-inset-bottom, 0px));",
  "transform: translateY(101%);",
]

const HANDLE = [
  'content: "";',
  "position: absolute;",
  "top: var(--space-2);",
  "left: 50%;",
  "width: 36px;",
  "height: 4px;",
  "border-radius: var(--radius-xs);",
  "background: var(--line-strong);",
  "transform: translateX(-50%);",
]

test("the rail, the preview and the memory drawer all wear the one sheet class", () => {
  const html = read("src/web/public/index.html")
  assert.match(html, /<aside class="aside sheet" /, "the rail is a sheet")
  assert.match(html, /<div class="preview-panel sheet" /, "the preview panel is a sheet")
  assert.match(html, /<div class="drawer drawer-sheet" id="drawer"[^>]*>/, "the memory drawer hosts a sheet")
  assert.match(html, /<div class="drawer-box sheet">/, "and its box is that sheet, so all three read one class")
  assert.ok(
    html.indexOf('href="/sheet.css"') > html.indexOf('href="/styles.css"'),
    "sheet.css loads after the rules it overrides",
  )
  const shape = mediaBody(read(sheetCss), "(max-width: 919px)")
  for (const declaration of SHAPE) {
    assert.equal(block(shape, ".sheet").includes(declaration), true, `the sheet carries ${declaration}`)
  }
  for (const declaration of HANDLE) {
    assert.equal(block(shape, ".sheet::before").includes(declaration), true, `the handle carries ${declaration}`)
  }
})

test("no entry point restates the shape it shares", () => {
  const styles = read("src/web/public/styles.css")
  const preview = read("src/web/public/preview.css")
  const rail = block(mediaBody(styles, "(max-width: 900px)"), ".page .aside")
  const panel = block(mediaBody(preview, "(max-width: 919px)"), ".preview-panel")
  for (const declaration of SHAPE) {
    assert.equal(rail.includes(declaration), false, `the rail keeps no second ${declaration}`)
    assert.equal(panel.includes(declaration), false, `the panel keeps no second ${declaration}`)
  }
  assert.equal(styles.includes(".aside::before {"), false, "the rail draws no handle of its own")
  assert.equal(preview.includes(".preview-panel::before {"), false, "nor does the panel")
})

test("the height cap is declared once, in the one sheet rule", () => {
  assert.deepEqual(tally(/max-height: var\(--clamp-rail-sheet\)/g), [`${sheetCss}:max-height: var(--clamp-rail-sheet)`])
  assert.deepEqual(tally(/border-radius: var\(--radius-sheet\) var\(--radius-sheet\) 0 0;/g), [
    `${sheetCss}:border-radius: var(--radius-sheet) var(--radius-sheet) 0 0;`,
  ])
  assert.deepEqual(tally(/width: 36px;/g), [`${sheetCss}:width: 36px;`], "one grip, drawn by the shape")
  assert.deepEqual(tally(/transform: translateY\(101%\);/g), [`${sheetCss}:transform: translateY(101%);`])
})

test("the rail is the sheet's height whatever its view holds", () => {
  const rail = block(mediaBody(read("src/web/public/styles.css"), "(max-width: 900px)"), ".page .aside")
  assert.equal(rail.includes("height: auto"), false, "a content-sized rail moves the sheet's top edge on every open")
  assert.equal(/\bheight:/.test(rail), false, "the height comes from the one sheet rule, not from the rail's block")
  assert.match(
    block(mediaBody(read(sheetCss), "(max-width: 919px)"), ".sheet"),
    /height: var\(--clamp-rail-sheet\);/,
    "the shared shape pins the height, so a short focus list keeps the same top edge",
  )
})

test("DESIGN §1.6 names the class, the file and the three entry points the code has", () => {
  const design = read("DESIGN.md")
  const section = between(
    design,
    "At or below 919px the rail is no longer a left column.",
    "The same breakpoint removes the header.",
  )
  for (const name of [".sheet", "sheet.css", ".aside", ".preview-panel", ".drawer-box", "min(80dvh, 680px)"]) {
    assert.equal(section.includes(name), true, `§1.6 states ${name}`)
  }
  const files = new Set(readdirSync(publicDir))
  for (const file of section.match(/`[\w.-]+\.css`/g) ?? []) {
    const name = file.slice(1, -1)
    assert.ok(files.has(name), `§1.6 names ${name}, which is not in src/web/public`)
  }
  for (const selector of section.match(/`\.[\w-]+`/g) ?? []) {
    const name = selector.slice(1, -1)
    const declared = [...sheets().values()].some((source) => new RegExp(`${name.replace(".", "\\.")}(?=[\\s,:{])`).test(source))
    assert.ok(declared, `§1.6 names ${name}, which no src/web/public stylesheet declares`)
  }
  assert.ok(files.has("sheet.css"), "the file §1.6 names exists")
  assert.match(read(sheetCss), /\.sheet \{/, "and it declares the class §1.6 names")
})
