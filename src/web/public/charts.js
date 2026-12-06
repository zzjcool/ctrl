import { el } from "./web-utils.js"
import { numberOf } from "./time-format.js"
import { DASH, countText, tokenText, millisText, ratioText, sharePercent } from "./format.js"

const CHART_SRC = "/vendor/chartjs/chart.umd.min.js"
const CHART_TIMEOUT_MS = 8000
const CHART_INK = ["--chart-1", "--chart-2", "--chart-3", "--chart-4", "--chart-5"]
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
const CHART_LABEL_MAX_DREAM = 4
const CHART_LABEL_GAP = 12
const CHART_LABEL_DATE = 32
const CHART_LABEL_STAMP = 68
const CHART_AXIS_GUTTER = 40
const CHART_BAR_MAX = 22
const CHART_CUTOUT_RING = "72%"
const CHART_CALLS = "次"
const CHART_SECONDS = "耗时"
const CHART_LAG_NAMES = ["p50", "p95", "p99", "最大"]
const CHART_LAG_FIELDS = ["p50Ms", "p95Ms", "p99Ms", "maxMs"]
const CHART_LAG_FLOOR = 0.1
const CHART_LAG_TITLE = "事件循环卡顿分位 vs 阈值 · 对数刻度"
const CHART_DREAM_DIRECTION = "左新右旧"
const CHART_DIM = 0.22
const CHART_TICK_MAX = 4
const KIND_NAMES = { wake: "唤醒", dream: "做梦", turn: "回合", worker: "子任务", heartbeat: "心跳", scheduler: "调度" }

let chartLoad = null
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
    ink: CHART_INK.map(cssVar),
    series: CHART_SERIES.map(cssVar),
    accent: cssVar(CHART_ACCENT),
    grid: cssVar(CHART_GRID),
    axis: cssVar(CHART_AXIS),
    surface: cssVar(CHART_SURFACE),
    text: cssVar(CHART_TEXT),
    body: cssVar(CHART_BODY),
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

function inkOf(p, index) {
  return p.ink[index % p.ink.length]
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
  chartLoad ??= chartScript().then(tune, () => null)
  return chartLoad
}

function tooltipOf(p, callbacks) {
  const tooltip = {
    displayColors: false,
    backgroundColor: p.surface,
    borderColor: p.grid,
    borderWidth: 1,
    titleColor: p.text,
    bodyColor: p.body,
    cornerRadius: CHART_RADIUS,
    callbacks: callbacks ?? {},
  }
  tooltip.padding = CHART_PAD
  return tooltip
}

function baseOptions(p, callbacks) {
  return {
    responsive: true,
    maintainAspectRatio: false,
    animation: false,
    plugins: { legend: { display: false }, tooltip: tooltipOf(p, callbacks) },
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

function dayClockOf(stamp) {
  const text = String(stamp ?? "")
  return text.length >= 16 ? `${text.slice(5, 7)}/${text.slice(8, 10)} ${text.slice(11, 16)}` : DASH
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
  const colors = calls.map((_value, index) => (index === last ? p.accent : inkOf(p, 0)))
  return {
    type: "bar",
    size: "tall",
    title: `每日调用次数 · 近 ${days.length} 天`,
    label: `柱状图：每日调用次数，近 ${days.length} 天，最高 ${countText(peak)} 次，最近一天 ${countText(calls[last])} 次`,
    legend: [
      { name: lastDate, value: `${countText(calls[last])} 次`, color: p.accent },
      { name: "其他天", value: null, color: inkOf(p, 0) },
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
  const ink = inkOf(p, 0)
  const quiet = blended(ink, p.surface)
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
      color: ink,
    })),
    data: {
      labels: names,
      datasets: [
        {
          label: "调用次数",
          data: calls,
          backgroundColor: (context) => {
            const marked = markOf()
            return marked >= 0 && context.dataIndex !== marked ? quiet : ink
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

function neverSpec(memory) {
  const p = palette()
  const never = numberOf(memory.neverRecalled) ?? 0
  const total = numberOf(memory.memories) ?? 0
  const seen = Math.max(0, total - never)
  return {
    type: "doughnut",
    size: "ring",
    title: "从未进入上下文的记忆",
    label: `环形图：记忆共 ${countText(total)} 条，从未进入上下文 ${countText(never)} 条，进入过 ${countText(seen)} 条`,
    center: { value: ratioText(memory.neverRecalledRatio), label: `${countText(never)} / ${countText(total)}` },
    legend: [
      { name: "从未进入上下文", value: `${countText(never)} 条`, color: seriesOf(p, 0) },
      { name: "进入过上下文", value: `${countText(seen)} 条`, color: seriesOf(p, 1) },
    ],
    data: {
      labels: ["从未进入上下文", "进入过上下文"],
      datasets: [
        {
          label: "记忆",
          data: [never, seen],
          backgroundColor: [seriesOf(p, 0), seriesOf(p, 1)],
          borderColor: p.surface,
          borderWidth: 2,
        },
      ],
    },
    options: {
      ...baseOptions(p, { label: (item) => `${countText(item.parsed)} 条 · ${sharePercent(item.parsed, total)}%` }),
      cutout: CHART_CUTOUT_RING,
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
    { type: "bar", label: "卡顿", data: plotted, backgroundColor: inkOf(p, 0), borderRadius: CHART_RADIUS, maxBarThickness: CHART_BAR_MAX },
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
      ...CHART_LAG_NAMES.map((name, index) => ({ name, value: millisText(values[index]), color: inkOf(p, 0) })),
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

function runLines(run) {
  const lines = [`新增 ${countText(run.added)} · 合并 ${countText(run.merged)} · 替代 ${countText(run.superseded)} · 教训 ${countText(run.lessons)}`]
  if (run.error !== null) lines.push(run.error)
  return lines
}

function dreamSpec(runs, width) {
  const p = palette()
  const failed = runs.map((run) => run.error !== null)
  const seconds = runs.map((run) => Math.round((numberOf(run.ms) ?? 0) / 100) / 10)
  const longest = seconds.reduce((most, value) => (value > most ? value : most), 0)
  const failures = failed.filter((isFailed) => isFailed).length
  return {
    type: "bar",
    size: "mid",
    title: `最近 ${runs.length} 次做梦耗时 · ${CHART_DREAM_DIRECTION}`,
    label: `柱状图：最近 ${runs.length} 次做梦耗时，最长 ${longest} 秒，失败 ${failures} 次`,
    legend: [
      { name: "正常", value: `${runs.length - failures} 次`, color: seriesOf(p, 0) },
      { name: "失败", value: `${failures} 次`, color: seriesOf(p, 1) },
    ],
    data: {
      labels: runs.map((run) => dayClockOf(run.startedAt)),
      datasets: [
        {
          label: CHART_SECONDS,
          data: seconds,
          backgroundColor: failed.map((isFailed) => (isFailed ? seriesOf(p, 1) : seriesOf(p, 0))),
          borderRadius: CHART_RADIUS,
          maxBarThickness: CHART_BAR_MAX,
        },
      ],
    },
    options: {
      ...baseOptions(p, {
        title: (items) => (items.length === 0 ? "" : String(runs[items[0].dataIndex]?.startedAt ?? "")),
        label: (item) => `${item.parsed.y} 秒`,
        afterLabel: (item) => runLines(runs[item.dataIndex]),
      }),
      scales: {
        x: {
          grid: { display: false },
          border: { color: p.grid },
          ticks: { color: p.axis, autoSkip: false, maxRotation: 0, callback: sparseTicks(runs.length, tickBudget(width, CHART_LABEL_MAX_DREAM, CHART_LABEL_STAMP), (at) => dayClockOf(runs[at]?.startedAt)) },
        },
        y: valueAxis(p, (value) => `${value}s`),
      },
    },
  }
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
  chartHosts.set(host, { make, canvas, marker, chart: null })
  chartQueue.push(host)
  watchTheme()
  return host
}

function connected(node) {
  return typeof node.isConnected === "boolean" ? node.isConnected : true
}

function markMissing(host) {
  host.dataset.state = "missing"
  if (typeof host.querySelector === "function" && host.querySelector(".observe-chart-note") !== null) return
  host.append(el("p", "observe-chart-note", CHART_MISSING_NOTE))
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
  if (entry.chart !== null) entry.chart.destroy()
  entry.chart = null
  const spec = entry.make(measureOf(entry.canvas, "width"), entry.marker)
  Chart.defaults.font.size = fontSizeOf(entry.canvas)
  try {
    entry.chart = new Chart(entry.canvas, spec)
    host.dataset.state = "drawn"
  } catch {
    markMissing(host)
  }
}

function flushCharts() {
  for (const [host, entry] of [...chartHosts.entries()]) {
    if (connected(host)) continue
    if (entry.chart !== null) entry.chart.destroy()
    chartHosts.delete(host)
  }
  const hosts = chartQueue.splice(0)
  if (hosts.length === 0) return
  void chartLibrary().then((Chart) => {
    for (const host of hosts) {
      const entry = chartHosts.get(host)
      if (!entry) continue
      if (!connected(host)) {
        chartHosts.delete(host)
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
        if (entry.chart !== null) entry.chart.destroy()
        chartHosts.delete(host)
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
    observer.observe(root, { attributes: true, attributeFilter: ["data-theme", "data-theme-mode"] })
  }
}

export {
  CHART_SRC,
  CHART_TIMEOUT_MS,
  CHART_INK,
  CHART_SERIES,
  CHART_MISSING_NOTE,
  CHART_LAG_NAMES,
  CHART_LAG_FLOOR,
  CHART_LAG_TITLE,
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
  neverSpec,
  lagSpec,
  dreamSpec,
}
