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

function declarationsIn(source: string, selector: string): Array<{ property: string; value: string }> {
  const body = block(source, selector)
  return body
    .slice(body.indexOf("{") + 1)
    .split(";")
    .map((declaration) => declaration.trim())
    .filter((declaration) => declaration.length > 0)
    .map((declaration) => {
      const colon = declaration.indexOf(":")
      if (colon < 0) return { property: "", value: "" }
      return { property: declaration.slice(0, colon).trim(), value: declaration.slice(colon + 1).trim() }
    })
}

function numericValue(source: string, selector: string, property: string): number | undefined {
  const found = declarationsIn(source, selector).filter((declaration) => declaration.property === property)
  if (found.length === 0) return undefined
  const value = found[found.length - 1].value
  return /^\d+$/.test(value) ? Number(value) : undefined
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

test("the phone sheet draws one shared grip and grows through its own class", () => {
  const shape = block(sheetShape(), ".sheet")
  const grip = block(sheetShape(), ".sheet-grip")
  assert.equal(sheetShape().includes(".sheet::before"), false, "the grip is one element shared by both sheets, never a pseudo")
  assert.equal(shape.includes("height: 4px;"), false, "the shape itself draws no handle")
  assert.match(grip, /width: 36px;/, "the shared grip carries one width")
  assert.match(grip, /height: 4px;/, "and one height")
  const max = block(narrowSheet(), ".preview-panel.is-max")
  assert.match(
    max,
    /top: calc\(44px \+ env\(safe-area-inset-top, 0px\)\);/,
    "fullscreen leaves the chat's 44px top line visible below the safe area",
  )
  assert.match(max, /max-height: none;/, "and releases the clamp above it")
  assert.match(max, /border-radius: 0;/, "with square corners once it reaches the viewport's edges")
  const toggle = block(narrowSheet(), "#preview-max")
  assert.match(toggle, /display: inline-flex;/, "the toggle is on the sheet head on a phone")
  assert.equal(narrowSheet().includes("display: none"), false, "nothing in the break hides the toggle")
})

test("the phone sheet stacks over the pill and the toast and under every surface that covers it", () => {
  const css = read("src/web/public/preview.css")
  const styles = read("src/web/public/styles.css")
  const phone = mediaBlock(styles, "(max-width: 900px)")
  const preview = numericValue(narrowSheet(), ".preview-panel", "z-index")
  const dock = numericValue(styles, ".jump-dock", "z-index")
  const toast = numericValue(read("src/web/public/composer.css"), ".toast", "z-index")
  const backdrop = numericValue(phone, ".panel-backdrop", "z-index")
  const aside = numericValue(phone, ".aside", "z-index")
  const drawer = numericValue(styles, ".drawer", "z-index")

  assert.ok(preview !== undefined, "the phone .preview-panel has no z-index, so the sticky pill paints over the sheet")
  assert.ok(dock !== undefined, ".jump-dock has no z-index")
  assert.ok(toast !== undefined, ".toast has no z-index")
  assert.ok(backdrop !== undefined, "the phone .panel-backdrop has no z-index")
  assert.ok(aside !== undefined, "the phone .aside has no z-index")
  assert.ok(drawer !== undefined, ".drawer has no z-index")
  assert.ok(preview > dock, `the sheet ${preview} is under the jump pill ${dock}, so the pill covers the preview again`)
  assert.ok(preview > toast, `the sheet ${preview} is under the toast ${toast}, so a message covers the preview`)
  assert.ok(
    preview < backdrop,
    `the sheet ${preview} is over the drawer scrim ${backdrop}, so an opened drawer no longer covers the preview`,
  )
  assert.ok(
    preview < aside,
    `the sheet ${preview} is over the phone drawer ${aside}, and one form keeps one navigable surface on top`,
  )
  assert.ok(preview < drawer, `the sheet ${preview} is over a dialog ${drawer}`)
  assert.equal(numericValue(css, ".preview-panel", "z-index"), undefined, "the desktop column takes no z-index of its own")
})

test("a preview opened over the focus work sheet covers the rail sheet until it closes", () => {
  const css = read("src/web/public/sheet.css")
  const sheet = css.slice(css.indexOf("@media (max-width: 919px) {"))
  assert.match(
    sheet,
    /body\.preview-sheet-open \.aside\.sheet \{\n {4}visibility: hidden;\n {4}pointer-events: none;\n {4}transition: none;\n {2}\}/,
    "the covered rail sheet leaves on the first frame instead of waiting out its visibility transition",
  )
  assert.equal(sheet.includes("body.preview-sheet-open .panel-backdrop"), false, "the one shared scrim stays visible over the covered rail sheet")
  const source = read("src/web/public/preview.js")
  assert.match(source, /const PREVIEW_SHEET_CLASS = "preview-sheet-open"/)
  assert.match(source, /previewSheetCovered = Boolean\(/)
  const finish = between(source, "function previewFinish", "function previewRepaint")
  assert.match(finish, /doc\.body\.classList\.remove\(PREVIEW_SHEET_CLASS\)/)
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
    "\n  grid-template-columns: minmax(0, 1fr) min(var(--pane, 400px), max(360px, 100vw - var(--rail) - 560px));\n  transition: grid-template-columns var(--motion-base) var(--ease-out);\n",
    "the two-column template keeps the 560px chat floor and 400px default, and the gutter it spends comes from :root",
  )
  assert.ok(
    css.indexOf("@media (max-width: 919px) {") > at,
    "every sheet rule lives under the break, so a 920px viewport never reads one",
  )
})
