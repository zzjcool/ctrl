import assert from "node:assert/strict"
import { test } from "node:test"
import { loadApp } from "./app-module.ts"

await loadApp()

const target = new URL("../../src/web/public/charts.js", import.meta.url).href
const charts = (await import(target)) as Record<string, any>

const PALETTE: Record<string, string> = {
  "--chart-1": "#111111",
  "--chart-2": "#333333",
  "--chart-3": "#555555",
  "--chart-4": "#777777",
  "--chart-5": "#999999",
  "--chart-6": "#bbbbbb",
  "--chart-accent": "#0071e3",
  "--chart-grid": "#dddddd",
  "--chart-axis": "#888888",
  "--panel": "#fafafa",
  "--fg": "#000000",
  "--fg-body": "#222222",
}

let palette = { ...PALETTE }

const scope = globalThis as unknown as Record<string, unknown>
scope.getComputedStyle = () => ({ getPropertyValue: (name: string) => palette[name] ?? "", fontSize: "12px" })

const settle = async (): Promise<void> => {
  for (let turn = 0; turn < 20; turn += 1) await Promise.resolve()
}

const day = (date: string, calls: number, extra: Record<string, unknown> = {}) => ({ date, calls, promptTokens: 1000, completionTokens: 500, cachedTokens: 100, ...extra })

test("the palette is read from the stylesheet, so a theme switch is a re-read and nothing else", () => {
  const p = charts.palette()
  assert.equal(p.accent, "#0071e3", "the accent comes from --chart-accent")
  assert.deepEqual(p.ink, ["#111111", "#333333", "#555555", "#777777", "#999999", "#bbbbbb"], "six ink steps, strongest first")
  assert.equal(p.grid, "#dddddd")
  assert.equal(p.axis, "#888888")

  palette = { ...PALETTE, "--chart-1": "#eeeeee", "--chart-accent": "#00ff00" }
  const dark = charts.palette()
  assert.equal(dark.ink[0], "#eeeeee", "a dark theme redeclares the same names, so the chart follows without a second table")
  assert.equal(dark.accent, "#00ff00")
  palette = { ...PALETTE }
})

test("the daily bars carry the dates, the calls and the one accent the last day earns", () => {
  const spec = charts.daySpec([day("2026-11-29", 4), day("2026-11-30", 8)])
  assert.equal(spec.type, "bar")
  assert.deepEqual(spec.data.labels, ["11/29", "11/30"], "a date is short enough to read under a bar")
  assert.deepEqual(spec.data.datasets[0].data, [4, 8])
  assert.deepEqual(spec.data.datasets[0].backgroundColor, ["#333333", "#0071e3"], "the last day is the accent, the rest are ink")
  assert.match(spec.options.scales.y.title.text, /次/, "the value axis names its unit")
  assert.equal(spec.options.scales.x.title.text, "日期")
  assert.equal(spec.options.plugins.legend.display, false, "the legend is the page's own, so it can print the numbers")
  assert.deepEqual(spec.legend.map((item: any) => item.name), ["2026-11-30", "其他天"])
  assert.deepEqual(spec.legend.map((item: any) => item.value), ["8 次", null])
  assert.match(spec.label, /最高 8 次/)
  assert.match(spec.label, /最近一天 8 次/)
})

test("a daily bar answers a hover with the date, the calls and the token split", () => {
  const spec = charts.daySpec([day("2026-11-29", 4), day("2026-11-30", 8, { promptTokens: 2_000_000, completionTokens: 500, cachedTokens: 300 })])
  const callbacks = spec.options.plugins.tooltip.callbacks
  assert.equal(callbacks.title([{ dataIndex: 1 }]), "2026-11-30", "the tooltip names the full date, not the short label")
  assert.equal(callbacks.label({ parsed: { y: 8 } }), "8 次", "and the count with its unit")
  assert.deepEqual(callbacks.afterLabel({ dataIndex: 1 }), ["prompt 2.0M", "completion 500", "cached 300"], "the token split rides the same hover")
})

test("the kind doughnut names every slice with its calls and its cache hit rate", () => {
  const spec = charts.kindsSpec([
    { kind: "wake", calls: 4484, cacheHitRate: 0.8378 },
    { kind: "dream", calls: 2255, cacheHitRate: null },
  ])
  assert.equal(spec.type, "doughnut")
  assert.equal(spec.options.cutout, "52%")
  assert.deepEqual(spec.data.datasets[0].data, [4484, 2255])
  assert.deepEqual(spec.legend.map((item: any) => `${item.name} ${item.value}`), ["wake 4,484 次 · 命中 83.8%", "dream 2,255 次 · 命中 —"])
  assert.equal(spec.data.datasets[0].borderColor, "#fafafa", "a slice is separated from its neighbour by the page surface, not by a new colour")
  assert.equal(spec.options.plugins.tooltip.callbacks.label({ parsed: 4484, dataIndex: 0 }), "4,484 次 · 66.5% · 命中 83.8%", "the hover carries the share the angle encodes")
})

test("the never-recalled doughnut states the share in the middle and both counts in the legend", () => {
  const spec = charts.neverSpec({ memories: 8330, neverRecalled: 7922, neverRecalledRatio: 0.951 })
  assert.deepEqual(spec.data.datasets[0].data, [7922, 408], "the slice that matters is the one the panel is named for")
  assert.deepEqual(spec.data.datasets[0].backgroundColor, ["#333333", "#bbbbbb"], "the strong ink is the memory that never arrived, the faint one is the rest")
  assert.equal(spec.center.value, "95.1%")
  assert.equal(spec.center.label, "7,922 / 8,330")
  assert.deepEqual(spec.legend.map((item: any) => `${item.name} ${item.value}`), ["从未进入上下文 7,922 条", "进入过上下文 408 条"])
  assert.equal(spec.options.cutout, "72%")
})

test("the latency bars put each percentile on a millisecond axis and draw the threshold as a dashed line", () => {
  const spec = charts.lagSpec({ p50Ms: 2.2, p95Ms: null, p99Ms: 73.16, maxMs: 91.1 }, 500)
  assert.equal(spec.options.indexAxis, "y", "the category names read down the side")
  assert.deepEqual(spec.data.labels, ["p50", "p95", "p99", "最大"])
  assert.deepEqual(spec.data.datasets[0].data, [2.2, null, 73.16, 91.1], "a percentile the backend never reported stays a hole, never a zero")
  const rule = spec.data.datasets[1]
  assert.equal(rule.type, "line")
  assert.deepEqual(rule.data, [500, 500, 500, 500], "the threshold rides the same axis as the percentiles")
  assert.deepEqual(rule.borderDash, [4, 4])
  assert.equal(rule.borderColor, "#0071e3", "and it is the accent, because it is the one line a reader compares against")
  assert.equal(spec.options.scales.x.title.text, "毫秒 (ms)")
  assert.deepEqual(spec.legend.map((item: any) => `${item.name} ${item.value}`), ["p50 2ms", "p95 —", "p99 73ms", "最大 91ms", "阈值 500ms"])
  assert.equal(spec.options.plugins.tooltip.callbacks.label({ dataset: { type: "line" }, parsed: { x: 500 } }), "阈值 500ms")
  assert.equal(spec.options.plugins.tooltip.callbacks.label({ dataset: { type: "bar" }, parsed: { x: 73.16 } }), "73ms")
})

test("the dream chart counts seconds, marks a failed run in the accent and names both in its legend", () => {
  const runs = [
    { startedAt: "2026-12-05T17:42:53.100Z", ms: 6410, added: 2, merged: 0, superseded: 0, lessons: 0, error: null },
    { startedAt: "2026-12-05T17:41:53.098Z", ms: 10516, added: 3, merged: 0, superseded: 1, lessons: 2, error: "llm 429" },
  ]
  const spec = charts.dreamSpec(runs)
  assert.deepEqual(spec.data.datasets[0].data, [6.4, 10.5], "milliseconds become seconds a reader can weigh")
  assert.deepEqual(spec.data.datasets[0].backgroundColor, ["#333333", "#0071e3"], "a run that failed is the accent bar")
  assert.deepEqual(spec.legend.map((item: any) => `${item.name} ${item.value}`), ["正常 1 次", "失败 1 次"])
  assert.equal(spec.options.scales.y.title.text, "耗时（秒）")
  assert.equal(spec.options.plugins.tooltip.callbacks.label({ parsed: { y: 10.5 } }), "10.5 秒")
  assert.deepEqual(spec.options.plugins.tooltip.callbacks.afterLabel({ dataIndex: 1 }), ["新增 3 · 合并 0 · 替代 1 · 教训 2", "llm 429"])
})

test("a chart block is one canvas with a spoken label, its own title and a legend that carries the numbers", () => {
  const block = charts.chartBlock(() => charts.lagSpec({ p50Ms: 2, p95Ms: 31, p99Ms: 73, maxMs: 91 }, 500))
  assert.equal(block.dataset.size, "mid")
  assert.equal(block.dataset.shape, "bars")
  const canvas = block.children[1].children[0]
  assert.equal(canvas.tagName, "CANVAS")
  assert.equal(canvas.getAttribute("role"), "img", "a canvas is one image, so a screen reader reads one sentence instead of a string of axis digits")
  assert.match(String(canvas.getAttribute("aria-label")), /p50 2ms/)
  assert.equal(block.children[0].textContent, "事件循环卡顿分位 vs 阈值", "the chart says what it is")
  const legend = block.children[2]
  assert.equal(legend.className, "observe-legend")
  assert.equal(legend.children.length, 5, "every percentile and the threshold")
})

test("a chart that never loaded says so instead of leaving an empty box", async () => {
  const block = charts.chartBlock(() => charts.daySpec([day("2026-11-30", 8)]))
  charts.flushCharts()
  const { tick } = await import("./app-module.ts")
  tick(9000)
  await settle()
  const notes = block.children.filter((child: any) => child.className === "observe-chart-note")
  assert.deepEqual(notes.map((note: any) => note.textContent), [charts.CHART_MISSING_NOTE])
  assert.equal(block.dataset.state, "missing")
})

test("the library is fetched from the vendored path, once, and only the global it publishes is used", () => {
  assert.equal(charts.CHART_SRC, "/vendor/chartjs/chart.umd.min.js")
  assert.equal(charts.CHART_TIMEOUT_MS, 8000)
  const source = String(charts.chartScript)
  assert.match(source, /globalThis\.Chart/, "the loader hands back the global the vendored bundle publishes")
  assert.match(source, /addEventListener\("load"/)
})
