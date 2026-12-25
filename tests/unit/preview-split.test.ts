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

test("the open stage is two columns and the chat column keeps its 560px floor", () => {
  const css = read("src/web/public/preview.css")
  const split = rule(css, ".stage.has-preview")
  assert.match(
    split,
    /grid-template-columns: minmax\(0, 1fr\) min\(var\(--pane, 400px\), max\(360px, 100vw - var\(--rail\) - 560px\)\);/,
    "the stage opens into the chat column and the panel column, and the panel never eats the chat's 560px",
  )
  assert.equal(split.includes("transition:"), false, "the open stage snaps its column track while the panel slides")
  assert.equal(/transition:[^;]*grid-template-columns/.test(css), false, "preview never animates a layout grid track")
  assert.equal(
    split.includes("--space-gutter"),
    false,
    "the gutter is spent against the chat column, not the viewport, and it is declared once on :root instead of restated here",
  )
  const styles = read("src/web/public/styles.css")
  assert.match(
    styles,
    /\.composer \{\n {2}padding: var\(--space-3\) var\(--space-gutter\) var\(--space-5\);/,
    "the composer is where the gutter is spent, and it is a child of the stage",
  )
  assert.equal(
    (styles.match(/var\(--space-gutter\)/g) ?? []).length,
    1,
    "one spending site, so a percentage gutter resolves against the chat column alone",
  )
})

test("the panel is a grid item in the second column, not a fixed overlay", () => {
  const css = read("src/web/public/preview.css")
  const panel = rule(css, ".preview-panel")
  assert.match(panel, /grid-column: 2;/, "the panel takes the stage's second column")
  assert.match(panel, /contain: layout paint;/, "the panel isolates its paint and layout from the chat column")
  assert.match(panel, /grid-row: 1 \/ -1;/, "and every row of it, so it is as tall as the chat column")
  for (const gone of ["position:", "\n  top: ", "\n  right: ", "\n  bottom: ", "\n  width: "]) {
    assert.equal(panel.includes(gone), false, `the panel keeps no ${gone.trim()} while it owns a column`)
  }
  assert.match(panel, /transform: translateX\(100%\);/, "it still arrives on transform")
  assert.match(
    css,
    /\.preview-panel\.is-open \{\n {2}transform: none;\n\}/,
    "and rests at its own place in the column when open",
  )
  assert.match(css, /\.preview-panel\[hidden\] \{\n {2}display: none;\n\}/, "a closed panel is not a grid item at all")
})

test("a viewport at or under 919px turns the panel into the rail's bottom sheet", () => {
  const css = read("src/web/public/preview.css")
  assert.match(
    css,
    /@media \(max-width: 919px\) \{\n {2}\.stage\.has-preview \{\n {4}grid-template-columns: minmax\(0, 1fr\);\n {2}\}/,
    "at the 919px break the viewport cannot hold both columns, so the stage is one column",
  )
  const narrow = css.slice(css.indexOf("@media (max-width: 919px) {"))
  assert.match(
    narrow,
    /\.preview-panel \{\n {4}position: fixed;\n {4}top: auto;\n {4}right: 0;\n {4}bottom: 0;\n {4}left: 0;\n {4}width: 100%;\n {4}z-index: \d+;\n {4}border-left: 0;\n {4}visibility: hidden;\n {4}pointer-events: none;\n {4}transition: transform var\(--motion-fast\) var\(--ease-out\), visibility 0s linear var\(--motion-fast\);\n {2}\}/,
    "the panel keeps only its own edges: pinned to both side edges and the bottom, no left rule, hidden until it opens",
  )
  assert.match(
    narrow,
    /\.preview-panel\.is-open \{\n {4}visibility: visible;\n {4}pointer-events: auto;\n {4}transition: transform var\(--motion-base\) var\(--ease-out\), visibility 0s;\n {2}\}/,
    "the open phone sheet enters on the base clock and takes the pointer at once",
  )
  const shape = read("src/web/public/sheet.css")
  assert.match(
    shape,
    /\.sheet \{\n {4}height: var\(--clamp-rail-sheet\);\n {4}max-height: var\(--clamp-rail-sheet\);\n {4}border-top: 1px solid var\(--line-strong\);\n {4}border-radius: var\(--radius-sheet\) var\(--radius-sheet\) 0 0;\n {4}overflow: hidden;\n {4}padding-bottom: calc\(var\(--space-1\) \+ env\(safe-area-inset-bottom, 0px\)\);\n {4}transform: translateY\(101%\);\n {2}\}/,
    "the one sheet shape: capped at the rail's clamp, two top corners rounded, the safe area kept, and closed by the same downward offset",
  )
  assert.equal(
    shape.includes(".sheet::before"),
    false,
    "no grab handle is drawn: the sheet never promised a drag it did not implement",
  )
  assert.match(
    css,
    /\.preview-panel\.is-open \{\n {2}transform: none;\n\}/,
    "the open state is one class on the panel, so it outranks the sheet's closed offset",
  )
  assert.equal(
    narrow.includes(".stage.has-preview .preview-panel"),
    false,
    "the sheet selector stays a single class, or its closed offset would outrank .is-open",
  )
})

test("openPreview splits the stage before it reveals the panel, closePreview merges it back", () => {
  const source = read("src/web/public/preview.js")
  assert.match(source, /const PREVIEW_SPLIT_CLASS = "has-preview"/, "the class the sheet is written against")
  const open = between(source, "export function openPreview", "export function closePreview")
  const close = between(source, "export function closePreview", "export function previewClick")
  const split = open.indexOf("classList.add(PREVIEW_SPLIT_CLASS)")
  const revealed = open.indexOf("panel.hidden = false")
  assert.notEqual(split, -1, "opening the panel splits the stage")
  assert.notEqual(revealed, -1, "opening the panel reveals it")
  assert.ok(split < revealed, "the split lands before the panel paints, so the panel never sits over the chat for a frame")
  assert.match(open, /if \(stage\) stage\.classList\.add\(PREVIEW_SPLIT_CLASS\)/, "the stage is re-checked, not assumed")
  assert.match(close, /if \(stage\) stage\.classList\.remove\(PREVIEW_SPLIT_CLASS\)/, "closing merges the stage back")
  assert.match(source, /function previewStage\(doc\) \{/, "one lookup for both ends")
})

test("the panel markup lives inside the stage, where the second column exists", () => {
  const html = read("src/web/public/index.html")
  assert.match(
    html,
    /<div class="preview-panel[^"]*"[\s\S]*?<\/div>\s*<\/div>\s*\n\s*<div class="panel-backdrop"/,
    "the panel is the stage's last child: the column it is placed in only exists inside the stage",
  )
  const stage = html.indexOf('<div class="stage">')
  const panel = html.indexOf('<div class="preview-panel ')
  assert.ok(stage !== -1 && panel !== -1 && stage < panel, "the stage opens before the panel does")
  for (const id of ["preview-panel", "preview-back", "preview-panel-name", "preview-reload", "preview-panel-body"]) {
    assert.equal(html.includes(`id="${id}"`), true, `${id} survives the move, so preview.js keeps its lookups`)
  }
})

test("DESIGN §11 states the split and drops the overlay it replaced", () => {
  const design = read("DESIGN.md")
  const from = design.indexOf("## 11. File reference preview")
  assert.notEqual(from, -1, "DESIGN has no §11")
  const next = design.indexOf("\n## ", from + 1)
  const section = next === -1 ? design.slice(from) : design.slice(from, next)
  assert.equal(section.includes("舞台的第二列"), true, "§11 calls the panel the stage's second column")
  assert.equal(section.includes("100vw - var(--rail) - 560px"), true, "§11 states the panel column's width")
  assert.equal(section.includes("100vw - var(--rail) < 920px"), false, "the stage-width arithmetic the sheet never queried is gone")
  assert.equal(section.includes("舞台宽度不足"), false, "§11 no longer makes the fallback depend on the stage's own width")
  assert.equal(section.includes("视口宽度 ≤ 919px"), true, "the break is stated as the viewport width the media query asks for")
  assert.equal(section.includes("贴底面板"), true, "§11 states the bottom sheet the narrow panel became")
  assert.equal(section.includes("退回全宽覆盖舞台"), false, "the full-bleed overlay sentence is gone")
  assert.equal(section.includes("not rendered at all"), false, "and so is the claim that the toggle disappears there")
  assert.equal(section.includes("min(560px, 100vw - 240px)"), false, "the 240px overlay width is gone")
  assert.equal(section.includes("`fixed` to the right edge"), false, "and so is the fixed-to-the-edge sentence")
})
