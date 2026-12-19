import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { loadApp, reply, resetRequests, requests, respondWith } from "./app-module.ts"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const read = (file: string): string => readFileSync(path.join(repoRoot, file), "utf8")
const html = read("src/web/public/index.html")
const workCss = read("src/web/public/work.css")

function mediaBody(css: string, query: string): string {
  const start = css.indexOf(`@media ${query} {`)
  assert.notEqual(start, -1, `@media ${query} is missing`)
  const open = css.indexOf("{", start)
  let depth = 0
  for (let index = open; index < css.length; index += 1) {
    if (css[index] === "{") depth += 1
    else if (css[index] === "}") {
      depth -= 1
      if (depth === 0) return css.slice(open + 1, index)
    }
  }
  assert.fail(`@media ${query} never closes`)
}

function ruleBody(css: string, selector: string): string {
  const at = css.indexOf(`${selector} {`)
  assert.notEqual(at, -1, `${selector} has no rule`)
  const open = css.indexOf("{", at)
  const close = css.indexOf("}", open)
  return css.slice(open + 1, close)
}

function wrapperBounds(): { start: number; end: number } {
  const workAt = html.indexOf('<aside class="work" id="work"')
  assert.ok(workAt > 0, "the work column is missing")
  const open = html.indexOf('<div class="work-inner">', workAt)
  assert.ok(open > workAt, "the work column needs one fixed-width inner wrapper")
  const tag = /<\/?div\b[^>]*>/g
  tag.lastIndex = open
  let depth = 0
  for (let match = tag.exec(html); match !== null; match = tag.exec(html)) {
    depth += match[0].startsWith("</") ? -1 : 1
    if (depth === 0) return { start: open, end: match.index + match[0].length }
  }
  assert.fail("the work-inner wrapper never closes")
}

test("the work-inner wrapper holds the head and all five pages inside the column", () => {
  const { start, end } = wrapperBounds()
  const inner = html.slice(start, end)
  assert.match(inner, /^<div class="work-inner">\n\s*<header class="work-head">/, "the header sits inside the fixed-width wrapper")
  for (const name of ["focus", "job", "memory", "observe", "roles", "capabilities", "settings"]) {
    assert.match(inner, new RegExp(`<section class="work-page"[^>]*data-work-page="${name}"`), `${name} sits inside the wrapper`)
  }
  const close = html.indexOf("</aside>", end)
  assert.ok(close > end, "the work column still closes after the wrapper")
  assert.equal(html.slice(end, close).trim(), "", "nothing else lives between the wrapper and the column close")
})

test("the work-inner is fixed at the final work width on desktop and self sized on the sheet", () => {
  const desktop = ruleBody(mediaBody(workCss, "(min-width: 920px)"), ".work-inner")
  assert.match(desktop, /width: var\(--work\);/, "the inner width is the final track width")
  assert.match(desktop, /min-width: var\(--work\);/, "the inner cannot be squeezed below the final width")
  assert.match(desktop, /height: 100%;/)
  assert.match(desktop, /display: flex;/)
  assert.match(desktop, /flex-direction: column;/)
  const phone = ruleBody(mediaBody(workCss, "(max-width: 919px)"), ".work-inner")
  assert.match(phone, /width: auto;/)
  assert.match(phone, /min-width: 0;/)
  assert.match(ruleBody(workCss, ".work"), /overflow: hidden;/, "the track still clips the fixed inner while it opens")
})

test("opening focus skips a redundant rebuild only when the list is already loaded", () => {
  const workJs = read("src/web/public/work.js")
  const open = workJs.slice(workJs.indexOf("export function openWork("), workJs.indexOf("export function closeWork("))
  assert.match(open, /if \(name === "focus" && !stayed && \(!state\.focusLoaded \|\| state\.focusError\)\) void refreshFocus\(\)/)
})

test("openWork only asks for focus data on the first open or after a failure", async () => {
  await loadApp()
  const store = (await import(new URL("../../src/web/public/store.js", import.meta.url).href)) as Record<string, any>
  const work = (await import(new URL("../../src/web/public/work.js", import.meta.url).href)) as Record<string, any>
  const state = store.state as Record<string, any>
  const settle = () => new Promise<void>((resolve) => setImmediate(resolve))
  respondWith((call) => {
    if (call.path.includes("/questions")) return reply({ answered: [] })
    return reply({ items: [], unreadCount: 0 })
  })
  work.closeWork()
  state.focusLoaded = true
  state.focusError = false
  resetRequests()
  assert.equal(work.openWork("focus", { root: true }), true)
  await settle()
  assert.deepEqual(requests.map((call) => call.path), [], "an already loaded list is not fetched or repainted on open")
  work.closeWork()
  state.focusLoaded = false
  resetRequests()
  work.openWork("focus", { root: true })
  await settle()
  await settle()
  assert.ok(requests.some((call) => call.path.includes("/focus")), "the first open still reads the list")
  assert.equal(state.focusLoaded, true)
})
