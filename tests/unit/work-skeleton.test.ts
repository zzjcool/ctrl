import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { element, ensureElement, loadApp, reply, resetTimers, respondWith, tick } from "./app-module.ts"
import { scanCssDeclarations } from "../support/design-css.ts"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const read = (file: string): string => readFileSync(path.join(repoRoot, file), "utf8")
const html = read("src/web/public/index.html")
const workCss = read("src/web/public/work.css")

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
    ["roles", ".ws-role-card", 3, ".ws-cap-card"],
    ["capabilities", ".ws-cap-card", 3, ".ws-role-card"],
    ["roles-detail", ".ws-detail-section", 3, ".ws-focus-card"],
    ["capabilities-detail", ".ws-detail-section", 3, ".ws-focus-card"],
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

test("the work skeleton stays until the view reports it is ready", async () => {
  await loadApp()
  const work = (await import(new URL("../../src/web/public/work.js", import.meta.url).href)) as Record<string, any>
  respondWith((call) => {
    if (call.path.includes("/questions")) return reply({ answered: [] })
    return reply({ items: [], unreadCount: 0 })
  })
  resetTimers()
  work.closeWork()
  resetTimers()
  assert.equal(work.openWork("job", { root: true }), true)
  const box = element("work-skeleton")
  assert.ok(box)
  assert.equal(box.hidden, false)
  assert.equal(box.dataset.view, "job")
  tick(3000)
  assert.equal(box.hidden, false, "slow data never uncovers an empty page")
  assert.equal(box.classList.contains("is-leaving"), false)
  assert.equal(work.hideWorkLoading("memory"), false, "another view cannot dismiss it")
  assert.equal(box.hidden, false)
  assert.equal(work.hideWorkLoading("job"), true)
  assert.equal(box.hidden, true)
  tick(1000)
  assert.equal(box.hidden, true)
})

test("switching loading views swaps the skeleton shape and guards the ready call", async () => {
  await loadApp()
  const work = (await import(new URL("../../src/web/public/work.js", import.meta.url).href)) as Record<string, any>
  resetTimers()
  work.closeWork()
  const box = element("work-skeleton")
  assert.ok(box)
  assert.equal(work.showWorkLoading("focus-detail"), true)
  assert.equal(box.hidden, false)
  assert.equal(box.dataset.view, "focus-detail")
  assert.equal(work.showWorkLoading("roles-detail"), true)
  assert.equal(box.dataset.view, "roles-detail")
  assert.equal(work.hideWorkLoading("focus-detail"), false, "the old view cannot clear the new skeleton")
  assert.equal(box.hidden, false)
  assert.equal(work.hideWorkLoading("roles-detail"), true)
  assert.equal(box.hidden, true)
})

test("closing hides the skeleton and a later open shows it again", async () => {
  await loadApp()
  const work = (await import(new URL("../../src/web/public/work.js", import.meta.url).href)) as Record<string, any>
  respondWith((call) => {
    if (call.path.includes("/questions")) return reply({ answered: [] })
    return reply({ items: [], unreadCount: 0 })
  })
  resetTimers()
  work.closeWork()
  const box = element("work-skeleton")
  assert.ok(box)
  work.openWork("job", { root: true })
  assert.equal(box.hidden, false)
  work.closeWork()
  assert.equal(box.hidden, true)
  assert.equal(box.classList.contains("is-leaving"), false)
  work.showWorkLoading("focus-detail")
  assert.equal(box.hidden, false)
  assert.equal(box.dataset.view, "focus-detail")
  work.hideWorkLoading("focus-detail")
  assert.equal(box.hidden, true)
})

test("openWork focus relies on its own list skeleton without covering it", async () => {
  await loadApp()
  const work = (await import(new URL("../../src/web/public/work.js", import.meta.url).href)) as Record<string, any>
  respondWith((call) => {
    if (call.path.includes("/questions")) return reply({ answered: [] })
    return reply({ items: [], unreadCount: 0 })
  })
  resetTimers()
  work.closeWork()
  work.showWorkLoading("memory")
  work.openWork("focus", { root: true })
  const box = element("work-skeleton")
  assert.ok(box)
  assert.equal(box.hidden, true, "the focus list paints its own skeleton immediately")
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
  work.hideWorkLoading("focus")
  assert.equal(box.hidden, true)
  work.openWork("focus", { root: true })
  assert.equal(box.hidden, true)
  assert.equal(box.classList.contains("is-leaving"), false)
})

test("observe skeleton splits into the real observe module blocks", async () => {
  await loadApp()
  const mod = (await import(new URL("../../src/web/public/work-skeleton.js", import.meta.url).href)) as Record<string, any>
  const box = ensureElement("work-skeleton")
  assert.equal(mod.renderWorkSkeleton(box, "observe"), true)
  assert.equal(box.querySelectorAll(".ws-observe-body").length, 1)
  assert.equal(box.querySelectorAll(".ws-head").length, 1)
  assert.equal(box.querySelectorAll(".skeleton-label").length, 1)
  assert.equal(box.querySelector(".skeleton-label")?.textContent, "正在展开")
  const modules = box.querySelectorAll(".ws-observe-module")
  const names = modules.map((node) => node.dataset.module)
  for (const name of ["host", "cost", "verdict", "trend", "scheduler", "latency", "memory", "queue", "anomalies"]) {
    assert.ok(names.includes(name), `observe carries the ${name} module`)
  }
  assert.ok(modules.length >= 9, "observe has at least nine modules")
  assert.equal(new Set(names).size, names.length, "observe modules are distinct blocks")
  const host = modules.find((node) => node.dataset.module === "host")
  assert.ok(host, "host module exists")
  assert.equal(host.querySelectorAll(".ws-card-heading").length, 1)
  assert.equal(host.querySelectorAll(".ws-card-stamp").length, 1)
  assert.equal(host.querySelectorAll(".ws-metric").length, 3)
  assert.equal(host.querySelectorAll(".ws-observe-metric").length, 3)
  for (const metric of host.querySelectorAll(".ws-metric")) {
    assert.equal(metric.querySelectorAll(".ws-chart-bars").length, 1)
    assert.ok(metric.querySelector(".ws-chart-mini"), "each host metric carries a mini chart")
  }
  assert.equal(host.querySelectorAll(".ws-stat").length, 4)
  const cost = modules.find((node) => node.dataset.module === "cost")
  assert.ok(cost, "cost module exists")
  assert.ok(cost.querySelectorAll(".ws-chart-bars").length >= 1)
  assert.equal(cost.querySelectorAll(".ws-stat").length, 2)
  assert.ok(cost.querySelectorAll(".ws-observe-row").length >= 3)
  const verdict = modules.find((node) => node.dataset.module === "verdict")
  assert.ok(verdict, "verdict module exists")
  assert.equal(verdict.querySelectorAll(".ws-observe-row").length, 4)
  const trend = modules.find((node) => node.dataset.module === "trend")
  assert.ok(trend, "trend module exists")
  assert.ok(trend.querySelectorAll(".ws-chart-bars").length >= 1)
  assert.ok(trend.querySelectorAll(".ws-observe-row").length >= 3)
  for (const name of ["scheduler", "latency", "memory", "queue", "anomalies"]) {
    const module = modules.find((node) => node.dataset.module === name)
    assert.ok(module, `${name} module exists`)
    assert.equal(module.querySelectorAll(".ws-card-heading").length, 1)
    assert.ok(module.querySelectorAll(".ws-observe-row").length >= 3, `${name} carries rows`)
  }
  for (const module of modules) {
    assert.equal(module.querySelectorAll(".skeleton-label").length, 0, "modules do not duplicate the label")
  }
})

test("observe skeleton styles stay flat, token-driven and phone-safe", () => {
  const skeletonCss = read("src/web/public/skeleton.css")
  assert.doesNotMatch(skeletonCss, /gradient/i)
  const observeCss = between(skeletonCss, ".ws-observe-body {", ".ws-settings-body {")
  assert.match(observeCss, /\.ws-observe-module\s*\{/)
  assert.match(observeCss, /\.ws-observe-stack\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\);/)
  assert.match(observeCss, /\.ws-observe-stack\s*\{[^}]*min-width:\s*0;/)
  assert.match(observeCss, /\.ws-observe-module\s*\{[^}]*min-width:\s*0;/)
  const observeDeclarations = scanCssDeclarations(skeletonCss).filter((declaration) =>
    declaration.ancestors.some((ancestor) => ancestor.includes("ws-observe-module") || ancestor.includes("ws-observe-stack")),
  )
  assert.ok(observeDeclarations.length > 0)
  for (const declaration of observeDeclarations) {
    assert.doesNotMatch(declaration.value, /gradient/i)
    assert.doesNotMatch(declaration.value, /#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(/)
    if (declaration.property === "font-size") assert.match(declaration.value, /^var\(--text-/)
    if (declaration.property.endsWith("border-radius")) assert.match(declaration.value, /^var\(--radius-/)
    if (/^(?:padding|margin|gap|row-gap|column-gap)(?:-|$)/.test(declaration.property)) assert.match(declaration.value, /^(?:0|var\(--space-)/)
    if (/^(?:transition|animation)(?:-duration)?$/.test(declaration.property)) assert.match(declaration.value, /var\(--motion-/)
  }
  const mobile = between(skeletonCss, "@media (max-width: 919px) {", ".timeline-search-time-skeleton")
  assert.match(mobile, /\.ws-observe-row\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*96px\)\s+minmax\(0,\s*1fr\)\s+40px;/)
})
