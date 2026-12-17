import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { element, ensureElement, loadApp, reply, resetTimers, respondWith, tick } from "./app-module.ts"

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

test("index carries one hidden per-page skeleton inside work-inner with label", () => {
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
  assert.match(block, /class="ws-head"/, "the static fallback carries the page head frame")
  assert.match(block, /class="ws-back"/, "the head has a back control placeholder")
  assert.match(block, /ws-title-line/, "the head has a title line")
  assert.match(block, /class="ws-body ws-focus-body"/, "the fallback body starts in the focus shape")
  assert.match(block, /class="ws-focus-card"/, "the focus fallback is a card")
  assert.match(block, /class="ws-progress"/, "the focus fallback keeps the stage bar")
  assert.doesNotMatch(block, /work-skeleton-row/, "the generic five-row shape is gone")
  const close = html.indexOf("</aside>", end)
  assert.ok(close > end)
  assert.equal(html.slice(end, close).trim(), "", "nothing sits between work-inner and the column close")
})

test("work.css keeps the skeleton layer frame and skeleton.css shapes each page", () => {
  assert.match(ruleBody(workCss, ".work-inner"), /position: relative;/)
  const phoneStart = workCss.indexOf("@media (max-width: 919px) {")
  const phoneWork = workCss.slice(phoneStart, workCss.indexOf(".page.has-work", phoneStart))
  assert.match(phoneWork, /\.work-inner \{\n    position: static;/, "the phone sheet keeps the work head anchored to the sheet")
  const skeleton = ruleBody(workCss, ".work-skeleton")
  assert.match(skeleton, /position: absolute;/)
  assert.match(skeleton, /inset: 0;/)
  assert.match(skeleton, /z-index: 3;/)
  assert.match(skeleton, /background: var\(--bg\);/)
  assert.match(skeleton, /pointer-events: none;/)
  assert.match(ruleBody(workCss, ".work-skeleton[hidden]"), /display: none;/)
  const leaving = ruleBody(workCss, ".work-skeleton.is-leaving")
  assert.match(leaving, /opacity: 0;/)
  assert.match(leaving, /transition: opacity var\(--motion-base\) var\(--ease-out\);/)
  assert.doesNotMatch(workCss, /gradient/i)
  assert.doesNotMatch(workCss, /\.work-skeleton-(?:head|rows|row)/, "the old generic rows no longer live in work.css")
  const skeletonCss = read("src/web/public/skeleton.css")
  assert.doesNotMatch(skeletonCss, /gradient/i)
  for (const selector of [".work-skeleton[data-view] .ws-head", ".ws-focus-card", ".ws-setting-row", ".ws-memory-row", ".ws-chart-bars", ".ws-observe-row", ".ws-detail-section", ".ws-agent-card", ".ws-job-tool"]) {
    assert.ok(skeletonCss.includes(selector), `skeleton.css shapes ${selector}`)
  }
})

test("every work view renders its own page-shaped skeleton", async () => {
  await loadApp()
  const mod = (await import(new URL("../../src/web/public/work-skeleton.js", import.meta.url).href)) as Record<string, any>
  const box = ensureElement("work-skeleton")
  const specs: Array<[string, string, number, string]> = [
    ["focus", ".ws-focus-card", 4, ".ws-setting-row"],
    ["memory", ".ws-memory-row", 4, ".ws-focus-card"],
    ["settings", ".ws-setting-row", 8, ".ws-memory-row"],
    ["observe", ".ws-chart-bars", 3, ".ws-job-tool"],
    ["focus-detail", ".ws-detail-section", 3, ".ws-focus-card"],
    ["focus-agent", ".ws-agent-row", 4, ".ws-setting-row"],
    ["job", ".ws-job-tool", 1, ".ws-focus-card"],
  ]
  for (const [view, selector, minimum, foreign] of specs) {
    assert.equal(mod.renderWorkSkeleton(box, view), true, `${view} renders`)
    assert.equal(box.dataset.view, view)
    assert.equal(box.querySelectorAll(".ws-head").length, 1, `${view} has one head frame`)
    assert.equal(box.querySelectorAll(selector).length >= minimum, true, `${view} carries ${selector}`)
    assert.equal(box.querySelectorAll(foreign).length, 0, `${view} does not reuse another page's shape`)
    assert.match(box.querySelector(".skeleton-label")?.textContent ?? "", /正在展开|正在读取/, "the label stays for readers")
  }
  assert.equal(mod.renderWorkSkeleton(box, "unknown"), false)
})

test("openWork paints the page template before the fade", async () => {
  await loadApp()
  const work = (await import(new URL("../../src/web/public/work.js", import.meta.url).href)) as Record<string, any>
  respondWith((call) => {
    if (call.path.includes("/questions")) return reply({ answered: [] })
    return reply({ items: [], unreadCount: 0 })
  })
  resetTimers()
  work.closeWork()
  resetTimers()
  work.openWork("settings", { root: true })
  const box = element("work-skeleton")
  assert.ok(box)
  assert.equal(box.dataset.view, "settings")
  assert.equal((box.querySelectorAll(".ws-setting-row") as unknown[]).length > 0, true, "settings opens in grouped rows")
  tick(100)
  work.openWork("observe", { root: true })
  assert.equal(box.dataset.view, "observe")
  assert.equal((box.querySelectorAll(".ws-chart-bars") as unknown[]).length >= 3, true, "observe opens in chart blocks")
  assert.equal(box.classList.contains("is-leaving"), false)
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
