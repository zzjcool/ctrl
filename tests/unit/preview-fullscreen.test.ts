import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

function read(file: string): string {
  return readFileSync(path.join(repoRoot, file), "utf8")
}

function rule(css: string, selector: string): string {
  const at = css.indexOf(`${selector} {`)
  assert.notEqual(at, -1, `${selector} has no rule`)
  const open = css.indexOf("{", at)
  const close = css.indexOf("}", open)
  return css.slice(open + 1, close)
}

function between(source: string, start: string, end: string): string {
  const from = source.indexOf(start)
  assert.notEqual(from, -1, `${start} is missing`)
  const to = source.indexOf(end, from + start.length)
  assert.notEqual(to, -1, `${end} is missing after ${start}`)
  return source.slice(from, to)
}

function section11(): string {
  const design = read("DESIGN.md")
  const from = design.indexOf("## 11. File reference preview")
  assert.notEqual(from, -1, "DESIGN has no §11")
  const next = design.indexOf("\n## ", from + 1)
  return next === -1 ? design.slice(from) : design.slice(from, next)
}

test("the fullscreen rule collapses the chat column in the sheet the split is written in", () => {
  const css = read("src/web/public/preview.css")
  const max = rule(css, ".stage.has-preview.has-preview-max")
  assert.match(
    max,
    /grid-template-columns: 0 minmax\(0, 1fr\);/,
    "fullscreen is a zero-width chat column and the panel in the rest, so the panel owns the stage",
  )
  assert.match(
    max,
    /transition: grid-template-columns var\(--motion-base\) var\(--ease-out\);/,
    "the collapse moves on the same transition the split uses, so the toggle does not jump",
  )
  assert.match(
    css,
    /\.stage\.has-preview\.has-preview-max > :not\(\.preview-panel\) \{\n {2}min-width: 0;\n {2}padding: 0;\n {2}overflow: hidden;\n\}/,
    "a column that shrank to nothing clips its own content instead of painting it under the panel",
  )
})

test("a viewport at or under 919px keeps the toggle, which grows the sheet instead of collapsing a column", () => {
  const css = read("src/web/public/preview.css")
  const narrow = css.slice(css.indexOf("@media (max-width: 919px) {"))
  assert.match(narrow, /#preview-max \{\n {4}display: inline-flex;\n {2}\}/, "the sheet's toggle is on the head, not hidden")
  assert.equal(narrow.includes("display: none"), false, "nothing in the sheet hides the toggle")
  assert.match(
    narrow,
    /\.stage\.has-preview\.has-preview-max \{\n {4}grid-template-columns: minmax\(0, 1fr\);\n {2}\}/,
    "the sheet is outside the grid, so the stage keeps one column even in fullscreen",
  )
  assert.match(
    narrow,
    /\.preview-panel\.is-max \{\n {4}top: calc\(44px \+ env\(safe-area-inset-top, 0px\)\);\n {4}height: auto;\n {4}max-height: none;\n {4}border-radius: 0;\n {2}\}/,
    "in fullscreen the sheet stretches from 44px under the top edge to the bottom, square-cornered",
  )
})

test("openPreview applies the remembered mode with the split, before the panel is revealed", () => {
  const source = read("src/web/public/preview.js")
  const open = between(source, "export function openPreview", "export function closePreview")
  assert.match(open, /previewMaxStored\(doc, path\)/, "the mode is read under the path being opened")
  const applied = open.indexOf("previewMaxApply(")
  const revealed = open.indexOf("panel.hidden = false")
  assert.ok(applied > 0, "opening the panel applies the mode")
  assert.ok(applied < revealed, "the mode lands with the split, so the panel never paints over the chat for a frame")
})

test("the toggle flips the class and writes the per-file key, closePreview keeps the key", () => {
  const source = read("src/web/public/preview.js")
  assert.match(source, /const PREVIEW_MAX_KEY = "preview\.fullscreen\."/, "the stored key namespace is stated once")
  assert.match(
    source,
    /function previewMaxKey\(file\) \{\n {2}return PREVIEW_MAX_KEY \+ previewName\(file\)\n\}/,
    "the key is the same basename the request asks the server for",
  )
  const toggle = between(source, "function previewMaxToggle", "function previewListen")
  assert.match(toggle, /!stage\.classList\.contains\(PREVIEW_MAX_CLASS\)/, "the click reads the mode before it flips it")
  assert.match(toggle, /previewMaxApply\(stage, doc, max\)/)
  assert.match(toggle, /previewMaxRemember\(doc, previewFile, max\)/, "the choice is stored under the open file")
  assert.match(toggle, /previewRemeasureSoon\(doc\)/, "the frame follows the new column width")
  const remember = between(source, "function previewMaxRemember", "function previewMaxPaint")
  assert.match(remember, /store\.setItem\(previewMaxKey\(file\), "1"\)/, "fullscreen stores a 1")
  assert.match(remember, /store\.removeItem\(previewMaxKey\(file\)\)/, "the split deletes the key back to the default")
  const close = between(source, "export function closePreview", "export function previewClick")
  assert.match(close, /stage\.classList\.remove\(PREVIEW_MAX_CLASS\)/, "closing the panel drops the class")
  assert.equal(close.includes("removeItem"), false, "closing the panel does not clear the remembered mode")
})

test("a toggle re-measures through the fit the panel already uses", () => {
  const source = read("src/web/public/preview.js")
  const remeasure = between(source, "function previewRemeasure(", "function previewRemeasureSoon")
  assert.match(remeasure, /querySelector\(`\.\$\{PREVIEW_DOC\}`\)/, "it finds the mounted document the way previewLoad mounts it")
  assert.match(remeasure, /return previewReflow\(host\)/, "and re-runs the same fit and reflow, not a second one")
})

test("the panel head carries the toggle and the icons it swaps between exist", async () => {
  const html = read("src/web/public/index.html")
  const url = new URL("../../src/web/public/icons.js", import.meta.url).href
  const sheet = (await import(url)) as { iconMarkup: (name: string, className?: string) => string }
  assert.match(
    html,
    /<button class="icon-btn preview-max" id="preview-max" type="button" aria-label="全屏" aria-pressed="false">/,
    "the toggle ships pressed=false and named 全屏",
  )
  const head = between(html, 'id="preview-max"', 'id="preview-reload"')
  assert.match(head, /data-icon="maximize"/, "boot paints the maximize icon into the host")
  for (const name of ["maximize", "compress"]) {
    const markup = sheet.iconMarkup(name)
    assert.notEqual(markup, "", `icons.js has no ${name} entry, so the toggle would render empty`)
    assert.match(markup, /viewBox="0 0 24 24" width="18" height="18"/, `${name} is an 18x18 body in a 24x24 frame`)
    assert.match(markup, /stroke-width="1\.5"/, `${name} keeps the sheet's stroke weight`)
    assert.match(markup, /currentColor/, `${name} paints currentColor only`)
  }
})

test("DESIGN §11 states the breakpoint the sheet queries and the fullscreen mode", () => {
  const section = section11()
  assert.equal(section.includes("视口宽度 ≤ 919px"), true, "§11 states the break as the viewport width the query asks for")
  assert.equal(section.includes("舞台宽度不足"), false, "the stage-width condition the sheet never queried is gone")
  assert.equal(section.includes("100vw - var(--rail) < 920"), false, "and so is the arithmetic that stood in for it")
  assert.equal(section.includes("620px and 920px breaks"), false, "no literal 920px break is claimed any more")
  assert.equal(section.includes("`0 minmax(0, 1fr)`"), true, "§11 states the fullscreen column template")
  assert.equal(section.includes("preview.fullscreen.<basename>"), true, "§11 states the localStorage key")
  assert.equal(section.includes("退出全屏"), true, "§11 states what the toggle becomes")
})
