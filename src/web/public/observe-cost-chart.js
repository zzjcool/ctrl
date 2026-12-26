import { t, onLocaleChange } from "./i18n.js"
import { request } from "./api.js"
import { chartBlock, baseOptions, flushCharts, palette, tickBudget } from "./charts.js"
import { DASH, countText, millisText, stampText, tokenText } from "./format.js"
import { readCostSeries } from "./observe-read.js"
import { el, fill } from "./web-utils.js"
import { observeChart } from "./observe-skeleton.js"
import { OBSERVE_RANGES, OBSERVE_DEFAULT_RANGE, observeRangeOf } from "./observe-range.js"

const COST_API = "/api/v1/observe/cost"
const COST_RANGES = OBSERVE_RANGES
let COST_METRICS = [
  { key: "tokens", label: "Token" },
  { key: "cost", label: t("observe.cost") },
  { key: "requests", label: t("observe.requests") },
  { key: "speed", label: t("observe.speed") },
  { key: "ttft", label: t("observe.time-to-first-token") },
  { key: "traffic", label: t("observe.throughput") },
]
onLocaleChange(() => { COST_METRICS = [
  { key: "tokens", label: "Token" },
  { key: "cost", label: t("observe.cost") },
  { key: "requests", label: t("observe.requests") },
  { key: "speed", label: t("observe.speed") },
  { key: "ttft", label: t("observe.time-to-first-token") },
  { key: "traffic", label: t("observe.throughput") },
] })
let COST_SHAPES = [
  { key: "bar", label: t("iui.bar-chart") },
  { key: "line", label: t("observe.line-chart") },
]
onLocaleChange(() => { COST_SHAPES = [
  { key: "bar", label: t("iui.bar-chart") },
  { key: "line", label: t("observe.line-chart") },
] })
let COST_BREAKDOWNS = [
  { key: "none", label: t("observe.no-breakdown") },
  { key: "kind", label: t("observe.by-kind") },
]
onLocaleChange(() => { COST_BREAKDOWNS = [
  { key: "none", label: t("observe.no-breakdown") },
  { key: "kind", label: t("observe.by-kind") },
] })
let COST_KIND_NAMES = {
  turn: t("charts.turn"),
  focus_actor: t("observe.focus"),
  subagent: t("focus.subagent"),
  dream: t("charts.dream"),
  wake: t("charts.wake"),
  heartbeat: t("charts.heartbeat"),
  scheduler: t("charts.scheduler"),
  worker: t("charts.subtask"),
  compaction: t("charts.compaction"),
}
onLocaleChange(() => { COST_KIND_NAMES = {
  turn: t("charts.turn"),
  focus_actor: t("observe.focus"),
  subagent: t("focus.subagent"),
  dream: t("charts.dream"),
  wake: t("charts.wake"),
  heartbeat: t("charts.heartbeat"),
  scheduler: t("charts.scheduler"),
  worker: t("charts.subtask"),
  compaction: t("charts.compaction"),
} })
const COST_DEFAULT_RANGE = OBSERVE_DEFAULT_RANGE
const COST_DEFAULT_METRIC = "tokens"
const COST_DEFAULT_SHAPE = "bar"
const COST_DEFAULT_BREAKDOWN = "none"
const COST_RADIUS = 8
const COST_BAR_MAX = 22
const COST_DASH = [4, 4]
let COST_EMPTY = t("observe.no-usage-records-in-this-time-range")
onLocaleChange(() => { COST_EMPTY = t("observe.no-usage-records-in-this-time-range") })
let COST_TTFT_EMPTY = t("observe.no-time-to-first-token-samples-in-this-time")
onLocaleChange(() => { COST_TTFT_EMPTY = t("observe.no-time-to-first-token-samples-in-this-time") })
let COST_SPEED_EMPTY = t("observe.no-duration-data-available-for-this-time-ran")
onLocaleChange(() => { COST_SPEED_EMPTY = t("observe.no-duration-data-available-for-this-time-ran") })

let costSeriesHandler = null

const costChartView = {
  range: COST_DEFAULT_RANGE,
  metric: COST_DEFAULT_METRIC,
  shape: COST_DEFAULT_SHAPE,
  breakdown: COST_DEFAULT_BREAKDOWN,
  data: null,
  loaded: false,
  error: false,
  loading: false,
  started: false,
  requestId: 0,
  refs: null,
  rendered: "",
}

function metricDef(key) {
  return COST_METRICS.find((metric) => metric.key === key) ?? COST_METRICS[0]
}

function valueOf(entry, key) {
  if (entry === null || entry === undefined) return null
  if (key === "tokens") return entry.tokens
  if (key === "cost") return entry.costUsd
  if (key === "requests") return entry.calls
  if (key === "speed") return entry.speedTps
  if (key === "ttft") return entry.ttftMs
  if (key === "traffic") return entry.trafficTokens
  return null
}

function numberOrNull(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null
}

function formatCostValue(key, value) {
  const amount = numberOrNull(value)
  if (amount === null) return DASH
  if (key === "cost") return amount < 1 ? `$${amount.toFixed(4)}` : `$${amount.toFixed(2)}`
  if (key === "requests") return t("charts.0-calls", [countText(amount)])
  if (key === "speed") return `${tokenText(amount)} tok/s`
  if (key === "ttft") return millisText(amount)
  return tokenText(amount)
}

function formatCostAxis(key, value) {
  const amount = numberOrNull(value)
  if (amount === null) return ""
  if (key === "cost") return amount < 1 ? `$${amount.toFixed(2)}` : `$${amount.toFixed(1)}`
  if (key === "requests") return countText(amount)
  if (key === "speed") return countText(Math.round(amount))
  if (key === "ttft") return millisText(amount)
  return tokenText(amount)
}

function niceCostAxis(peak) {
  const top = numberOrNull(peak) ?? 0
  if (top <= 0) return { max: 4, step: 1 }
  const rough = top / 4
  const magnitude = 10 ** Math.floor(Math.log10(rough))
  const normalized = rough / magnitude
  const factor = normalized <= 1 ? 1 : normalized <= 2 ? 2 : normalized <= 2.5 ? 2.5 : normalized <= 5 ? 5 : 10
  const step = factor * magnitude
  const max = Math.ceil(top / step) * step
  return { max, step }
}

function kindName(kind) {
  const name = COST_KIND_NAMES[kind]
  return name === undefined ? kind : `${name} ${kind}`
}

function bucketPeak(series, key) {
  let peak = 0
  for (const bucket of series.buckets) {
    if (stateBreakdown(series) === "kind") {
      for (const kind of bucket.kinds) {
        const value = numberOrNull(valueOf(kind, key))
        if (value !== null && value > peak) peak = value
      }
    } else {
      const value = numberOrNull(valueOf(bucket, key))
      if (value !== null && value > peak) peak = value
    }
  }
  return peak
}

function stateBreakdown(series) {
  return series.breakdown === "kind" ? "kind" : "none"
}

function hasCostData(series, key) {
  for (const bucket of series.buckets) {
    if (stateBreakdown(series) === "kind") {
      for (const kind of bucket.kinds) {
        const value = numberOrNull(valueOf(kind, key))
        if (value !== null && value > 0) return true
      }
    } else {
      const value = numberOrNull(valueOf(bucket, key))
      if (value !== null && value > 0) return true
    }
  }
  return false
}

function emptyText(key) {
  if (key === "ttft") return COST_TTFT_EMPTY
  if (key === "speed") return COST_SPEED_EMPTY
  return COST_EMPTY
}

function kindColors(p) {
  return p.series.length > 0 ? p.series : [p.bar]
}

function colorForKind(p, index) {
  const colors = kindColors(p)
  return colors[index % colors.length]
}

function costWindow(series) {
  const buckets = Array.isArray(series.buckets) ? series.buckets : []
  const first = buckets[0]
  const last = buckets[buckets.length - 1]
  const bucketMs = numberOrNull(series.bucketMs)
  if (first === undefined || last === undefined || bucketMs === null || bucketMs <= 0) return null
  return { min: first.ts, max: last.ts + bucketMs }
}

function singleDataset(series, metric, state, p) {
  const values = series.buckets.map((bucket) => ({ x: bucket.ts, y: numberOrNull(valueOf(bucket, state.metric)) }))
  const color = state.shape === "line" ? p.barStrong : p.bar
  if (state.shape === "line") {
    return {
      label: metric.label,
      data: values,
      borderColor: color,
      backgroundColor: color,
      borderWidth: 1.5,
      fill: false,
      cubicInterpolationMode: "monotone",
      pointRadius: 0,
      pointBackgroundColor: color,
      spanGaps: false,
    }
  }
  return {
    label: metric.label,
    data: values,
    backgroundColor: color,
    borderRadius: COST_RADIUS,
    maxBarThickness: COST_BAR_MAX,
    categoryPercentage: 0.8,
    barPercentage: 0.7,
  }
}

function kindDatasets(series, metric, state, p) {
  const kinds = Array.isArray(series.byKind) && series.byKind.length > 0 ? series.byKind.map((entry) => entry.kind) : []
  const stacked = state.shape === "bar"
  return kinds.map((kind, index) => {
    const color = colorForKind(p, index)
    const values = series.buckets.map((bucket) => {
      const found = bucket.kinds.find((entry) => entry.kind === kind)
      return { x: bucket.ts, y: numberOrNull(valueOf(found, state.metric)) }
    })
    if (state.shape === "line") {
      return {
        label: kindName(kind),
        data: values,
        borderColor: color,
        backgroundColor: color,
        borderWidth: 1.5,
        fill: false,
        cubicInterpolationMode: "monotone",
        pointRadius: 0,
        pointBackgroundColor: color,
        spanGaps: false,
      }
    }
    return {
      label: kindName(kind),
      data: values,
      backgroundColor: color,
      borderRadius: COST_RADIUS,
      maxBarThickness: COST_BAR_MAX,
      categoryPercentage: 0.8,
      barPercentage: 0.7,
      stack: stacked ? "cost" : undefined,
    }
  })
}

function costLegend(series, metric, state, p) {
  if (state.breakdown === "kind" && Array.isArray(series.byKind)) {
    return series.byKind.map((entry, index) => ({
      name: kindName(entry.kind),
      value: formatCostValue(state.metric, valueOf(entry, state.metric)),
      color: colorForKind(p, index),
    }))
  }
  const total = valueOf(series.totals, state.metric)
  return [{ name: metric.label, value: formatCostValue(state.metric, total), color: p.bar }]
}

function costTitle(series, metric) {
  const range = observeRangeOf(series.range)
  return `${metric.label} · ${range.title}`
}

function costSeriesSpec(series, state, width) {
  const p = palette()
  const metric = metricDef(state.metric)
  const peak = bucketPeak(series, state.metric)
  const axis = niceCostAxis(peak)
  const multi = state.breakdown === "kind"
  const datasets = multi ? kindDatasets(series, metric, state, p) : [singleDataset(series, metric, state, p)]
  const labelByTs = new Map(series.buckets.map((bucket) => [bucket.ts, bucket.label]))
  const window = costWindow(series)
  const stacked = multi && state.shape === "bar" ? true : undefined
  const tooltip = baseOptions(p, {
    title: (items) => {
      if (items.length === 0) return ""
      const stamp = items[0].parsed.x
      if (labelByTs.has(stamp)) return String(labelByTs.get(stamp))
      return stampText(stamp)
    },
    label: (item) => `${multi ? `${item.dataset.label}: ` : ""}${formatCostValue(state.metric, item.parsed.y)}`,
  })
  tooltip.plugins.tooltip.displayColors = multi
  return {
    type: state.shape === "line" ? "line" : "bar",
    size: "tall",
    title: costTitle(series, metric),
    label: t("observe.chart-0-peak-1", [costTitle(series, metric), formatCostValue(state.metric, peak)]),
    legend: costLegend(series, metric, state, p),
    data: { datasets },
    options: {
      ...tooltip,
      scales: {
        x: {
          type: "time",
          stacked,
          grid: { display: false },
          border: { color: p.grid },
          ...(window === null ? {} : { min: window.min, max: window.max }),
          time: {
            displayFormats: {
              millisecond: "HH:mm:ss",
              second: "HH:mm:ss",
              minute: "HH:mm",
              hour: "HH:mm",
              day: "MM-dd",
              week: "MM-dd",
              month: "MM-dd",
              quarter: "MM-dd",
              year: "yyyy-MM",
            },
          },
          ticks: {
            color: p.axis,
            autoSkip: true,
            maxRotation: 0,
            maxTicksLimit: tickBudget(width, 12, 42),
          },
        },
        y: {
          stacked,
          beginAtZero: true,
          max: axis.max,
          grid: { color: p.grid, drawTicks: false, dash: COST_DASH, tickBorderDash: COST_DASH },
          border: { display: false },
          ticks: { color: p.axis, stepSize: axis.step, callback: (value) => formatCostAxis(state.metric, value) },
        },
      },
    },
  }
}

function costButtons(defs, className, dataKey, pressedOf, onPick) {
  const row = el("div", className)
  row.setAttribute("role", "group")
  return { row, buttons: defs.map((def) => {
    const button = el("button", "observe-cost-btn", def.label)
    button.type = "button"
    button.dataset[dataKey] = def.key
    button.setAttribute("aria-pressed", pressedOf(def.key) ? "true" : "false")
    button.addEventListener("click", () => onPick(def.key))
    row.append(button)
    return button
  }) }
}

function buildCostShell(host) {
  const root = el("div", "observe-cost-chart")
  const controls = el("div", "observe-cost-controls")
  const metrics = costButtons(COST_METRICS, "observe-cost-tabs", "metric", (key) => costChartView.metric === key, setCostMetric)
  metrics.row.setAttribute("aria-label", t("observe.metrics"))
  const shapes = costButtons(COST_SHAPES, "observe-cost-shapes", "shape", (key) => costChartView.shape === key, setCostShape)
  shapes.row.setAttribute("aria-label", t("observe.chart-type"))
  const split = el("button", "observe-cost-split", t("observe.breakdown-dimension"))
  split.type = "button"
  split.addEventListener("click", () => setCostBreakdown(costChartView.breakdown === "kind" ? "none" : "kind"))
  const splitValue = el("span", "observe-cost-split-value", "")
  split.append(splitValue)
  controls.append(metrics.row, shapes.row, split)
  const body = el("div", "observe-cost-body")
  const status = el("div", "observe-cost-status")
  root.append(controls, body, status)
  host.replaceChildren(root)
  costChartView.refs = { host, root, metrics, shapes, split, splitValue, body, status }
  costChartView.rendered = ""
  syncCostControls()
}

function syncCostControls() {
  const refs = costChartView.refs
  if (refs === null) return
  for (const button of refs.metrics.buttons) button.setAttribute("aria-pressed", button.dataset.metric === costChartView.metric ? "true" : "false")
  for (const button of refs.shapes.buttons) button.setAttribute("aria-pressed", button.dataset.shape === costChartView.shape ? "true" : "false")
  refs.split.setAttribute("aria-pressed", costChartView.breakdown === "kind" ? "true" : "false")
  refs.split.dataset.breakdown = costChartView.breakdown
  refs.splitValue.textContent = costChartView.breakdown === "kind" ? t("observe.by-kind") : t("observe.no-breakdown")
}

function costStatusLines(_data, state) {
  const lines = []
  if (state.metric === "ttft") lines.push(t("observe.time-to-first-token-only-counts-calls-where"))
  if (state.metric === "speed") lines.push(t("observe.speed-tokens-ms-where-ms-is-the-duration-fro"))
  return lines
}

function renderCostBody() {
  const refs = costChartView.refs
  if (refs === null) return
  const signature = [costChartView.metric, costChartView.shape, costChartView.breakdown, costChartView.loaded, costChartView.error, costChartView.loading, costChartView.data === null ? "" : costChartView.data.generatedAt].join("|")
  if (signature === costChartView.rendered) return
  costChartView.rendered = signature
  fill(refs.body, [])
  fill(refs.status, [])
  const state = costChartView.loading && costChartView.data === null ? "loading" : costChartView.error ? "error" : "ready"
  if (refs.host) refs.host.dataset.state = state
  if (costChartView.loading && costChartView.data === null) {
    refs.body.append(observeChart("tall"))
    return
  }
  if (costChartView.error) {
    const note = el("p", "observe-chart-note", t("observe.failed-to-load-cost-chart"))
    const retry = el("button", "ui-retry", t("boot.retry"))
    retry.type = "button"
    retry.addEventListener("click", () => void loadCostSeries())
    refs.body.append(note, retry)
    return
  }
  const data = costChartView.data
  if (data === null) {
    refs.body.append(el("p", "observe-chart-note", COST_EMPTY))
    return
  }
  if (!hasCostData(data, costChartView.metric)) {
    refs.body.append(el("p", "observe-chart-note", emptyText(costChartView.metric)))
  } else {
    refs.body.append(chartBlock((width) => costSeriesSpec(data, costChartView, width)))
    flushCharts()
  }
  for (const line of costStatusLines(data, costChartView)) refs.status.append(el("p", "observe-cost-note", line))
}

function ensureCostMounted(host) {
  if (host === null || host === undefined) return
  const refs = costChartView.refs
  if (refs !== null && refs.host === host && Array.from(host.children).includes(refs.root)) return
  buildCostShell(host)
}

function setCostMetric(key) {
  if (!COST_METRICS.some((metric) => metric.key === key)) return costChartView.metric
  costChartView.metric = key
  costChartView.rendered = ""
  syncCostControls()
  renderCostBody()
  return key
}

function setCostShape(key) {
  if (!COST_SHAPES.some((shape) => shape.key === key)) return costChartView.shape
  costChartView.shape = key
  costChartView.rendered = ""
  syncCostControls()
  renderCostBody()
  return key
}

function setCostBreakdown(key) {
  if (!COST_BREAKDOWNS.some((entry) => entry.key === key)) return costChartView.breakdown
  if (costChartView.breakdown === key) return key
  costChartView.breakdown = key
  costChartView.rendered = ""
  syncCostControls()
  costChartView.loaded = false
  costChartView.data = null
  void loadCostSeries()
  return key
}

function setCostRange(key, force) {
  const range = observeRangeOf(key)
  if (range.key !== key) return costChartView.range
  if (costChartView.range === key && force !== true) return key
  costChartView.range = key
  costChartView.rendered = ""
  syncCostControls()
  costChartView.loaded = false
  costChartView.data = null
  costChartView.error = false
  void loadCostSeries()
  return key
}

async function loadCostSeries() {
  const requestId = ++costChartView.requestId
  costChartView.loading = true
  costChartView.error = false
  costChartView.rendered = ""
  renderCostBody()
  try {
    const query = `?range=${encodeURIComponent(costChartView.range)}&breakdown=${encodeURIComponent(costChartView.breakdown)}`
    const payload = await request(`${COST_API}${query}`)
    if (requestId !== costChartView.requestId) return false
    const series = readCostSeries(payload)
    if (series === null) throw new Error("cost payload is not a series")
    costChartView.data = series
    costChartView.loaded = true
    costChartView.error = false
    costChartView.loading = false
    costChartView.rendered = ""
    renderCostBody()
    if (typeof costSeriesHandler === "function") costSeriesHandler(costChartView.range, series)
    return true
  } catch {
    if (requestId !== costChartView.requestId) return false
    costChartView.error = true
    costChartView.loaded = true
    costChartView.loading = false
    costChartView.rendered = ""
    renderCostBody()
    if (typeof costSeriesHandler === "function") costSeriesHandler(costChartView.range, null)
    return false
  }
}

function setCostSeriesHandler(handler) {
  costSeriesHandler = typeof handler === "function" ? handler : null
  return costSeriesHandler
}

function renderCostChart(host, _cost) {
  ensureCostMounted(host)
  if (!costChartView.started) {
    costChartView.started = true
    void loadCostSeries()
    return
  }
  renderCostBody()
}

export { COST_RANGES, COST_METRICS, COST_SHAPES, COST_BREAKDOWNS, COST_DEFAULT_RANGE, COST_DEFAULT_METRIC, COST_DEFAULT_SHAPE, costChartView, formatCostValue, niceCostAxis, hasCostData, emptyText, costSeriesSpec, setCostSeriesHandler, setCostRange, renderCostChart }
