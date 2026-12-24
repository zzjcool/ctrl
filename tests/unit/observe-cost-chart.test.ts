import assert from "node:assert/strict"
import { test } from "node:test"
import { fakeElement, loadApp } from "./app-module.ts"
import type { FakeElement } from "./app-module.ts"

await loadApp()

const target = new URL("../../src/web/public/observe-cost-chart.js", import.meta.url).href
const chart = (await import(target)) as Record<string, any>
const readTarget = new URL("../../src/web/public/observe-read.js", import.meta.url).href
const { readCostSeries } = (await import(readTarget)) as Record<string, any>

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

const scope = globalThis as unknown as Record<string, unknown>
scope.getComputedStyle = () => ({ getPropertyValue: (name: string) => PALETTE[name] ?? "", fontSize: "12px" })

function entry(overrides: Record<string, unknown> = {}) {
  return {
    kind: "",
    calls: 2,
    promptTokens: 1000,
    completionTokens: 500,
    cachedTokens: 100,
    tokens: 1500,
    trafficTokens: 1500,
    costUsd: 0.01,
    ms: 1000,
    speedTps: 1500,
    ttftMs: 120,
    ttftSamples: 2,
    ...overrides,
  }
}

function seriesFixture(breakdown = "none") {
  const turn = entry({ kind: "turn", calls: 1, tokens: 1000, trafficTokens: 1000 })
  const worker = entry({ kind: "worker", calls: 1, tokens: 500, trafficTokens: 500, ttftMs: 200 })
  return {
    generatedAt: "2026-05-04T12:00:00.000Z",
    range: "today",
    bucket: "hour",
    bucketMs: 7_200_000,
    timeZone: "Asia/Shanghai",
    breakdown,
    pricing: { currency: "USD", unitTokens: 1_000_000, inputPerMillion: 0.15, outputPerMillion: 0.6, cachedPerMillion: 0.075, estimated: true },
    totals: entry({ kind: "", calls: 2, tokens: 1500, trafficTokens: 1500, ttftMs: 160 }),
    byKind: [turn, worker],
    buckets: [
      { ...entry({ label: "00:00", at: "2026-05-03T16:00:00.000Z", calls: 1, tokens: 1000, trafficTokens: 1000 }), ts: Date.parse("2026-05-03T16:00:00.000Z"), label: "00:00", at: "2026-05-03T16:00:00.000Z", kinds: breakdown === "kind" ? [turn] : [] },
      { ...entry({ label: "02:00", at: "2026-05-03T18:00:00.000Z", calls: 1, tokens: 500, trafficTokens: 500, ttftMs: 200 }), ts: Date.parse("2026-05-03T18:00:00.000Z"), label: "02:00", at: "2026-05-03T18:00:00.000Z", kinds: breakdown === "kind" ? [worker] : [] },
    ],
    notes: [],
  }
}

function findButton(host: FakeElement, key: string, value: string): FakeElement {
  const found = (host.querySelectorAll(".observe-cost-btn") as FakeElement[]).find((item) => item.dataset[key] === value)
  assert.ok(found !== undefined, `expected ${key}=${value}`)
  return found as FakeElement
}

test("the chart exposes the six metrics, both shapes, kind split and the unified ranges", () => {
  assert.deepEqual(chart.COST_METRICS.map((entry: any) => entry.label), ["Token", "费用", "请求", "速度", "首字耗时", "流量"])
  assert.deepEqual(chart.COST_RANGES.map((entry: any) => entry.key), ["5m", "15m", "1h", "today", "7d", "30d"])
  assert.deepEqual(chart.COST_SHAPES.map((entry: any) => entry.key), ["bar", "line"])
  assert.deepEqual(chart.COST_BREAKDOWNS.map((entry: any) => entry.key), ["none", "kind"])
  assert.equal(chart.COST_DEFAULT_RANGE, "15m")
  assert.equal(chart.COST_DEFAULT_METRIC, "tokens")
  assert.equal(chart.COST_DEFAULT_SHAPE, "bar")
  const host = fakeElement("observe-cost-chart")
  chart.costChartView.started = true
  chart.renderCostChart(host, null)
  const metricButtons = (host.querySelectorAll(".observe-cost-tabs")[0]?.children ?? []) as FakeElement[] as FakeElement[]
  assert.deepEqual(metricButtons.map((item) => item.textContent), ["Token", "费用", "请求", "速度", "首字耗时", "流量"])
  assert.equal(metricButtons[0]?.getAttribute("aria-pressed"), "true")
  const shapeButtons = (host.querySelectorAll(".observe-cost-shapes")[0]?.children ?? []) as FakeElement[] as FakeElement[]
  assert.deepEqual(shapeButtons.map((item) => item.textContent), ["柱状图", "折线图"])
  assert.equal(shapeButtons[0]?.getAttribute("aria-pressed"), "true")
  assert.equal(host.querySelectorAll(".observe-range-btn").length, 0, "the cost card carries no range buttons: the page owns the one time selector")
  assert.equal(host.querySelectorAll(".observe-cost-ranges").length, 0, "and no hidden range row is rendered inside the cost card")
  const split = host.querySelectorAll(".observe-cost-split")[0] as FakeElement
  assert.match(String(split.textContent), /拆分维度/)
  assert.equal(split.getAttribute("aria-pressed"), "false")
  const costButton = findButton(host, "metric", "cost")
  costButton.handlers.get("click")?.forEach((handler) => handler({}))
  assert.equal(costButton.getAttribute("aria-pressed"), "true")
  const lineButton = findButton(host, "shape", "line")
  lineButton.handlers.get("click")?.forEach((handler) => handler({}))
  assert.equal(lineButton.getAttribute("aria-pressed"), "true")
  assert.match(String((host.querySelectorAll(".observe-chart-note")[0] as FakeElement).textContent), /没有使用记录/)
})

test("bar and line specs use the palette, dashed grid, nice ticks and one hue per kind", () => {
  const bar = chart.costSeriesSpec(seriesFixture(), { metric: "tokens", shape: "bar", breakdown: "none" }, 900)
  assert.equal(bar.type, "bar")
  assert.equal(bar.title, "Token · 今日", "the chart title follows the unified range")
  assert.equal(bar.data.labels, undefined, "time scale carries timestamps, not category label slots")
  assert.equal(bar.data.datasets.length, 1)
  assert.deepEqual(bar.data.datasets[0].data, [{ x: Date.parse("2026-05-03T16:00:00.000Z"), y: 1000 }, { x: Date.parse("2026-05-03T18:00:00.000Z"), y: 500 }])
  assert.equal(bar.options.scales.x.type, "time", "cost trends use Chart.js time scale with the date-fns adapter")
  assert.equal(bar.options.scales.x.min, Date.parse("2026-05-03T16:00:00.000Z"))
  assert.equal(bar.options.scales.x.max, Date.parse("2026-05-03T18:00:00.000Z") + 7_200_000)
  assert.equal(bar.options.plugins.tooltip.callbacks.title([{ parsed: { x: Date.parse("2026-05-03T16:00:00.000Z") } }]), "00:00", "the hover label stays attached to the bucket timestamp")
  assert.equal(bar.data.datasets[0].backgroundColor, "#4d86d0")
  assert.equal(bar.data.datasets[0].borderRadius, 8)
  assert.equal(bar.options.scales.y.max, 1000)
  assert.equal(bar.options.scales.y.ticks.stepSize, 250)
  assert.deepEqual(bar.options.scales.y.grid.dash, [4, 4])
  assert.deepEqual(bar.options.scales.y.grid.tickBorderDash, [4, 4])
  assert.equal(bar.options.scales.y.ticks.callback(1000), "1.0k")
  assert.equal(bar.options.plugins.tooltip.callbacks.label({ dataset: { label: "Token" }, parsed: { y: 1000 }, dataIndex: 0 }), "1.0k")
  assert.equal(bar.legend.length, 1)
  assert.equal(bar.legend[0].name, "Token")
  assert.equal(bar.legend[0].value, "1.5k")
  const line = chart.costSeriesSpec(seriesFixture(), { metric: "tokens", shape: "line", breakdown: "none" }, 900)
  assert.equal(line.type, "line")
  assert.equal(line.data.datasets[0].borderColor, "#003f7f")
  assert.equal(line.data.datasets[0].fill, false)
  assert.equal(line.data.datasets[0].pointRadius, 0, "a line chart never draws dots on its samples")
  assert.equal(line.data.datasets[0].cubicInterpolationMode, "monotone", "the line is smoothed monotonically without inventing peaks")
  const stacked = chart.costSeriesSpec(seriesFixture("kind"), { metric: "tokens", shape: "bar", breakdown: "kind" }, 900)
  assert.equal(stacked.data.datasets.length, 2)
  assert.deepEqual(stacked.data.datasets.map((dataset: any) => dataset.backgroundColor), ["#0072B2", "#C65100"])
  assert.equal(stacked.options.scales.x.stacked, true)
  assert.equal(stacked.options.scales.y.stacked, true)
  assert.deepEqual(stacked.data.datasets.map((dataset: any) => dataset.data), [
    [{ x: Date.parse("2026-05-03T16:00:00.000Z"), y: 1000 }, { x: Date.parse("2026-05-03T18:00:00.000Z"), y: null }],
    [{ x: Date.parse("2026-05-03T16:00:00.000Z"), y: null }, { x: Date.parse("2026-05-03T18:00:00.000Z"), y: 500 }],
  ])
  assert.equal(stacked.legend.length, 2)
  const lines = chart.costSeriesSpec(seriesFixture("kind"), { metric: "tokens", shape: "line", breakdown: "kind" }, 900)
  assert.equal(lines.options.scales.x.stacked, undefined)
  assert.equal(lines.data.datasets.every((dataset: any) => dataset.pointRadius === 0), true, "every line series stays dotless")

})

test("every metric formats its own unit and empty states name the missing sample", () => {
  assert.equal(chart.formatCostValue("tokens", 1_400_000), "1.4M")
  assert.equal(chart.formatCostValue("traffic", 1_400_000), "1.4M")
  assert.equal(chart.formatCostValue("cost", 0.525), "$0.5250")
  assert.equal(chart.formatCostValue("cost", 2.5), "$2.50")
  assert.equal(chart.formatCostValue("requests", 12), "12 次")
  assert.equal(chart.formatCostValue("speed", 1500), "1.5k tok/s")
  assert.equal(chart.formatCostValue("ttft", 250), "250ms")
  assert.equal(chart.formatCostValue("ttft", null), "—")
  assert.deepEqual(chart.niceCostAxis(0), { max: 4, step: 1 })
  assert.deepEqual(chart.niceCostAxis(800_000_000), { max: 800_000_000, step: 200_000_000 })
  assert.equal(chart.hasCostData(seriesFixture(), "ttft"), true)
  assert.equal(chart.hasCostData({ ...seriesFixture(), buckets: [{ ...entry(), label: "00:00", at: "", kinds: [], ttftMs: null }] }, "ttft"), false)
  assert.match(chart.emptyText("ttft"), /首字耗时/u)
  assert.match(chart.emptyText("speed"), /耗时/u)
  assert.equal(chart.emptyText("tokens"), "这个时间范围没有使用记录")
})

test("the series normalizer accepts server buckets and rejects non-series payloads", () => {
  const payload = {
    generatedAt: "2026-05-04T12:00:00.000Z",
    range: "6h",
    bucket: "5m",
    bucketMs: 300_000,
    from: "2026-05-04T06:00:00.000Z",
    to: "2026-05-04T13:00:00.000Z",
    timeZone: "Asia/Shanghai",
    breakdown: "kind",
    pricing: { currency: "USD", unitTokens: 1_000_000, inputPerMillion: 0.15, outputPerMillion: 0.6, cachedPerMillion: 0.075, estimated: true },
    totals: entry(),
    byKind: [entry({ kind: "turn" })],
    buckets: [{ ...entry({ kind: "" }), ts: 1_777_000_000_000, at: "2026-05-04T06:00:00.000Z", label: "14:00", kinds: [entry({ kind: "turn" })] }],
    notes: ["estimated"],
  }
  const parsed = readCostSeries(payload)
  assert.equal(parsed.range, "6h")
  assert.equal(parsed.bucket, "5m", "any bucket name the server sends is kept instead of coerced to hour or day")
  assert.equal(parsed.bucketMs, 300_000, "the bucket duration rides the series")
  assert.equal(parsed.breakdown, "kind")
  assert.equal(parsed.buckets.length, 1)
  assert.equal(parsed.buckets[0].ts, 1_777_000_000_000, "each bucket keeps its own timestamp")
  assert.equal(parsed.buckets[0].label, "14:00")
  assert.equal(parsed.buckets[0].tokens, 1500)
  assert.equal(parsed.buckets[0].kinds[0].kind, "turn")
  assert.equal(parsed.byKind[0].kind, "turn")
  assert.equal(parsed.pricing.inputPerMillion, 0.15)
  assert.equal(readCostSeries(null), null)
  assert.equal(readCostSeries({ range: "24h" }), null)
  assert.equal(readCostSeries({ range: "24h", buckets: [] }).buckets.length, 0)
})

test("the cost chart loading body uses the shared observe chart skeleton inside the real shell", () => {
  chart.costChartView.started = true
  chart.costChartView.loading = true
  chart.costChartView.error = false
  chart.costChartView.data = null
  chart.costChartView.loaded = false
  chart.costChartView.rendered = ""
  const host = fakeElement("observe-cost-chart")
  chart.renderCostChart(host, null)
  assert.equal(host.dataset.state, "loading")
  assert.equal(host.querySelectorAll(".observe-cost-controls").length, 1, "the real controls stay above the loading plot")
  assert.equal(host.querySelectorAll(".observe-cost-tabs").length, 1)
  assert.equal(host.querySelectorAll(".observe-cost-body").length, 1)
  const charts = host.querySelectorAll(".observe-chart") as FakeElement[]
  assert.equal(charts.length, 1, "the loading body holds one observe chart")
  assert.equal(charts[0].dataset.size, "tall")
  assert.equal(charts[0].querySelectorAll(".observe-chart-bar").length, 7, "the shared factory keeps seven skeleton bars")
  const plots = host.querySelectorAll(".observe-chart-plot") as FakeElement[]
  assert.equal(plots.length, 1)
  assert.equal(plots[0].classList.contains("is-skeleton"), true)
})
