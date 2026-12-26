import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

function read(file: string): string {
  return readFileSync(path.join(repoRoot, file), "utf8")
}

test("the bar is a container that stays on one line", () => {
  const styles = read("src/web/public/styles.css")
  const bar = /\.bar \{\n([\s\S]*?)\n\}/.exec(styles)?.[1] ?? ""
  assert.match(bar, /flex-wrap: nowrap;/)
  assert.match(bar, /container-type: inline-size;/)
  const items = /\.bar-items \{\n([\s\S]*?)\n\}/.exec(styles)?.[1] ?? ""
  assert.match(items, /flex-wrap: nowrap;/, "status badges never wrap the header onto a second row")
  assert.match(items, /min-width: 0;/, "the badge strip can shrink inside a narrow column")
  assert.match(items, /overflow: hidden;/, "a squeezed badge strip clips instead of widening the page")
})

test("the status bar carries no last-activity segment or hidden placeholder", () => {
  const html = read("src/web/public/index.html")
  assert.doesNotMatch(html, /最后活动|id="status-last"/)
  for (const file of ["app.js", "store.js", "timeline.js"]) {
    assert.doesNotMatch(read(`src/web/public/${file}`), /lastActivity|status-last/, `${file} still carries the removed status clock`)
  }
})

test("a narrow header hides secondary status badges before the key ones", () => {
  const styles = read("src/web/public/styles.css")
  assert.match(styles, /@container \(max-width: 680px\) \{/, "narrow columns answer the bar's own width")
  assert.match(styles, /@container \(max-width: 400px\) \{/, "the smallest columns drop the speed badge too")
  const compact = /@container \(max-width: 680px\) \{([\s\S]*?)\n {2}\}/.exec(styles)?.[1] ?? ""
  assert.match(compact, /\.bar \.agent-name \{\n {6}flex: 0 1 auto;/)
  assert.match(compact, /\.bar-items \.status-item:nth-of-type\(1\) \{\s*display: none;/)
  assert.doesNotMatch(compact, /nth-of-type\(2\)/)
  assert.match(
    styles,
    /@media \(max-width: 900px\) \{[\s\S]*?\.bar-items \.status-item:nth-of-type\(2\),\s*\.bar-items \.status-item:nth-of-type\(3\) \{\s*display: inline-flex;/,
  )
  const narrow = /@container \(max-width: 400px\) \{([\s\S]*?)\n {2}\}/.exec(styles)?.[1] ?? ""
  assert.match(narrow, /\.bar-items \.status-speed \{\n {6}display: none;/)
})

test("the search trigger collapses to an icon button in a narrow bar", () => {
  const css = read("src/web/public/revamp.css")
  const script = read("src/web/public/revamp.js")
  assert.match(css, /\.rv-hint-btn \{\n {2}display: inline-flex;\n {2}flex: 0 0 auto;/)
  assert.match(css, /\.rv-hint-btn \{[\s\S]*?white-space: nowrap;/)
  const narrow = /@container \(max-width: 560px\) \{([\s\S]*?)\n\}/.exec(css)?.[1] ?? ""
  assert.match(narrow, /\.rv-hint-btn \{\n {4}justify-content: center;\n {4}width: 28px;\n {4}height: 24px;\n {4}padding: 0;\n {4}gap: 0;/)
  assert.match(narrow, /\.rv-hint-glyph \{\n {4}display: inline-flex;/)
  assert.match(narrow, /\.rv-hint-label,\s*\.rv-hint-key \{\s*display: none;/)
  assert.equal(css.includes("@media (max-width: 900px) {\n  .rv-hint-btn {\n    display: none;"), false, "a phone keeps the search icon instead of losing it")
  assert.match(script, /element\("span", "rv-hint-glyph"\)/)
  assert.match(script, /glyph\.append\(svgGlyph\(\)\)/)
  assert.match(script, /element\("span", "rv-hint-label", t\("palette\.search"\)\)/)
  assert.match(script, /element\("span", "rv-hint-key", "Ctrl K"\)/)
  assert.match(script, /aria-label", t\("palette\.open-command-palette-ctrl-k"\)/)
  assert.match(script, /setAttribute\("title", t\("palette\.search-ctrl-k"\)\)/)
})
