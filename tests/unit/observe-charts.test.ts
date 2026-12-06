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
  "--series-1": "#0072B2",
  "--series-2": "#C65100",
  "--series-3": "#00865F",
  "--series-4": "#B25C93",
  "--series-5": "#8B5E00",
  "--series-6": "#6A4FB8",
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
  assert.deepEqual(p.ink, ["#111111", "#333333", "#555555", "#777777", "#999999"], "five ink steps, strongest first, and no sixth")
  assert.deepEqual(p.series, ["#0072B2", "#C65100", "#00865F", "#B25C93", "#8B5E00", "#6A4FB8"], "six categorical series hues, read from the stylesheet like every other colour")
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
  assert.deepEqual(spec.data.datasets[0].backgroundColor, ["#111111", "#0071e3"], "the last day is the accent, the rest are one ink")
  assert.match(spec.options.scales.y.title.text, /次/, "the value axis names its unit")
  assert.equal(spec.options.scales.x.title.text, "日期")
  assert.equal(spec.options.plugins.legend.display, false, "the legend is the page's own, so it can print the numbers")
  assert.deepEqual(spec.legend.map((item: any) => item.name), ["2026-11-30", "其他天"])
  assert.deepEqual(spec.legend.map((item: any) => item.value), ["8 次", null])
  assert.match(spec.label, /最高 8 次/)
  assert.match(spec.label, /最近一天 8 次/)
})

test("the day the accent names always keeps its own label, however many days the reply holds", () => {
  const days = Array.from({ length: 14 }, (_value, index) => day(new Date(Date.UTC(2026, 10, 23 + index)).toISOString().slice(0, 10), index + 1))
  const spec = charts.daySpec(days)
  const ticks = spec.options.scales.x.ticks
  assert.deepEqual(spec.data.labels, days.map((entry) => entry.date.slice(5).replace("-", "/")))
  assert.equal(ticks.autoSkip, false, "the chart never decides the labels on its own, so today cannot be the one it drops")
  const shown = spec.data.labels.map((label: string, index: number) => ticks.callback(label, index))
  assert.equal(shown.length, 14, "one tick per day, most of them blank")
  assert.equal(shown[13], "12/06", "the last day carries its date, because the accent bar has no legend of its own on the axis")
  assert.deepEqual(shown.filter((text: string) => text !== ""), ["11/24", "11/26", "11/28", "11/30", "12/02", "12/04", "12/06"], "seven labels, evenly spaced, the newest on the right where the accent bar is")
})

test("a 390px plot drops labels until two of them stop touching, and never drops the newest", () => {
  assert.equal(charts.tickBudget(undefined, 7, 32), 7, "a plot nobody measured keeps the widest budget")
  assert.equal(charts.tickBudget(600, 7, 32), 7, "a wide plot already fits seven dates")
  assert.equal(charts.tickBudget(300, 7, 32), 5, "a phone plot fits five dates with room between them")
  assert.equal(charts.tickBudget(120, 7, 32), 2, "a plot narrower than its own axis still shows both ends")

  const days = Array.from({ length: 14 }, (_value, index) => day(new Date(Date.UTC(2026, 10, 23 + index)).toISOString().slice(0, 10), index + 1))
  const phone = charts.daySpec(days, 300)
  const shown = phone.data.labels.map((label: string, index: number) => phone.options.scales.x.ticks.callback(label, index))
  const labelled = shown.filter((text: string) => text !== "")
  assert.ok(labelled.length <= 5, `a phone plot carried ${labelled.length} dates, and five is what fits between its gutters`)
  assert.equal(shown[13], "12/06", "the newest day keeps its label on a phone too")
  const gap = (300 - 40) / 13
  assert.ok(gap * Math.ceil(14 / 5) >= 32 + 12, "the step leaves at least the label width plus the gap between two dates")

  const runs = Array.from({ length: 10 }, (_value, index) => ({ startedAt: `2026-12-05T17:${String(42 - index).padStart(2, "0")}:00.000Z`, ms: 10000, added: 1, merged: 0, superseded: 0, lessons: 0, error: null }))
  const dream = charts.dreamSpec(runs, 300)
  const stamps = dream.data.labels.map((label: string, index: number) => dream.options.scales.x.ticks.callback(label, index)).filter((text: string) => text !== "")
  assert.equal(stamps.length, 3, "three day-and-clock stamps fit a 390px plot; four would touch")
  assert.equal(stamps[stamps.length - 1], dream.data.labels[9], "and the newest run is one of them")
})

test("a daily bar answers a hover with the date, the calls and the token split", () => {
  const spec = charts.daySpec([day("2026-11-29", 4), day("2026-11-30", 8, { promptTokens: 2_000_000, completionTokens: 500, cachedTokens: 300 })])
  const callbacks = spec.options.plugins.tooltip.callbacks
  assert.equal(callbacks.title([{ dataIndex: 1 }]), "2026-11-30", "the tooltip names the full date, not the short label")
  assert.equal(callbacks.label({ parsed: { y: 8 } }), "8 次", "and the count with its unit")
  assert.deepEqual(callbacks.afterLabel({ dataIndex: 1 }), ["prompt 2.0M", "completion 500", "cached 300"], "the token split rides the same hover")
})

test("the kind split is a bar chart in one ink, because six readable fills do not exist", () => {
  const spec = charts.kindsSpec([
    { kind: "wake", calls: 4484, cacheHitRate: 0.8378 },
    { kind: "dream", calls: 2255, cacheHitRate: null },
  ])
  assert.equal(spec.type, "bar", "a doughnut needs six distinguishable fills; there are five readable inks, so length carries the count instead")
  assert.equal(spec.options.indexAxis, "y", "the kind names read down the side of a horizontal bar")
  assert.deepEqual(spec.data.labels, ["wake", "dream"])
  assert.deepEqual(spec.data.datasets[0].data, [4484, 2255])
  assert.equal(spec.data.datasets[0].backgroundColor, "#111111", "one ink for every bar: the length is the encoding, not the colour")
  assert.equal(spec.options.cutout, undefined, "no doughnut, so no cutout")
  assert.deepEqual(
    spec.legend.map((item: any) => `${item.name} ${item.value}`),
    ["wake 4,484 次 · 66.5% · 命中 83.8%", "dream 2,255 次 · 33.5% · 命中 —"],
    "the legend carries the share the length encodes and the hit rate the bar cannot show",
  )
  assert.equal(spec.legend.every((item: any) => item.color === "#111111"), true, "and every swatch is the same ink, because there is one series")
  assert.equal(spec.options.plugins.tooltip.callbacks.label({ parsed: { x: 4484 }, dataIndex: 0 }), "4,484 次 · 66.5% · 命中 83.8%", "the hover repeats the share in words")
  assert.match(spec.label, /wake 4,484 次 · 66.5%/, "the spoken label is the same sentence, without the picture")
})

test("a kind nobody called is still named, with a dash instead of a share that has no total", () => {
  const spec = charts.kindsSpec([{ kind: "chat", calls: 0, cacheHitRate: null }])
  assert.deepEqual(spec.legend.map((item: any) => `${item.name} ${item.value}`), ["chat 0 次 · 命中 —"], "there is no total to divide by, so there is no share to print")
  assert.deepEqual(spec.data.datasets[0].data, [0])
})

test("the never-recalled doughnut states the share in the middle and both counts in the legend", () => {
  const spec = charts.neverSpec({ memories: 8330, neverRecalled: 7922, neverRecalledRatio: 0.951 })
  assert.deepEqual(spec.data.datasets[0].data, [7922, 408], "the slice that matters is the one the panel is named for")
  assert.deepEqual(spec.data.datasets[0].backgroundColor, ["#0072B2", "#C65100"], "two series, two hues: the strong one is the memory that never arrived")
  assert.equal(spec.center.value, "95.1%")
  assert.equal(spec.center.label, "7,922 / 8,330")
  assert.deepEqual(spec.legend.map((item: any) => `${item.name} ${item.value}`), ["从未进入上下文 7,922 条", "进入过上下文 408 条"])
  assert.equal(spec.options.cutout, "72%")
})

test("the latency bars size the axis to the percentiles, not to a threshold four times their size", () => {
  const spec = charts.lagSpec({ p50Ms: 2.2, p95Ms: null, p99Ms: 73.16, maxMs: 91.1 }, 500)
  assert.equal(spec.options.indexAxis, "y", "the category names read down the side")
  assert.deepEqual(spec.data.labels, ["p50", "p95", "p99", "最大"])
  assert.deepEqual(spec.data.datasets[0].data, [2.2, null, 73.16, 91.1], "a percentile the backend never reported stays a hole, never a zero")
  assert.equal(spec.options.scales.x.suggestedMax, 100, "the axis ends just past the largest percentile, so p50 is a visible bar and not a nought pixel one")
  assert.equal(spec.data.datasets.length, 1, "a 500ms threshold on a 100ms axis would flatten every bar, so it is not drawn inside the range")
  assert.deepEqual(spec.legend.map((item: any) => `${item.name} ${item.value}`), ["p50 2ms", "p95 —", "p99 73ms", "最大 91ms", "阈值 500ms（在 100ms 量程之外）"], "the threshold says where it went instead of vanishing")
  assert.match(spec.label, /阈值 500ms（在 100ms 量程之外）/, "and the spoken label says it too")
  assert.equal(spec.options.scales.x.title.text, "毫秒 (ms)")
})

test("a threshold the data crosses is drawn on the axis it shares with the percentiles", () => {
  const spec = charts.lagSpec({ p50Ms: 2.2, p95Ms: 800, p99Ms: 760, maxMs: 981 }, 200)
  const rule = spec.data.datasets[1]
  assert.equal(rule.type, "line")
  assert.deepEqual(rule.data, [200, 200, 200, 200], "the threshold rides the same axis as the percentiles")
  assert.deepEqual(rule.borderDash, [4, 4])
  assert.equal(rule.borderColor, "#0071e3", "and it is the accent, because it is the one line a reader compares against")
  assert.deepEqual(spec.legend.map((item: any) => `${item.name} ${item.value}`), ["p50 2ms", "p95 800ms", "p99 760ms", "最大 981ms", "阈值 200ms"])
  assert.equal(spec.options.plugins.tooltip.callbacks.label({ dataset: { type: "line" }, parsed: { x: 200 } }), "阈值 200ms")
  assert.equal(spec.options.plugins.tooltip.callbacks.label({ dataset: { type: "bar" }, parsed: { x: 73.16 } }), "73ms")
})

test("the dream chart counts seconds, marks a failed run in the second series colour and names both in its legend", () => {
  const runs = [
    { startedAt: "2026-12-05T17:42:53.100Z", ms: 6410, added: 2, merged: 0, superseded: 0, lessons: 0, error: null },
    { startedAt: "2026-12-04T17:41:53.098Z", ms: 10516, added: 3, merged: 0, superseded: 1, lessons: 2, error: "llm 429" },
  ]
  const spec = charts.dreamSpec(runs)
  assert.deepEqual(spec.data.datasets[0].data, [6.4, 10.5], "milliseconds become seconds a reader can weigh")
  assert.deepEqual(spec.data.datasets[0].backgroundColor, ["#0072B2", "#C65100"], "a run that failed is the second series colour, not the accent a control wears")
  assert.deepEqual(spec.legend.map((item: any) => item.color), ["#0072B2", "#C65100"], "and the legend swatches are the same two colours the bars are")
  assert.deepEqual(spec.data.labels, ["12/05 17:42", "12/04 17:41"], "a run is named by its day and its clock, because ten runs can cross midnight")
  assert.deepEqual(spec.legend.map((item: any) => `${item.name} ${item.value}`), ["正常 1 次", "失败 1 次"])
  assert.equal(spec.options.scales.y.title.text, "耗时（秒）")
  assert.equal(spec.options.scales.x.ticks.callback(spec.data.labels[1], 1), "12/04 17:41", "the newest run keeps its label")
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

test("the number in the middle of a ring is decoration, so a screen reader reads it once", () => {
  const block = charts.chartBlock(() => charts.neverSpec({ memories: 8330, neverRecalled: 7922, neverRecalledRatio: 0.951 }))
  const center = block.children[1].children[1]
  assert.equal(center.className, "observe-chart-center")
  assert.equal(center.getAttribute("aria-hidden"), "true", "the canvas label and the legend already carry these digits")
  assert.equal(block.dataset.shape, "doughnut")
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
