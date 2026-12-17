import assert from "node:assert/strict"
import { test } from "node:test"
import { loadApp } from "./app-module.ts"

process.env.TZ = "Asia/Shanghai"

await loadApp()

const target = new URL("../../src/web/public/charts.js", import.meta.url).href
const charts = (await import(target)) as Record<string, any>
const trendChart = (await import(new URL("../../src/web/public/trend-chart.js", import.meta.url).href)) as Record<string, any>

const PALETTE: Record<string, string> = {
  "--chart-bar": "#4d86d0",
  "--chart-bar-strong": "#003f7f",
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
  assert.deepEqual(p.bar, "#4d86d0", "a single series chart reads its own bar colour, not a step of text ink")
  assert.equal(p.barStrong, "#003f7f", "and the one bar that matters is the strong level of the same hue")
  assert.deepEqual(p.series, ["#0072B2", "#C65100", "#00865F", "#B25C93", "#8B5E00", "#6A4FB8"], "six categorical series hues, read from the stylesheet like every other colour")
  assert.equal(p.grid, "#dddddd")
  assert.equal(p.axis, "#888888")

  palette = { ...PALETTE, "--chart-bar": "#eeeeee", "--chart-accent": "#00ff00" }
  const dark = charts.palette()
  assert.equal(dark.bar, "#eeeeee", "a dark theme redeclares the same names, so the chart follows without a second table")
  assert.equal(dark.accent, "#00ff00")
  palette = { ...PALETTE }
})

test("the daily bars carry the dates, the calls and the one accent the last day earns", () => {
  const spec = charts.daySpec([day("2026-11-29", 4), day("2026-11-30", 8)])
  assert.equal(spec.type, "bar")
  assert.deepEqual(spec.data.labels, ["11/29", "11/30"], "a date is short enough to read under a bar")
  assert.deepEqual(spec.data.datasets[0].data, [4, 8])
  assert.deepEqual(spec.data.datasets[0].backgroundColor, ["#4d86d0", "#003f7f"], "the last day is the strong level of the bar hue, the rest are the quiet level of the same hue")
  assert.equal(spec.options.scales.y.title, undefined, "no axis title: the chart title already says 每日调用次数")
  assert.equal(spec.options.scales.y.ticks.callback(1200), "1,200 次", "the unit rides the tick label instead")
  assert.equal(spec.options.scales.x.title, undefined, "and the date axis needs no title either: 11/29 is a date on its face")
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
})

test("a daily bar answers a hover with the date, the calls and the token split", () => {
  const spec = charts.daySpec([day("2026-11-29", 4), day("2026-11-30", 8, { promptTokens: 2_000_000, completionTokens: 500, cachedTokens: 300 })])
  const callbacks = spec.options.plugins.tooltip.callbacks
  assert.equal(callbacks.title([{ dataIndex: 1 }]), "2026-11-30", "the tooltip names the full date, not the short label")
  assert.equal(callbacks.label({ parsed: { y: 8 } }), "8 次", "and the count with its unit")
  assert.deepEqual(callbacks.afterLabel({ dataIndex: 1 }), ["输入 prompt 2.0M", "输出 completion 500", "缓存命中 0.0%"], "the token split rides the same hover, with cached stated as a share of the input and not as a third bucket")
})

test("the kind split is a bar chart in one colour, because six readable fills do not exist", () => {
  const spec = charts.kindsSpec([
    { kind: "wake", calls: 4484, cacheHitRate: 0.8378 },
    { kind: "turn", calls: 2255, cacheHitRate: null },
  ])
  assert.equal(spec.type, "bar", "a doughnut needs six distinguishable fills and one series has one, so length carries the count instead")
  assert.equal(spec.options.indexAxis, "y", "the kind names read down the side of a horizontal bar")
  assert.deepEqual(spec.data.labels, ["唤醒 wake", "回合 turn"], "the axis names each kind in Chinese and keeps the term a reader can grep for")
  assert.deepEqual(spec.data.datasets[0].data, [4484, 2255])
  const fill = spec.data.datasets[0].backgroundColor
  assert.equal(fill({ dataIndex: 0 }), "#4d86d0", "one colour for every bar: the length is the encoding, not the colour")
  assert.equal(fill({ dataIndex: 1 }), "#4d86d0", "and no bar is quiet until a reader points at a legend row")
  assert.equal(spec.options.cutout, undefined, "no doughnut, so no cutout")
  assert.deepEqual(
    spec.legend.map((item: any) => `${item.name} ${item.value}`),
    ["唤醒 wake 4,484 次 · 66.5% · 命中 83.8%", "回合 turn 2,255 次 · 33.5% · 命中 —"],
    "the legend carries the share the length encodes and the hit rate the bar cannot show",
  )
  assert.equal(spec.legend.every((item: any) => item.color === "#4d86d0"), true, "and every swatch is the same colour, because there is one series")
  assert.equal(spec.options.plugins.tooltip.callbacks.label({ parsed: { x: 4484 }, dataIndex: 0 }), "4,484 次 · 66.5% · 命中 83.8%", "the hover repeats the share in words")
  assert.match(spec.label, /wake 4,484 次 · 66.5%/, "the spoken label is the same sentence, without the picture")
})

test("a kind nobody called is still named, with a dash instead of a share that has no total", () => {
  const spec = charts.kindsSpec([{ kind: "chat", calls: 0, cacheHitRate: null }])
  assert.deepEqual(spec.legend.map((item: any) => `${item.name} ${item.value}`), ["chat 0 次 · 命中 —"], "there is no total to divide by, so there is no share to print")
  assert.deepEqual(spec.data.datasets[0].data, [0])
})

test("hovering a legend row quiets every other kind and leaves the pointed one at full colour", () => {
  const state = { index: -1 }
  const spec = charts.kindsSpec(
    [
      { kind: "wake", calls: 4484, cacheHitRate: 0.8378 },
      { kind: "turn", calls: 2255, cacheHitRate: null },
    ],
    state,
  )
  const fill = spec.data.datasets[0].backgroundColor
  assert.equal(fill({ dataIndex: 0 }), "#4d86d0")
  state.index = 1
  assert.equal(fill({ dataIndex: 1 }), "#4d86d0", "the pointed bar keeps the colour it had")
  assert.equal(fill({ dataIndex: 0 }), "#d4e0f1", "the rest step back to 22% of the bar colour over the panel, so the row a reader points at is the only full bar")
  state.index = -1
  assert.equal(fill({ dataIndex: 0 }), "#4d86d0", "and letting go restores every bar")
})

test("a legend row answers a pointer with the index it stands for, and letting go answers -1", () => {
  const seen: number[] = []
  const legend = charts.legendOf([{ name: "wake", value: "1 次" }, { name: "turn", value: "2 次" }], { emphasis: (index: number) => seen.push(index) })
  const rows = legend.children as any[]
  rows[1].handlers.get("mouseenter")[0]()
  rows[1].handlers.get("mouseleave")[0]()
  assert.deepEqual(seen, [1, -1], "the row names its own series and never its neighbour's")
  assert.deepEqual(rows.map((row: any) => row.dataset.series), ["0", "1"], "every row carries the series it points at, so the wiring is visible in the markup too")
  const plain = charts.legendOf([{ name: "wake", value: "1 次" }])
  assert.equal((plain.children as any[])[0].handlers.get("mouseenter"), undefined, "a legend nobody asked to wire stays inert")
})

test("a chart block hands its legend the state the chart itself reads", () => {
  let shared: any = null
  const block = charts.chartBlock((_width: number, state: any) => {
    shared = state
    return charts.kindsSpec([{ kind: "wake", calls: 3, cacheHitRate: null }], state)
  })
  assert.equal(shared.index, -1, "the block builds one state object and passes it to the spec")
  const legend = block.children[2]
  const row = (legend.children as any[])[0]
  assert.equal(typeof row.handlers.get("mouseenter")[0], "function", "the legend is wired to that same state, whether or not a chart has been drawn yet")
  row.handlers.get("mouseenter")[0]()
  assert.equal(shared.index, 0, "and pointing at it moves the state the next repaint reads")
  row.handlers.get("mouseleave")[0]()
  assert.equal(shared.index, -1, "letting go moves it back")
})

test("the latency bars stand on a log axis, because p50 and p99 are thirty four times apart", () => {
  const spec = charts.lagSpec({ p50Ms: 2.2, p95Ms: null, p99Ms: 73.16, maxMs: 91.1 }, 500)
  const axis = spec.options.scales.x
  assert.equal(spec.options.indexAxis, "y", "the category names read down the side")
  assert.deepEqual(spec.data.labels, ["p50", "p95", "p99", "最大"])
  assert.equal(axis.type, "logarithmic", "a linear axis draws a 2ms p50 beside a 91ms maximum as a sliver")
  assert.equal(axis.min, 0.1, "a log axis has no zero, so the floor is 0.1ms")
  assert.equal(axis.max, 100, "the axis stops at the decade above the largest percentile")
  assert.equal(axis.beginAtZero, undefined, "nothing can begin at zero on a log axis")
  assert.equal(charts.CHART_LAG_FLOOR, 0.1, "and the floor is the constant the label and the tooltip quote")
  assert.deepEqual(spec.data.datasets[0].data, [2.2, null, 73.16, 91.1], "a percentile the backend never reported stays a hole, never a zero")
  const decades = [0.1, 0.2, 0.5, 1, 2, 3, 5, 10, 20, 50, 100]
  const built = { ticks: decades.map((value: number) => ({ value })) }
  axis.afterBuildTicks(built)
  assert.deepEqual(built.ticks.map((tick: any) => tick.value), [0.1, 1, 10, 100], "the minor ticks are dropped before the axis lays them out, so the five labels never have to rotate")
  assert.equal(axis.title, undefined, "no axis title: the log scale is stated in the chart title instead")
  assert.equal(spec.title, "事件循环卡顿分位 vs 阈值 · 对数刻度", "which is where a reader learns the axis is not linear")
  assert.deepEqual(
    decades.map((value: number) => axis.ticks.callback(value)),
    ["0.1ms", "", "", "1ms", "", "", "", "10ms", "", "", "100ms"],
    "the decades are the only labels, and every label carries its own unit instead of an axis title",
  )
  assert.deepEqual(spec.legend.map((item: any) => `${item.name} ${item.value}`), ["p50 2ms", "p95 —", "p99 73ms", "最大 91ms", "阈值 500ms（在 100ms 量程之外）"], "the threshold says where it went instead of vanishing")
  assert.equal(spec.data.datasets.length, 1, "a 500ms threshold above the 100ms ceiling is not drawn inside the range")
  assert.match(spec.label, /横轴毫秒对数刻度 0.1ms 到 100ms/, "the spoken label carries the same scale")
  assert.match(spec.label, /低于 0.1ms 按 0.1ms 计/, "and the floor rule, because a bar cannot start at zero")
  assert.match(spec.label, /阈值 500ms（在 100ms 量程之外）/, "and where the threshold went")
})

test("a threshold the data crosses rides the log axis as a dashed rule", () => {
  const spec = charts.lagSpec({ p50Ms: 2.1, p95Ms: 68, p99Ms: 163, maxMs: 219 }, 500)
  const axis = spec.options.scales.x
  assert.equal(axis.max, 1000, "the ceiling is the decade the live percentiles sit under, and 500ms is inside it")
  const rule = spec.data.datasets[1]
  assert.equal(rule.type, "line")
  assert.deepEqual(rule.data, [500, 500, 500, 500], "the threshold rides the same axis as the percentiles")
  assert.deepEqual(rule.borderDash, [4, 4])
  assert.equal(rule.borderColor, "#0071e3", "and it is the accent, because it is the one line a reader compares against")
  assert.deepEqual(spec.legend.map((item: any) => `${item.name} ${item.value}`), ["p50 2ms", "p95 68ms", "p99 163ms", "最大 219ms", "阈值 500ms"])
  assert.deepEqual(spec.data.datasets[0].data, [2.1, 68, 163, 219], "a percentile above the floor is plotted as itself, never rounded to a tick")
})

test("a percentile under the floor is drawn at the floor and told in milliseconds, not in log coordinates", () => {
  const spec = charts.lagSpec({ p50Ms: 0, p95Ms: 0.04, p99Ms: 12.6, maxMs: 40 }, 500)
  const label = spec.options.plugins.tooltip.callbacks.label
  assert.deepEqual(spec.data.datasets[0].data, [0.1, 0.1, 12.6, 40], "a 0ms p50 cannot sit on a log axis, so it is drawn at the floor and nothing below it")
  assert.deepEqual(
    spec.legend.map((item: any) => `${item.name} ${item.value}`),
    ["p50 0ms", "p95 0ms", "p99 13ms", "最大 40ms", "阈值 500ms（在 100ms 量程之外）"],
    "the legend keeps the measured number: the floor is the drawing, not the reading",
  )
  assert.equal(label({ dataset: { type: "bar" }, dataIndex: 2 }), "13ms", "a hover answers in whole milliseconds")
  assert.equal(label({ dataset: { type: "bar" }, dataIndex: 1 }), "0ms（低于 0.1ms，按 0.1ms 计）", "and says so when the bar is a floor and not a measurement")
  assert.equal(label({ dataset: { type: "line" }, dataIndex: 0 }), "阈值 500ms")
  assert.equal(label({ dataset: { type: "bar" }, dataIndex: 3 }), "40ms", "a percentile over the floor is the number the backend sent")
})

test("a percentile the backend never reported is a hole and a dash, on the axis and in the hover", () => {
  const spec = charts.lagSpec({ p50Ms: null, p95Ms: null, p99Ms: null, maxMs: null }, 500)
  assert.deepEqual(spec.data.datasets[0].data, [null, null, null, null], "no sample is no bar, never a bar at the floor")
  assert.equal(spec.options.scales.x.max, 1, "an empty chart still keeps a decade wide enough to draw a floor")
  assert.equal(spec.options.plugins.tooltip.callbacks.label({ dataset: { type: "bar" }, dataIndex: 0 }), "—", "an empty bucket answers with a dash")
})

test("the axis bounds stay in milliseconds even when the ceiling is a full second", () => {
  const spec = charts.lagSpec({ p50Ms: 2.1, p95Ms: 66, p99Ms: 159, maxMs: 529 }, 500)
  assert.equal(spec.options.scales.x.max, 1000, "a 529ms maximum lands in the 1000ms decade")
  assert.match(spec.label, /横轴毫秒对数刻度 0.1ms 到 1000ms/, "one unit all the way through: the axis is milliseconds, never seconds")
  assert.doesNotMatch(spec.label, /\d\.\ds/, "no clause of the axis sentence switches unit halfway")
})

test("a machine metric is a time line in one hue, and a reading the server did not send is a hole", () => {
  const at = ["2026-12-13T06:30:01.000Z", "2026-12-13T06:30:02.000Z", null, "2026-12-13T06:30:04.000Z"]
  const spec = charts.trendSpec({ title: "CPU · 近 60 秒", kind: "percent", min: 0, max: 100, at, lines: [{ name: "CPU", values: [12.5, null, null, 33.3] }] })
  assert.equal(spec.type, "line", "a trend is a line: the samples arrive in time order")
  assert.equal(spec.size, "flat", "a machine metric is the line plot whose height follows its card")
  assert.deepEqual(spec.data.datasets[0].data, [{ x: Date.parse(String(at[0])), y: 12.5 }, { x: Date.parse(String(at[1])), y: null }, { x: null, y: null }, { x: Date.parse(String(at[3])), y: 33.3 }], "a reading the server did not send stays a hole, never a zero, and every point carries its own instant")
  assert.equal(spec.data.datasets[0].borderColor, "#003f7f", "one series, one hue: --chart-bar-strong, never the text ink")
  assert.equal(spec.data.datasets[0].backgroundColor, undefined, "and no fill, so the line never reads as a colour block")
  assert.equal(spec.data.datasets[0].fill, false)
  assert.equal(spec.data.datasets[0].borderWidth, 1.5, "a hairline curve, not a bar's weight")
  assert.equal(spec.data.datasets[0].borderJoinStyle, "round")
  assert.equal(spec.data.datasets[0].cubicInterpolationMode, "monotone", "the curve is smoothed without inventing peaks between two samples")
  assert.equal(spec.data.datasets[0].pointRadius, 0, "two samples are a line and draw no dots of their own")
  assert.equal(spec.data.datasets[0].spanGaps, false, "a gap is drawn as a gap, not bridged into a number that never happened")
  assert.deepEqual(spec.legend, [], "the header row holds the reading, so a one line chart needs no legend")
  assert.equal(spec.data.labels, undefined, "the x axis is time, not a row of label slots")
  assert.equal(spec.options.scales.x.type, "time", "Chart.js time scale maps every sample by its own epoch timestamp")
  assert.equal(spec.options.scales.x.time.tooltipFormat, "yyyy-MM-dd HH:mm:ss", "the official date-fns adapter owns time formatting")
  assert.equal(spec.options.scales.x.min, Date.parse(String(at[0])), "a frame with no window spans its own timestamps")
  assert.equal(spec.options.scales.x.max, Date.parse(String(at[3])), "so the newest point lands on the right edge")
  assert.equal(spec.options.scales.x.display, false, "the axis draws no text: the number is in the header row above it")
  assert.equal(spec.options.scales.y.display, true, "the scale is named on the plot, so a reader knows what the line is measured against")
  assert.equal(spec.options.scales.y.title, undefined, "and no axis title either")
  assert.equal(spec.options.scales.y.min, 0, "cpu is a percent, so its floor is zero")
  assert.equal(spec.options.scales.y.max, 100, "and its ceiling is a hundred, not the window's peak")
  assert.equal(spec.empty, false)
  assert.match(spec.label, /折线图：CPU · 近 60 秒，最近 33\.3%/u, "the spoken label is the same sentence, without the picture")
  assert.equal(spec.options.plugins.tooltip.callbacks.title([{ parsed: { x: Date.parse(String(at[0])) } }]), "2026-12-13 14:30:01", "the hover names the sample's own instant")
})

test("a fixed window keeps the axis at the chosen span and draws short data from the right edge", () => {
  const to = Date.parse("2026-12-13T07:00:00.000Z")
  const from = to - 3_600_000
  const first = to - 9 * 60_000
  const at = Array.from({ length: 541 }, (_value, index) => new Date(first + index * 1_000).toISOString())
  const spec = charts.trendSpec({ title: "CPU · 近 1 小时", kind: "percent", min: 0, max: 100, window: { from, to }, at, lines: [{ name: "CPU", values: at.map((_at, index) => index) }] })
  assert.equal(spec.options.scales.x.min, from, "the left bound is the whole hour before the newest sample, not the first sample")
  assert.equal(spec.options.scales.x.max, to, "the right bound is the newest sample")
  const data = spec.data.datasets[0].data
  assert.deepEqual(data[0], { x: first, y: 0 }, "the oldest sample stays at its true instant")
  assert.deepEqual(data[data.length - 1], { x: to, y: 540 }, "and the newest sits on the right edge")
  assert.equal((data[0].x - from) / (to - from), 51 / 60, "nine minutes of samples occupy only the right ninth, leaving the left empty")
  const full = charts.trendSpec({ title: "CPU · 近 1 小时", kind: "percent", min: 0, max: 100, window: { from, to }, at: Array.from({ length: 3_600 }, (_value, index) => new Date(from + index * 1_000).toISOString()), lines: [{ name: "CPU", values: Array.from({ length: 3_600 }, () => 10) }] })
  assert.equal(full.data.datasets[0].data[0].x, from, "a full hour starts on the left edge")
  assert.equal(full.data.datasets[0].data[3_599].x, to - 1_000, "and its newest point sits one sample before the latest instant")
  const shortAt = Array.from({ length: 121 }, (_value, index) => new Date(to - (120 - index) * 1_000).toISOString())
  const five = charts.trendSpec({ title: "CPU · 近 5 分钟", kind: "percent", min: 0, max: 100, window: { from: to - 300_000, to }, at: shortAt, lines: [{ name: "CPU", values: shortAt.map(() => 10) }] })
  assert.equal((five.data.datasets[0].data[0].x - (to - 300_000)) / 300_000, 3 / 5, "the narrow window counts two minutes of samples as the right three fifths")
  const single = charts.trendSpec({ title: "CPU · 近 1 小时", kind: "percent", min: 0, max: 100, window: { from, to }, at: [new Date(to).toISOString()], lines: [{ name: "CPU", values: [42] }] })
  assert.deepEqual(single.data.datasets[0].data, [{ x: to, y: 42 }], "one sample still sits on the right edge")
  assert.equal(single.options.scales.x.min, from, "and the window is still the whole hour")
  const none = charts.trendSpec({ title: "CPU · 近 1 小时", kind: "percent", min: 0, max: 100, window: { from, to }, at: [], lines: [{ name: "CPU", values: [] }] })
  assert.equal(none.empty, true, "no sample is an empty chart, never a line on the left edge")
  assert.equal(none.options.scales.x.min, from, "and the empty chart keeps the chosen window")
})

test("a hover only reaches a sample under the pointer, and names that sample's instant", () => {
  const at = ["2026-12-13T06:30:01.000Z", "2026-12-13T06:30:02.000Z"]
  const spec = charts.trendSpec({ title: "CPU · 近 1 小时", kind: "percent", min: 0, max: 100, window: { from: Date.parse("2026-12-13T06:00:00.000Z"), to: Date.parse("2026-12-13T06:30:02.000Z") }, at, lines: [{ name: "CPU", values: [12.5, 20] }] })
  assert.equal(spec.options.interaction.mode, "x", "the hover is picked by the pointer's own time, not by a row index")
  assert.equal(spec.options.interaction.intersect, false, "and it does not require the pointer to touch the line itself")
  assert.equal(spec.data.datasets[0].pointHitRadius, charts.CHART_TREND_SNAP, "only a sample a few pixels from the pointer answers, so the empty left of the curve shows no reading")
  const filter = spec.options.plugins.tooltip.filter
  const item = (x: number, caretX: number) => ({ chart: { tooltip: { _eventPosition: { x: caretX } } }, element: { x } })
  const near = [item(100, 120), item(101, 120), item(140, 120)]
  assert.deepEqual(near.filter((entry, index, all) => filter(entry, index, all)), [item(101, 120)], "a dense window answers with the one closest sample, not every neighbor in reach")
  const pair = [item(100, 100), item(100, 100)]
  assert.equal(pair.filter((entry, index, all) => filter(entry, index, all)).length, 2, "two lines at the same instant both stay in the hover")
  assert.equal(spec.options.plugins.tooltip.callbacks.title([{ parsed: { x: Date.parse(String(at[1])) } }]), "2026-12-13 14:30:02", "the hover names the sample's own instant")
})

test("the y axis draws its own light grid and reads its ticks in each metric's own unit", () => {
  const cpu = charts.trendSpec({ title: "CPU · 近 60 秒", kind: "percent", min: 0, max: 100, at: [], lines: [{ name: "CPU", values: [] }] })
  assert.equal(cpu.plugins, undefined, "the scale draws the grid now, so no inline plugin is installed")
  assert.equal(cpu.options.scales.y.display, true)
  assert.equal(cpu.options.scales.y.grid.color, "#dddddd", "grid hairlines come from --chart-grid")
  assert.equal(cpu.options.scales.y.grid.drawTicks, false, "no little tick marks beside the hairlines")
  assert.equal(cpu.options.scales.y.ticks.color, "#888888", "tick labels come from --chart-axis")
  assert.equal(cpu.options.scales.y.ticks.callback(50), "50%")
  assert.equal(cpu.options.scales.y.ticks.autoSkip, false, "every tick the step picks is drawn, never skipped into an uneven ladder")
  const stepped = charts.trendSpec({ title: "CPU · 近 60 秒", kind: "percent", min: 0, max: 200, step: 50, at: [], lines: [{ name: "CPU", values: [] }] })
  assert.equal(stepped.options.scales.y.ticks.stepSize, 50, "a frame that knows its step hands it to the axis")
  const net = charts.trendSpec({ title: "网络 · 近 60 秒", kind: "bytes", min: 0, max: 2_048, at: [], lines: [{ name: "收", values: [] }] })
  assert.equal(net.options.scales.y.ticks.callback(1_024), "1.0 KB/s")
  assert.equal(net.options.scales.y.ticks.callback(0), "0 B/s")
  const memory = charts.trendSpec({ title: "内存 · 近 60 秒", kind: "size", min: 0, max: 8_589_934_592, at: [], lines: [{ name: "内存", values: [] }] })
  assert.equal(memory.options.scales.y.ticks.callback(2_147_483_648), "2.0 GB")
})

test("a dense trace keeps every bucket sample on the time scale, preserving gaps and both edges", () => {
  const to = Date.parse("2026-12-13T07:00:00.000Z")
  const at = Array.from({ length: 3_600 }, (_value, index) => new Date(to - (3_599 - index) * 1_000).toISOString())
  const values = at.map((_at, index) => (index === 1_800 ? null : 10 + (index % 10)))
  const frame = { title: "CPU · 近 1 小时", kind: "percent", min: 0, max: 100, window: { from: to - 3_600_000, to }, at, lines: [{ name: "CPU", values }] }
  assert.equal(charts.trendSpec(frame).data.datasets[0].data.length, 3_600, "a plot nobody measured keeps every sample")
  const data = charts.trendSpec(frame, 600).data.datasets[0].data as Array<{ x: number; y: number | null }>
  assert.equal(data.length, 3_600, "no hand rolled downsampler rewrites the sample set on a narrow card")
  assert.equal(data[0].x, Date.parse(String(at[0])), "the oldest sample stays on the left edge")
  assert.equal(data[data.length - 1].x, Date.parse(String(at[3_599])), "and the newest stays on the right edge")
  assert.equal(data.some((point) => point.y === null), true, "a hole in the samples stays a hole")
  const byStamp = new Map(at.map((stamp, index) => [Date.parse(String(stamp)), values[index]]))
  for (const point of data) {
    if (point.y === null) continue
    assert.equal(point.y, byStamp.get(point.x), "every plotted point is an immutable original sample, never a re-bucketed average")
  }
  assert.deepEqual(charts.trendSpec(frame, 600).data.datasets[0].data, data, "the same trace and width keep exactly the same points")
  const extraAt = [...at, new Date(to + 1_000).toISOString()]
  const extraValues = [...values, 33]
  const appended = charts.trendSpec({ ...frame, at: extraAt, lines: [{ name: "CPU", values: extraValues }] }, 600).data.datasets[0].data as Array<{ x: number; y: number | null }>
  const appendedByStamp = new Map(appended.map((point) => [point.x, point.y]))
  for (const point of data) {
    if (appendedByStamp.has(point.x)) assert.equal(appendedByStamp.get(point.x), point.y, "appending a sample never rewrote an overlapping bucket timestamp")
  }
})

test("the network is two lines in two categorical hues, because receive and send share one scale", () => {
  const at = ["2026-12-13T06:30:01.000Z"]
  const spec = charts.trendSpec({
    title: "网络 · 近 60 秒",
    kind: "bytes",
    min: 0,
    max: undefined,
    at,
    lines: [
      { name: "收", values: [2048] },
      { name: "发", values: [1024] },
    ],
  })
  assert.deepEqual(spec.data.datasets.map((dataset: any) => dataset.borderColor), ["#0072B2", "#C65100"], "two series in one frame take --series-1 and --series-2, not two steps of one hue")
  assert.deepEqual(spec.legend.map((item: any) => item.name), ["收", "发"], "the legend names both lines")
  assert.equal(spec.legend.some((item: any) => item.value !== undefined), false, "the header row's 收 and 发 readings are the numbers; the legend does not repeat them")
  assert.equal(spec.options.scales.y.max, undefined, "the rate axis takes the window's own peak, so a 100B/s second is not drawn as a flat zero")
  assert.match(spec.label, /最近 2\.0 KB\/s · 1\.0 KB\/s/u)
})

test("a metric with no reading at all is an empty chart, never a line at zero", () => {
  const spec = charts.trendSpec({ title: "内存 · 近 60 秒", kind: "size", min: 0, max: 1000, at: [null, null], lines: [{ name: "内存", values: [null, null] }] })
  assert.equal(spec.empty, true, "an empty window is a state of its own")
  assert.deepEqual(spec.data.datasets[0].data, [{ x: null, y: null }, { x: null, y: null }], "and its points stay holes, so nothing draws a zero")
  assert.match(spec.label, /没有采样/u)
  assert.equal(spec.options.plugins.tooltip.callbacks.label({ dataset: { label: "内存" }, parsed: { y: null } }), "内存 —", "a hover on a hole answers with a dash")
  const broken = charts.trendSpec({ title: "内存 · 近 60 秒", kind: "size", min: 0, max: 1000, at: ["2026-12-13T06:30:01.000Z", null], lines: [{ name: "内存", values: [25, null] }] })
  assert.equal(broken.empty, false, "earlier samples still form a history, so a missing newest reading does not erase the chart")
  assert.doesNotMatch(broken.label, /没有采样/u)
  assert.match(broken.label, /最近 —/u)
  assert.deepEqual(broken.data.datasets[0].data.map((point: any) => point.y), [25, null])
  assert.equal(broken.data.datasets[0].spanGaps, false, "the newest hole stays a hole instead of bridging or turning into zero")
  assert.equal(broken.options.plugins.tooltip.callbacks.title([{ parsed: { x: Date.parse("2026-12-13T06:30:01.000Z") } }]), "2026-12-13 14:30:01", "a hover names the whole instant")
  assert.equal(broken.options.plugins.tooltip.callbacks.label({ dataset: { label: "内存" }, parsed: { y: 25 } }), "内存 25 B")
  const allNull = charts.trendSpec({ title: "内存 · 近 60 秒", kind: "size", min: 0, max: 1000, at: ["2026-12-13T06:30:01.000Z", "2026-12-13T06:30:02.000Z"], lines: [{ name: "内存", values: [null, null] }] })
  assert.equal(allNull.empty, true, "only a series with no readings at all is empty")
  assert.match(allNull.label, /没有采样/u)
})

test("a network with history and a missing newest reading keeps both lines instead of saying no samples", () => {
  const at = ["2026-12-13T06:30:01.000Z", "2026-12-13T06:30:02.000Z", "2026-12-13T06:30:03.000Z"]
  const frame = {
    title: "网络 · 近 60 秒",
    kind: "bytes",
    min: 0,
    max: undefined,
    at,
    latest: [null, null],
    lines: [
      { name: "收", values: [1024, 2048, null] },
      { name: "发", values: [512, 1024, null] },
    ],
  }
  const spec = charts.trendSpec(frame)
  assert.equal(spec.empty, false, "two lines with historical readings are not an empty chart just because the newest sample is a hole")
  assert.equal(spec.thin, false, "historical points are enough to draw a line")
  assert.match(spec.label, /最近 — · —/u)
  assert.doesNotMatch(spec.label, /没有采样/u)
  assert.deepEqual(spec.data.datasets.map((dataset: any) => dataset.data.map((point: any) => point.y)), [[1024, 2048, null], [512, 1024, null]])
  assert.equal(spec.data.datasets.every((dataset: any) => dataset.spanGaps === false), true, "both lines keep gaps as gaps")
})

test("a live trend block re-reads its points on every tick and leaves the empty state when a sample arrives", () => {
  const first = {
    title: "CPU · 近 60 秒",
    kind: "percent",
    min: 0,
    max: 100,
    at: ["2026-12-13T06:30:01.000Z", "2026-12-13T06:30:02.000Z"],
    lines: [{ name: "CPU", values: [12.5, 20] }],
  }
  let frame: any = first
  const block = charts.trendBlock({ title: first.title, lines: [{ name: "CPU" }], read: () => frame })
  assert.equal(block.dataset.size, "flat")
  assert.equal(block.dataset.shape, "line")
  assert.equal(block.children[1], undefined, "one series, so no legend row under the plot, and no title row either: the header carries both")
  charts.refreshChart(block)
  const canvas = block.children[0].children[0]
  assert.match(String(canvas.getAttribute("aria-label")), /最近 20%|最近 20\.0%/u, "the block re-reads the buffer when a tick asks it to")
  assert.equal(block.dataset.state, undefined, "a block with a reading carries no empty state")
  frame = { ...first, at: [null, null], lines: [{ name: "CPU", values: [null, null] }] }
  charts.refreshChart(block)
  assert.equal(block.dataset.state, "empty", "the block says the stream is gone")
  assert.deepEqual(block.children.filter((child: any) => child.className === "observe-chart-note").map((note: any) => note.textContent), [charts.CHART_TREND_EMPTY])
  assert.match(String(canvas.getAttribute("aria-label")), /没有采样/u)
  frame = { ...first, at: ["2026-12-13T06:30:01.000Z", "2026-12-13T06:30:02.000Z"], lines: [{ name: "CPU", values: [12.5, 20] }] }
  charts.refreshChart(block)
  assert.equal(block.dataset.state, undefined, "the empty state leaves with the first sample that comes back")
  assert.equal(block.querySelector(".observe-chart-note"), null, "and so does its sentence")
})

test("one sampling point is a sentence, never a dot and never a blank frame that reads as broken", () => {
  const spec = charts.trendSpec({ title: "CPU · 近 60 秒", kind: "percent", min: 0, max: 100, at: ["2026-12-13T06:30:01.000Z"], lines: [{ name: "CPU", values: [12.5] }] })
  assert.equal(spec.empty, false, "a lone reading is not nothing")
  assert.equal(spec.thin, true, "but it cannot draw a line yet, and the block says so")
  assert.equal(spec.data.datasets[0].pointRadius, 0, "even a lone point draws no dot; the sentence explains the thin state")
  assert.match(spec.label, /只有一个采样点/u, "a screen reader is told why the line cannot show a curve yet")
  const line = charts.trendSpec({ title: "CPU · 近 60 秒", kind: "percent", min: 0, max: 100, at: ["2026-12-13T06:30:01.000Z", "2026-12-13T06:30:02.000Z"], lines: [{ name: "CPU", values: [12.5, 20] }] })
  assert.equal(line.thin, false, "two readings are a line")
  assert.equal(line.data.datasets[0].pointRadius, 0, "and a line does not need dots")
})

test("a line stays dotless from an empty frame through thin and full refreshes, with the same config every time", () => {
  const at = Array.from({ length: 12 }, (_value, index) => new Date(Date.parse("2026-12-13T06:30:00.000Z") + index * 1_000).toISOString())
  const frame = (values: (number | null)[]) => ({ title: "网络 · 近 60 秒", kind: "bytes", at: at.slice(0, values.length), lines: [{ name: "收", values }, { name: "发", values }] })
  const empty = charts.trendSpec(frame([null, null]), 390)
  const thin = charts.trendSpec(frame([12.5]), 390)
  const full = charts.trendSpec(frame(at.map((_at, index) => index + 1)), 390)
  for (const spec of [empty, thin, full]) {
    assert.equal(spec.data.datasets.every((dataset: any) => dataset.pointRadius === 0), true, "every line dataset keeps pointRadius at zero")
    assert.equal(spec.data.datasets.every((dataset: any) => dataset.pointHoverRadius === charts.CHART_TREND_DOT), true, "hover still highlights only the single active sample")
  }
  const refreshed = charts.trendSpec(frame(at.map((_at, index) => index + 1)), 390)
  assert.deepEqual(refreshed.data.datasets.map((dataset: any) => [dataset.pointRadius, dataset.pointHoverRadius]), full.data.datasets.map((dataset: any) => [dataset.pointRadius, dataset.pointHoverRadius]), "two refreshes over the same data produce the same point config")
})

test("the old hand written resampler is gone and timestamps stay identical across window refreshes", () => {
  assert.equal(trendChart.reduceTrace, undefined, "trace re-bucketing was deleted rather than patched again")
  assert.equal(trendChart.traceSpan, undefined)
  const base = Date.parse("2026-12-17T00:00:00.000Z")
  const span = 86_400_000
  const at = Array.from({ length: 288 }, (_value, index) => new Date(base + index * 300_000).toISOString())
  const values = at.map((_at, index) => index)
  const frame = { title: "CPU · 今日", kind: "percent", min: 0, max: 100, window: { from: base, to: base + span }, at, lines: [{ name: "CPU", values }] }
  const first = charts.trendSpec(frame)
  const shifted = charts.trendSpec({ ...frame, window: { from: base + 300_000, to: base + span + 300_000 } })
  const firstByStamp = new Map(first.data.datasets[0].data.map((point: any) => [point.x, point]))
  for (const point of shifted.data.datasets[0].data) {
    if (!firstByStamp.has(point.x)) continue
    assert.deepEqual(point, firstByStamp.get(point.x), "a timestamp that survives the window shift keeps the same epoch x and value")
  }
  const title = first.options.plugins.tooltip.callbacks.title
  assert.equal(title([{ parsed: { x: base + 7_200_000 } }]), title([{ parsed: { x: base + 7_200_000 } }]), "the hover label is a pure function of the timestamp")
})

test("a line detached when the flush lands keeps its place and re-reads itself once it is mounted again", async () => {
  let frame = { title: "CPU · 近 60 秒", kind: "percent", min: 0, max: 100, at: ["2026-12-13T06:30:01.000Z", "2026-12-13T06:30:02.000Z"], lines: [{ name: "CPU", values: [12.5, 20] }] }
  const block = charts.trendBlock({ title: frame.title, lines: [{ name: "CPU" }], read: () => frame })
  const canvas = block.children[0].children[0]
  ;(block as any).isConnected = false
  charts.flushCharts()
  const { tick } = await import("./app-module.ts")
  tick(9000)
  await settle()
  assert.equal(block.dataset.state, undefined, "a detached block is not drawn, and it is not called broken either")
  ;(block as any).isConnected = true
  frame = { ...frame, at: ["2026-12-13T06:30:03.000Z", "2026-12-13T06:30:04.000Z"], lines: [{ name: "CPU", values: [30, 40] }] }
  charts.refreshChart(block)
  assert.match(String(canvas.getAttribute("aria-label")), /最近 40%|最近 40\.0%/u, "the block is still known after the re-mount: the flush dropped the canvas, not the line")
})

test("a chart block is one canvas with a spoken label, its own title and a legend that carries the numbers", () => {
  const block = charts.chartBlock(() => charts.lagSpec({ p50Ms: 2, p95Ms: 31, p99Ms: 73, maxMs: 91 }, 500))
  assert.equal(block.dataset.size, "mid")
  assert.equal(block.dataset.shape, "bars")
  const canvas = block.children[1].children[0]
  assert.equal(canvas.tagName, "CANVAS")
  assert.equal(canvas.getAttribute("role"), "img", "a canvas is one image, so a screen reader reads one sentence instead of a string of axis digits")
  assert.match(String(canvas.getAttribute("aria-label")), /p50 2ms/)
  assert.equal(block.children[0].textContent, "事件循环卡顿分位 vs 阈值 · 对数刻度", "the chart says what it is, and that its axis is logarithmic")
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

test("a line that cannot reach the library says that, not that the data is thin", async () => {
  const frame = { title: "CPU · 近 60 秒", kind: "percent", min: 0, max: 100, at: ["2026-12-13T06:30:01.000Z"], lines: [{ name: "CPU", values: [12.5] }] }
  const block = charts.trendBlock({ title: frame.title, lines: [{ name: "CPU" }], read: () => frame })
  charts.refreshChart(block)
  assert.equal(block.dataset.state, "thin", "one point is thin while the library is still loading")
  charts.flushCharts()
  const { tick } = await import("./app-module.ts")
  tick(9000)
  await settle()
  assert.equal(block.dataset.state, "missing", "the library failing is the failure to report")
  assert.deepEqual(block.querySelectorAll(".observe-chart-note").map((note: any) => note.textContent), [charts.CHART_MISSING_NOTE], "and it replaces the thin sentence instead of sitting beside it")
})

test("the library and its date-fns time adapter are fetched from the vendored paths, once, and only the global Chart is used", () => {
  assert.equal(charts.CHART_SRC, "/vendor/chartjs/chart.umd.min.js")
  assert.equal(charts.CHART_ADAPTER_SRC, "/vendor/chartjs-adapter-date-fns/chartjs-adapter-date-fns.bundle.min.js")
  assert.equal(charts.CHART_TIMEOUT_MS, 8000)
  const source = String(charts.chartScript)
  assert.match(source, /globalThis\.Chart/, "the loader hands back the global the vendored bundle publishes")
  assert.match(source, /CHART_ADAPTER_SRC/, "the official date-fns adapter loads after chart.js so Chart._adapters._date is registered")
  assert.match(String(charts.chartLibrary), /chartLoad \?\?= chartScript\(\)/, "the library pair loads once")
})
