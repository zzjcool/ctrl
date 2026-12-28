import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const read = (name: string): string => readFileSync(path.join(repoRoot, "src/web/public", name), "utf8")

test("the scroll frame stylesheet is linked after the base sheets and ships one scrollbar source of truth", () => {
  const html = read("index.html")
  const styles = html.indexOf('href="/styles.css"')
  const scroll = html.indexOf('href="/scroll.css"')
  assert.ok(styles >= 0, "index.html keeps styles.css")
  assert.ok(scroll > styles, "scroll.css loads after styles.css")
  const css = read("scroll.css")
  assert.match(css, /:root \{[^}]*--scrollbar-size: 8px;[^}]*--scrollbar-thumb: var\(--line-strong\);[^}]*--scrollbar-track: transparent;/u)
  assert.match(css, /\* \{\n {2}scrollbar-width: thin;\n {2}scrollbar-color: var\(--scrollbar-thumb\) var\(--scrollbar-track\);\n\}/u)
  assert.match(css, /\*::-webkit-scrollbar \{\n {2}width: var\(--scrollbar-size\);\n {2}height: var\(--scrollbar-size\);\n\}/u)
  for (const file of ["styles.css", "revamp.css", "focus-deck.css"]) {
    const source = read(file)
    assert.doesNotMatch(source, /scrollbar-color:\s*var\(--line-strong\)/u, `${file} does not redeclare the thumb color`)
    assert.doesNotMatch(source, /scrollbar-width:\s*none/u, `${file} does not collapse a vertical scrollbar slot`)
  }
})

test("shared scroll containers reserve a stable gutter and contain overscroll", () => {
  const css = read("scroll.css")
  const group = css.slice(css.indexOf(".work-body,"), css.indexOf(".scroll-y {"))
  for (const selector of [".work-body", ".work-detail.is-scroll", "#focus-detail", "#timeline", "#job-detail-log", ".focus-agent-rows", ".preview-panel-body", ".fd-drawer-body", ".rv-palette-list", ".settings-dialog", ".memory-writes"]) {
    assert.ok(group.includes(`${selector},`) || group.includes(`${selector} {`), `scroll.css covers ${selector}`)
  }
  assert.match(group, /scrollbar-gutter: var\(--scroll-gutter\);/u)
  assert.match(group, /overscroll-behavior: contain;/u)
  assert.match(group, /scroll-padding-block: var\(--space-3\) var\(--space-4\);/u)
  assert.match(css, /\.aside-scroll \{\n  overscroll-behavior: contain;/u)
  assert.match(css, /@media \(max-width: 919px\) \{\n  \.aside-scroll \{\n    scrollbar-gutter: var\(--scroll-gutter\);\n  \}\n\}/u)
  assert.match(css, /html,\nbody \{\n {2}overflow: hidden;\n {2}overscroll-behavior: none;\n\}/u)
  const base = read("styles.css")
  assert.match(base, /html \{\n  height: 100%;/u)
  assert.match(base, /body \{\n  height: 100%;/u)
})

test("virtual list chrome hides spacers from the accessibility tree and zeroes the flex gap", () => {
  const css = read("scroll.css")
  assert.match(css, /\.is-virtualized \{\n {2}overflow-anchor: none;\n {2}row-gap: 0;\n {2}column-gap: 0;\n\}/u)
  assert.match(css, /\.is-virtualized > \.virtual-list-spacer \{[\s\S]*?display: block;[\s\S]*?margin: 0;[\s\S]*?padding: 0;[\s\S]*?pointer-events: none;/u)
})

test("the scroll frame stylesheet is registered as a public stylesheet", () => {
  const auth = readFileSync(path.join(repoRoot, "src/server/auth.ts"), "utf8")
  assert.match(auth, /"\/scroll\.css"/u)
})
