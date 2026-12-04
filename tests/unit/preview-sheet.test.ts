import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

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

function narrowSheet(): string {
  const css = read("src/web/public/preview.css")
  const from = css.indexOf("@media (max-width: 919px) {")
  assert.notEqual(from, -1, "preview.css has no 919px block")
  return css.slice(from)
}

function sheetShape(): string {
  const css = read("src/web/public/sheet.css")
  const from = css.indexOf("@media (max-width: 919px) {")
  assert.notEqual(from, -1, "sheet.css has no 919px block")
  return css.slice(from)
}

function block(source: string, selector: string): string {
  return between(source, `${selector} {`, "}")
}

test("the narrow panel is the rail's bottom sheet, not a full-screen overlay", () => {
  const sheet = narrowSheet()
  const panel = block(sheet, ".preview-panel")
  for (const declaration of [
    "position: fixed;",
    "top: auto;",
    "right: 0;",
    "bottom: 0;",
    "left: 0;",
    "width: 100%;",
  ]) {
    assert.equal(panel.includes(declaration), true, `the sheet is pinned by ${declaration}`)
  }
  assert.equal(panel.includes("top: 0;"), false, "the sheet no longer sits at the top edge")
  assert.equal(panel.includes("left: var(--rail);"), false, "and no longer starts at the rail's edge")
  assert.equal(panel.includes("calc(100vw - var(--rail))"), false, "nor spans the viewport less the rail")
  const shape = block(sheetShape(), ".sheet")
  for (const declaration of [
    "height: var(--clamp-rail-sheet);",
    "max-height: var(--clamp-rail-sheet);",
    "border-top: 1px solid var(--line-strong);",
    "border-radius: var(--radius-sheet) var(--radius-sheet) 0 0;",
    "overflow: hidden;",
    "padding-bottom: calc(var(--space-1) + env(safe-area-inset-bottom, 0px));",
    "transform: translateY(101%);",
  ]) {
    assert.equal(shape.includes(declaration), true, `the one sheet shape carries ${declaration}`)
  }
  assert.match(shape, /max-height: var\(--clamp-rail-sheet\);/, "the cap is the rail's own clamp token, not a typed height")
})

test("the sheet draws the rail's grab handle and grows through its own class", () => {
  const shape = block(sheetShape(), ".sheet")
  const handle = block(sheetShape(), ".sheet::before")
  for (const declaration of [
    'content: "";',
    "position: absolute;",
    "top: var(--space-2);",
    "left: 50%;",
    "width: 36px;",
    "height: 4px;",
    "border-radius: var(--radius-xs);",
    "background: var(--line-strong);",
    "transform: translateX(-50%);",
  ]) {
    assert.equal(handle.includes(declaration), true, `the handle carries ${declaration}`)
  }
  assert.equal(shape.includes("height: 4px;"), false, "the shape itself draws no handle")
  const max = block(narrowSheet(), ".preview-panel.is-max")
  assert.match(max, /top: 44px;/, "fullscreen leaves the chat's 44px top line visible")
  assert.match(max, /max-height: none;/, "and releases the clamp above it")
  assert.match(max, /border-radius: 0;/, "with square corners once it reaches the viewport's edges")
  const toggle = block(narrowSheet(), "#preview-max")
  assert.match(toggle, /display: inline-flex;/, "the toggle is on the sheet head on a phone")
  assert.equal(narrowSheet().includes("display: none"), false, "nothing in the break hides the toggle")
})

test("openPreview, the toggle and closePreview all keep the sheet's is-max in step", () => {
  const source = read("src/web/public/preview.js")
  const apply = between(source, "function previewMaxApply", "function previewRemeasure")
  assert.match(apply, /const panel = previewElement\(doc, PREVIEW_PANEL\)/, "the apply step looks the panel up")
  assert.match(apply, /panel\.classList\.toggle\("is-max", max\)/, "and toggles the sheet's own class with the stage's")
  const open = between(source, "export function openPreview", "export function closePreview")
  assert.match(
    open,
    /previewMaxApply\(stage, doc, previewMaxStored\(doc, path\)\)/,
    "opening applies the remembered mode to the stage and the sheet together",
  )
  const close = between(source, "export function closePreview", "export function previewClick")
  assert.match(close, /panel\.classList\.remove\("is-max"\)/, "closing drops the sheet class beside the stage class")
  const toggle = between(source, "function previewMaxToggle", "function previewListen")
  assert.match(toggle, /previewMaxApply\(stage, doc, max\)/, "the head's toggle goes through the same apply")
  assert.match(toggle, /previewRemeasureSoon\(doc\)/, "and re-measures the mounted document at the sheet's new size")
})

test("closing slides the sheet out before it is hidden", () => {
  const source = read("src/web/public/preview.js")
  const helper = between(source, "function previewHideSoon", "export function closePreview")
  assert.match(helper, /win\.setTimeout\(hide, PREVIEW_SLIDE_MS\)/, "the hide waits for the slide")
  assert.match(helper, /if \(previewSeq !== seq\) return/, "a panel reopened meanwhile is not hidden by the stale timer")
  const close = between(source, "export function closePreview", "export function previewClick")
  assert.match(close, /previewHideSoon\(doc, panel, seq\)/, "the close hands the hide to the slide")
  assert.equal(close.includes("panel.hidden = true"), false, "it does not snap the panel away under its own transition")
})

test("DESIGN §11 states the bottom sheet and drops the full-bleed overlay", () => {
  const design = read("DESIGN.md")
  const from = design.indexOf("## 11. File reference preview")
  assert.notEqual(from, -1, "DESIGN has no §11")
  const next = design.indexOf("\n## ", from + 1)
  const section = next === -1 ? design.slice(from) : design.slice(from, next)
  assert.equal(section.includes("贴底面板"), true, "§11 names the form the narrow panel takes")
  assert.equal(section.includes("全宽覆盖舞台"), false, "the full-bleed overlay sentence is gone")
  assert.equal(section.includes("切换按钮不渲染"), false, "and so is hiding the toggle there")
  assert.equal(section.includes("not rendered at all"), false, "in either language")
  assert.equal(section.includes("半开"), true, "§11 states the half-open default")
  assert.equal(section.includes("退出全屏"), true, "and the label the in-sheet toggle becomes")
  assert.equal(section.includes("不整屏覆盖、不跳转页面"), true, "§11 says the sheet neither covers nor navigates")
})

test("the desktop split is byte-identical to the baseline", () => {
  const css = read("src/web/public/preview.css")
  const at = css.indexOf(".stage.has-preview {")
  assert.notEqual(at, -1, "the desktop split rule is still there")
  const open = css.indexOf("{", at)
  const close = css.indexOf("}", open)
  assert.equal(
    css.slice(open + 1, close),
    "\n  grid-template-columns: minmax(0, 1fr) min(560px, 100vw - var(--rail) - 360px);\n  --space-gutter: max(var(--space-5), calc((100% - var(--content-max)) / 2));\n  transition: grid-template-columns var(--motion-base) var(--ease-out);\n",
    "the two-column template, its gutter and its motion are the ones the desktop passed with",
  )
  assert.ok(
    css.indexOf("@media (max-width: 919px) {") > at,
    "every sheet rule lives under the break, so a 920px viewport never reads one",
  )
})
