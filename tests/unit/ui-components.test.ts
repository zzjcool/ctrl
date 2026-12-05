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
    "barChart",
    "cardSection",
    "dataRow",
    "dotOf",
    "fillBar",
    "fold",
    "levelOf",
    "meterBar",
    "metricRow",
    "ring",
    "scaleBar",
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

  const meter = ui.meterBar({ percent: 56.7, tick: true, direction: "below" })
  assert.equal(meter.className, "ui-track")
  assert.equal(meter.dataset.direction, "below")
  assert.equal(kids(meter)[0]?.className, "ui-fill")
  assert.equal(kids(meter)[0]?.style?.width, "56.7%")
  assert.equal(kids(meter)[1]?.className, "ui-tick")

  const stacked = ui.stackedBar({ segments: [{ tone: "a", percent: 30, title: "prompt 3" }, { tone: "b", percent: 70 }] })
  assert.equal(kids(stacked).length, 2)
  assert.equal(kids(stacked)[1]?.dataset.tone, "b")

  assert.deepEqual(kids(ui.fillBar({ percent: 20, whisker: 40 })).map((child) => child.className), ["ui-whisker", "ui-fill"])
  assert.equal(ui.fillBar({ percent: 20, size: "thin" }).dataset.size, "thin")
})

test("a row takes any visual, and the chart, the ring, the tiles and the section reuse the same atoms", () => {
  const meter = ui.meterBar({ percent: 56.7, tick: true })
  const row = ui.dataRow({ label: "dream", value: "5", visual: meter, labelSize: "mid" })
  const rowKids = kids(row)
  assert.equal(row.className, "ui-row")
  assert.equal(rowKids[0]?.className, "ui-row-label")
  assert.equal(rowKids[0]?.dataset.size, "mid")
  assert.equal(rowKids[1], meter)
  assert.equal(rowKids[2]?.className, "ui-row-value is-mono")
  assert.equal(kids(ui.dataRow({ label: "审计", value: "80%", visual: meter, dot: "warn" }))[0]?.className, "ui-dot", "a state dot is the shared one, not a second span")

  const chart = ui.barChart({ series: [{ percent: 50 }, { percent: 100, highlight: true, level: "fail" }], axis: [{ text: "4" }, { text: "8", highlight: true }] })
  assert.equal(chart.className, "ui-chart")
  const bars = kids(kids(chart)[0]).filter((child) => child.className === "ui-bars")
  assert.equal(kids(bars[0]!).length, 2)
  assert.equal(kids(kids(bars[0]!)[1]!)[0]?.style?.height, "100%")
  assert.equal(flat(kids(kids(chart)[1]!)![1]), "8")

  const share = ui.ring({ percent: 25, value: "25.0%", label: "从未进入上下文", level: "warn" })
  assert.equal(share.className, "ui-ring")
  assert.equal(kids(share).length, 2)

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

  const scale = ui.scaleBar({ marks: [10, 50], threshold: 80, zone: 80 })
  assert.deepEqual(kids(scale).map((child) => child.className), ["ui-scale-zone", "ui-scale-mark", "ui-scale-mark", "ui-scale-mark"])
  assert.equal(kids(scale)[3]?.dataset.limit, "true")

  assert.equal(kids(ui.uiList({ rows: [row] })).length, 1)
})

test("the observe page draws with the shared components instead of a private copy", () => {
  const observeJs = read("observe.js")
  assert.match(observeJs, /from "\.\/ui\.js"/)
  assert.match(observeJs, /from "\.\/format\.js"/, "the formatters are the shared ones")
  for (const name of ["statCard", "dataRow", "stackedBar", "fillBar", "meterBar", "barChart", "ring", "tileGrid", "fold", "metricRow", "scaleBar", "uiList", "dotOf"]) {
    assert.match(observeJs, new RegExp(`\\b${name}\\b`), `observe.js does not reach ${name}`)
  }
  for (const privateName of ["svgNode", "stackBar", "trackBar", "progressRow", "statCard", "distRow", "funnelRow", "ringOf", "dreamCell", "tileOf", "foldOf", "readRow", "opRow", "diskRow", "miniCell", "miniRow", "rulerOf", "axisOf", "tokenOf"]) {
    assert.doesNotMatch(observeJs, new RegExp(`function ${privateName}\\(`), `observe.js re-implements ${privateName}`)
  }
  assert.doesNotMatch(observeJs, /createElementNS/, "the ring's svg comes from the component, not from the page")
})

test("the shared classes live in ui.css, and the page sheet keeps only its own", () => {
  const workCss = read("work.css")
  const uiCss = read("ui.css")
  const shared = classesOf(uiCss)
  assert.ok(shared.length >= 25, `ui.css declares ${shared.length} component classes`)
  for (const name of ["ui-card", "ui-stat", "ui-row", "ui-track", "ui-fill", "ui-stack", "ui-bar", "ui-ring", "ui-tile", "ui-fold", "ui-dot", "ui-scale"]) {
    assert.ok(shared.includes(name), `ui.css is missing .${name}`)
  }
  assert.deepEqual(classesOf(workCss), [], "a page sheet may not redeclare the component layer; style it through a data attribute or a modifier instead")
  const pageClasses = [...new Set([...workCss.matchAll(/\.(observe-[a-z-]+)/g)].map((match) => match[1] ?? ""))]
  assert.ok(pageClasses.length <= 30, `work.css still declares ${pageClasses.length} observe selectors; the page is supposed to lean on the component layer`)
})

test("the shared sheet is loaded before the page sheet, so a page may override a component", () => {
  const html = read("index.html")
  const ui = html.indexOf('<link rel="stylesheet" href="/ui.css" />')
  const work = html.indexOf('<link rel="stylesheet" href="/work.css" />')
  assert.ok(ui > 0, "index.html links ui.css")
  assert.ok(work > ui, "ui.css comes before work.css")
  assert.equal(html.split('/ui.css').length - 1, 1, "and it is linked once")
})

test("a long axis keeps one slot per bar but only labels the ones that fit", () => {
  const ticks = Array.from({ length: 14 }, (_, index) => ({ text: String(1000 + index), highlight: index === 13 }))
  const chart = ui.barChart({ series: ticks.map((tick) => ({ percent: 50, highlight: tick.highlight })), axis: ticks })
  const slots = chart.querySelectorAll(".ui-axis-value")
  assert.equal(slots.length, 14, "one slot per bar keeps every label under its own bar")
  const labelled = [...slots].filter((slot) => (slot.textContent ?? "") !== "")
  assert.ok(labelled.length <= 6, `only ${labelled.length} labels are painted, so they cannot collide`)
  assert.equal(slots[0].textContent, "1000", "the first bar keeps its label")
  assert.equal(slots[13].textContent, "1013", "the last bar keeps its label")
  assert.match(slots[13].className, /is-highlight/, "the highlighted bar keeps its emphasis")
})

test("the axis numbers are decorative and each bar carries the data a reader hears", () => {
  const chart = ui.barChart({
    series: [{ percent: 40, title: "2026-12-01 · 665 次" }, { percent: 90, title: "2026-12-02 · 950 次", highlight: true }],
    axis: [{ text: "665" }, { text: "950", highlight: true }],
  })
  const axis = kids(chart).find((child) => child.className === "ui-axis")
  assert.equal(axis?.getAttribute("aria-hidden"), "true", "adjacent axis numbers would otherwise be read as one digit string")
  const bars = kids(kids(chart)[0]).filter((child) => child.className === "ui-bars")
  const first = kids(bars[0]!)[0]!
  assert.equal(first.getAttribute("aria-label"), "2026-12-01 · 665 次", "the bar itself says what it stands for")
  assert.equal(first.getAttribute("role"), "img")
})
