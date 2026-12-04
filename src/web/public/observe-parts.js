import { el } from "./web-utils.js"
import { DASH } from "./observe-format.js"

const SVG_NS = "http://www.w3.org/2000/svg"
const RING_SIZE = 88
const RING_STROKE = 8
const RING_CIRCUMFERENCE = 100

function svgNode(tag, attrs) {
  const node = typeof document.createElementNS === "function" ? document.createElementNS(SVG_NS, tag) : document.createElement(tag)
  for (const [name, value] of Object.entries(attrs)) node.setAttribute(name, String(value))
  return node
}

function levelOf(level) {
  return level === "ok" || level === "warn" || level === "fail" ? level : "none"
}

function dotOf(level) {
  const dot = el("span", "observe-dot")
  dot.dataset.level = levelOf(level)
  dot.setAttribute("aria-hidden", "true")
  return dot
}

function segmentOf(tone, percent, title) {
  const seg = el("span", "observe-seg")
  seg.dataset.tone = tone
  seg.style.width = `${percent}%`
  if (typeof title === "string" && title !== "") seg.title = title
  return seg
}

function stackBar(segments) {
  const bar = el("span", "observe-stack-bar")
  for (const entry of segments) bar.append(segmentOf(entry.tone, entry.percent, entry.title))
  return bar
}

function trackBar(direction, fillPercent) {
  const track = el("span", "observe-track")
  track.dataset.direction = direction === "below" ? "below" : "above"
  const fill = el("span", "observe-fill")
  fill.style.width = `${fillPercent}%`
  track.append(fill, el("span", "observe-tick"))
  return track
}

function meterRow(options) {
  const row = el("div", "observe-meter")
  const name = el("span", "observe-meter-name", options.name)
  const value = el("span", "observe-meter-value is-mono", options.value)
  row.append(name, trackBar(options.direction, options.fill), value)
  if (typeof options.title === "string" && options.title !== "") row.title = options.title
  return row
}

function progressRow(options) {
  const row = el("div", "observe-meter")
  const track = el("span", "observe-track")
  const fill = el("span", "observe-fill")
  fill.style.width = `${options.fill}%`
  track.append(fill)
  row.append(el("span", "observe-meter-name", options.name), track, el("span", "observe-meter-value is-mono", options.value))
  if (typeof options.title === "string" && options.title !== "") row.title = options.title
  return row
}

function statCard(options) {
  const card = el("div", options.today ? "observe-stat is-today" : "observe-stat")
  card.append(el("span", "observe-stat-name", options.name), el("span", "observe-stat-value is-mono", options.value), stackBar(options.segments))
  return card
}

function distRow(options) {
  const row = el("li", "observe-dist")
  const bar = stackBar(options.segments)
  if (typeof options.title === "string" && options.title !== "") bar.title = options.title
  row.append(el("span", "observe-dist-name", options.name), bar, el("span", "observe-dist-value is-mono", options.value))
  return row
}

function funnelRow(options) {
  const row = el("li", options.cut ? "observe-funnel-row is-cut" : "observe-funnel-row")
  const track = el("span", "observe-funnel-track")
  const bar = el("span", "observe-funnel-bar")
  bar.style.width = `${options.percent}%`
  track.append(bar)
  row.append(el("span", "observe-funnel-name", options.name), track, el("span", "observe-funnel-value is-mono", options.value))
  return row
}

function ringOf(options) {
  const box = el("div", "observe-ring")
  const svg = svgNode("svg", {
    viewBox: `0 0 ${RING_SIZE} ${RING_SIZE}`,
    width: RING_SIZE,
    height: RING_SIZE,
    "aria-hidden": "true",
  })
  const radius = (RING_SIZE - RING_STROKE) / 2
  const frame = svgNode("circle", {
    cx: RING_SIZE / 2,
    cy: RING_SIZE / 2,
    r: radius,
    fill: "none",
    stroke: "currentColor",
    "stroke-width": RING_STROKE,
    class: "observe-ring-track",
  })
  const arc = svgNode("circle", {
    cx: RING_SIZE / 2,
    cy: RING_SIZE / 2,
    r: radius,
    fill: "none",
    stroke: "currentColor",
    "stroke-width": RING_STROKE,
    "stroke-linecap": "round",
    "stroke-dasharray": `${options.arc} ${RING_CIRCUMFERENCE}`,
    pathLength: RING_CIRCUMFERENCE,
    class: "observe-ring-arc",
  })
  arc.dataset.level = levelOf(options.level)
  svg.append(frame, arc)
  const center = el("div", "observe-ring-center")
  center.append(el("span", "observe-ring-percent is-mono", options.value), el("span", "observe-ring-caption", options.caption))
  box.append(svg, center)
  return box
}

function dreamCell(options) {
  const cell = el("li", options.fail ? "observe-dream-cell is-fail" : "observe-dream-cell")
  cell.style.height = `${options.height}px`
  if (typeof options.title === "string" && options.title !== "") cell.title = options.title
  return cell
}

function tileOf(options) {
  const shell = options.sample === null ? el("div", options.zero ? "observe-tile is-zero" : "observe-tile") : el("details", options.zero ? "observe-tile is-zero" : "observe-tile")
  const head = el(options.sample === null ? "div" : "summary", "observe-tile-head")
  head.append(
    el("span", "observe-tile-count is-mono", options.count),
    el("span", "observe-tile-label", options.label),
    el("span", "observe-tile-when is-mono", options.when),
  )
  shell.append(head)
  if (options.sample !== null) shell.append(el("p", "observe-sample is-mono", options.sample))
  if (typeof options.title === "string" && options.title !== "") shell.title = options.title
  return shell
}

function foldOf(options) {
  const box = el("details", options.className === undefined ? "observe-fold" : options.className)
  box.append(el("summary", "observe-fold-label", options.label))
  const body = el("div", "observe-fold-body")
  for (const line of options.lines) body.append(el("p", "observe-fold-line", line === "" || line === null ? DASH : line))
  box.append(body)
  return box
}

function readRow(options) {
  const row = el("li", options.focus ? "observe-read is-focus" : "observe-read")
  const bars = el("span", "observe-read-bars")
  const reads = el("span", "observe-read-bar")
  reads.style.width = `${options.readsPercent}%`
  const ms = el("span", "observe-read-bar is-ms")
  ms.style.width = `${options.msPercent}%`
  bars.append(reads, ms)
  if (typeof options.title === "string" && options.title !== "") bars.title = options.title
  row.append(el("span", "observe-read-name", options.name), bars, el("span", "observe-read-value is-mono", options.value))
  return row
}

function opRow(options) {
  const row = el("li", "observe-op")
  const track = el("span", "observe-op-track")
  const max = el("span", "observe-op-max")
  max.style.width = `${options.maxPercent}%`
  const avg = el("span", "observe-op-avg")
  avg.style.width = `${options.avgPercent}%`
  track.append(max, avg)
  if (typeof options.title === "string" && options.title !== "") track.title = options.title
  row.append(el("span", "observe-op-name", options.name), track, el("span", "observe-op-value is-mono", options.value))
  return row
}

function diskRow(options) {
  const row = el("li", "observe-disk")
  const track = el("span", "observe-disk-track")
  const fill = el("span", "observe-disk-fill")
  fill.style.width = `${options.percent}%`
  track.append(fill)
  row.append(el("span", "observe-disk-name", options.name), track, el("span", "observe-disk-value is-mono", options.value))
  return row
}

function miniCell(name, value) {
  const cell = el("span", "observe-mini-cell")
  cell.append(el("span", "observe-mini-name", name), el("span", "observe-mini-value is-mono", value))
  return cell
}

function miniRow(cells, className) {
  const row = el("div", className === undefined ? "observe-mini" : className)
  for (const cell of cells) row.append(cell)
  return row
}

function markOf(percent, className) {
  const mark = el("span", className === undefined ? "observe-mark" : className)
  mark.style.left = `${percent}%`
  return mark
}

function rulerOf(options) {
  const ruler = el("div", "observe-ruler")
  for (const mark of options.marks) ruler.append(markOf(mark))
  ruler.append(markOf(options.threshold, "observe-mark is-threshold"))
  return ruler
}

export {
  svgNode,
  levelOf,
  dotOf,
  segmentOf,
  stackBar,
  trackBar,
  meterRow,
  progressRow,
  statCard,
  distRow,
  funnelRow,
  ringOf,
  dreamCell,
  tileOf,
  foldOf,
  readRow,
  opRow,
  diskRow,
  miniCell,
  miniRow,
  markOf,
  rulerOf,
}
