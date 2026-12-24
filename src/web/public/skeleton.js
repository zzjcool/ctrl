import { el } from "./web-utils.js"

function skeletonLine(extra) {
  const node = el("span", extra ? `skeleton-line ${extra}` : "skeleton-line")
  return node
}

function skeletonLabel(text) {
  const label = el("span", "skeleton-label", text)
  label.dataset.skeletonLabel = "1"
  return label
}

function hasLoadingLabel(host) {
  return Array.from(host.children || []).some((child) => child.dataset && child.dataset.skeletonLabel === "1")
}

function markLoading(host, text) {
  if (!host) return
  host.setAttribute("aria-busy", "true")
  if (host.dataset) host.dataset.loading = "true"
  if (!hasLoadingLabel(host)) host.appendChild(skeletonLabel(text))
}

function clearLoading(host) {
  if (!host) return
  host.removeAttribute("aria-busy")
  if (host.dataset) delete host.dataset.loading
  for (const child of Array.from(host.children || [])) {
    if (child.dataset && child.dataset.skeletonLabel === "1") child.remove()
  }
}

function logSkeleton(label) {
  const box = el("div", "skeleton-lines job-log-skeleton")
  const card = el("div", "tool")
  const head = el("div", "skeleton-lines")
  head.append(skeletonLine(), skeletonLine(), skeletonLine())
  card.appendChild(head)
  box.appendChild(card)
  for (let index = 0; index < 2; index += 1) {
    const row = el("div", "row-body row-agent job-detail-entry")
    const lines = el("div", "skeleton-lines")
    lines.append(skeletonLine(), skeletonLine())
    row.appendChild(lines)
    box.appendChild(row)
  }
  box.appendChild(skeletonLabel(label))
  return box
}

function skeletonBox(count, label, className) {
  const box = el("div", className === undefined ? "skeleton-lines" : `skeleton-lines ${className}`)
  for (let index = 0; index < count; index += 1) box.appendChild(skeletonLine())
  if (label !== undefined && label !== "") box.appendChild(skeletonLabel(label))
  return box
}

function noteSkeleton(label) {
  const box = el("p", "fence-note disclosure-label")
  box.appendChild(skeletonLine())
  box.appendChild(el("span", "skeleton-label", label))
  return box
}

function skelStatCard(options) {
  const spec = options && typeof options === "object" ? options : {}
  const card = el("div", spec.inline === true ? "ui-stat is-inline is-skeleton" : "ui-stat is-skeleton")
  const label = el("span", "ui-stat-label")
  label.appendChild(skeletonLine(spec.labelWidth || "sk-56"))
  const value = el("span", "ui-stat-value is-mono")
  value.appendChild(skeletonLine(spec.valueWidth || "sk-40 sk-tall"))
  card.append(label, value)
  if (spec.note === true || (spec.note !== false && spec.inline !== true)) {
    const note = el("span", "ui-stat-note")
    note.appendChild(skeletonLine(spec.noteWidth || "sk-72"))
    card.append(note)
  }
  return card
}

function skelDataRow(options) {
  const spec = options && typeof options === "object" ? options : {}
  const row = el("div", spec.focus === true ? "ui-row is-focus is-skeleton" : "ui-row is-skeleton")
  const label = el("span", "ui-row-label")
  if (spec.labelSize) label.dataset.size = spec.labelSize
  label.appendChild(skeletonLine(spec.labelWidth || "sk-64"))
  const track = el("span", "ui-track")
  if (spec.size) track.dataset.size = spec.size
  const fill = el("span", "ui-fill")
  if (spec.tone) fill.dataset.tone = spec.tone
  track.append(fill)
  const value = el("span", "ui-row-value is-mono")
  value.appendChild(skeletonLine(spec.valueWidth || "sk-40"))
  row.append(label, track, value)
  return row
}

function skelSayLine(count, widths) {
  const line = el("p", "observe-say is-skeleton")
  const total = typeof count === "number" && count > 0 ? count : 2
  for (let index = 0; index < total; index += 1) {
    const item = el("span")
    const width = Array.isArray(widths) && widths[index] ? widths[index] : "sk-24"
    item.appendChild(skeletonLine(width))
    line.append(item)
  }
  return line
}

function skelDistribution(options) {
  const spec = options && typeof options === "object" ? options : {}
  const row = el("div", "observe-dist is-skeleton")
  const name = el("span", "observe-dist-name")
  name.appendChild(skeletonLine("sk-96"))
  row.appendChild(name)
  if (spec.share !== false) {
    const total = el("span", "observe-dist-total is-mono")
    total.appendChild(skeletonLine("sk-100"))
    row.appendChild(total)
  }
  const list = el("div", "observe-dist-list")
  const count = typeof spec.items === "number" && spec.items > 0 ? spec.items : 4
  for (let index = 0; index < count; index += 1) {
    const item = el("span", "observe-dist-item")
    const key = el("span", "observe-dist-key")
    key.appendChild(skeletonLine(index % 2 === 0 ? "sk-80" : "sk-64"))
    const value = el("span", "observe-dist-count is-mono")
    value.appendChild(skeletonLine("sk-100"))
    item.append(key, value)
    list.appendChild(item)
  }
  row.appendChild(list)
  return row
}

function skelChart(options) {
  const spec = options && typeof options === "object" ? options : {}
  const host = el("div", "observe-chart is-skeleton")
  host.dataset.size = spec.size || "mid"
  const shape = spec.shape || "bars"
  host.dataset.shape = shape
  if (spec.title === true) {
    const title = el("p", "observe-chart-title")
    title.appendChild(skeletonLine(spec.titleWidth || "sk-32"))
    host.append(title)
  }
  const plot = el("div", "observe-chart-plot is-skeleton")
  plot.dataset.shape = shape
  if (shape === "doughnut" || shape === "ring") {
    const ring = el("span", "observe-chart-skeleton-ring")
    ring.appendChild(skeletonLine())
    plot.append(ring)
  } else if (shape === "line") {
    const lines = el("div", "host-chart-skeleton")
    for (let index = 0; index < 4; index += 1) lines.appendChild(skeletonLine())
    plot.append(lines)
  } else {
    const bars = el("div", "observe-chart-bars")
    const barsCount = typeof spec.bars === "number" && spec.bars > 0 ? spec.bars : 7
    for (let index = 0; index < barsCount; index += 1) bars.appendChild(skeletonLine("observe-chart-bar"))
    plot.append(bars)
  }
  host.append(plot)
  if (spec.legend && spec.legend > 0) {
    const legend = el("div", "observe-legend is-skeleton")
    for (let index = 0; index < spec.legend; index += 1) {
      const item = el("span", "observe-legend-item")
      item.appendChild(skeletonLine("sk-24"))
      legend.appendChild(item)
    }
    host.append(legend)
  }
  return host
}

function skelTileGrid(count, foldable) {
  const total = typeof count === "number" && count > 0 ? count : 4
  const grid = el("div", "ui-tiles is-skeleton")
  for (let index = 0; index < total; index += 1) {
    const tile = el(foldable === true ? "details" : "div", "ui-tile is-skeleton")
    const head = el(foldable === true ? "summary" : "div", "ui-tile-head")
    const value = el("span", "ui-tile-value is-mono")
    value.appendChild(skeletonLine("sk-40 sk-tall"))
    const label = el("span", "ui-tile-label")
    label.appendChild(skeletonLine("sk-72"))
    const note = el("span", "ui-tile-note is-mono")
    note.appendChild(skeletonLine("sk-64"))
    head.append(value, label, note)
    tile.append(head)
    grid.append(tile)
  }
  return grid
}

function skelMetricRow(count) {
  const total = typeof count === "number" && count > 0 ? count : 5
  const row = el("div", "ui-metric-row is-skeleton")
  row.dataset.columns = "2"
  for (let index = 0; index < total; index += 1) row.append(skelStatCard({ inline: true, note: false }))
  return row
}

function skelUiList(count, build) {
  const total = typeof count === "number" && count > 0 ? count : 1
  const list = el("div", "ui-list is-skeleton")
  for (let index = 0; index < total; index += 1) list.append(typeof build === "function" ? build(index) : build)
  return list
}

function skelFold(label, className) {
  const root = el("details", className ? `ui-fold ${className}` : "ui-fold")
  const summary = el("summary", "ui-fold-label", label)
  const body = el("div", "ui-fold-body")
  root.append(summary, body)
  return root
}

const BOOT_ROW_MIN = 3

const BOOT_ROW_MAX = 16

function bootRow(index) {
  const row = el("div", "boot-row")
  const body = el("div", "skeleton-lines")
  const bars = 3 + (index % 3)
  for (let count = 0; count < bars; count += 1) body.appendChild(skeletonLine())
  row.append(body, skeletonLine())
  return row
}

function fillBootRows(rows, height) {
  const total = rows.getBoundingClientRect().height
  const count = rows.childElementCount
  const height0 = total / count
  if (!(height0 > 0) || !(height > 0)) return
  const wanted = Math.min(BOOT_ROW_MAX, Math.max(BOOT_ROW_MIN, Math.ceil(height / height0)))
  while (rows.childElementCount < wanted) rows.appendChild(bootRow(rows.childElementCount))
}

export {
  skeletonLine,
  skeletonLabel,
  markLoading,
  clearLoading,
  skelStatCard,
  skelDataRow,
  skelSayLine,
  skelDistribution,
  skelChart,
  skelTileGrid,
  skelMetricRow,
  skelUiList,
  skelFold,
  skeletonBox,
  logSkeleton,
  noteSkeleton,
  BOOT_ROW_MIN,
  bootRow,
  fillBootRows,
}
