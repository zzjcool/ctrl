import { t, onLocaleChange } from "./i18n.js"
import { el } from "./web-utils.js"
import { numberOf } from "./time-format.js"
import { DASH, countText, tokenText, millisText, ratioText, sharePercent } from "./format.js"
import {
  CHART_TREND_EMPTY,
  CHART_TREND_THIN,
  CHART_TREND_DOT,
  CHART_TREND_WIDTH,
  CHART_TREND_SNAP,
  percentTick,
  rateTick,
  trendLegendOf,
  trendSpecOf,
} from "./trend-chart.js"
import { createChartVisibility } from "./chart-visibility.js"

const CHART_SRC = "/vendor/chartjs/chart.umd.min.js"
const CHART_ADAPTER_SRC = "/vendor/chartjs-adapter-date-fns/chartjs-adapter-date-fns.bundle.min.js"
const CHART_TIMEOUT_MS = 8000
const CHART_FALLBACK_MS = 0
const CHART_BAR = "--chart-bar"
const CHART_BAR_STRONG = "--chart-bar-strong"
const CHART_SERIES = ["--series-1", "--series-2", "--series-3", "--series-4", "--series-5", "--series-6"]
const CHART_ACCENT = "--chart-accent"
const CHART_GRID = "--chart-grid"
const CHART_AXIS = "--chart-axis"
const CHART_FONT = "--font-sans"
const CHART_SURFACE = "--panel"
const CHART_TEXT = "--fg"
const CHART_BODY = "--fg-body"
let CHART_MISSING_NOTE = t("charts.chart-library-failed-to-load-figures-are-in")
onLocaleChange(() => { CHART_MISSING_NOTE = t("charts.chart-library-failed-to-load-figures-are-in") })
const CHART_PAD = 8
const CHART_RADIUS = 8
const CHART_FONT_FLOOR = 12
const CHART_LABEL_MAX = 7
const CHART_LABEL_GAP = 12
const CHART_LABEL_DATE = 32
const CHART_AXIS_GUTTER = 40
const CHART_BAR_MAX = 22
const CHART_CALLS = "次"
let chartCalls = t("charts.calls")
onLocaleChange(() => { chartCalls = t("charts.calls") })
let CHART_LAG_NAMES = ["p50", "p95", "p99", t("charts.max")]
onLocaleChange(() => { CHART_LAG_NAMES = ["p50", "p95", "p99", t("charts.max")] })
const CHART_LAG_FIELDS = ["p50Ms", "p95Ms", "p99Ms", "maxMs"]
const CHART_LAG_FLOOR = 0.1
const CHART_LAG_TITLE = "事件循环卡顿分位 vs 阈值 · 对数刻度"
let chartLagTitle = t("charts.event-loop-lag-percentiles-vs-threshold-log")
onLocaleChange(() => { chartLagTitle = t("charts.event-loop-lag-percentiles-vs-threshold-log") })
const CHART_DIM = 0.22
const CHART_TICK_MAX = 4
const CHART_LINE = "--line"
let KIND_NAMES = { wake: t("charts.wake"), dream: t("charts.dream"), turn: t("charts.turn"), worker: t("charts.subtask"), heartbeat: t("charts.heartbeat"), scheduler: t("charts.scheduler"), compaction: t("charts.compaction") }
onLocaleChange(() => { KIND_NAMES = { wake: t("charts.wake"), dream: t("charts.dream"), turn: t("charts.turn"), worker: t("charts.subtask"), heartbeat: t("charts.heartbeat"), scheduler: t("charts.scheduler"), compaction: t("charts.compaction") } })

let chartLoad = null
let chartReady = null
let chartFailed = false
let chartWatched = false

const chartHosts = new Map()
const chartQueue = []
const chartVisibility = createChartVisibility(chartHosts, () => flushCharts())

function cssVar(name) {
  if (typeof document === "undefined" || typeof getComputedStyle !== "function") return ""
  const root = document.documentElement
  if (!root) return ""
  const value = getComputedStyle(root).getPropertyValue(name)
  return typeof value === "string" ? value.trim() : ""
}

function palette() {
  const root = typeof document === "undefined" ? null : document.documentElement
  const style = root && typeof getComputedStyle === "function" ? getComputedStyle(root) : null
  const read = (name) => {
    if (style === null) return ""
    const value = style.getPropertyValue(name)
    return typeof value === "string" ? value.trim() : ""
  }
  return {
    bar: read(CHART_BAR),
    barStrong: read(CHART_BAR_STRONG),
    series: CHART_SERIES.map(read),
    accent: read(CHART_ACCENT),
    grid: read(CHART_GRID),
    axis: read(CHART_AXIS),
    surface: read(CHART_SURFACE),
    text: read(CHART_TEXT),
    body: read(CHART_BODY),
    line: read(CHART_LINE),
  }
}

function fontSizeOf(node) {
  if (!node || typeof getComputedStyle !== "function") return CHART_FONT_FLOOR
  const raw = getComputedStyle(node).fontSize
  const size = Number.parseFloat(String(raw ?? ""))
  return Number.isFinite(size) && size > 0 ? size : CHART_FONT_FLOOR
}

function measureOf(node, property) {
  if (!node || typeof getComputedStyle !== "function") return Number.NaN
  return Number.parseFloat(String(getComputedStyle(node)[property] ?? ""))
}

function legendOf(items, options) {
  const hover = options !== undefined && typeof options.emphasis === "function" ? options.emphasis : null
  const list = el("div", "observe-legend")
  for (const [index, item] of items.entries()) {
    const row = el("span", "observe-legend-item")
    const swatch = el("span", "observe-legend-swatch")
    if (item.shape === "rule") swatch.dataset.shape = "rule"
    if (item.tone !== undefined) swatch.dataset.tone = item.tone
    if (typeof item.color === "string" && item.color !== "") swatch.style.background = item.color
    row.append(swatch, el("span", "observe-legend-name", item.name))
    if (item.value !== undefined && item.value !== null) row.append(el("span", "observe-legend-value is-mono", item.value))
    if (hover !== null) {
      row.dataset.series = String(index)
      row.addEventListener("mouseenter", () => hover(index))
      row.addEventListener("mouseleave", () => hover(-1))
    }
    list.append(row)
  }
  return list
}

function channelsOf(color) {
  const text = String(color ?? "").trim()
  const six = /^#([0-9a-f]{6})$/iu.exec(text)
  const three = /^#([0-9a-f]{3})$/iu.exec(text)
  if (six !== null) return [0, 2, 4].map((offset) => Number.parseInt(six[1].slice(offset, offset + 2), 16))
  if (three !== null) return [0, 1, 2].map((offset) => Number.parseInt(three[1].slice(offset, offset + 1).repeat(2), 16))
  return null
}

function blended(color, surface) {
  const ink = channelsOf(color)
  const back = channelsOf(surface)
  if (ink === null || back === null) return color
  const parts = ink.map((value, index) => Math.round(value * CHART_DIM + back[index] * (1 - CHART_DIM)))
  return `#${parts.map((value) => value.toString(16).padStart(2, "0")).join("")}`
}

function loadScript(src) {
  return new Promise((resolve, reject) => {
    if (typeof document === "undefined" || typeof document.createElement !== "function") {
      reject(new Error("there is no document to load chart.js into"))
      return
    }
    const script = document.createElement("script")
    script.src = src
    script.async = true
    script.addEventListener("load", () => resolve(true))
    script.addEventListener("error", () => reject(new Error(`${src} could not be fetched`)))
    const head = document.head ?? document.body
    if (head) head.append(script)
  })
}

function chartScript() {
  return new Promise((resolve, reject) => {
    if (typeof window !== "undefined" && typeof window.setTimeout === "function") {
      window.setTimeout(() => reject(new Error("chart.js took too long")), CHART_TIMEOUT_MS)
    }
    loadScript(CHART_SRC)
      .then(() => loadScript(CHART_ADAPTER_SRC))
      .then(() => resolve(globalThis.Chart ?? null), reject)
  })
}

function tune(Chart) {
  if (!Chart || !Chart.defaults) return null
  Chart.defaults.color = cssVar(CHART_AXIS)
  Chart.defaults.borderColor = cssVar(CHART_GRID)
  Chart.defaults.font.family = cssVar(CHART_FONT)
  return Chart
}

function chartLibrary() {
  chartLoad ??= chartScript().then(tune, () => null).then((Chart) => {
    if (Chart !== null) chartReady = Chart
    else chartFailed = true
    return Chart
  })
  return chartLoad
}

function tooltipOf(p, callbacks, filter) {
  const tooltip = {
    displayColors: false,
    backgroundColor: p.surface,
    borderColor: p.grid,
    borderWidth: 1,
    titleColor: p.text,
    bodyColor: p.body,
    cornerRadius: CHART_RADIUS,
    callbacks: callbacks ?? {},
    ...(filter === undefined ? {} : { filter }),
  }
  tooltip.padding = CHART_PAD
  return tooltip
}

function baseOptions(p, callbacks, filter) {
  const dpr = typeof globalThis.devicePixelRatio === "number" && globalThis.devicePixelRatio > 0 ? globalThis.devicePixelRatio : 1
  return {
    responsive: true,
    maintainAspectRatio: false,
    animation: false,
    devicePixelRatio: Math.min(dpr, 2),
    plugins: { legend: { display: false }, tooltip: tooltipOf(p, callbacks, filter) },
  }
}

function valueAxis(p, format, extra) {
  return {
    beginAtZero: true,
    grid: { color: p.grid },
    border: { display: false },
    ticks: { color: p.axis, callback: format, ...(extra ?? {}) },
  }
}

function nameAxis(p) {
  return { grid: { display: false }, border: { color: p.grid }, ticks: { color: p.axis } }
}

function tokenLines(bucket) {
  if (!bucket) return []
  return [
    t("charts.input-prompt-0", [tokenText(bucket.promptTokens)]),
    t("charts.output-completion-0", [tokenText(bucket.completionTokens)]),
    t("charts.cache-hit-0", [ratioText(hitOf(bucket))]),
  ]
}

function hitOf(bucket) {
  if (!bucket) return null
  const prompt = numberOf(bucket.promptTokens)
  const cached = numberOf(bucket.cachedTokens)
  if (prompt === null || cached === null || prompt <= 0) return null
  return cached / prompt
}

function shortDay(date) {
  const text = String(date ?? "")
  return text.length >= 10 ? text.slice(5).replace("-", "/") : text
}

function sparseTicks(count, most, text) {
  const step = Math.max(1, Math.ceil(count / most))
  const last = count - 1
  return (_value, index) => (last < 0 || (last - index) % step !== 0 ? "" : text(index))
}

function tickBudget(width, most, labelWidth) {
  const plot = (Number.isFinite(width) ? width : 0) - CHART_AXIS_GUTTER
  if (plot <= 0) return most
  return Math.max(2, Math.min(most, Math.floor(plot / (labelWidth + CHART_LABEL_GAP))))
}

function daySpec(days, width) {
  const p = palette()
  const calls = days.map((day) => numberOf(day.calls) ?? 0)
  const last = days.length - 1
  const peak = calls.reduce((most, value) => (value > most ? value : most), 0)
  const lastDate = last < 0 ? DASH : String(days[last].date ?? DASH)
  const colors = calls.map((_value, index) => (index === last ? p.barStrong : p.bar))
  return {
    type: "bar",
    size: "tall",
    title: t("charts.daily-calls-last-0-days", [days.length]),
    label: t("charts.bar-chart-daily-calls-last-0-days-peak-1-cal", [days.length, countText(peak), countText(calls[last])]),
    legend: [
      { name: lastDate, value: t("charts.0-calls", [countText(calls[last])]), color: p.barStrong },
      { name: t("charts.other-days"), value: null, color: p.bar },
    ],
    data: {
      labels: days.map((day) => shortDay(day.date)),
      datasets: [
        {
          label: t("charts.calls-2"),
          data: calls,
          backgroundColor: colors,
          borderRadius: CHART_RADIUS,
          maxBarThickness: CHART_BAR_MAX,
          categoryPercentage: 0.8,
          barPercentage: 0.7,
        },
      ],
    },
    options: {
      ...baseOptions(p, {
        title: (items) => (items.length === 0 ? "" : String(days[items[0].dataIndex]?.date ?? "")),
        label: (item) => t("charts.0-calls", [countText(item.parsed.y)]),
        afterLabel: (item) => tokenLines(days[item.dataIndex]),
      }),
      scales: {
        x: {
          grid: { display: false },
          border: { color: p.grid },
          ticks: { color: p.axis, autoSkip: false, maxRotation: 0, callback: sparseTicks(days.length, tickBudget(width, CHART_LABEL_MAX, CHART_LABEL_DATE), (at) => shortDay(days[at]?.date)) },
        },
        y: valueAxis(p, (value) => `${countText(value)} ${chartCalls}`),
      },
    },
  }
}

function kindNameOf(kind) {
  return KIND_NAMES[kind] === undefined ? kind : `${KIND_NAMES[kind]} ${kind}`
}

function kindsSpec(kinds, marker) {
  const p = palette()
  const calls = kinds.map((kind) => numberOf(kind.calls) ?? 0)
  const total = calls.reduce((sum, value) => sum + value, 0)
  const names = kinds.map((kind) => (kind.kind === "" ? DASH : kindNameOf(kind.kind)))
  const bar = p.bar
  const quiet = blended(bar, p.surface)
  const markOf = () => (marker === undefined || marker === null ? -1 : marker.index)
  const withShare = (value) => (total > 0 ? ` · ${sharePercent(value, total)}%` : "")
  return {
    type: "bar",
    size: "tall",
    title: t("charts.share-of-calls-by-kind"),
    label: t("charts.bar-chart-calls-by-kind-0", [kinds.map((_kind, index) => t("charts.0-1-calls-2", [names[index], countText(calls[index]), withShare(calls[index])])).join(t("format.commaSeparator"))]),
    legend: kinds.map((kind, index) => ({
      name: names[index],
      value: t("charts.0-calls-1-hit-2", [countText(calls[index]), withShare(calls[index]), ratioText(kind.cacheHitRate)]),
      color: bar,
    })),
    data: {
      labels: names,
      datasets: [
        {
          label: t("charts.calls-2"),
          data: calls,
          backgroundColor: (context) => {
            const marked = markOf()
            return marked >= 0 && context.dataIndex !== marked ? quiet : bar
          },
          borderRadius: CHART_RADIUS,
          maxBarThickness: CHART_BAR_MAX,
        },
      ],
    },
    options: {
      ...baseOptions(p, {
        title: (items) => (items.length === 0 ? "" : names[items[0].dataIndex]),
        label: (item) => t("charts.0-calls-1-hit-2", [countText(item.parsed.x), withShare(item.parsed.x), ratioText(kinds[item.dataIndex]?.cacheHitRate)]),
      }),
      indexAxis: "y",
      scales: { x: valueAxis(p, (value) => `${countText(value)} ${chartCalls}`, { maxRotation: 0, maxTicksLimit: CHART_TICK_MAX }), y: nameAxis(p) },
    },
  }
}

function lagCeiling(peak) {
  if (!(peak > CHART_LAG_FLOOR)) return 1
  return 10 ** Math.ceil(Math.log10(peak))
}

function isDecade(value) {
  const amount = numberOf(value)
  if (amount === null || amount <= 0) return false
  const exponent = Math.log10(amount)
  return Math.abs(exponent - Math.round(exponent)) < 1e-9
}

function decadeTick(value) {
  return isDecade(value) ? lagAxisText(value) : ""
}

function decadeOnly(axis) {
  axis.ticks = axis.ticks.filter((tick) => isDecade(tick.value))
}

function lagAxisText(value) {
  const amount = numberOf(value)
  return amount === null ? DASH : `${amount}ms`
}

function lagFloorNote(value) {
  const floor = lagAxisText(CHART_LAG_FLOOR)
  return t("charts.0-below-1-counted-as-2", [millisText(value), floor, floor])
}

function lagSpec(lag, limit) {
  const p = palette()
  const values = CHART_LAG_FIELDS.map((field) => numberOf(lag[field]))
  const line = numberOf(limit) ?? 0
  const peak = values.reduce((most, value) => (value !== null && value > most ? value : most), 0)
  const range = lagCeiling(peak)
  const floor = lagAxisText(CHART_LAG_FLOOR)
  const ceiling = lagAxisText(range)
  const plotted = values.map((value) => (value === null ? null : Math.max(CHART_LAG_FLOOR, value)))
  const inRange = line >= CHART_LAG_FLOOR && line <= range
  const datasets = [
    { type: "bar", label: t("charts.lag"), data: plotted, backgroundColor: p.bar, borderRadius: CHART_RADIUS, maxBarThickness: CHART_BAR_MAX },
  ]
  if (inRange) {
    datasets.push({ type: "line", label: t("charts.threshold"), data: CHART_LAG_NAMES.map(() => line), borderColor: p.accent, borderWidth: 2, borderDash: [4, 4], pointRadius: 0, fill: false })
  }
  const beyond = inRange ? "" : t("charts.outside-the-0-range", [ceiling])
  return {
    type: "bar",
    size: "mid",
    title: chartLagTitle,
    label: t("charts.bar-chart-lag-percentiles-x-axis-log-scale-i", [floor, ceiling, floor, floor, CHART_LAG_NAMES.map((name, index) => `${name} ${millisText(values[index])}`).join(t("format.commaSeparator")), millisText(line), beyond]),
    legend: [
      ...CHART_LAG_NAMES.map((name, index) => ({ name, value: millisText(values[index]), color: p.bar })),
      { name: t("charts.threshold"), value: `${millisText(line)}${beyond}`, shape: "rule", color: p.accent },
    ],
    data: { labels: CHART_LAG_NAMES, datasets },
    options: {
      ...baseOptions(p, {
        label: (item) => {
          if (item.dataset.type === "line") return t("charts.threshold-0", [millisText(line)])
          const value = values[item.dataIndex]
          if (value === null || value === undefined) return DASH
          return value < CHART_LAG_FLOOR ? lagFloorNote(value) : millisText(value)
        },
      }),
      indexAxis: "y",
      scales: {
        x: {
          type: "logarithmic",
          min: CHART_LAG_FLOOR,
          max: range,
          grid: { color: p.grid },
          border: { display: false },
          ticks: { color: p.axis, callback: decadeTick },
          afterBuildTicks: decadeOnly,
        },
        y: nameAxis(p),
      },
    },
  }
}

function trendSpec(frame, width) {
  return trendSpecOf(frame, width, palette(), baseOptions)
}

function trendStateOf(spec) {
  if (spec.empty) return "empty"
  return spec.thin ? "thin" : null
}

function markTrendState(host, entry, spec) {
  if (host.dataset.state === "missing") return
  const state = trendStateOf(spec)
  if (state === null) {
    if (host.dataset.state === "empty" || host.dataset.state === "thin") delete host.dataset.state
    if (entry.note !== null) {
      entry.note.remove()
      entry.note = null
    }
    return
  }
  if (host.dataset.state !== state) host.dataset.state = state
  const text = state === "empty" ? CHART_TREND_EMPTY : CHART_TREND_THIN
  if (entry.note === null) {
    const note = el("p", "observe-chart-note", text)
    note.dataset.state = state
    host.append(note)
    entry.note = note
    return
  }
  if (entry.note.textContent !== text) entry.note.textContent = text
  if (entry.note.dataset.state !== state) entry.note.dataset.state = state
}

function trendLegend(lines) {
  return trendLegendOf(lines, palette())
}

function trendBlock(options) {
  const host = el("div", "observe-chart")
  host.dataset.size = "flat"
  host.dataset.shape = "line"
  const plot = el("div", "observe-chart-plot")
  const canvas = el("canvas", "observe-chart-canvas")
  canvas.setAttribute("role", "img")
  canvas.setAttribute("aria-label", options.title)
  plot.append(canvas)
  host.append(plot)
  const legend = trendLegend(options.lines)
  if (legend.length > 0) host.append(legendOf(legend))
  const entry = {
    make: (width) => trendSpec(options.read(), width),
    canvas,
    marker: { index: -1 },
    chart: null,
    note: null,
    pending: false,
    persistent: true,
    signature: null,
    visible: false,
    observed: false,
    sync: (spec) => {
      const label = String(spec.label ?? "")
      if (canvas.getAttribute("aria-label") !== label) canvas.setAttribute("aria-label", label)
      markTrendState(host, entry, spec)
    },
  }
  chartHosts.set(host, entry)
  queueChart(host, entry)
  watchTheme()
  return host
}

function queueChart(host, entry) {
  if (entry.observed !== true) chartVisibility.watch(host, entry)
  if (entry.pending === true) return
  entry.pending = true
  chartQueue.push(host)
}

function chartSignature(spec, width) {
  const x = spec.options?.scales?.x
  const y = spec.options?.scales?.y
  const parts = [
    spec.label ?? "",
    spec.type ?? "",
    Number.isFinite(width) ? width : "",
    x?.min ?? "",
    x?.max ?? "",
    y?.min ?? "",
    y?.max ?? "",
    y?.stepSize ?? "",
    x?.ticks?.autoSkip ?? "",
    x?.ticks?.maxTicksLimit ?? "",
    y?.ticks?.stepSize ?? "",
  ]
  const labels = spec.data?.labels
  if (Array.isArray(labels)) parts.push(labels.join(","))
  for (const dataset of spec.data?.datasets ?? []) {
    parts.push(dataset.label ?? "")
    for (const point of dataset.data ?? []) {
      if (point !== null && typeof point === "object") parts.push(`${point.x ?? ""}:${point.y ?? ""}`)
      else parts.push(String(point))
    }
  }
  return parts.join("|")
}

function refreshChart(host) {
  const entry = chartHosts.get(host)
  if (!entry) return
  const width = measureOf(entry.canvas, "width")
  const spec = entry.make(width, entry.marker)
  if (typeof entry.sync === "function") entry.sync(spec)
  if (entry.chart === null) {
    if (!chartFailed && (chartLoad !== null || chartReady !== null) && connected(host) && host.dataset.state !== "missing") {
      queueChart(host, entry)
      flushCharts()
    }
    return
  }
  const signature = chartSignature(spec, width)
  if (entry.signature === signature) return
  entry.signature = signature
  entry.chart.data.labels = spec.data.labels
  for (const [index, dataset] of spec.data.datasets.entries()) {
    const target = entry.chart.data.datasets[index]
    if (target === undefined) continue
    for (const key of Object.keys(dataset)) {
      if (key !== "data") target[key] = dataset[key]
    }
    target.data = dataset.data
  }
  for (const axis of ["x", "y"]) {
    const target = entry.chart.options.scales?.[axis]
    const source = spec.options.scales?.[axis]
    if (target === undefined || target === null || source === undefined || source === null) continue
    target.min = source.min
    target.max = source.max
    if (target.ticks === undefined || target.ticks === null || source.ticks === undefined || source.ticks === null) continue
    target.ticks.callback = source.ticks.callback
    target.ticks.autoSkip = source.ticks.autoSkip
    target.ticks.maxTicksLimit = source.ticks.maxTicksLimit
    target.ticks.stepSize = source.ticks.stepSize
  }
  entry.chart.update("none")
}

function centerOf(center) {
  const box = el("div", "observe-chart-center")
  box.setAttribute("aria-hidden", "true")
  box.append(el("span", "observe-chart-center-value is-mono", center.value))
  if (typeof center.label === "string") box.append(el("span", "observe-chart-center-label is-mono", center.label))
  return box
}

function chartBlock(make) {
  const marker = { index: -1 }
  const spec = make(undefined, marker)
  const host = el("div", "observe-chart")
  host.dataset.size = typeof spec.size === "string" ? spec.size : "mid"
  host.dataset.shape = spec.type === "doughnut" ? "doughnut" : "bars"
  if (typeof spec.title === "string") host.append(el("p", "observe-chart-title", spec.title))
  const plot = el("div", "observe-chart-plot")
  const canvas = el("canvas", "observe-chart-canvas")
  canvas.setAttribute("role", "img")
  canvas.setAttribute("aria-label", spec.label)
  plot.append(canvas)
  if (spec.center !== undefined && spec.center !== null) plot.append(centerOf(spec.center))
  host.append(plot)
  if (Array.isArray(spec.legend) && spec.legend.length > 0) host.append(legendOf(spec.legend, { emphasis: (index) => emphasize(host, index) }))
  if (typeof spec.note === "string" && spec.note !== "") host.append(el("p", "observe-chart-note", spec.note))
  const entry = { make, canvas, marker, chart: null, pending: false, signature: null, visible: false, observed: false }
  chartHosts.set(host, entry)
  queueChart(host, entry)
  watchTheme()
  return host
}

function connected(node) {
  return typeof node.isConnected === "boolean" ? node.isConnected : true
}

function markMissing(host) {
  host.dataset.state = "missing"
  const entry = chartHosts.get(host)
  const own = entry === undefined || entry === null ? null : entry.note
  if (own !== null && own !== undefined) {
    own.textContent = CHART_MISSING_NOTE
    own.dataset.state = "missing"
    return
  }
  if (typeof host.querySelector === "function" && host.querySelector(".observe-chart-note") !== null) return
  const note = el("p", "observe-chart-note", CHART_MISSING_NOTE)
  note.dataset.state = "missing"
  host.append(note)
}

function dropChart(host, entry) {
  if (entry.chart !== null) entry.chart.destroy()
  entry.chart = null
  chartVisibility.unwatch(host, entry)
  if (entry.persistent === true) return false
  chartHosts.delete(host)
  return true
}

function emphasize(host, index) {
  const entry = chartHosts.get(host)
  if (!entry) return
  entry.marker.index = index
  if (entry.chart !== null) entry.chart.update("none")
}

function draw(Chart, host) {
  const entry = chartHosts.get(host)
  if (!entry) return
  entry.pending = false
  if (entry.chart !== null) entry.chart.destroy()
  entry.chart = null
  const width = measureOf(entry.canvas, "width")
  const spec = entry.make(width, entry.marker)
  Chart.defaults.font.size = fontSizeOf(entry.canvas)
  try {
    entry.chart = new Chart(entry.canvas, spec)
    entry.signature = chartSignature(spec, width)
    host.dataset.state = "drawn"
    if (typeof entry.sync === "function") entry.sync(spec)
  } catch {
    markMissing(host)
  }
}

function flushCharts() {
  for (const [host, entry] of [...chartHosts.entries()]) {
    if (connected(host)) continue
    dropChart(host, entry)
  }
  const hosts = chartQueue.splice(0)
  if (hosts.length === 0) return
  const ready = []
  const waiting = []
  const hidden = chartVisibility.hidden()
  for (const host of hosts) {
    const entry = chartHosts.get(host)
    if (!entry) continue
    entry.pending = false
    if (!connected(host)) {
      dropChart(host, entry)
      continue
    }
    if (hidden || entry.visible !== true) {
      entry.pending = true
      waiting.push(host)
      continue
    }
    ready.push(host)
  }
  if (waiting.length > 0) {
    chartQueue.push(...waiting)
    if (!hidden && chartVisibility.mode() === false) chartVisibility.fallback()
  }
  if (ready.length === 0) return
  void chartLibrary().then((Chart) => {
    for (const host of ready) {
      const entry = chartHosts.get(host)
      if (!entry) continue
      if (!connected(host)) {
        entry.pending = false
        dropChart(host, entry)
        continue
      }
      if (chartVisibility.hidden()) {
        entry.pending = true
        chartQueue.push(host)
        continue
      }
      entry.pending = false
      if (Chart === null) markMissing(host)
      else draw(Chart, host)
    }
  })
}

function retint() {
  void chartLibrary().then((Chart) => {
    if (Chart === null) return
    tune(Chart)
    for (const [host, entry] of [...chartHosts.entries()]) {
      if (!connected(host)) {
        dropChart(host, entry)
        continue
      }
      draw(Chart, host)
    }
  })
}

function preloadCharts() {
  if (typeof document === "undefined" || chartVisibility.hidden()) return
  void chartLibrary()
}

function watchTheme() {
  chartVisibility.wire()
  if (chartWatched || typeof window === "undefined") return
  chartWatched = true
  const media = typeof window.matchMedia === "function" ? window.matchMedia("(prefers-color-scheme: dark)") : null
  if (media && typeof media.addEventListener === "function") media.addEventListener("change", retint)
  const root = typeof document === "undefined" ? null : document.documentElement
  if (typeof MutationObserver === "function" && root) {
    const observer = new MutationObserver(retint)
    observer.observe(root, { attributes: true, attributeFilter: ["data-theme", "data-theme-mode", "data-palette"] })
  }
}

export { CHART_SRC, CHART_ADAPTER_SRC, CHART_TIMEOUT_MS, CHART_BAR, CHART_BAR_STRONG, CHART_SERIES, CHART_MISSING_NOTE, CHART_LAG_FLOOR, CHART_LAG_TITLE, CHART_TREND_EMPTY, CHART_TREND_THIN, CHART_TREND_DOT, CHART_TREND_SNAP, CHART_TREND_WIDTH, palette, tickBudget, legendOf, baseOptions, chartScript, chartLibrary, preloadCharts, chartBlock, flushCharts, daySpec, kindsSpec, lagSpec, percentTick, rateTick, trendSpec, trendBlock, refreshChart }
