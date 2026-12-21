import {
  isOpenuiPending,
  openuiFormatMetric,
  openuiFormatNumber,
  textOf,
} from "./openui-dsl.js"
import {
  OPENUI_BAR_LIMIT,
  OPENUI_OPTION_LIMIT,
  OPENUI_TABLE_COLUMN_LIMIT,
  OPENUI_TABLE_ROW_LIMIT,
} from "./openui-base.js"
import { arrayOf, clip, nodeOf, numberArg, setAttr, setClass, setHidden, setText, svgOf, textOrEmpty, CLIP_MARK } from "./openui-dom.js"

const TEXT_LIMIT = 4000
const CELL_LIMIT = 1000
const LABEL_LIMIT = 120
const INPUT_LIMIT = 500
const METRIC_LIMIT = 64
const CHART_HEIGHT = 220
const CHART_EMPTY_HEIGHT = 120
const CHART_WIDTH_FALLBACK = 640
const CHART_PAD_LEFT = 44
const CHART_PAD_RIGHT = 8
const CHART_PAD_TOP = 22
const CHART_PAD_BOTTOM = 30
const CHART_TICKS = 4
const CHART_LABEL_SIZE = 12

function childValue(desc) {
  if (desc.name === "Card" && desc.args[0] === undefined) return []
  return desc.args[0]
}

function normalizeChild(item) {
  if (isOpenuiPending(item)) return item
  if (item && typeof item === "object") {
    if (item.type === "component" || item.type === "unknown") return item
    if (item.type === "action") return null
    return { type: "component", name: "TextContent", args: [item, "body"], synthetic: true }
  }
  if (item === null || item === undefined) return null
  return { type: "component", name: "TextContent", args: [item, "body"], synthetic: true }
}

function childList(value) {
  if (isOpenuiPending(value)) return [value]
  const list = []
  const walk = (item) => {
    if (Array.isArray(item)) {
      for (const sub of item) walk(sub)
      return
    }
    list.push(item)
  }
  walk(arrayOf(value))
  return list
}

function syncChildren(inst, parentEl, entry, value, parentKey, ctx) {
  const target = []
  const used = new Set()
  const list = childList(value)
  for (let index = 0; index < list.length; index += 1) {
    const normalized = normalizeChild(list[index])
    if (!normalized) continue
    if (normalized.type === "unknown") continue
    const rawKey = typeof normalized.key === "string" && normalized.key !== "" ? normalized.key : `#${index}`
    let base = rawKey
    if (used.has(base)) base = `${base}:${index}`
    used.add(base)
    const childKey = `${parentKey}/${base}`
    const child = renderNode(inst, normalized, childKey, ctx)
    if (child) target.push(child.el)
  }
  reconcileMounted(parentEl, entry, target)
}

function reconcileMounted(parentEl, entry, target) {
  const prev = Array.isArray(entry.mounted) ? entry.mounted : []
  const wanted = new Set(target)
  for (const old of prev) {
    if (!wanted.has(old) && old.parentNode === parentEl) parentEl.removeChild(old)
  }
  const mounted = prev.filter((el) => wanted.has(el))
  for (let index = 0; index < target.length; index += 1) {
    const el = target[index]
    if (mounted[index] === el) continue
    const at = mounted.indexOf(el)
    if (at >= 0) mounted.splice(at, 1)
    const reference = mounted[index] ?? null
    parentEl.insertBefore(el, reference)
    mounted.splice(index, 0, el)
  }
  while (mounted.length > target.length) {
    const extra = mounted.pop()
    if (extra && extra.parentNode === parentEl) parentEl.removeChild(extra)
  }
  entry.mounted = mounted
}

function entryFor(inst, desc, key, tag, className) {
  let entry = inst.entries.get(key)
  if (!entry || entry.type !== desc.name) {
    const el = nodeOf(inst.doc, tag, className)
    entry = { type: desc.name, key, el }
    inst.entries.set(key, entry)
  } else {
    setClass(entry.el, className)
  }
  entry.desc = desc
  return entry
}

function renderPending(inst, key) {
  let entry = inst.entries.get(key)
  if (!entry || entry.type !== "pending") {
    const el = nodeOf(inst.doc, "span", "openui-pending-slot", CLIP_MARK)
    entry = { type: "pending", key, el }
    inst.entries.set(key, entry)
  }
  return entry
}

export function renderNode(inst, desc, key, ctx) {
  if (!desc || isOpenuiPending(desc)) return renderPending(inst, key)
  if (desc.type === "unknown") return null
  if (desc.type !== "component") return null
  if (desc.name === "Stack" || desc.name === "Row" || desc.name === "Card") return renderContainer(inst, desc, key, ctx)
  if (desc.name === "TextContent") return renderText(inst, desc, key)
  if (desc.name === "Metric") return renderMetric(inst, desc, key)
  if (desc.name === "BarChart") return renderChart(inst, desc, key)
  if (desc.name === "Table") return renderTable(inst, desc, key)
  if (desc.name === "Slider") return renderSlider(inst, desc, key)
  if (desc.name === "Toggle") return renderToggle(inst, desc, key)
  if (desc.name === "Select") return renderSelect(inst, desc, key)
  if (desc.name === "Input") return renderInput(inst, desc, key)
  if (desc.name === "Button") return renderButton(inst, desc, key)
  return null
}

function renderContainer(inst, desc, key, ctx) {
  const row = desc.name === "Row" || (desc.name === "Stack" && textOf(desc.args[1] ?? "") === "row")
  let className = row ? "openui-row" : "openui-stack"
  let childCtx = ctx
  if (desc.name === "Card") {
    if (ctx.inCard) className = "openui-stack"
    else {
      className = "openui-card"
      childCtx = { inCard: true }
    }
  }
  const entry = entryFor(inst, desc, key, "div", className)
  syncChildren(inst, entry.el, entry, childValue(desc), key, childCtx)
  return entry
}

function textStyle(style) {
  const word = textOf(style ?? "body").toLowerCase()
  if (word === "title" || word === "heading" || word === "large-heavy" || word === "h1" || word === "h2" || word === "h3") return "openui-text is-title"
  if (word === "small" || word === "muted" || word === "caption") return "openui-text is-small"
  return "openui-text"
}

function renderText(inst, desc, key) {
  const entry = entryFor(inst, desc, key, "p", textStyle(desc.args[1]))
  setText(entry.el, textOrEmpty(desc.args[0], TEXT_LIMIT))
  return entry
}

function renderMetric(inst, desc, key) {
  const entry = entryFor(inst, desc, key, "div", "openui-metric")
  if (!entry.label) {
    const doc = inst.doc
    entry.label = nodeOf(doc, "p", "openui-metric-label")
    entry.valueLine = nodeOf(doc, "p", "openui-metric-value")
    entry.value = nodeOf(doc, "span", "openui-metric-number")
    entry.unit = nodeOf(doc, "span", "openui-metric-unit")
    entry.note = nodeOf(doc, "p", "openui-metric-note")
    entry.valueLine.appendChild(entry.value)
    entry.valueLine.appendChild(entry.unit)
    entry.el.appendChild(entry.label)
    entry.el.appendChild(entry.valueLine)
    entry.el.appendChild(entry.note)
  }
  setText(entry.label, clip(textOf(desc.args[0] ?? ""), LABEL_LIMIT))
  setText(entry.value, clip(openuiFormatMetric(desc.args[1]), METRIC_LIMIT))
  const unit = textOrEmpty(desc.args[2], 32)
  setText(entry.unit, unit)
  setHidden(entry.unit, unit === "")
  const note = textOrEmpty(desc.args[3], 240)
  setText(entry.note, note)
  setHidden(entry.note, note === "")
  return entry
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
  if (abs >= 1000000) return `${openuiFormatNumber(value / 1000000)}M`
  if (abs >= 10000) return `${openuiFormatNumber(value / 1000)}k`
  return openuiFormatNumber(value)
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
  entry.title = nodeOf(doc, "figcaption", "openui-chart-title")
  entry.plot = nodeOf(doc, "div", "openui-chart-plot")
  entry.svg = svgOf(doc, "svg")
  setClass(entry.svg, "openui-chart-svg")
  setAttr(entry.svg, "role", "group")
  setAttr(entry.svg, "preserveAspectRatio", "none")
  entry.gridLayer = svgOf(doc, "g")
  setClass(entry.gridLayer, "openui-chart-grid")
  entry.barsLayer = svgOf(doc, "g")
  setClass(entry.barsLayer, "openui-chart-bars")
  entry.labelsLayer = svgOf(doc, "g")
  setClass(entry.labelsLayer, "openui-chart-labels")
  entry.svg.appendChild(entry.gridLayer)
  entry.svg.appendChild(entry.barsLayer)
  entry.svg.appendChild(entry.labelsLayer)
  entry.tip = nodeOf(doc, "div", "openui-chart-tip")
  setAttr(entry.tip, "role", "status")
  setAttr(entry.tip, "aria-live", "polite")
  entry.tipLabel = nodeOf(doc, "span", "openui-chart-tip-label")
  entry.tipValue = nodeOf(doc, "span", "openui-chart-tip-value")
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
  const parts = ["openui-bar"]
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
  setText(entry.tipValue, openuiFormatNumber(value))
  setHidden(entry.tip, false)
  setClass(entry.plot, "openui-chart-plot has-tip")
  setClass(entry.tip, below ? "openui-chart-tip is-below" : "openui-chart-tip")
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
  setClass(entry.plot, "openui-chart-plot")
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
  setClass(path, "openui-bar")
  setAttr(path, "tabindex", "0")
  setAttr(path, "role", "img")
  const title = svgOf(doc, "title")
  path.appendChild(title)
  bindBarEvents(inst, entry, path, index)
  const label = svgOf(doc, "text")
  setClass(label, "openui-chart-axis-label")
  setAttr(label, "text-anchor", "middle")
  const valueText = svgOf(doc, "text")
  setClass(valueText, "openui-chart-value")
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
    setClass(text, "openui-chart-empty")
    setAttr(text, "x", (geo.width / 2).toFixed(2))
    setAttr(text, "y", (geo.height / 2 + 4).toFixed(2))
    setAttr(text, "text-anchor", "middle")
    setText(text, "暂无数据")
    nodes.push(text)
  } else {
    for (const tick of scale.ticks) {
      const ratio = scale.max > 0 ? tick / scale.max : 0
      const y = geo.baseline - ratio * geo.plotHeight
      const line = svgOf(doc, "line")
      setClass(line, tick === 0 ? "openui-chart-grid-line is-base" : "openui-chart-grid-line")
      setAttr(line, "x1", geo.left.toFixed(2))
      setAttr(line, "x2", geo.right.toFixed(2))
      setAttr(line, "y1", y.toFixed(2))
      setAttr(line, "y2", y.toFixed(2))
      const label = svgOf(doc, "text")
      setClass(label, "openui-chart-axis-label")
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
    setAttr(bar.path, "aria-label", `${label}：${openuiFormatNumber(value)}`)
    setClass(bar.path, barClass(bar, entry.tipIndex === index))
    setText(bar.title, `${label}: ${openuiFormatNumber(value)}`)
    setText(bar.label, fitLabel(label, geo.slot))
    setAttr(bar.label, "x", cx.toFixed(2))
    setAttr(bar.label, "y", (geo.height - 8).toFixed(2))
    setText(bar.valueText, openuiFormatNumber(value))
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
  setClass(entry.el, empty ? "openui-chart is-empty" : "openui-chart")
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
  setClass(entry.plot, "openui-chart-plot")
  for (let index = 0; index < count; index += 1) entry.bars.push(createChartBar(inst, entry, index))
}

function renderChart(inst, desc, key) {
  const entry = entryFor(inst, desc, key, "figure", "openui-chart")
  ensureChartNodes(inst, entry)
  const title = clip(textOf(desc.args[0] ?? ""), LABEL_LIMIT)
  setText(entry.title, title)
  const rawLabels = arrayOf(desc.args[1])
  const rawValues = arrayOf(desc.args[2])
  const count = Math.min(OPENUI_BAR_LIMIT, Math.max(rawLabels.length, rawValues.length))
  const labels = []
  const values = []
  for (let index = 0; index < count; index += 1) {
    labels.push(clip(textOf(rawLabels[index] ?? ""), LABEL_LIMIT))
    values.push(Math.max(0, numberArg(rawValues[index], 0)))
  }
  entry.chartData = { labels, values }
  setAttr(entry.svg, "aria-label", title === "" ? "柱状图" : `${title} 柱状图`)
  updateChartBars(inst, entry, labels)
  layoutChart(inst, entry)
  return entry
}

function tableShape(desc) {
  const columns = arrayOf(desc.args[0]).slice(0, OPENUI_TABLE_COLUMN_LIMIT).map((value) => clip(textOf(value), 200))
  const rows = arrayOf(desc.args[1]).slice(0, OPENUI_TABLE_ROW_LIMIT)
  const normalized = []
  for (const row of rows) {
    const cells = arrayOf(row).slice(0, OPENUI_TABLE_COLUMN_LIMIT).map((value) => clip(textOf(value), CELL_LIMIT))
    normalized.push(cells)
  }
  const signature = JSON.stringify([columns, normalized])
  return { columns, rows: normalized, signature }
}

function isNumericCell(text) {
  const value = text.trim()
  if (value === "") return false
  return /^-?\d+(?:[.,]\d+)*(?:\s*(?:%|[a-zA-Z]+|[\u4e00-\u9fff]+))?$/.test(value)
}

function numericColumns(shape) {
  return shape.columns.map((_, column) => {
    let seen = false
    for (const row of shape.rows) {
      const value = row[column] ?? ""
      if (value.trim() === "") continue
      if (!isNumericCell(value)) return false
      seen = true
    }
    return seen
  })
}

function buildTable(inst, entry, shape) {
  const doc = inst.doc
  const table = doc.createElement("table")
  table.setAttribute("class", "openui-table")
  const numeric = numericColumns(shape)
  if (shape.columns.length > 0) {
    const head = doc.createElement("thead")
    const row = doc.createElement("tr")
    for (let index = 0; index < shape.columns.length; index += 1) {
      const cell = doc.createElement("th")
      cell.textContent = shape.columns[index] ?? ""
      if (numeric[index]) cell.setAttribute("class", "is-num")
      row.appendChild(cell)
    }
    head.appendChild(row)
    table.appendChild(head)
  }
  const body = doc.createElement("tbody")
  for (const data of shape.rows) {
    const row = doc.createElement("tr")
    for (let index = 0; index < shape.columns.length; index += 1) {
      const cell = doc.createElement("td")
      cell.setAttribute("data-label", shape.columns[index] ?? "")
      if (numeric[index]) cell.setAttribute("class", "is-num")
      cell.textContent = data[index] ?? ""
      row.appendChild(cell)
    }
    body.appendChild(row)
  }
  table.appendChild(body)
  entry.el.replaceChildren(table)
  entry.signature = shape.signature
}

function renderTable(inst, desc, key) {
  const entry = entryFor(inst, desc, key, "div", "table-wrap openui-table-wrap")
  const shape = tableShape(desc)
  if (entry.signature !== shape.signature) buildTable(inst, entry, shape)
  return entry
}

function fieldEntry(inst, desc, key, className) {
  const entry = entryFor(inst, desc, key, "div", className)
  if (!entry.label) {
    const doc = inst.doc
    entry.label = nodeOf(doc, "span", "openui-label")
    entry.el.appendChild(entry.label)
  }
  setText(entry.label, clip(textOf(desc.args[0] ?? ""), LABEL_LIMIT))
  entry.stateName = desc.stateName ?? ""
  return entry
}

function stateValueOf(inst, name) {
  const value = inst.states.get(name)
  return value === undefined ? "" : value
}

function renderSlider(inst, desc, key) {
  const entry = fieldEntry(inst, desc, key, "openui-field")
  if (!entry.control) {
    const doc = inst.doc
    const row = nodeOf(doc, "div", "openui-slider-row")
    const input = nodeOf(doc, "input", "openui-slider")
    input.setAttribute("type", "range")
    const output = nodeOf(doc, "span", "openui-slider-value")
    input.addEventListener("input", () => {
      const parsed = Number(input.value)
      if (!Number.isFinite(parsed)) return
      inst.states.set(entry.stateName, parsed)
      inst.refresh()
    })
    row.appendChild(input)
    row.appendChild(output)
    entry.el.appendChild(row)
    entry.control = input
    entry.output = output
  }
  const min = numberArg(desc.args[1], 0)
  const rawMax = numberArg(desc.args[2], 100)
  const max = rawMax > min ? rawMax : min + 1
  const rawStep = numberArg(desc.args[3], 1)
  const step = rawStep > 0 ? rawStep : 1
  setAttr(entry.control, "min", String(min))
  setAttr(entry.control, "max", String(max))
  setAttr(entry.control, "step", String(step))
  setAttr(entry.control, "aria-label", clip(textOf(desc.args[0] ?? ""), LABEL_LIMIT))
  const rawValue = stateValueOf(inst, entry.stateName)
  const value = numberArg(rawValue, min)
  const bounded = Math.min(max, Math.max(min, value))
  if (entry.control.value !== String(bounded)) entry.control.value = String(bounded)
  setText(entry.output, openuiFormatNumber(bounded))
  return entry
}

function renderToggle(inst, desc, key) {
  const entry = fieldEntry(inst, desc, key, "openui-field openui-toggle-field")
  if (!entry.control) {
    const doc = inst.doc
    const button = nodeOf(doc, "button", "openui-toggle")
    button.setAttribute("type", "button")
    button.setAttribute("role", "switch")
    const thumb = nodeOf(doc, "span", "openui-toggle-thumb")
    button.appendChild(thumb)
    button.addEventListener("click", () => {
      inst.states.set(entry.stateName, !Boolean(inst.states.get(entry.stateName)))
      inst.refresh()
    })
    entry.el.appendChild(button)
    entry.control = button
  }
  setAttr(entry.control, "aria-label", clip(textOf(desc.args[0] ?? ""), LABEL_LIMIT))
  const checked = Boolean(stateValueOf(inst, entry.stateName))
  setAttr(entry.control, "aria-checked", checked ? "true" : "false")
  return entry
}

function renderSelect(inst, desc, key) {
  const entry = fieldEntry(inst, desc, key, "openui-field")
  if (!entry.control) {
    const doc = inst.doc
    const select = nodeOf(doc, "select", "openui-select")
    select.addEventListener("change", () => {
      inst.states.set(entry.stateName, String(select.value))
      inst.refresh()
    })
    entry.el.appendChild(select)
    entry.control = select
    entry.optionsSignature = ""
  }
  const options = arrayOf(desc.args[1]).slice(0, OPENUI_OPTION_LIMIT).map((value) => clip(textOf(value), 200))
  const signature = JSON.stringify(options)
  if (entry.optionsSignature !== signature) {
    const doc = inst.doc
    const nodes = []
    if (options.length === 0) {
      const empty = nodeOf(doc, "option", "", "—")
      empty.setAttribute("value", "")
      nodes.push(empty)
    }
    for (const option of options) {
      const node = nodeOf(doc, "option", "", option)
      node.setAttribute("value", option)
      nodes.push(node)
    }
    entry.control.replaceChildren(...nodes)
    entry.optionsSignature = signature
  }
  setAttr(entry.control, "aria-label", clip(textOf(desc.args[0] ?? ""), LABEL_LIMIT))
  const value = String(stateValueOf(inst, entry.stateName))
  const has = options.includes(value)
  const next = has ? value : options[0] ?? ""
  if (entry.control.value !== next) entry.control.value = next
  return entry
}

function renderInput(inst, desc, key) {
  const entry = fieldEntry(inst, desc, key, "openui-field")
  if (!entry.control) {
    const doc = inst.doc
    const input = nodeOf(doc, "input", "openui-input")
    input.setAttribute("type", "text")
    input.setAttribute("maxlength", String(INPUT_LIMIT))
    input.setAttribute("autocomplete", "off")
    input.addEventListener("input", () => {
      inst.states.set(entry.stateName, String(input.value).slice(0, INPUT_LIMIT))
      inst.refresh()
    })
    entry.el.appendChild(input)
    entry.control = input
  }
  setAttr(entry.control, "aria-label", clip(textOf(desc.args[0] ?? ""), LABEL_LIMIT))
  setAttr(entry.control, "placeholder", clip(textOf(desc.args[1] ?? ""), 200))
  const value = clip(textOrEmpty(stateValueOf(inst, entry.stateName), INPUT_LIMIT), INPUT_LIMIT)
  if (entry.control.value !== value) entry.control.value = value
  return entry
}

function buttonState(inst, entry, desc) {
  const action = desc.action
  const valid = action && action.valid !== false && action.name !== ""
  const busy = inst.busyButtons.has(entry.key) || (inst.sending && action && action.name === "ToAssistant")
  entry.el.disabled = !valid || busy === true
  setAttr(entry.el, "aria-busy", busy ? "true" : null)
}


function renderButton(inst, desc, key) {
  const variant = textOf(desc.args[2] ?? "secondary").toLowerCase()
  const className = variant === "primary" ? "openui-button is-primary" : "openui-button"
  const entry = entryFor(inst, desc, key, "button", className)
  const el = entry.el
  el.setAttribute("type", "button")
  setText(el, clip(textOf(desc.args[0] ?? ""), LABEL_LIMIT))
  if (!entry.wired) {
    el.addEventListener("click", () => inst.activate(entry))
    entry.wired = true
  }
  buttonState(inst, entry, desc)
  return entry
}

