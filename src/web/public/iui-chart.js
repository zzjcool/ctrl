import { t } from "./i18n.js"
import { IUI_BAR_LIMIT, iuiFormatNumber, iuiFormatValue, iuiClip } from "./iui-base.js"
import { arrayOf, nodeOf, numberArg, setAttr, setClass, setHidden, setText, svgOf } from "./iui-dom.js"

const LABEL_LIMIT = 120
const CHART_HEIGHT = 220
const CHART_EMPTY_HEIGHT = 120
const CHART_WIDTH_FALLBACK = 640
const CHART_PAD_LEFT = 44
const CHART_PAD_RIGHT = 8
const CHART_PAD_TOP = 22
const CHART_PAD_BOTTOM = 30
const CHART_TICKS = 4
const CHART_LABEL_SIZE = 12

function clip(value, limit) {
  return iuiClip(value, limit)
}

function niceStep(maxValue) {
  const raw = maxValue > 0 ? maxValue / CHART_TICKS : 1
  const magnitude = Math.pow(10, Math.floor(Math.log10(raw)))
  const normalized = raw / magnitude
  const step = normalized <= 1 ? 1 : normalized <= 2 ? 2 : normalized <= 2.5 ? 2.5 : normalized <= 5 ? 5 : 10
  return step * magnitude
}

function chartTicks(maxValue) {
  if (maxValue <= 0) return { max: 1, raw: 0, ticks: [0, 0.5, 1] }
  const step = niceStep(maxValue)
  const top = Math.ceil(maxValue / step - 1e-9) * step
  const ticks = []
  for (let value = 0; value <= top + step / 2; value += step) ticks.push(Number(value.toFixed(6)))
  return { max: top, raw: maxValue, ticks }
}

function formatTick(value) {
  const abs = Math.abs(value)
  if (abs >= 1000000) return `${iuiFormatNumber(value / 1000000)}M`
  if (abs >= 10000) return `${iuiFormatNumber(value / 1000)}k`
  return iuiFormatNumber(value)
}

function labelWidth(text) {
  let total = 0
  for (const char of text) total += char.codePointAt(0) > 255 ? CHART_LABEL_SIZE : CHART_LABEL_SIZE * 0.56
  return total
}

function fitLabel(label, maxWidth) {
  const limit = Math.max(CHART_LABEL_SIZE, maxWidth - 4)
  if (labelWidth(label) <= limit) return label
  let out = ""
  for (const char of label) {
    if (labelWidth(`${out}${char}…`) > limit) break
    out += char
  }
  return out === "" ? "…" : `${out}…`
}

function chartGeometry(count, width, height) {
  const left = CHART_PAD_LEFT
  const right = Math.max(left + 24, width - CHART_PAD_RIGHT)
  const top = CHART_PAD_TOP
  const baseline = height - CHART_PAD_BOTTOM
  const plotHeight = Math.max(24, baseline - top)
  const slot = count > 0 ? (right - left) / count : 0
  const barWidth = Math.max(4, Math.min(30, slot * 0.5))
  return { width, height, left, right, top, baseline, plotHeight, slot, barWidth }
}

function chartWidthOf(entry) {
  const measured = entry.plot && typeof entry.plot.clientWidth === "number" ? entry.plot.clientWidth : 0
  return Math.max(200, measured > 0 ? measured : CHART_WIDTH_FALLBACK)
}

function ensureChartNodes(inst, entry) {
  if (entry.title) return
  const doc = inst.doc
  entry.title = nodeOf(doc, "figcaption", "iui-chart-title")
  entry.plot = nodeOf(doc, "div", "iui-chart-plot")
  entry.svg = svgOf(doc, "svg")
  setClass(entry.svg, "iui-chart-svg")
  setAttr(entry.svg, "role", "group")
  setAttr(entry.svg, "preserveAspectRatio", "none")
  entry.gridLayer = svgOf(doc, "g")
  setClass(entry.gridLayer, "iui-chart-grid")
  entry.barsLayer = svgOf(doc, "g")
  setClass(entry.barsLayer, "iui-chart-bars")
  entry.labelsLayer = svgOf(doc, "g")
  setClass(entry.labelsLayer, "iui-chart-labels")
  entry.svg.appendChild(entry.gridLayer)
  entry.svg.appendChild(entry.barsLayer)
  entry.svg.appendChild(entry.labelsLayer)
  entry.tip = nodeOf(doc, "div", "iui-chart-tip")
  setAttr(entry.tip, "role", "status")
  setAttr(entry.tip, "aria-live", "polite")
  entry.tipLabel = nodeOf(doc, "span", "iui-chart-tip-label")
  entry.tipValue = nodeOf(doc, "span", "iui-chart-tip-value")
  entry.tip.appendChild(entry.tipLabel)
  entry.tip.appendChild(entry.tipValue)
  setHidden(entry.tip, true)
  entry.plot.appendChild(entry.svg)
  entry.plot.appendChild(entry.tip)
  entry.el.appendChild(entry.title)
  entry.el.appendChild(entry.plot)
  entry.bars = []
  entry.tipIndex = -1
  entry.pinned = -1
  if (typeof ResizeObserver === "function") {
    entry.observer = new ResizeObserver(() => {
      if (entry.chartData) layoutChart(inst, entry)
    })
    entry.observer.observe(entry.plot)
  }
}

function barClass(bar, active) {
  const parts = ["iui-bar"]
  if (bar.strong) parts.push("is-strong")
  if (active) parts.push("is-active")
  return parts.join(" ")
}

function showChartTip(entry, index) {
  const bar = entry.bars[index]
  if (!bar || !entry.chartData) return
  const label = entry.chartData.labels[index] ?? ""
  const value = entry.chartData.values[index] ?? 0
  const width = entry.geo ? entry.geo.width : CHART_WIDTH_FALLBACK
  const margin = Math.min(64, width / 2)
  const left = Math.min(Math.max(bar.cx, margin), width - margin)
  const below = bar.y < 56
  entry.tipIndex = index
  setText(entry.tipLabel, label)
  setText(entry.tipValue, iuiFormatNumber(value))
  setHidden(entry.tip, false)
  setClass(entry.plot, "iui-chart-plot has-tip")
  setClass(entry.tip, below ? "iui-chart-tip is-below" : "iui-chart-tip")
  if (entry.tip.style) {
    entry.tip.style.left = `${left.toFixed(1)}px`
    entry.tip.style.top = `${bar.y.toFixed(1)}px`
  }
  for (let at = 0; at < entry.bars.length; at += 1) setClass(entry.bars[at].path, barClass(entry.bars[at], at === index))
}

function hideChartTip(entry) {
  if (!entry.tip) return
  entry.tipIndex = -1
  setHidden(entry.tip, true)
  setClass(entry.plot, "iui-chart-plot")
  for (const bar of entry.bars) setClass(bar.path, barClass(bar, false))
}

function bindBarEvents(inst, entry, path, index) {
  path.addEventListener("pointerenter", () => showChartTip(entry, index))
  path.addEventListener("pointerleave", () => {
    if (entry.pinned !== index) hideChartTip(entry)
  })
  path.addEventListener("focus", () => showChartTip(entry, index))
  path.addEventListener("blur", () => {
    if (entry.pinned !== index) hideChartTip(entry)
  })
  path.addEventListener("click", () => {
    if (entry.pinned === index) {
      entry.pinned = -1
      hideChartTip(entry)
      return
    }
    entry.pinned = index
    showChartTip(entry, index)
  })
  path.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      entry.pinned = -1
      hideChartTip(entry)
      return
    }
    if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return
    if (typeof event.preventDefault === "function") event.preventDefault()
    const next = index + (event.key === "ArrowRight" ? 1 : -1)
    const target = entry.bars[next]
    if (target && typeof target.path.focus === "function") target.path.focus()
  })
}

function createChartBar(inst, entry, index) {
  const doc = inst.doc
  const path = svgOf(doc, "path")
  setClass(path, "iui-bar")
  setAttr(path, "tabindex", "0")
  setAttr(path, "role", "img")
  const title = svgOf(doc, "title")
  path.appendChild(title)
  bindBarEvents(inst, entry, path, index)
  const label = svgOf(doc, "text")
  setClass(label, "iui-chart-axis-label")
  setAttr(label, "text-anchor", "middle")
  const valueText = svgOf(doc, "text")
  setClass(valueText, "iui-chart-value")
  setAttr(valueText, "text-anchor", "middle")
  entry.barsLayer.appendChild(path)
  entry.labelsLayer.appendChild(label)
  entry.labelsLayer.appendChild(valueText)
  return { path, title, label, valueText, strong: false, cx: 0, y: 0 }
}

function barPath(x, y, width, height, baseline) {
  const x2 = x + width
  if (height <= 0) return `M ${x.toFixed(2)} ${baseline.toFixed(2)} H ${x2.toFixed(2)}`
  const radius = Math.max(0, Math.min(6, width / 2, height))
  if (radius === 0) return `M ${x.toFixed(2)} ${baseline.toFixed(2)} V ${y.toFixed(2)} H ${x2.toFixed(2)} V ${baseline.toFixed(2)} Z`
  const top = y + radius
  const xr = x + radius
  const x2r = x2 - radius
  return `M ${x.toFixed(2)} ${baseline.toFixed(2)} V ${top.toFixed(2)} Q ${x.toFixed(2)} ${y.toFixed(2)} ${xr.toFixed(2)} ${y.toFixed(2)} H ${x2r.toFixed(2)} Q ${x2.toFixed(2)} ${y.toFixed(2)} ${x2.toFixed(2)} ${top.toFixed(2)} V ${baseline.toFixed(2)} Z`
}

function paintChartGrid(inst, entry, scale, geo, empty) {
  const doc = inst.doc
  const nodes = []
  if (empty) {
    const text = svgOf(doc, "text")
    setClass(text, "iui-chart-empty")
    setAttr(text, "x", (geo.width / 2).toFixed(2))
    setAttr(text, "y", (geo.height / 2 + 4).toFixed(2))
    setAttr(text, "text-anchor", "middle")
    setText(text, t("iui.no-data"))
    nodes.push(text)
  } else {
    for (const tick of scale.ticks) {
      const ratio = scale.max > 0 ? tick / scale.max : 0
      const y = geo.baseline - ratio * geo.plotHeight
      const line = svgOf(doc, "line")
      setClass(line, tick === 0 ? "iui-chart-grid-line is-base" : "iui-chart-grid-line")
      setAttr(line, "x1", geo.left.toFixed(2))
      setAttr(line, "x2", geo.right.toFixed(2))
      setAttr(line, "y1", y.toFixed(2))
      setAttr(line, "y2", y.toFixed(2))
      const label = svgOf(doc, "text")
      setClass(label, "iui-chart-axis-label")
      setAttr(label, "x", (geo.left - 8).toFixed(2))
      setAttr(label, "y", (y + 4).toFixed(2))
      setAttr(label, "text-anchor", "end")
      setText(label, formatTick(tick))
      nodes.push(line, label)
    }
  }
  entry.gridLayer.replaceChildren(...nodes)
}

function paintChartBars(inst, entry, scale, geo, empty) {
  const data = entry.chartData
  for (let index = 0; index < entry.bars.length; index += 1) {
    const bar = entry.bars[index]
    const value = data.values[index] ?? 0
    const label = data.labels[index] ?? ""
    const ratio = scale.max > 0 ? Math.min(1, value / scale.max) : 0
    const height = empty ? 0 : ratio * geo.plotHeight
    const x = geo.left + index * geo.slot + (geo.slot - geo.barWidth) / 2
    const y = geo.baseline - height
    const cx = x + geo.barWidth / 2
    bar.cx = cx
    bar.y = y
    bar.strong = scale.raw > 0 && value === scale.raw
    setAttr(bar.path, "d", barPath(x, y, geo.barWidth, height, geo.baseline))
    setAttr(bar.path, "aria-label", t("format.colon", [label, iuiFormatNumber(value)]))
    setClass(bar.path, barClass(bar, entry.tipIndex === index))
    setText(bar.title, `${label}: ${iuiFormatNumber(value)}`)
    setText(bar.label, fitLabel(label, geo.slot))
    setAttr(bar.label, "x", cx.toFixed(2))
    setAttr(bar.label, "y", (geo.height - 8).toFixed(2))
    setText(bar.valueText, iuiFormatNumber(value))
    setAttr(bar.valueText, "x", cx.toFixed(2))
    setAttr(bar.valueText, "y", Math.max(14, y - 6).toFixed(2))
    setAttr(bar.valueText, "display", !empty && data.labels.length <= 8 && height > 8 ? "block" : "none")
  }
}

function layoutChart(inst, entry) {
  const data = entry.chartData
  if (!data || !entry.svg) return
  const count = data.labels.length
  const empty = count === 0
  const height = empty ? CHART_EMPTY_HEIGHT : CHART_HEIGHT
  const width = chartWidthOf(entry)
  const geo = chartGeometry(count, width, height)
  const maxValue = data.values.reduce((top, value) => Math.max(top, value), 0)
  const scale = chartTicks(maxValue)
  entry.geo = geo
  setClass(entry.el, empty ? "iui-chart is-empty" : "iui-chart")
  setAttr(entry.svg, "viewBox", `0 0 ${width} ${height}`)
  paintChartGrid(inst, entry, scale, geo, empty)
  paintChartBars(inst, entry, scale, geo, empty)
  if (entry.tipIndex >= 0 && entry.tipIndex < count) showChartTip(entry, entry.tipIndex)
  else hideChartTip(entry)
}

function updateChartBars(inst, entry, labels) {
  const count = labels.length
  if (entry.bars.length === count) return
  entry.gridLayer.replaceChildren()
  entry.barsLayer.replaceChildren()
  entry.labelsLayer.replaceChildren()
  entry.bars = []
  entry.pinned = -1
  entry.tipIndex = -1
  setHidden(entry.tip, true)
  setClass(entry.plot, "iui-chart-plot")
  for (let index = 0; index < count; index += 1) entry.bars.push(createChartBar(inst, entry, index))
}

export function renderChart(inst, entry, props) {
  ensureChartNodes(inst, entry)
  const title = clip(iuiFormatValue(props.title ?? "", LABEL_LIMIT), LABEL_LIMIT)
  setText(entry.title, title)
  const rawLabels = arrayOf(props.labels)
  const rawValues = arrayOf(props.values)
  const count = Math.min(IUI_BAR_LIMIT, Math.max(rawLabels.length, rawValues.length))
  const labels = []
  const values = []
  for (let index = 0; index < count; index += 1) {
    labels.push(clip(iuiFormatValue(rawLabels[index] ?? "", LABEL_LIMIT), LABEL_LIMIT))
    values.push(Math.max(0, numberArg(rawValues[index], 0)))
  }
  entry.chartData = { labels, values }
  setAttr(entry.svg, "aria-label", title === "" ? t("iui.bar-chart") : t("iui.0-bar-chart", [title]))
  updateChartBars(inst, entry, labels)
  layoutChart(inst, entry)
  return entry
}

