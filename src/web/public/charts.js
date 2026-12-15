import { el } from "./web-utils.js"
import { numberOf } from "./time-format.js"
import { DASH, countText, tokenText, millisText, ratioText, sharePercent, stampText, bytesText } from "./format.js"

const CHART_SRC = "/vendor/chartjs/chart.umd.min.js"
const CHART_TIMEOUT_MS = 8000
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
const CHART_MISSING_NOTE = "图表库没加载出来，数字在图例里"
const CHART_PAD = 8
const CHART_RADIUS = 8
const CHART_FONT_FLOOR = 12
const CHART_LABEL_MAX = 7
const CHART_LABEL_GAP = 12
const CHART_LABEL_DATE = 32
const CHART_AXIS_GUTTER = 40
const CHART_BAR_MAX = 22
const CHART_CALLS = "次"
const CHART_LAG_NAMES = ["p50", "p95", "p99", "最大"]
const CHART_LAG_FIELDS = ["p50Ms", "p95Ms", "p99Ms", "maxMs"]
const CHART_LAG_FLOOR = 0.1
const CHART_LAG_TITLE = "事件循环卡顿分位 vs 阈值 · 对数刻度"
const CHART_DIM = 0.22
const CHART_TICK_MAX = 4
const CHART_TREND_EMPTY = "没有采样"
const CHART_TREND_THIN = "只有一个采样点，曲线要两个点才成形"
const CHART_TREND_DOT = 2
const CHART_TREND_WIDTH = 1.5
const CHART_TREND_GRID = [1 / 3, 2 / 3]
const CHART_TREND_SNAP = 4
const CHART_LINE = "--line"
const KIND_NAMES = { wake: "唤醒", dream: "做梦", turn: "回合", worker: "子任务", heartbeat: "心跳", scheduler: "调度", compaction: "压缩" }

let chartLoad = null
let chartReady = null
let chartWatched = false

const chartHosts = new Map()
const chartQueue = []

function cssVar(name) {
  if (typeof document === "undefined" || typeof getComputedStyle !== "function") return ""
  const root = document.documentElement
  if (!root) return ""
  const value = getComputedStyle(root).getPropertyValue(name)
  return typeof value === "string" ? value.trim() : ""
}

function palette() {
  return {
    bar: cssVar(CHART_BAR),
    barStrong: cssVar(CHART_BAR_STRONG),
    series: CHART_SERIES.map(cssVar),
    accent: cssVar(CHART_ACCENT),
    grid: cssVar(CHART_GRID),
    axis: cssVar(CHART_AXIS),
    surface: cssVar(CHART_SURFACE),
    text: cssVar(CHART_TEXT),
    body: cssVar(CHART_BODY),
    line: cssVar(CHART_LINE),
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

function seriesOf(p, index) {
  return p.series[index % p.series.length]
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

function chartScript() {
  return new Promise((resolve, reject) => {
    if (typeof document === "undefined" || typeof document.createElement !== "function") {
      reject(new Error("there is no document to load chart.js into"))
      return
    }
    const script = document.createElement("script")
    script.src = CHART_SRC
    script.async = true
    script.addEventListener("load", () => resolve(globalThis.Chart ?? null))
    script.addEventListener("error", () => reject(new Error("chart.js could not be fetched")))
    const head = document.head ?? document.body
    if (head) head.append(script)
    if (typeof window !== "undefined" && typeof window.setTimeout === "function") {
      window.setTimeout(() => reject(new Error("chart.js took too long")), CHART_TIMEOUT_MS)
    }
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
  return {
    responsive: true,
    maintainAspectRatio: false,
    animation: false,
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
    `输入 prompt ${tokenText(bucket.promptTokens)}`,
    `输出 completion ${tokenText(bucket.completionTokens)}`,
    `缓存命中 ${ratioText(hitOf(bucket))}`,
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
    title: `每日调用次数 · 近 ${days.length} 天`,
    label: `柱状图：每日调用次数，近 ${days.length} 天，最高 ${countText(peak)} 次，最近一天 ${countText(calls[last])} 次`,
    legend: [
      { name: lastDate, value: `${countText(calls[last])} 次`, color: p.barStrong },
      { name: "其他天", value: null, color: p.bar },
    ],
    data: {
      labels: days.map((day) => shortDay(day.date)),
      datasets: [
        {
          label: "调用次数",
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
        label: (item) => `${countText(item.parsed.y)} 次`,
        afterLabel: (item) => tokenLines(days[item.dataIndex]),
      }),
      scales: {
        x: {
          grid: { display: false },
          border: { color: p.grid },
          ticks: { color: p.axis, autoSkip: false, maxRotation: 0, callback: sparseTicks(days.length, tickBudget(width, CHART_LABEL_MAX, CHART_LABEL_DATE), (at) => shortDay(days[at]?.date)) },
        },
        y: valueAxis(p, (value) => `${countText(value)} ${CHART_CALLS}`),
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
    title: "按 kind 的调用占比",
    label: `条形图：调用次数按 kind 拆分，${kinds.map((_kind, index) => `${names[index]} ${countText(calls[index])} 次${withShare(calls[index])}`).join("，")}`,
    legend: kinds.map((kind, index) => ({
      name: names[index],
      value: `${countText(calls[index])} 次${withShare(calls[index])} · 命中 ${ratioText(kind.cacheHitRate)}`,
      color: bar,
    })),
    data: {
      labels: names,
      datasets: [
        {
          label: "调用次数",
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
        label: (item) => `${countText(item.parsed.x)} 次${withShare(item.parsed.x)} · 命中 ${ratioText(kinds[item.dataIndex]?.cacheHitRate)}`,
      }),
      indexAxis: "y",
      scales: { x: valueAxis(p, (value) => `${countText(value)} ${CHART_CALLS}`, { maxRotation: 0, maxTicksLimit: CHART_TICK_MAX }), y: nameAxis(p) },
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
  return `${millisText(value)}（低于 ${floor}，按 ${floor} 计）`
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
    { type: "bar", label: "卡顿", data: plotted, backgroundColor: p.bar, borderRadius: CHART_RADIUS, maxBarThickness: CHART_BAR_MAX },
  ]
  if (inRange) {
    datasets.push({ type: "line", label: "阈值", data: CHART_LAG_NAMES.map(() => line), borderColor: p.accent, borderWidth: 2, borderDash: [4, 4], pointRadius: 0, fill: false })
  }
  const beyond = inRange ? "" : `（在 ${ceiling} 量程之外）`
  return {
    type: "bar",
    size: "mid",
    title: CHART_LAG_TITLE,
    label: `条形图：卡顿分位，横轴毫秒对数刻度 ${floor} 到 ${ceiling}，低于 ${floor} 按 ${floor} 计，${CHART_LAG_NAMES.map((name, index) => `${name} ${millisText(values[index])}`).join("，")}，阈值 ${millisText(line)}${beyond}`,
    legend: [
      ...CHART_LAG_NAMES.map((name, index) => ({ name, value: millisText(values[index]), color: p.bar })),
      { name: "阈值", value: `${millisText(line)}${beyond}`, shape: "rule", color: p.accent },
    ],
    data: { labels: CHART_LAG_NAMES, datasets },
    options: {
      ...baseOptions(p, {
        label: (item) => {
          if (item.dataset.type === "line") return `阈值 ${millisText(line)}`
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

function percentTick(value) {
  const amount = numberOf(value)
  if (amount === null) return DASH
  return `${Number.isInteger(amount) ? amount : amount.toFixed(1)}%`
}

function rateTick(value) {
  const amount = numberOf(value)
  return amount === null ? DASH : `${bytesText(amount)}/s`
}

function bytesTick(value) {
  const amount = numberOf(value)
  return amount === null ? DASH : bytesText(amount)
}

function trendTick(kind) {
  if (kind === "bytes") return rateTick
  return kind === "size" ? bytesTick : percentTick
}

function timeMs(at) {
  const ms = Date.parse(String(at ?? ""))
  return Number.isFinite(ms) ? ms : null
}

function trendWindow(frame) {
  const from = numberOf(frame.window?.from)
  const to = numberOf(frame.window?.to)
  if (from !== null && to !== null && to > from) return { from, to }
  const stamps = frame.at.map(timeMs).filter((ms) => ms !== null)
  const end = stamps.length === 0 ? null : stamps[stamps.length - 1]
  return end === null ? null : { from: Math.min(stamps[0], end - 1), to: end }
}

function trendNearest(item, _index, items) {
  const caret = Number(item?.chart?.tooltip?._eventPosition?.x)
  const distance = (entry) => Math.abs(Number(entry?.element?.x) - caret)
  return Number.isFinite(caret) && distance(item) <= Math.min(...items.map(distance)) + 0.001
}

function trendColor(p, count, index) {
  return count === 1 ? p.barStrong : seriesOf(p, index)
}

function trendGrid() {
  return {
    id: "observeTrendGrid",
    beforeDatasetsDraw(chart) {
      const area = chart.chartArea
      if (area === undefined || area === null) return
      const ctx = chart.ctx
      ctx.save()
      ctx.strokeStyle = cssVar(CHART_LINE)
      ctx.lineWidth = 1
      for (const step of CHART_TREND_GRID) {
        const y = area.top + area.height * step
        ctx.beginPath()
        ctx.moveTo(area.left, y)
        ctx.lineTo(area.right, y)
        ctx.stroke()
      }
      ctx.restore()
    },
  }
}

function trendSpec(frame) {
  const p = palette()
  const tick = trendTick(frame.kind)
  const window = trendWindow(frame)
  const read = frame.lines.map((line) => line.values.map((value) => numberOf(value)))
  const lines = frame.lines.map((line, index) => ({
    label: line.name,
    data: read[index].map((value, position) => ({ x: timeMs(frame.at[position]), y: value })),
    borderColor: trendColor(p, frame.lines.length, index),
    borderWidth: CHART_TREND_WIDTH,
    borderCapStyle: "round",
    borderJoinStyle: "round",
    pointHoverRadius: CHART_TREND_DOT,
    pointHitRadius: CHART_TREND_SNAP,
    tension: 0,
    spanGaps: false,
    fill: false,
  }))
  const latest = read.map((values) => (values.length === 0 ? null : values[values.length - 1]))
  const empty = read.every((values) => values.every((value) => value === null)) || latest.every((value) => value === null)
  const thin = !empty && read.every((values) => values.filter((value) => value !== null).length < 2)
  for (const [index, line] of lines.entries()) {
    line.pointRadius = read[index].filter((value) => value !== null).length < 2 ? CHART_TREND_DOT : 0
    line.pointBackgroundColor = line.pointBorderColor = line.borderColor
  }
  const now = latest.map((value) => (value === null ? DASH : tick(value))).join(" · ")
  const label = empty ? `折线图：${frame.title}，${CHART_TREND_EMPTY}` : thin ? `折线图：${frame.title}，最近 ${now}，${CHART_TREND_THIN}` : `折线图：${frame.title}，最近 ${now}`
  const yAxis = { display: false, beginAtZero: true, grid: { display: false }, border: { display: false }, ...(Number.isFinite(frame.min) ? { min: frame.min } : {}), ...(Number.isFinite(frame.max) ? { max: frame.max } : {}) }
  return {
    type: "line",
    size: "flat",
    label,
    empty,
    thin,
    legend: frame.lines.length < 2 ? [] : trendLegend(frame.lines),
    plugins: [trendGrid()],
    data: { datasets: lines },
    options: {
      ...baseOptions(p, {
        title: (items) => (items.length === 0 ? "" : stampText(items[0].parsed.x)),
        label: (item) => {
          const value = numberOf(item.parsed.y)
          return value === null ? `${item.dataset.label} ${DASH}` : `${item.dataset.label} ${tick(value)}`
        },
      }, trendNearest),
      interaction: { mode: "x", intersect: false },
      scales: {
        x: { type: "linear", display: false, ...(window === null ? {} : { min: window.from, max: window.to }) },
        y: yAxis,
      },
    },
  }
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
  host.dataset.state = state
  const text = state === "empty" ? CHART_TREND_EMPTY : CHART_TREND_THIN
  if (entry.note === null) {
    const note = el("p", "observe-chart-note", text)
    note.dataset.state = state
    host.append(note)
    entry.note = note
    return
  }
  entry.note.textContent = text
  entry.note.dataset.state = state
}

function trendLegend(lines) {
  if (lines.length < 2) return []
  const p = palette()
  return lines.map((line, index) => ({ name: line.name, shape: "rule", color: trendColor(p, lines.length, index) }))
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
    make: () => trendSpec(options.read()),
    canvas,
    marker: { index: -1 },
    chart: null,
    note: null,
    pending: false,
    persistent: true,
    sync: (spec) => {
      canvas.setAttribute("aria-label", spec.label)
      markTrendState(host, entry, spec)
    },
  }
  chartHosts.set(host, entry)
  queueChart(host, entry)
  watchTheme()
  return host
}

function queueChart(host, entry) {
  if (entry.pending === true) return
  entry.pending = true
  chartQueue.push(host)
}

function refreshChart(host) {
  const entry = chartHosts.get(host)
  if (!entry) return
  const spec = entry.make()
  if (typeof entry.sync === "function") entry.sync(spec)
  if (entry.chart === null) {
    if (chartReady !== null && connected(host) && host.dataset.state !== "missing") {
      queueChart(host, entry)
      flushCharts()
    }
    return
  }
  entry.chart.data.labels = spec.data.labels
  for (const [index, dataset] of spec.data.datasets.entries()) {
    const target = entry.chart.data.datasets[index]
    if (target === undefined) continue
    target.data = dataset.data
  }
  for (const axis of ["x", "y"]) {
    const target = entry.chart.options.scales?.[axis]
    const source = spec.options.scales?.[axis]
    if (target === undefined || target === null || source === undefined || source === null) continue
    target.min = source.min
    target.max = source.max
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
  const entry = { make, canvas, marker, chart: null, pending: false }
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
  const spec = entry.make(measureOf(entry.canvas, "width"), entry.marker)
  Chart.defaults.font.size = fontSizeOf(entry.canvas)
  try {
    entry.chart = new Chart(entry.canvas, spec)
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
  void chartLibrary().then((Chart) => {
    for (const host of hosts) {
      const entry = chartHosts.get(host)
      if (!entry) continue
      entry.pending = false
      if (!connected(host)) {
        dropChart(host, entry)
        continue
      }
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

function watchTheme() {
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

export {
  CHART_SRC,
  CHART_TIMEOUT_MS,
  CHART_BAR,
  CHART_BAR_STRONG,
  CHART_SERIES,
  CHART_MISSING_NOTE,
  CHART_LAG_NAMES,
  CHART_LAG_FLOOR,
  CHART_LAG_TITLE,
  CHART_TREND_EMPTY,
  CHART_TREND_THIN,
  CHART_TREND_DOT,
  CHART_TREND_SNAP,
  CHART_TREND_WIDTH,
  CHART_TREND_GRID,
  palette,
  fontSizeOf,
  tickBudget,
  legendOf,
  chartScript,
  chartLibrary,
  chartBlock,
  flushCharts,
  watchTheme,
  retint,
  daySpec,
  kindsSpec,
  lagSpec,
  percentTick,
  rateTick,
  trendSpec,
  trendBlock,
  refreshChart,
}
