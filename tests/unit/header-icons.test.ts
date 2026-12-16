import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const read = (name: string): string => readFileSync(path.join(repoRoot, "src/web/public", name), "utf8")
const html = read("index.html")
const styles = read("styles.css")
const railCss = read("rail.css")
const workCss = read("work.css")

function between(source: string, start: string, end: string): string {
  const from = source.indexOf(start)
  assert.notEqual(from, -1, `${start} is missing`)
  const to = source.indexOf(end, from + start.length)
  assert.notEqual(to, -1, `${end} is missing after ${start}`)
  return source.slice(from, to)
}

function mediaBlock(source: string, query: string): string {
  const start = source.indexOf(`@media ${query} {`)
  assert.notEqual(start, -1, `@media ${query} is missing`)
  const open = source.indexOf("{", start)
  let depth = 0
  for (let index = open; index < source.length; index += 1) {
    if (source[index] === "{") depth += 1
    else if (source[index] === "}") {
      depth -= 1
      if (depth === 0) return source.slice(open + 1, index)
    }
  }
  assert.fail(`@media ${query} never closes`)
}

function declarations(css: string, selector: string): Map<string, string> {
  const at = css.indexOf(`${selector} {`)
  assert.notEqual(at, -1, `${selector} has no rule`)
  const open = css.indexOf("{", at)
  const close = css.indexOf("}", open)
  const found = new Map<string, string>()
  for (const chunk of css.slice(open + 1, close).split(";")) {
    const colon = chunk.indexOf(":")
    if (colon <= 0) continue
    found.set(chunk.slice(0, colon).trim(), chunk.slice(colon + 1).trim())
  }
  return found
}

test("the work header carries only back; the sheet close stays in the phone menu head", () => {
  const workHead = between(html, '<header class="work-head">', "</header>")
  assert.match(workHead, /id="work-back"[^>]*aria-label="返回"/)
  assert.equal(workHead.includes("work-close"), false)
  assert.equal(html.includes("work-close"), false)
  const sheetHead = between(html, '<div class="side-head">', "</div>")
  assert.match(sheetHead, /id="side-close"[^>]*aria-label="关闭导航"/)
  assert.match(sheetHead, /id="rail-expand"/)
  assert.match(sheetHead, /id="rail-collapse"/)
})

test("the desktop sidebar toggle wears a sidebar mark, not a hamburger or a back chevron", () => {
  const toggle = html.slice(html.indexOf('id="panel-toggle"'), html.indexOf("</button>", html.indexOf('id="panel-toggle"')))
  assert.match(toggle, /data-icon="sidebar"/)
  assert.equal(toggle.includes('data-icon="menu"'), false)
  assert.equal(toggle.includes('data-icon="chevron-left"'), false)
  assert.match(read("icons.js"), /"sidebar": "<rect/)
  assert.match(railCss, /\.panel-toggle\[aria-expanded="false"\] \.toggle-glyph-menu \.icon \{\s*transform: rotate\(180deg\);/)
})

test("each width has one sidebar control", () => {
  const mid = mediaBlock(railCss, "(max-width: 1180px)")
  assert.match(mid, /\.panel-toggle \{\s*display: none;/)
  assert.match(mid, /:root\[data-rail\] \.aside \{\s*visibility: visible;\s*transform: none;/)
  assert.match(mid, /\.page:not\(\[data-rail-open="true"\]\) \.rail-expand \{\s*display: inline-flex;/)
  assert.match(mid, /\.page\[data-rail-open="true"\] \.rail-collapse \{\s*display: inline-flex;/)

  const desktop = mediaBlock(styles, "(min-width: 901px)")
  assert.match(desktop, /\.panel-toggle \{[\s\S]*?display: inline-flex;/)
  assert.equal(declarations(railCss, ".rail-toggle").get("display"), "none", "rail chevrons stay out of the wide desktop and the phone")

  const phone = mediaBlock(styles, "(max-width: 900px)")
  assert.match(phone, /\.panel-toggle \{\s*display: inline-flex;/)
  assert.match(phone, /\.side-close \{[\s\S]*?display: inline-flex;/)
  assert.equal(workCss.includes(".work-close"), false, "no phone stylesheet hides a deleted desktop X")
})
