import { t } from "./i18n.js"
import { IUI_BAR_LIMIT, iuiClip, iuiFormatNumber, iuiFormatValue } from "./iui-base.js"
import {
  arrayOf,
  entryFor,
  nodeOf,
  numberArg,
  setAttr,
  setClass,
  setHidden,
  setText,
  svgOf,
} from "./iui-dom.js"

const PLOT_HEIGHT = 220
const PLOT_EMPTY_HEIGHT = 120
const PLOT_WIDTH_FALLBACK = 640
const PLOT_PAD_LEFT = 44
const PLOT_PAD_RIGHT = 12
const PLOT_PAD_TOP = 22
const PLOT_PAD_BOTTOM = 30
const PLOT_TICKS = 4
const PLOT_MAX_SERIES = 6
const LABEL_LIMIT = 120
const LABEL_SIZE = 12

function labelWidth(text) {
  let total = 0
  for (const char of String(text)) total += char.codePointAt(0) > 255 ? LABEL_SIZE : LABEL_SIZE * 0.56
  return total
}

function fitLabel(label, maxWidth) {
  const limit = Math.max(LABEL_SIZE, maxWidth - 4)
  if (labelWidth(label) <= limit) return label
  let out = ""
  for (const char of label) {
    if (labelWidth(`${out}${char}…`) > limit) break
    out += char
  }
  return out === "" ? "…" : `${out}…`
}

function niceStep(maxValue) {
  const raw = maxValue > 0 ? maxValue / PLOT_TICKS : 1
  const magnitude = Math.pow(10, Math.floor(Math.log10(raw)))
  const normalized = raw / magnitude
  const step = normalized <= 1 ? 1 : normalized <= 2 ? 2 : normalized <= 2.5 ? 2.5 : normalized <= 5 ? 5 : 10
  return step * magnitude
}

function plotScale(values) {
  if (values.length === 0) return { min: 0, max: 1, ticks: [0, 0.25, 0.5, 0.75, 1] }
  const rawMin = values.reduce((low, value) => Math.min(low, value), 0)
  const rawMax = values.reduce((high, value) => Math.max(high, value), 0)
  const span = rawMax > rawMin ? rawMax - rawMin : Math.max(1, Math.abs(rawMax))
  const step = niceStep(span)
  const min = Math.floor(rawMin / step) * step
  const max = Math.ceil(rawMax / step) * step > min ? Math.ceil(rawMax / step) * step : min + step
  const ticks = []
  for (let value = min; value <= max + step / 2 && ticks.length < 12; value += step) ticks.push(Number(value.toFixed(6)))
  return { min, max, ticks }
}

function formatTick(value) {
  const abs = Math.abs(value)
  if (abs >= 1000000) return `${iuiFormatNumber(value / 1000000)}M`
  if (abs >= 10000) return `${iuiFormatNumber(value / 1000)}k`
  return iuiFormatNumber(value)
}

function seriesClass(index) {
  return `iui-series-${(index % 6) + 1}`
}

function normalizeSeries(props) {
  const labels = arrayOf(props.labels).slice(0, IUI_BAR_LIMIT).map((value) => iuiClip(iuiFormatValue(value, LABEL_LIMIT), LABEL_LIMIT))
  const raw = Array.isArray(props.series) && props.series.length > 0 ? props.series : null
  const series = []
  if (raw !== null) {
    for (const item of raw.slice(0, PLOT_MAX_SERIES)) {
      if (Array.isArray(item)) {
        series.push({ name: "", values: item.map((value) => numberArg(value, 0)) })
        continue
      }
      if (item === null || typeof item !== "object") continue
      const values = arrayOf(item.values ?? item.data).map((value) => numberArg(value, 0))
      const name = iuiClip(iuiFormatValue(item.name ?? item.label ?? "", LABEL_LIMIT), LABEL_LIMIT)
      series.push({ name, values })
    }
  } else {
    series.push({ name: "", values: arrayOf(props.values).map((value) => numberArg(value, 0)) })
  }
  const clean = series.filter((entry) => entry.values.length > 0).slice(0, PLOT_MAX_SERIES)
  const count = Math.min(IUI_BAR_LIMIT, Math.max(labels.length, ...clean.map((entry) => entry.values.length), 0))
  while (labels.length < count) labels.push(String(labels.length + 1))
  const padded = clean.map((entry, index) => ({
    name: entry.name === "" && clean.length > 1 ? t("iui.series-0", [index + 1]) : entry.name,
    values: Array.from({ length: count }, (_, at) => entry.values[at] ?? 0).slice(0, count),
  }))
  return { labels: labels.slice(0, count), series: padded, count }
}

function pieData(props) {
  const labels = arrayOf(props.labels).slice(0, IUI_BAR_LIMIT).map((value) => iuiClip(iuiFormatValue(value, LABEL_LIMIT), LABEL_LIMIT))
  const rawValues = arrayOf(props.values).slice(0, IUI_BAR_LIMIT).map((value) => Math.max(0, numberArg(value, 0)))
  const count = Math.min(IUI_BAR_LIMIT, Math.max(labels.length, rawValues.length))
  const values = Array.from({ length: count }, (_, index) => rawValues[index] ?? 0)
  while (labels.length < count) labels.push(String(labels.length + 1))
  return { labels: labels.slice(0, count), values, count }
}

function ensurePlotNodes(inst, entry) {
  if (entry.title) return
  const doc = inst.doc
  entry.title = nodeOf(doc, "figcaption", "iui-chart-title")
  entry.plot = nodeOf(doc, "div", "iui-chart-plot")
  entry.svg = svgOf(doc, "svg")
  setClass(entry.svg, "iui-chart-svg iui-plot-svg")
  setAttr(entry.svg, "role", "group")
  entry.gridLayer = svgOf(doc, "g")
  setClass(entry.gridLayer, "iui-chart-grid")
  entry.seriesLayer = svgOf(doc, "g")
  setClass(entry.seriesLayer, "iui-plot-series")
  entry.pointsLayer = svgOf(doc, "g")
  setClass(entry.pointsLayer, "iui-plot-points")
  entry.labelsLayer = svgOf(doc, "g")
  setClass(entry.labelsLayer, "iui-chart-labels")
  entry.svg.appendChild(entry.gridLayer)
  entry.svg.appendChild(entry.seriesLayer)
  entry.svg.appendChild(entry.pointsLayer)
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
  entry.legend = nodeOf(doc, "div", "iui-chart-legend")
  setHidden(entry.legend, true)
  entry.el.appendChild(entry.title)
  entry.el.appendChild(entry.plot)
  entry.el.appendChild(entry.legend)
  entry.points = []
  entry.tipIndex = -1
  entry.pinned = -1
  if (typeof ResizeObserver === "function") {
    entry.observer = new ResizeObserver(() => {
      if (entry.chartData) paintPlot(inst, entry)
    })
    entry.observer.observe(entry.plot)
  }
}

function plotWidth(entry) {
  const measured = entry.plot && typeof entry.plot.clientWidth === "number" ? entry.plot.clientWidth : 0
  return Math.max(200, measured > 0 ? measured : PLOT_WIDTH_FALLBACK)
}

function plotGeometry(width, height, count) {
  const left = PLOT_PAD_LEFT
  const right = Math.max(left + 24, width - PLOT_PAD_RIGHT)
  const top = PLOT_PAD_TOP
  const baseline = height - PLOT_PAD_BOTTOM
  const plotHeight = Math.max(24, baseline - top)
  const slot = count > 0 ? (right - left) / count : 0
  return { width, height, left, right, top, baseline, plotHeight, slot }
}

function hideTip(entry) {
  if (!entry.tip) return
  entry.tipIndex = -1
  setHidden(entry.tip, true)
  setClass(entry.plot, "iui-chart-plot")
  for (const point of entry.points) {
    setClass(point.hit, point.baseClass)
    if (point.visual) setClass(point.visual, point.visualBase)
  }
}

function showTip(entry, index) {
  const point = entry.points[index]
  if (!point) return
  const width = entry.geo ? entry.geo.width : PLOT_WIDTH_FALLBACK
  const margin = Math.min(64, width / 2)
  const left = Math.min(Math.max(point.x, margin), width - margin)
  entry.tipIndex = index
  setText(entry.tipLabel, point.seriesName === "" ? point.label : `${point.seriesName} · ${point.label}`)
  setText(entry.tipValue, `${iuiFormatNumber(point.value)}${entry.unit === "" ? "" : ` ${entry.unit}`}`)
  setHidden(entry.tip, false)
  setClass(entry.plot, "iui-chart-plot has-tip")
  setClass(entry.tip, point.y < 56 ? "iui-chart-tip is-below" : "iui-chart-tip")
  if (entry.tip.style) {
    entry.tip.style.left = `${left.toFixed(1)}px`
    entry.tip.style.top = `${point.y.toFixed(1)}px`
  }
  for (let at = 0; at < entry.points.length; at += 1) {
    const item = entry.points[at]
    setClass(item.hit, at === index ? `${item.baseClass} is-active` : item.baseClass)
    if (item.visual) setClass(item.visual, at === index ? `${item.visualBase} is-active` : item.visualBase)
  }
}

function bindPoint(entry, point, index) {
  point.hit.addEventListener("pointerenter", () => showTip(entry, index))
  point.hit.addEventListener("pointerleave", () => {
    if (entry.pinned !== index) hideTip(entry)
  })
  point.hit.addEventListener("focus", () => showTip(entry, index))
  point.hit.addEventListener("blur", () => {
    if (entry.pinned !== index) hideTip(entry)
  })
  point.hit.addEventListener("click", () => {
    if (entry.pinned === index) {
      entry.pinned = -1
      hideTip(entry)
      return
    }
    entry.pinned = index
    showTip(entry, index)
  })
  point.hit.addEventListener("keydown", (event) => {
    if (!event || event.key === undefined) return
    if (event.key === "Escape") {
      entry.pinned = -1
      hideTip(entry)
      return
    }
    if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return
    if (typeof event.preventDefault === "function") event.preventDefault()
    const next = index + (event.key === "ArrowRight" ? 1 : -1)
    const target = entry.points[next]
    if (target && typeof target.hit.focus === "function") target.hit.focus()
  })
}

function paintGrid(doc, entry, scale, geo, empty) {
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
      const ratio = scale.max > scale.min ? (tick - scale.min) / (scale.max - scale.min) : 0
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

function pathOf(points) {
  return points.map((point, index) => `${index === 0 ? "M" : "L"} ${point.x.toFixed(2)} ${point.y.toFixed(2)}`).join(" ")
}

function createPointNode(inst, entry, point, index, scatter) {
  const doc = inst.doc
  const hit = svgOf(doc, "circle")
  const baseClass = `iui-plot-hit ${seriesClass(point.seriesIndex)}`
  setClass(hit, baseClass)
  setAttr(hit, "cx", point.x.toFixed(2))
  setAttr(hit, "cy", point.y.toFixed(2))
  setAttr(hit, "r", "10")
  setAttr(hit, "tabindex", "0")
  setAttr(hit, "role", "img")
  setAttr(hit, "aria-label", `${point.seriesName === "" ? "" : `${point.seriesName} `}${point.label}: ${iuiFormatNumber(point.value)}${entry.unit === "" ? "" : ` ${entry.unit}`}`)
  const visual = svgOf(doc, "circle")
  const visualBase = `iui-plot-point ${seriesClass(point.seriesIndex)}${scatter ? " is-scatter" : ""}`
  setClass(visual, visualBase)
  setAttr(visual, "cx", point.x.toFixed(2))
  setAttr(visual, "cy", point.y.toFixed(2))
  setAttr(visual, "r", scatter ? "5" : "4")
  if (!scatter && entry.showPoints === false && entry.count > 12) setAttr(visual, "display", "none")
  bindPoint(entry, { ...point, hit, visual, baseClass, visualBase }, index)
  return { hit, visual }
}

function paintLines(inst, entry, scale, geo, empty) {
  const doc = inst.doc
  const seriesNodes = []
  const pointNodes = []
  const labelNodes = []
  entry.points = []
  if (empty) {
    entry.seriesLayer.replaceChildren()
    entry.pointsLayer.replaceChildren()
    entry.labelsLayer.replaceChildren()
    return
  }
  const range = scale.max - scale.min
  const step = entry.count > 8 ? Math.ceil(entry.count / 8) : 1
  for (let index = 0; index < entry.count; index += 1) {
    if (index % step !== 0 && index !== entry.count - 1) continue
    const label = svgOf(doc, "text")
    setClass(label, "iui-chart-axis-label")
    const x = geo.left + index * geo.slot + geo.slot / 2
    setAttr(label, "x", x.toFixed(2))
    setAttr(label, "y", (geo.height - 8).toFixed(2))
    setAttr(label, "text-anchor", "middle")
    setText(label, fitLabel(entry.labels[index] ?? "", geo.slot * step))
    labelNodes.push(label)
  }
  for (let s = 0; s < entry.series.length; s += 1) {
    const series = entry.series[s]
    const coords = []
    for (let index = 0; index < entry.count; index += 1) {
      const value = series.values[index] ?? 0
      const x = geo.left + index * geo.slot + geo.slot / 2
      const y = geo.baseline - ((value - scale.min) / range) * geo.plotHeight
      coords.push({ x, y, value, label: entry.labels[index] ?? String(index + 1), seriesName: series.name, seriesIndex: s })
    }
    if (entry.kind === "area") {
      const area = svgOf(doc, "path")
      setClass(area, `iui-plot-area ${seriesClass(s)}`)
      const areaPath = `${pathOf(coords)} L ${coords[coords.length - 1].x.toFixed(2)} ${geo.baseline.toFixed(2)} L ${coords[0].x.toFixed(2)} ${geo.baseline.toFixed(2)} Z`
      setAttr(area, "d", areaPath)
      seriesNodes.push(area)
    }
    if (entry.kind !== "scatter") {
      const line = svgOf(doc, "path")
      setClass(line, `iui-plot-line ${seriesClass(s)}`)
      setAttr(line, "d", pathOf(coords))
      seriesNodes.push(line)
    }
    for (let index = 0; index < coords.length; index += 1) {
      const point = coords[index]
      const nodes = createPointNode(inst, entry, point, entry.points.length, entry.kind === "scatter")
      point.hit = nodes.hit
      point.visual = nodes.visual
      point.baseClass = nodes.hit.getAttribute("class")
      point.visualBase = nodes.visual.getAttribute("class")
      entry.points.push(point)
      pointNodes.push(nodes.hit, nodes.visual)
    }
  }
  entry.seriesLayer.replaceChildren(...seriesNodes)
  entry.pointsLayer.replaceChildren(...pointNodes)
  entry.labelsLayer.replaceChildren(...labelNodes)
}

function slicePath(cx, cy, radius, start, end) {
  if (end - start >= Math.PI * 2 - 0.0001) {
    return `M ${(cx + radius).toFixed(2)} ${cy.toFixed(2)} A ${radius} ${radius} 0 1 1 ${(cx - radius).toFixed(2)} ${cy.toFixed(2)} A ${radius} ${radius} 0 1 1 ${(cx + radius).toFixed(2)} ${cy.toFixed(2)} Z`
  }
  const x1 = cx + radius * Math.cos(start)
  const y1 = cy + radius * Math.sin(start)
  const x2 = cx + radius * Math.cos(end)
  const y2 = cy + radius * Math.sin(end)
  const large = end - start > Math.PI ? 1 : 0
  return `M ${cx.toFixed(2)} ${cy.toFixed(2)} L ${x1.toFixed(2)} ${y1.toFixed(2)} A ${radius} ${radius} 0 ${large} 1 ${x2.toFixed(2)} ${y2.toFixed(2)} Z`
}

function paintPie(inst, entry, geo, empty) {
  const doc = inst.doc
  const slices = []
  entry.points = []
  if (empty) {
    entry.seriesLayer.replaceChildren()
    entry.pointsLayer.replaceChildren()
    entry.labelsLayer.replaceChildren()
    return
  }
  const values = entry.pieValues
  const sum = values.reduce((accumulator, value) => accumulator + value, 0)
  const cx = geo.width / 2
  const cy = geo.height / 2
  const radius = Math.max(30, Math.min(92, geo.height / 2 - 20, geo.width / 2 - 20))
  let angle = -Math.PI / 2
  for (let index = 0; index < values.length; index += 1) {
    const share = sum > 0 ? values[index] / sum : 0
    if (share <= 0) continue
    const next = angle + share * Math.PI * 2
    const middle = (angle + next) / 2
    const path = svgOf(doc, "path")
    const baseClass = `iui-pie-slice ${seriesClass(index)}`
    setClass(path, baseClass)
    setAttr(path, "d", slicePath(cx, cy, radius, angle, next))
    setAttr(path, "tabindex", "0")
    setAttr(path, "role", "img")
    setAttr(path, "aria-label", `${entry.labels[index] ?? String(index + 1)}: ${iuiFormatNumber(values[index])}${entry.unit === "" ? "" : ` ${entry.unit}`}`)
    const point = {
      label: entry.labels[index] ?? String(index + 1),
      value: values[index],
      seriesName: "",
      seriesIndex: index,
      x: cx + Math.cos(middle) * radius * 0.65,
      y: cy + Math.sin(middle) * radius * 0.65,
      hit: path,
      visual: null,
      baseClass,
      visualBase: "",
    }
    bindPoint(entry, point, entry.points.length)
    entry.points.push(point)
    slices.push(path)
    angle = next
  }
  entry.seriesLayer.replaceChildren(...slices)
  entry.pointsLayer.replaceChildren()
  entry.labelsLayer.replaceChildren()
}

function updateLegend(entry) {
  if (!entry.legend) return
  const items = []
  if (entry.kind === "pie") {
    for (let index = 0; index < entry.labels.length; index += 1) {
      items.push({ label: entry.labels[index], value: iuiFormatNumber(entry.pieValues[index] ?? 0), index })
    }
  } else if (entry.series.length > 1) {
    for (let index = 0; index < entry.series.length; index += 1) {
      items.push({ label: entry.series[index].name, value: "", index })
    }
  }
  if (items.length === 0) {
    setHidden(entry.legend, true)
    entry.legend.replaceChildren()
    return
  }
  const doc = entry.el.ownerDocument ?? (typeof document !== "undefined" ? document : null)
  if (!doc) return
  const nodes = []
  for (const item of items) {
    const row = nodeOf(doc, "span", "iui-chart-legend-item")
    const swatch = nodeOf(doc, "span", `iui-chart-legend-swatch ${seriesClass(item.index)}`)
    row.appendChild(swatch)
    row.appendChild(nodeOf(doc, "span", "iui-chart-legend-label", item.label))
    if (item.value !== "") row.appendChild(nodeOf(doc, "span", "iui-chart-legend-value", item.value))
    nodes.push(row)
  }
  entry.legend.replaceChildren(...nodes)
  setHidden(entry.legend, false)
}

function paintPlot(inst, entry) {
  if (!entry.chartData) return
  entry.pinned = -1
  entry.tipIndex = -1
  setHidden(entry.tip, true)
  setClass(entry.tip, "iui-chart-tip")
  setClass(entry.plot, "iui-chart-plot")
  const pie = entry.kind === "pie"
  const values = pie ? entry.pieValues : entry.series.flatMap((series) => series.values)
  const empty = pie ? values.every((value) => value <= 0) : entry.count === 0 || entry.series.length === 0
  const height = empty ? PLOT_EMPTY_HEIGHT : PLOT_HEIGHT
  const width = plotWidth(entry)
  const geo = plotGeometry(width, height, pie ? 1 : entry.count)
  entry.geo = geo
  setClass(entry.el, `iui-chart iui-plot${pie ? " iui-pie" : ""}${empty ? " is-empty" : ""}`)
  setAttr(entry.svg, "viewBox", `0 0 ${width} ${height}`)
  const scale = plotScale(values)
  if (pie) {
    if (empty) paintGrid(inst.doc, entry, { min: 0, max: 1, ticks: [] }, geo, true)
    else entry.gridLayer.replaceChildren()
    paintPie(inst, entry, geo, empty)
  } else {
    paintGrid(inst.doc, entry, scale, geo, empty)
    paintLines(inst, entry, scale, geo, empty)
  }
  setAttr(entry.svg, "aria-label", entry.titleText === "" ? t("iui.chart") : t("iui.0-chart", [entry.titleText]))
}

function renderPlot(inst, entry, kind, props) {
  ensurePlotNodes(inst, entry)
  const title = iuiClip(iuiFormatValue(props.title ?? "", LABEL_LIMIT), LABEL_LIMIT)
  entry.titleText = title
  setText(entry.title, title)
  setHidden(entry.title, title === "")
  entry.kind = kind
  entry.unit = typeof props.unit === "string" ? iuiClip(props.unit, 24) : ""
  if (kind === "pie") {
    const data = pieData(props)
    entry.labels = data.labels
    entry.pieValues = data.values
    entry.series = []
    entry.count = data.count
    entry.chartData = data
  } else {
    const data = normalizeSeries(props)
    entry.labels = data.labels
    entry.series = data.series
    entry.count = data.count
    entry.showPoints = props.showPoints !== false
    entry.chartData = data
  }
  updateLegend(entry)
  paintPlot(inst, entry)
  return entry
}

function plotKind(name) {
  if (name === "linechart") return "line"
  if (name === "areachart") return "area"
  if (name === "scatterchart") return "scatter"
  return "pie"
}

export function renderPlotEntry(inst, vnode) {
  const kind = plotKind(vnode.name)
  const entry = entryFor(inst, vnode.key, `plot:${kind}`, inst.doc, "figure", `iui-chart iui-plot${kind === "pie" ? " iui-pie" : ""}`)
  return renderPlot(inst, entry, kind, vnode.props)
}
