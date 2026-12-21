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

function chartGeometry(count) {
  const width = 320
  const height = 148
  const left = 8
  const right = 312
  const baseline = 120
  const plotTop = 20
  const plotHeight = baseline - plotTop
  const slot = count > 0 ? (right - left) / count : 0
  const barWidth = Math.max(4, Math.min(24, slot * 0.62))
  return { width, height, left, right, baseline, plotHeight, slot, barWidth }
}

function chartBar(inst, entry, index, label, value, maxValue, count) {
  const geo = chartGeometry(count)
  const bar = entry.bars[index]
  const x = geo.left + index * geo.slot + (geo.slot - geo.barWidth) / 2
  const height = maxValue > 0 ? Math.max(0, Math.min(geo.plotHeight, (value / maxValue) * geo.plotHeight)) : 0
  const y = geo.baseline - height
  setAttr(bar.rect, "x", x.toFixed(2))
  setAttr(bar.rect, "y", y.toFixed(2))
  setAttr(bar.rect, "width", geo.barWidth.toFixed(2))
  setAttr(bar.rect, "height", height.toFixed(2))
  setClass(bar.rect, value === maxValue && maxValue > 0 ? "openui-bar is-strong" : "openui-bar")
  setText(bar.title, `${label}: ${openuiFormatNumber(value)}`)
  const maxChars = count > 10 ? 2 : count > 6 ? 4 : 8
  setText(bar.label, clip(label, maxChars))
  const center = geo.left + index * geo.slot + geo.slot / 2
  setAttr(bar.label, "x", center.toFixed(2))
  setAttr(bar.label, "y", String(geo.height - 6))
  if (bar.valueText) {
    setText(bar.valueText, openuiFormatNumber(value))
    setAttr(bar.valueText, "x", center.toFixed(2))
    setAttr(bar.valueText, "y", Math.max(12, y - 4).toFixed(2))
    setAttr(bar.valueText, "display", count <= 8 && height > 8 ? "block" : "none")
  }
}

function createChartBar(inst, entry) {
  const doc = inst.doc
  const rect = svgOf(doc, "rect")
  const title = svgOf(doc, "title")
  rect.appendChild(title)
  const label = svgOf(doc, "text")
  setAttr(label, "text-anchor", "middle")
  const valueText = svgOf(doc, "text")
  setAttr(valueText, "text-anchor", "middle")
  setClass(valueText, "openui-chart-value")
  entry.svg.appendChild(rect)
  entry.svg.appendChild(label)
  entry.svg.appendChild(valueText)
  return { rect, title, label, valueText }
}

function renderChart(inst, desc, key) {
  const entry = entryFor(inst, desc, key, "figure", "openui-chart")
  if (!entry.title) {
    const doc = inst.doc
    entry.title = nodeOf(doc, "figcaption", "openui-chart-title")
    entry.svg = svgOf(doc, "svg")
    setClass(entry.svg, "openui-chart-svg")
    setAttr(entry.svg, "viewBox", "0 0 320 148")
    setAttr(entry.svg, "role", "img")
    setAttr(entry.svg, "preserveAspectRatio", "xMidYMid meet")
    entry.axis = svgOf(doc, "line")
    setClass(entry.axis, "openui-axis")
    setAttr(entry.axis, "x1", "8")
    setAttr(entry.axis, "x2", "312")
    setAttr(entry.axis, "y1", "120")
    setAttr(entry.axis, "y2", "120")
    entry.bars = []
    entry.el.appendChild(entry.title)
    entry.el.appendChild(entry.svg)
  }
  const title = clip(textOf(desc.args[0] ?? ""), LABEL_LIMIT)
  setText(entry.title, title)
  const labels = arrayOf(desc.args[1])
  const rawValues = arrayOf(desc.args[2])
  const count = Math.min(OPENUI_BAR_LIMIT, Math.max(labels.length, rawValues.length))
  const values = []
  for (let index = 0; index < count; index += 1) values.push(Math.max(0, numberArg(rawValues[index], 0)))
  const maxValue = values.reduce((top, value) => Math.max(top, value), 0)
  setAttr(entry.svg, "aria-label", title === "" ? "柱状图" : `${title} 柱状图`)
  if (entry.bars.length !== count) {
    entry.svg.replaceChildren(entry.axis)
    entry.bars = []
    for (let index = 0; index < count; index += 1) entry.bars.push(createChartBar(inst, entry))
    if (entry.bars.length > 0) entry.svg.insertBefore(entry.axis, entry.bars[0].rect)
  }
  for (let index = 0; index < count; index += 1) {
    const label = textOf(labels[index] ?? "")
    chartBar(inst, entry, index, label, values[index], maxValue, count)
  }
  if (count === 0) setAttr(entry.svg, "height", "32")
  else setAttr(entry.svg, "height", null)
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

function buildTable(inst, entry, shape) {
  const doc = inst.doc
  const table = doc.createElement("table")
  table.setAttribute("class", "openui-table")
  if (shape.columns.length > 0) {
    const head = doc.createElement("thead")
    const row = doc.createElement("tr")
    for (const column of shape.columns) {
      const cell = doc.createElement("th")
      cell.textContent = column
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

