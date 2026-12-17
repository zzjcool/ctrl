import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { element, loadApp, reply, resetTimers, respondWith, tick } from "./app-module.ts"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const read = (file: string): string => readFileSync(path.join(repoRoot, file), "utf8")
const html = read("src/web/public/index.html")
const workCss = read("src/web/public/work.css")
const workJs = read("src/web/public/work.js")

function innerBounds(): { start: number; end: number } {
  const workAt = html.indexOf('<aside class="work" id="work"')
  assert.ok(workAt > 0, "the work column is missing")
  const open = html.indexOf('<div class="work-inner">', workAt)
  assert.ok(open > workAt, "the work-inner wrapper is missing")
  const tag = /<\/?div\b[^>]*>/g
  tag.lastIndex = open
  let depth = 0
  for (let match = tag.exec(html); match !== null; match = tag.exec(html)) {
    depth += match[0].startsWith("</") ? -1 : 1
    if (depth === 0) return { start: open, end: match.index + match[0].length }
  }
  assert.fail("the work-inner wrapper never closes")
}

function ruleBody(css: string, selector: string): string {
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

test("index carries one hidden skeleton inside work-inner with lines and label", () => {
  const { start, end } = innerBounds()
  const inner = html.slice(start, end)
  assert.equal((html.match(/class="work-skeleton"/g) ?? []).length, 1, "exactly one skeleton layer")
  assert.equal((html.match(/id="work-skeleton"/g) ?? []).length, 1, "the skeleton id is unique")
  assert.match(html, /<div class="work-skeleton" id="work-skeleton" hidden>/)
  const skeletonAt = inner.indexOf('<div class="work-skeleton" id="work-skeleton" hidden>')
  assert.ok(skeletonAt > 0, "the skeleton sits inside work-inner")
  const labelAt = inner.indexOf('<span class="skeleton-label">正在展开</span>', skeletonAt)
  assert.ok(labelAt > skeletonAt, "the skeleton carries its label")
  const block = inner.slice(skeletonAt, inner.indexOf("</span>", labelAt) + 7)
  const rows = between(block, '<div class="work-skeleton-rows">', '<span class="skeleton-label">')
  assert.equal((rows.match(/class="work-skeleton-row"/g) ?? []).length, 5, "five placeholder rows")
  assert.equal((rows.match(/class="skeleton-line"/g) ?? []).length, 10, "two lines per row")
  const head = between(block, '<div class="work-skeleton-head">', '<div class="work-skeleton-rows">')
  assert.equal((head.match(/class="skeleton-line"/g) ?? []).length, 1, "the head carries one line")
  const close = html.indexOf("</aside>", end)
  assert.ok(close > end)
  assert.equal(html.slice(end, close).trim(), "", "nothing sits between work-inner and the column close")
})

test("work.css styles the skeleton layer with tokens and no gradient", () => {
  assert.match(ruleBody(workCss, ".work-inner"), /position: relative;/)
  const phoneStart = workCss.indexOf("@media (max-width: 919px) {")
  const phoneWork = workCss.slice(phoneStart, workCss.indexOf(".page.has-work", phoneStart))
  assert.match(phoneWork, /\.work-inner \{\n    position: static;/, "the phone sheet keeps the work head anchored to the sheet")
  const skeleton = ruleBody(workCss, ".work-skeleton")
  assert.match(skeleton, /position: absolute;/)
  assert.match(skeleton, /inset: 0;/)
  assert.match(skeleton, /z-index: 3;/)
  assert.match(skeleton, /display: flex;/)
  assert.match(skeleton, /flex-direction: column;/)
  assert.match(skeleton, /gap: var\(--space-4\);/)
  assert.match(skeleton, /padding: var\(--space-4\);/)
  assert.match(skeleton, /background: var\(--bg\);/)
  assert.match(skeleton, /pointer-events: none;/)
  assert.match(ruleBody(workCss, ".work-skeleton[hidden]"), /display: none;/)
  const leaving = ruleBody(workCss, ".work-skeleton.is-leaving")
  assert.match(leaving, /opacity: 0;/)
  assert.match(leaving, /transition: opacity var\(--motion-base\) var\(--ease-out\);/)
  const head = ruleBody(workCss, ".work-skeleton-head")
  assert.match(head, /display: flex;/)
  assert.match(head, /padding-bottom: var\(--space-2\);/)
  assert.match(head, /border-bottom: 1px solid var\(--line\);/)
  assert.match(ruleBody(workCss, ".work-skeleton-head .skeleton-line"), /width: 32%;/)
  const rows = ruleBody(workCss, ".work-skeleton-rows")
  assert.match(rows, /display: grid;/)
  assert.match(rows, /gap: var\(--space-3\);/)
  const row = ruleBody(workCss, ".work-skeleton-row")
  assert.match(row, /display: grid;/)
  assert.match(row, /gap: var\(--space-2\);/)
  assert.match(row, /padding: var\(--space-3\);/)
  assert.match(row, /border-radius: var\(--radius-sm\);/)
  assert.match(row, /background: var\(--surface-soft\);/)
  assert.match(ruleBody(workCss, ".work-skeleton-row .skeleton-line:last-child"), /width: 62%;/)
  assert.doesNotMatch(workCss, /gradient/i)
})

test("openWork reveals the skeleton immediately and fades it after the reveal delay", async () => {
  await loadApp()
  const work = (await import(new URL("../../src/web/public/work.js", import.meta.url).href)) as Record<string, any>
  respondWith((call) => {
    if (call.path.includes("/questions")) return reply({ answered: [] })
    return reply({ items: [], unreadCount: 0 })
  })
  resetTimers()
  work.closeWork()
  resetTimers()
  assert.equal(work.openWork("focus", { root: true }), true)
  const box = element("work-skeleton")
  assert.ok(box)
  assert.equal(box.hidden, false)
  assert.equal(box.classList.contains("is-leaving"), false)
  tick(219)
  assert.equal(box.hidden, false)
  assert.equal(box.classList.contains("is-leaving"), false)
  tick(1)
  assert.equal(box.classList.contains("is-leaving"), true)
  assert.equal(box.hidden, false)
  tick(219)
  assert.equal(box.hidden, false)
  assert.equal(box.classList.contains("is-leaving"), true)
  tick(1)
  assert.equal(box.hidden, true)
  assert.equal(box.classList.contains("is-leaving"), false)
})

test("switching pages restarts the skeleton timer and fades again on time", async () => {
  await loadApp()
  const work = (await import(new URL("../../src/web/public/work.js", import.meta.url).href)) as Record<string, any>
  respondWith((call) => {
    if (call.path.includes("/questions")) return reply({ answered: [] })
    return reply({ items: [], unreadCount: 0 })
  })
  resetTimers()
  work.closeWork()
  resetTimers()
  work.openWork("focus", { root: true })
  const box = element("work-skeleton")
  assert.ok(box)
  tick(220)
  assert.equal(box.classList.contains("is-leaving"), true)
  work.openWork("memory", { root: true })
  assert.equal(box.hidden, false)
  assert.equal(box.classList.contains("is-leaving"), false)
  tick(219)
  assert.equal(box.classList.contains("is-leaving"), false)
  tick(1)
  assert.equal(box.classList.contains("is-leaving"), true)
  assert.equal(box.hidden, false)
  tick(219)
  assert.equal(box.hidden, false)
  tick(1)
  assert.equal(box.hidden, true)
  assert.equal(box.classList.contains("is-leaving"), false)
})

test("closing mid reveal clears timers and hides, and a later open shows again", async () => {
  await loadApp()
  const work = (await import(new URL("../../src/web/public/work.js", import.meta.url).href)) as Record<string, any>
  respondWith((call) => {
    if (call.path.includes("/questions")) return reply({ answered: [] })
    return reply({ items: [], unreadCount: 0 })
  })
  resetTimers()
  work.closeWork()
  resetTimers()
  work.openWork("focus", { root: true })
  const box = element("work-skeleton")
  assert.ok(box)
  tick(100)
  work.closeWork()
  assert.equal(box.hidden, true)
  assert.equal(box.classList.contains("is-leaving"), false)
  tick(500)
  assert.equal(box.hidden, true)
  assert.equal(box.classList.contains("is-leaving"), false)
  work.openWork("focus", { root: true })
  assert.equal(box.hidden, false)
  assert.equal(box.classList.contains("is-leaving"), false)
  tick(220)
  assert.equal(box.classList.contains("is-leaving"), true)
  tick(220)
  assert.equal(box.hidden, true)
  assert.equal(box.classList.contains("is-leaving"), false)
})

test("same page reopen while already open stays without flashing the skeleton", async () => {
  await loadApp()
  const work = (await import(new URL("../../src/web/public/work.js", import.meta.url).href)) as Record<string, any>
  respondWith((call) => {
    if (call.path.includes("/questions")) return reply({ answered: [] })
    return reply({ items: [], unreadCount: 0 })
  })
  resetTimers()
  work.closeWork()
  resetTimers()
  work.openWork("focus", { root: true })
  const box = element("work-skeleton")
  assert.ok(box)
  tick(440)
  assert.equal(box.hidden, true)
  work.openWork("focus", { root: true })
  assert.equal(box.hidden, true)
  assert.equal(box.classList.contains("is-leaving"), false)
  tick(440)
  assert.equal(box.hidden, true)
})
