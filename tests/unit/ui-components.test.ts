import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { loadApp } from "./app-module.ts"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const webDir = path.join(repoRoot, "src/web/public")

function read(name: string): string {
  return readFileSync(path.join(webDir, name), "utf8")
}

function classesOf(css: string): string[] {
  return [...new Set([...css.matchAll(/\.(ui-[a-z-]+)/g)].map((match) => match[1] ?? ""))].sort()
}

await loadApp()

const ui = await import("../../src/web/public/ui.js")

interface UiNode {
  className: string
  dataset: Record<string, string>
  title?: string
  textContent?: string
  children?: unknown[]
  style?: Record<string, string>
  tagName: string
  getAttribute(name: string): string | null
}

const node = (value: unknown): UiNode => value as UiNode
const kids = (value: unknown): UiNode[] => ((node(value).children ?? []) as unknown[]).map(node)
const flat = (value: unknown): string => {
  const self = node(value)
  const inner = kids(value).map(flat).filter((part) => part !== "")
  return [typeof self.textContent === "string" ? self.textContent : "", ...inner].filter((part) => part !== "").join(" ")
}

test("the component layer publishes one renderer per primitive", () => {
  assert.deepEqual(Object.keys(ui).sort(), [
    "cardSection",
    "dataRow",
    "dotOf",
    "fillBar",
    "fold",
    "levelOf",
    "meterBar",
    "metricRow",
    "stackedBar",
    "statCard",
    "tileGrid",
    "uiList",
  ])
  for (const name of Object.keys(ui)) {
    assert.equal(typeof (ui as Record<string, unknown>)[name], "function", `${name} is a renderer, not a constant`)
  }
  assert.equal(ui.levelOf("warn"), "warn")
  assert.equal(ui.levelOf("nonsense"), "none", "an unknown level falls back to no state at all")
})

test("a stat, a meter, a stack and a fill are built from the same four atoms", () => {
  const stat = ui.statCard({ label: "prompt", value: "3.4M", tone: "a", note: "今天" })
  assert.equal(stat.className, "ui-stat")
  assert.equal(stat.dataset.tone, "a")
  assert.deepEqual(kids(stat).map((child) => child.className), ["ui-stat-label", "ui-stat-value is-mono", "ui-stat-note"])
  assert.equal(flat(stat), "prompt 3.4M 今天")

  const emphasized = ui.statCard({ label: "今天", value: "0", emphasis: true, segments: [{ tone: "a", percent: 50 }] })
  assert.equal(emphasized.dataset.emphasis, "true", "the accent is one data attribute, not a new class")
  assert.equal(kids(emphasized)[2]?.className, "ui-stack")
  assert.equal(kids(kids(emphasized)[2])[0]?.style?.width, "50%")

  assert.equal(ui.statCard({ label: "p50", value: "12ms", inline: true }).className, "ui-stat is-inline")

  const meter = ui.meterBar({ percent: 56.7 })
  assert.equal(meter.className, "ui-track")
  assert.equal(kids(meter).length, 1, "a meter is one fill, with no threshold marker nothing ever placed")
  assert.equal(kids(meter)[0]?.className, "ui-fill")
  assert.equal(kids(meter)[0]?.style?.width, "56.7%")
  assert.equal(meter.dataset.direction, undefined, "the direction the tick pointed at is gone with the tick")
  assert.doesNotMatch(String(ui.meterBar), /ui-tick|direction/, "the renderer no longer knows either name")

  const stacked = ui.stackedBar({ segments: [{ tone: "a", percent: 30, title: "prompt 3" }, { tone: "b", percent: 70 }] })
  assert.equal(kids(stacked).length, 2)
  assert.equal(kids(stacked)[1]?.dataset.tone, "b")

  assert.equal(ui.fillBar({ percent: 20, size: "thin" }).dataset.size, "thin")
})

test("a row takes any visual, and the tiles and the section reuse the same atoms", () => {
  const meter = ui.meterBar({ percent: 56.7 })
  const row = ui.dataRow({ label: "dream", value: "5", visual: meter, labelSize: "mid" })
  const rowKids = kids(row)
  assert.equal(row.className, "ui-row")
  assert.equal(rowKids[0]?.className, "ui-row-label")
  assert.equal(rowKids[0]?.dataset.size, "mid")
  assert.equal(rowKids[1], meter)
  assert.equal(rowKids[2]?.className, "ui-row-value is-mono")
  assert.equal(kids(ui.dataRow({ label: "审计", value: "80%", visual: meter, dot: "warn" }))[0]?.className, "ui-dot", "a state dot is the shared one, not a second span")

  const tiles = ui.tileGrid({ items: [{ value: "7", label: "吞掉的错误", note: "3 分钟前", detail: "catch {}" }, { value: "0", label: "空", muted: true }] })
  const tileNodes = kids(tiles)
  assert.equal(tileNodes[0]?.tagName, "DETAILS", "a tile with a detail is a disclosure")
  assert.equal(tileNodes[1]?.tagName, "DIV")
  assert.equal(tileNodes[1]?.dataset.muted, "true")

  const detail = ui.fold({ label: "展开", lines: ["a", null] })
  assert.equal(detail.className, "ui-fold")
  assert.equal(flat(kids(detail)[1]!), "a —", "a missing line is a dash, never an empty row")

  const section = ui.cardSection({ title: "成本", note: "高度", body: [ui.statCard({ label: "prompt", value: "3.4M" }), row] })
  assert.equal(section.className, "ui-card")
  assert.deepEqual(kids(section).map((child) => child.className), ["ui-card-head", "ui-stat", "ui-row"])

  const metrics = ui.metricRow({ cells: [ui.statCard({ label: "p50", value: "12ms", inline: true })], columns: "2" })
  assert.equal(metrics.dataset.columns, "2")

  assert.equal(kids(ui.uiList({ rows: [row] })).length, 1)
})

test("the observe page draws with the shared components instead of a private copy", () => {
  const observeJs = read("observe.js")
  const pageJs = [observeJs, read("observe-detail.js"), read("observe-scheduler.js")].join("\n")
  assert.match(observeJs, /from "\.\/ui\.js"/)
  assert.match(observeJs, /from "\.\/format\.js"/, "the formatters are the shared ones")
  for (const name of ["statCard", "dataRow", "stackedBar", "fillBar", "meterBar", "tileGrid", "fold", "metricRow", "uiList", "dotOf"]) {
    assert.match(pageJs, new RegExp(`\\b${name}\\b`), `the observe page does not reach ${name}`)
  }
  for (const privateName of ["svgNode", "stackBar", "trackBar", "progressRow", "statCard", "distRow", "funnelRow", "ringOf", "dreamCell", "tileOf", "foldOf", "readRow", "diskRow", "miniCell", "miniRow", "rulerOf", "axisOf", "tokenOf"]) {
    assert.doesNotMatch(pageJs, new RegExp(`function ${privateName}\\(`), `the observe page re-implements ${privateName}`)
  }
  assert.doesNotMatch(pageJs, /createElementNS/, "no page builds its own svg geometry")
  assert.doesNotMatch(pageJs, /barChart|scaleBar|\bring\(/, "the hand drawn chart parts left with the charting library")
})

test("the shared classes live in ui.css, and the page sheet keeps only its own", () => {
  const workCss = read("work.css")
  const uiCss = read("ui.css")
  const shared = classesOf(uiCss)
  assert.ok(shared.length >= 25, `ui.css declares ${shared.length} component classes`)
  for (const name of ["ui-card", "ui-stat", "ui-row", "ui-track", "ui-fill", "ui-stack", "ui-tile", "ui-fold", "ui-dot", "ui-seg", "ui-list"]) {
    assert.ok(shared.includes(name), `ui.css is missing .${name}`)
  }
  assert.deepEqual(classesOf(workCss), [], "a page sheet may not redeclare the component layer; style it through a data attribute or a modifier instead")
  assert.doesNotMatch(uiCss, /\.ui-tick/, "the meter's threshold tick had no caller, so it left with the rest of the hand drawn chart parts")
  const pageClasses = [...new Set([...workCss.matchAll(/\.(observe-[a-z-]+)/g)].map((match) => match[1] ?? ""))]
  assert.ok(pageClasses.length <= 60, `work.css still declares ${pageClasses.length} observe selectors; the page is supposed to lean on the component layer`)
})

test("the observe sections and their counters are borderless, held apart by space", () => {
  const uiCss = read("ui.css")
  const workCss = read("work.css")
  const revampCss = read("revamp.css")
  const block = (css: string, selector: string): string => {
    const at = css.indexOf(`${selector} {`)
    assert.ok(at >= 0, `the sheet declares ${selector}`)
    return css.slice(at, css.indexOf("}", at) + 1)
  }
  const outline = /\bborder(?!-radius)\b/
  const card = block(uiCss, ".ui-card")
  assert.doesNotMatch(card, outline, "a section is not a bordered card")
  assert.doesNotMatch(card, /background/, "and it carries no card ground")
  assert.doesNotMatch(card, /radius/, "nor a card radius")
  assert.doesNotMatch(revampCss, /\.ui-card[^{]*\{[^}]*border-radius/, "the revamp layer adds no radius to the borderless sections")

  const stack = block(workCss, ".observe-stack")
  assert.match(stack, /gap: var\(--space-3\);/, "space separates two data regions")
  assert.doesNotMatch(workCss, /\.observe-stack > (?:section|\.observe-deck)[^{]*\{[^}]*border-top/, "no section draws a lone top border")

  const stat = block(uiCss, ".ui-stat")
  assert.doesNotMatch(stat, outline, "a counter is a stack of label and value, not a boxed card")
  assert.doesNotMatch(stat, /radius/, "and draws no box radius")
  const emphasis = block(uiCss, ".ui-stat[data-emphasis=\"true\"]")
  assert.doesNotMatch(emphasis, outline, "the accent counter keeps its ground without an outline")
  assert.match(emphasis, /background: var\(--accent-soft\);/, "its accent soft ground is what still marks it")
  const tone = block(uiCss, ".ui-stat[data-tone]")
  assert.doesNotMatch(tone, outline, "a series counter drops its top rule too")

  const tile = block(uiCss, ".ui-tile")
  assert.doesNotMatch(tile, outline, "an anomaly tile is a soft ground, not an outlined box")
  assert.match(tile, /background: var\(--surface-soft\);/, "the ground keeps the counters together without a border")
})

test("the shared sheet is loaded before the page sheet, so a page may override a component", () => {
  const html = read("index.html")
  const ui = html.indexOf('<link rel="stylesheet" href="/ui.css" />')
  const work = html.indexOf('<link rel="stylesheet" href="/work.css" />')
  assert.ok(ui > 0, "index.html links ui.css")
  assert.ok(work > ui, "ui.css comes before work.css")
  assert.equal(html.split('/ui.css').length - 1, 1, "and it is linked once")
})
