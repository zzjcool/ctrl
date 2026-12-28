import { t } from "./i18n.js"
import {
  IUI_CELL_LIMIT,
  IUI_LABEL_LIMIT,
  IUI_TABLE_COLUMN_LIMIT,
  IUI_TABLE_ROW_LIMIT,
  iuiClip,
  iuiFormatValue,
  iuiSafeUrl,
} from "./iui-base.js"
import { renderChart } from "./iui-chart.js"
import { renderControl } from "./iui-controls.js"
import { renderExtra } from "./iui-extra.js"
import { renderPlotEntry } from "./iui-plot.js"
import {
  arrayOf,
  codeLineNumbers,
  entryFor,
  nodeOf,
  reconcileMounted,
  renderIconNode,
  setAttr,
  setHidden,
  setInlineContent,
  setText,
} from "./iui-dom.js"

const CONTROLS = new Set(["slider", "checkbox", "toggle", "select", "input", "date", "button", "form"])

function renderInlineBlock(inst, vnode, tag, className, attrs) {
  const entry = entryFor(inst, vnode.key, `${vnode.type}:${className}`, inst.doc, tag, className)
  if (attrs) {
    for (const key of Object.keys(attrs)) setAttr(entry.el, key, attrs[key])
  }
  setInlineContent(entry.el, inst.doc, Array.isArray(vnode.inlines) ? vnode.inlines : vnode.children)
  return entry
}

function headingSize(level) {
  if (level <= 1) return "xl"
  if (level === 2) return "lg"
  if (level === 3) return "md"
  return "sm"
}

function renderHeading(inst, vnode) {
  const size = headingSize(vnode.level)
  return renderInlineBlock(inst, vnode, "p", `iui-title is-${size}`, { role: "heading", "aria-level": String(vnode.level) })
}

function renderParagraph(inst, vnode) {
  return renderInlineBlock(inst, vnode, "p", "iui-text")
}

function renderQuote(inst, vnode) {
  return renderInlineBlock(inst, vnode, "blockquote", "iui-quote")
}

function renderList(inst, vnode) {
  const id = `mdList:${vnode.ordered ? "ol" : "ul"}`
  const entry = entryFor(inst, vnode.key, id, inst.doc, vnode.ordered ? "ol" : "ul", "iui-list")
  const doc = inst.doc
  const items = []
  for (const item of arrayOf(vnode.items)) {
    const li = doc.createElement("li")
    setInlineContent(li, doc, item)
    items.push(li)
  }
  entry.el.replaceChildren(...items)
  return entry
}

function renderCodeBlock(inst, vnode) {
  const doc = inst.doc
  const entry = entryFor(inst, vnode.key, "mdCode", doc, "pre", "iui-codeblock")
  if (!entry.code) {
    entry.gutter = nodeOf(doc, "span", "iui-codeblock-gutter")
    entry.gutter.setAttribute("aria-hidden", "true")
    entry.code = nodeOf(doc, "code", "iui-codeblock-code")
    entry.el.appendChild(entry.gutter)
    entry.el.appendChild(entry.code)
  }
  const text = String(vnode.text ?? "")
  setText(entry.code, text)
  setText(entry.gutter, codeLineNumbers(text))
  return entry
}

function renderHr(inst, vnode) {
  const entry = entryFor(inst, vnode.key, "mdHr", inst.doc, "hr", "iui-hr")
  return entry
}

function gapValue(vnode, fallback) {
  return vnode.props.gap === undefined ? fallback : vnode.props.gap
}

function padValue(vnode, fallback) {
  return vnode.props.padding === undefined ? fallback : vnode.props.padding
}

function containerClass(vnode, inCard) {
  const name = vnode.name
  if (name === "card") return inCard ? "iui-stack" : "iui-card"
  if (name === "row") return `iui-row${vnode.props.wrap === false ? "" : " is-wrap"}`
  if (name === "box") {
    const row = vnode.props.direction === "row"
    return `iui-box${row ? " is-row" : ""}${vnode.props.border === true ? " is-bordered" : ""}${vnode.props.wrap === true ? " is-wrap" : ""}`
  }
  return "iui-stack"
}

function renderContainer(inst, vnode, renderNode, ctx) {
  const doc = inst.doc
  const inCard = ctx.inCard === true
  const fallbackGap = 3
  const fallbackPad = vnode.name === "card" ? (inCard ? undefined : 4) : vnode.name === "box" && vnode.props.border === true ? 4 : undefined
  const entry = entryFor(inst, vnode.key, `container:${vnode.name}`, doc, "div", containerClass(vnode, inCard))
  setAttr(entry.el, "data-gap", String(gapValue(vnode, fallbackGap)))
  const pad = padValue(vnode, fallbackPad)
  setAttr(entry.el, "data-pad", pad === undefined ? null : String(pad))
  const childCtx = vnode.name === "card" ? { inCard: true } : ctx
  const targets = []
  for (const child of arrayOf(vnode.children)) {
    const rendered = renderNode(inst, child, childCtx)
    if (rendered && rendered.el) targets.push(rendered.el)
  }
  reconcileMounted(entry.el, entry, targets)
  return entry
}

function renderTitle(inst, vnode) {
  const size = typeof vnode.props.size === "string" ? vnode.props.size : "lg"
  return renderInlineBlock(inst, vnode, "p", `iui-title is-${size}`, { role: "heading", "aria-level": size === "xl" ? "1" : size === "lg" ? "2" : "3" })
}

function renderText(inst, vnode) {
  const small = vnode.props.size === "small"
  const muted = vnode.props.muted === true
  const className = `iui-text${small ? " is-small" : ""}${muted ? " is-muted" : ""}`
  return renderInlineBlock(inst, vnode, "p", className)
}

function renderMetric(inst, vnode) {
  const doc = inst.doc
  const entry = entryFor(inst, vnode.key, "metric", doc, "div", "iui-metric")
  if (!entry.label) {
    entry.label = nodeOf(doc, "p", "iui-metric-label")
    entry.valueLine = nodeOf(doc, "p", "iui-metric-value")
    entry.value = nodeOf(doc, "span", "iui-metric-number")
    entry.unit = nodeOf(doc, "span", "iui-metric-unit")
    entry.note = nodeOf(doc, "p", "iui-metric-note")
    entry.valueLine.appendChild(entry.value)
    entry.valueLine.appendChild(entry.unit)
    entry.el.appendChild(entry.label)
    entry.el.appendChild(entry.valueLine)
    entry.el.appendChild(entry.note)
  }
  const props = vnode.props
  setText(entry.label, iuiClip(iuiFormatValue(props.label ?? "", IUI_LABEL_LIMIT), IUI_LABEL_LIMIT))
  const rawValue = props.value
  const valueText = rawValue === null || rawValue === undefined || rawValue === "" ? "—" : iuiFormatValue(rawValue, 64)
  setText(entry.value, valueText)
  const unit = iuiClip(props.unit ?? "", 32)
  setText(entry.unit, unit)
  setHidden(entry.unit, unit === "")
  const note = iuiClip(props.note ?? "", 240)
  setText(entry.note, note)
  setHidden(entry.note, note === "")
  return entry
}

function tableShape(props) {
  const columns = arrayOf(props.columns).slice(0, IUI_TABLE_COLUMN_LIMIT).map((value) => iuiClip(iuiFormatValue(value, 200), 200))
  const rows = arrayOf(props.rows).slice(0, IUI_TABLE_ROW_LIMIT).map((row) =>
    arrayOf(row).slice(0, IUI_TABLE_COLUMN_LIMIT).map((value) => iuiClip(iuiFormatValue(value, IUI_CELL_LIMIT), IUI_CELL_LIMIT)),
  )
  return { columns, rows, signature: JSON.stringify([columns, rows]) }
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
  table.setAttribute("class", "iui-table")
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

function renderTable(inst, vnode) {
  const entry = entryFor(inst, vnode.key, "table", inst.doc, "div", "table-wrap iui-table-wrap")
  const shape = tableShape(vnode.props)
  if (entry.signature !== shape.signature) buildTable(inst, entry, shape)
  return entry
}

function renderImage(inst, vnode) {
  const doc = inst.doc
  const entry = entryFor(inst, vnode.key, "image", doc, "div", "iui-image")
  const src = typeof vnode.props.src === "string" ? vnode.props.src.trim() : ""
  if (!iuiSafeUrl(src)) {
    entry.img = null
    entry.el.replaceChildren(nodeOf(doc, "p", "iui-text iui-image-invalid", t("iui.invalid-image-url")))
    return entry
  }
  if (!entry.img) {
    entry.img = nodeOf(doc, "img", "iui-image-img")
    entry.el.replaceChildren(entry.img)
  }
  setAttr(entry.img, "src", src)
  setAttr(entry.img, "alt", iuiClip(vnode.props.alt ?? "", 200))
  setAttr(entry.img, "loading", "lazy")
  setAttr(entry.img, "referrerpolicy", "no-referrer")
  return entry
}

function renderIconBlock(inst, vnode) {
  const doc = inst.doc
  const entry = entryFor(inst, vnode.key, "icon", doc, "span", "iui-icon")
  const name = typeof vnode.props.name === "string" ? vnode.props.name : "info"
  if (entry.iconName !== name) {
    const wrapper = renderIconNode(doc, name)
    const nodes = []
    for (const child of Array.from(wrapper.children)) nodes.push(child)
    entry.el.replaceChildren(...nodes)
    entry.iconName = name
  }
  return entry
}

function renderChartEntry(inst, vnode) {
  const entry = entryFor(inst, vnode.key, "chart", inst.doc, "figure", "iui-chart")
  return renderChart(inst, entry, vnode.props)
}

function renderMarkdownNode(inst, vnode) {
  if (vnode.type === "mdHeading") return renderHeading(inst, vnode)
  if (vnode.type === "mdPara") return renderParagraph(inst, vnode)
  if (vnode.type === "mdQuote") return renderQuote(inst, vnode)
  if (vnode.type === "mdList") return renderList(inst, vnode)
  if (vnode.type === "mdCode") return renderCodeBlock(inst, vnode)
  if (vnode.type === "mdHr") return renderHr(inst, vnode)
  return null
}

function renderElement(inst, vnode, renderNode, ctx) {
  const name = vnode.name
  if (CONTROLS.has(name)) return renderControl(inst, vnode, renderNode, ctx)
  if (name === "box" || name === "card" || name === "stack" || name === "row") return renderContainer(inst, vnode, renderNode, ctx)
  if (name === "title") return renderTitle(inst, vnode)
  if (name === "text") return renderText(inst, vnode)
  if (name === "metric" || name === "stat") return renderMetric(inst, vnode)
  if (name === "table") return renderTable(inst, vnode)
  if (name === "barchart" || name === "chart") return renderChartEntry(inst, vnode)
  if (name === "linechart" || name === "areachart" || name === "scatterchart" || name === "piechart") return renderPlotEntry(inst, vnode)
  if (name === "image") return renderImage(inst, vnode)
  if (name === "icon") return renderIconBlock(inst, vnode)
  return renderExtra(inst, vnode, renderNode, ctx)
}

export function renderNode(inst, vnode, ctx = {}) {
  if (!vnode || typeof vnode !== "object") return null
  if (typeof vnode.type === "string" && vnode.type.startsWith("md")) return renderMarkdownNode(inst, vnode)
  if (vnode.type === "element") return renderElement(inst, vnode, renderNode, ctx)
  return null
}

export function renderIuiTree(inst, vnodes) {
  const targets = []
  for (const vnode of arrayOf(vnodes)) {
    const rendered = renderNode(inst, vnode, { inCard: false })
    if (rendered && rendered.el) targets.push(rendered.el)
  }
  if (!inst.rootEntry) inst.rootEntry = { type: "root", mounted: [] }
  reconcileMounted(inst.body, inst.rootEntry, targets)
  return targets.length
}
