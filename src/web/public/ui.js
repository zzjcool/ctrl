import { el } from "./web-utils.js"

const SVG_NS = "http://www.w3.org/2000/svg"
const RING_SIZE = 88
const RING_STROKE = 8
const RING_CIRCUMFERENCE = 100

function uiSvg(tag, attrs) {
  const node = typeof document.createElementNS === "function" ? document.createElementNS(SVG_NS, tag) : document.createElement(tag)
  for (const [name, value] of Object.entries(attrs)) node.setAttribute(name, String(value))
  return node
}

function levelOf(level) {
  return level === "ok" || level === "warn" || level === "fail" ? level : "none"
}

function dotOf(level) {
  const dot = el("span", "ui-dot")
  dot.dataset.level = levelOf(level)
  dot.setAttribute("aria-hidden", "true")
  return dot
}

function segmentOf(entry) {
  const seg = el("span", "ui-seg")
  seg.dataset.tone = entry.tone === undefined ? "a" : entry.tone
  seg.style.width = `${entry.percent}%`
  if (typeof entry.title === "string" && entry.title !== "") seg.title = entry.title
  return seg
}

function stackedBar(options) {
  const bar = el("span", options.inline === true ? "ui-stack is-inline" : "ui-stack")
  if (options.percent !== undefined) {
    bar.dataset.scaled = "true"
    bar.style.width = `${options.percent}%`
  }
  for (const entry of options.segments) bar.append(segmentOf(entry))
  if (typeof options.title === "string" && options.title !== "") bar.title = options.title
  return bar
}

function fillBar(options) {
  const track = el("span", "ui-track")
  if (options.size !== undefined) track.dataset.size = options.size
  if (options.whisker !== undefined) {
    const whisker = el("span", "ui-whisker")
    whisker.style.width = `${options.whisker}%`
    track.append(whisker)
  }
  const fill = el("span", "ui-fill")
  fill.style.width = `${options.percent}%`
  if (options.tone !== undefined) fill.dataset.tone = options.tone
  if (options.level !== undefined) fill.dataset.level = levelOf(options.level)
  track.append(fill)
  if (typeof options.title === "string" && options.title !== "") track.title = options.title
  return track
}

function meterBar(options) {
  const track = el("span", "ui-track")
  track.dataset.direction = options.direction === "below" ? "below" : "above"
  if (options.size !== undefined) track.dataset.size = options.size
  const fill = el("span", "ui-fill")
  fill.style.width = `${options.percent}%`
  if (options.tone !== undefined) fill.dataset.tone = options.tone
  track.append(fill)
  if (options.tick === true) track.append(el("span", "ui-tick"))
  if (typeof options.title === "string" && options.title !== "") track.title = options.title
  return track
}

function dataRow(options) {
  const row = el("div", options.focus === true ? "ui-row is-focus" : "ui-row")
  if (options.level !== undefined) row.dataset.level = levelOf(options.level)
  if (options.dot !== undefined) row.append(dotOf(options.dot))
  const label = el("span", "ui-row-label", options.label)
  if (options.labelSize !== undefined) label.dataset.size = options.labelSize
  row.append(label, options.visual, el("span", "ui-row-value is-mono", options.value))
  if (typeof options.title === "string" && options.title !== "") row.title = options.title
  return row
}

function statCard(options) {
  const card = el("div", options.inline === true ? "ui-stat is-inline" : "ui-stat")
  if (options.emphasis === true) card.dataset.emphasis = "true"
  if (options.tone !== undefined) card.dataset.tone = options.tone
  card.append(el("span", "ui-stat-label", options.label), el("span", "ui-stat-value is-mono", options.value))
  if (options.note !== undefined && options.note !== null) card.append(el("span", "ui-stat-note", options.note))
  if (options.segments !== undefined) card.append(stackedBar({ segments: options.segments }))
  if (typeof options.title === "string" && options.title !== "") card.title = options.title
  return card
}

function cardSection(options) {
  const card = el("section", options.className === undefined ? "ui-card" : `ui-card ${options.className}`)
  const head = el("header", "ui-card-head")
  head.append(el("h2", "ui-card-title", options.title))
  if (options.note !== undefined && options.note !== null) head.append(el("p", "ui-card-note", options.note))
  if (options.tail !== undefined && options.tail !== null) {
    const tail = el("span", "ui-card-tail")
    tail.append(options.tail)
    head.append(tail)
  }
  card.append(head)
  if (options.body !== undefined) card.append(options.body)
  return card
}

function barItem(entry) {
  const item = el("div", entry.highlight === true ? "ui-bar-item is-highlight" : "ui-bar-item")
  if (entry.level !== undefined) item.dataset.level = levelOf(entry.level)
  const bar = el("span", "ui-bar")
  bar.style.height = `${entry.percent}%`
  item.append(bar)
  if (typeof entry.title === "string" && entry.title !== "") {
    item.title = entry.title
    item.setAttribute("role", "img")
    item.setAttribute("aria-label", entry.title)
  }
  return item
}

const MAX_AXIS_LABELS = 6

function thinAxis(ticks) {
  const total = ticks.length
  if (total <= MAX_AXIS_LABELS) return ticks
  const step = Math.ceil(total / (MAX_AXIS_LABELS - 1))
  const keep = new Set([0, total - 1])
  for (let index = 0; index < total; index += 1) {
    if (ticks[index].highlight === true) keep.add(index)
  }
  for (let index = 0; index < total; index += step) keep.add(index)
  return ticks.map((tick, index) => (keep.has(index) ? tick : { text: "", highlight: false }))
}

function axisOf(ticks) {
  const axis = el("div", "ui-axis")
  axis.setAttribute("aria-hidden", "true")
  for (const tick of thinAxis(ticks)) {
    axis.append(el("span", tick.highlight === true ? "ui-axis-value is-highlight is-mono" : "ui-axis-value is-mono", tick.text))
  }
  return axis
}

function barChart(options) {
  const chart = el("div", "ui-chart")
  const plot = el("div", "ui-chart-plot")
  const half = el("span", "ui-grid is-half")
  const full = el("span", "ui-grid is-full")
  plot.append(half, full)
  const bars = el("div", "ui-bars")
  for (const entry of options.series) bars.append(barItem(entry))
  plot.append(bars)
  chart.append(plot)
  if (options.axis !== undefined) chart.append(axisOf(options.axis))
  if (typeof options.title === "string" && options.title !== "") chart.title = options.title
  return chart
}

function ring(options) {
  const box = el("div", "ui-ring")
  const svg = uiSvg("svg", { viewBox: `0 0 ${RING_SIZE} ${RING_SIZE}`, width: RING_SIZE, height: RING_SIZE, "aria-hidden": "true" })
  const radius = (RING_SIZE - RING_STROKE) / 2
  const frame = uiSvg("circle", {
    cx: RING_SIZE / 2,
    cy: RING_SIZE / 2,
    r: radius,
    fill: "none",
    stroke: "currentColor",
    "stroke-width": RING_STROKE,
    class: "ui-ring-track",
  })
  const arc = uiSvg("circle", {
    cx: RING_SIZE / 2,
    cy: RING_SIZE / 2,
    r: radius,
    fill: "none",
    stroke: "currentColor",
    "stroke-width": RING_STROKE,
    "stroke-linecap": "round",
    "stroke-dasharray": `${options.percent} ${RING_CIRCUMFERENCE}`,
    pathLength: RING_CIRCUMFERENCE,
    class: "ui-ring-arc",
  })
  arc.dataset.level = levelOf(options.level)
  svg.append(frame, arc)
  const center = el("div", "ui-ring-center")
  center.append(el("span", "ui-ring-value is-mono", options.value), el("span", "ui-ring-label", options.label))
  box.append(svg, center)
  return box
}

function tileOf(options) {
  const foldable = options.detail !== undefined && options.detail !== null
  const tile = el(foldable ? "details" : "div", "ui-tile")
  if (options.muted === true) tile.dataset.muted = "true"
  const head = el(foldable ? "summary" : "div", "ui-tile-head")
  head.append(
    el("span", "ui-tile-value is-mono", options.value),
    el("span", "ui-tile-label", options.label),
    el("span", "ui-tile-note is-mono", options.note === undefined || options.note === null ? "" : options.note),
  )
  tile.append(head)
  if (foldable) tile.append(el("p", "ui-tile-detail is-mono", options.detail))
  if (typeof options.title === "string" && options.title !== "") tile.title = options.title
  return tile
}

function tileGrid(options) {
  const grid = el("div", "ui-tiles")
  for (const item of options.items) grid.append(tileOf(item))
  return grid
}

function fold(options) {
  const box = el("details", options.className === undefined ? "ui-fold" : `ui-fold ${options.className}`)
  box.append(el("summary", "ui-fold-label", options.label))
  const body = el("div", "ui-fold-body")
  for (const line of options.lines) body.append(el("p", "ui-fold-line", line === "" || line === null ? "—" : line))
  box.append(body)
  return box
}

function metricRow(options) {
  const row = el("div", "ui-metric-row")
  if (options.columns !== undefined) row.dataset.columns = options.columns
  for (const cell of options.cells) row.append(cell)
  return row
}

function markOf(percent) {
  const mark = el("span", "ui-scale-mark")
  mark.style.left = `${percent}%`
  return mark
}

function scaleBar(options) {
  const scale = el("div", "ui-scale")
  if (options.zone !== undefined) {
    const zone = el("span", "ui-scale-zone")
    zone.style.left = `${options.zone}%`
    scale.append(zone)
  }
  for (const mark of options.marks) scale.append(markOf(mark))
  if (options.threshold !== undefined) {
    const limit = markOf(options.threshold)
    limit.dataset.limit = "true"
    scale.append(limit)
  }
  if (typeof options.title === "string" && options.title !== "") scale.title = options.title
  return scale
}

function uiList(options) {
  const list = el("div", options.className === undefined ? "ui-list" : `ui-list ${options.className}`)
  for (const row of options.rows) list.append(row)
  return list
}

export {
  levelOf,
  dotOf,
  stackedBar,
  fillBar,
  meterBar,
  dataRow,
  statCard,
  cardSection,
  barChart,
  ring,
  tileGrid,
  fold,
  metricRow,
  scaleBar,
  uiList,
}
