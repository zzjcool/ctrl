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
  clearSkeletonFits(host)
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

const listFits = new Map()

const cleanupFns = new Map()

function nodeHasClassDeep(node, names) {
  if (!node || typeof node !== "object") return false
  const own = String(node.className || "").split(/\s+/)
  for (const name of names) if (own.includes(name)) return true
  for (const child of Array.from(node.children || [])) if (nodeHasClassDeep(child, names)) return true
  return false
}

function containsNode(host, node) {
  let cursor = node
  while (cursor && typeof cursor === "object") {
    if (cursor === host) return true
    cursor = cursor.parentElement || null
  }
  return false
}

function skeletonScrollParent(node) {
  let cursor = node && node.parentElement ? node.parentElement : null
  while (cursor && typeof cursor === "object") {
    const style = typeof getComputedStyle === "function" ? getComputedStyle(cursor) : null
    const overflow = style ? String(style.overflowY || (typeof style.getPropertyValue === "function" ? style.getPropertyValue("overflow-y") : "")) : ""
    if (/(auto|scroll)/.test(overflow) && Number(cursor.clientHeight) > 0) return cursor
    cursor = cursor.parentElement || null
  }
  return null
}

function skeletonVisibleBottom(node) {
  const scroll = skeletonScrollParent(node)
  if (scroll) {
    const rect = scroll.getBoundingClientRect()
    const style = typeof getComputedStyle === "function" ? getComputedStyle(scroll) : null
    const raw = style ? String(style.paddingBottom || (typeof style.getPropertyValue === "function" ? style.getPropertyValue("padding-bottom") : "")) : ""
    const pad = Number.parseFloat(raw)
    const bottom = rect.bottom - (Number.isFinite(pad) ? pad : 0)
    if (bottom > 0) return bottom
  }
  const win = typeof window !== "undefined" ? window : null
  if (win && Number(win.innerHeight) > 0) return Number(win.innerHeight)
  if (typeof document !== "undefined" && document.documentElement && Number(document.documentElement.clientHeight) > 0) return Number(document.documentElement.clientHeight)
  return 0
}

function watchSkeletonResize(targets, onChange) {
  const list = (Array.isArray(targets) ? targets : [targets]).filter((target) => Boolean(target))
  const win = typeof window !== "undefined" ? window : null
  let raf = 0
  const schedule = () => {
    if (raf !== 0) return
    if (win && typeof win.requestAnimationFrame === "function") {
      raf = win.requestAnimationFrame(() => {
        raf = 0
        onChange()
      })
      return
    }
    onChange()
  }
  const Observer = typeof ResizeObserver === "function" ? ResizeObserver : win && typeof win.ResizeObserver === "function" ? win.ResizeObserver : null
  let observer = null
  if (Observer && list.length > 0) {
    observer = new Observer(schedule)
    for (const target of list) {
      try {
        observer.observe(target)
      } catch {}
    }
  }
  const onWindow = !observer
  if (onWindow && win && typeof win.addEventListener === "function") win.addEventListener("resize", schedule, { passive: true })
  return () => {
    if (observer) {
      try {
        observer.disconnect()
      } catch {}
    }
    if (onWindow && win && typeof win.removeEventListener === "function") win.removeEventListener("resize", schedule)
    if (raf !== 0 && win && typeof win.cancelAnimationFrame === "function") win.cancelAnimationFrame(raf)
    raf = 0
  }
}

function stopSkeletonListFit(list) {
  const state = listFits.get(list)
  if (state === undefined) return
  listFits.delete(list)
  if (typeof state.stop === "function") state.stop()
}

function registerSkeletonCleanup(host, cleanup) {
  if (!host || typeof cleanup !== "function") return () => {}
  const previous = cleanupFns.get(host)
  if (previous !== undefined && previous !== cleanup) previous()
  cleanupFns.set(host, cleanup)
  return () => {
    if (cleanupFns.get(host) === cleanup) cleanupFns.delete(host)
  }
}

function clearSkeletonFits(host) {
  for (const [list] of Array.from(listFits.entries())) {
    const inside = !host || containsNode(host, list)
    const gone = list.isConnected === false
    if (!inside && !gone) continue
    stopSkeletonListFit(list)
  }
  for (const [node, cleanup] of Array.from(cleanupFns.entries())) {
    const inside = !host || containsNode(host, node)
    const gone = node.isConnected === false
    if (!inside && !gone) continue
    cleanupFns.delete(node)
    cleanup()
  }
}

function fitListNow(state) {
  const list = state.list
  if (list.isConnected === false || !nodeHasClassDeep(list, ["skeleton-line", "is-skeleton", "memory-skeleton"])) {
    stopSkeletonListFit(list)
    return
  }
  const rect = list.getBoundingClientRect ? list.getBoundingClientRect() : null
  if (!rect || !(rect.width > 0) || !(rect.height > 0)) return
  const targetBottom = skeletonVisibleBottom(list)
  if (!(targetBottom > rect.top)) return
  let guard = 0
  while (list.childElementCount > state.min && guard < 64) {
    const before = list.getBoundingClientRect()
    if (before.bottom <= targetBottom) break
    const last = list.lastElementChild
    if (!last || typeof last.remove !== "function") break
    last.remove()
    guard += 1
  }
  guard = 0
  while (list.childElementCount < state.max && guard < 64) {
    const before = list.getBoundingClientRect()
    if (before.bottom >= targetBottom) break
    const row = state.build(list.childElementCount)
    if (!row) break
    list.appendChild(row)
    const after = list.getBoundingClientRect()
    if (!(after.bottom > before.bottom)) {
      if (typeof row.remove === "function") row.remove()
      break
    }
    if (after.bottom > targetBottom) {
      if (typeof row.remove === "function") row.remove()
      break
    }
    guard += 1
  }
}

function fitSkeletonList(list, build, options) {
  if (!list || typeof build !== "function") return
  const spec = options && typeof options === "object" ? options : {}
  const min = Number.isFinite(Number(spec.min)) && Number(spec.min) >= 1 ? Math.trunc(Number(spec.min)) : 1
  const max = Number.isFinite(Number(spec.max)) && Number(spec.max) >= min ? Math.trunc(Number(spec.max)) : Math.max(min, 12)
  let state = listFits.get(list)
  if (state === undefined) {
    state = { list, build, min, max, stop: null, queued: 0 }
    listFits.set(list, state)
  }
  state.build = build
  state.min = min
  state.max = max
  if (!state.stop) {
    const schedule = () => {
      if (state.queued !== 0) return
      const win = typeof window !== "undefined" ? window : null
      if (win && typeof win.requestAnimationFrame === "function") {
        let id = 0
        id = win.requestAnimationFrame(() => {
          if (state.queued === id) state.queued = 0
          if (listFits.get(list) !== state) return
          fitListNow(state)
        })
        state.queued = id
        return
      }
      fitListNow(state)
    }
    const target = skeletonScrollParent(list) || list
    state.stop = watchSkeletonResize([target, list], schedule)
  }
  while (list.childElementCount < min) list.appendChild(build(list.childElementCount))
  fitListNow(state)
}

const BOOT_ROW_MIN = 3

const BOOT_ROW_MAX = 28

const BOOT_CYCLE = ["user", "agent", "code", "tool", "user", "agent", "attach", "notice", "user", "agent"]

const BOOT_AGENT_LINES = [
  ["sk-96", "sk-88", "sk-92", "sk-56"],
  ["sk-88", "sk-100", "sk-64"],
  ["sk-100", "sk-72", "sk-88"],
  ["sk-92", "sk-80", "sk-96", "sk-48"],
]

function bootKindAt(index) {
  if (index === 0 || index % 12 === 0) return "sep"
  return BOOT_CYCLE[(index - 1) % BOOT_CYCLE.length]
}

function bootChip() {
  const chip = el("span", "boot-chip")
  chip.appendChild(skeletonLine())
  return chip
}

function bootSepRow(row) {
  const sep = el("div", "boot-sep")
  sep.append(skeletonLine(), el("span", "sep-rule"))
  row.appendChild(sep)
}

function bootUserRow(row, index) {
  const bubble = el("div", "boot-bubble")
  bubble.dataset.size = ["medium", "short", "long"][index % 3]
  const lines = index % 3 === 1 ? ["sk-100"] : ["sk-100", "sk-64"]
  for (const width of lines) bubble.appendChild(skeletonLine(width))
  row.appendChild(bubble)
}

function bootAgentRow(row, index) {
  const card = el("div", "boot-msg")
  const head = el("div", "boot-msg-head")
  const chip = bootChip()
  head.append(skeletonLine("boot-avatar"), skeletonLine("sk-24"), chip, skeletonLine("boot-time"))
  const copy = el("div", "boot-copy")
  for (const width of BOOT_AGENT_LINES[index % BOOT_AGENT_LINES.length]) copy.appendChild(skeletonLine(width))
  card.append(head, copy)
  row.appendChild(card)
}

function bootCodeRow(row, index) {
  const card = el("div", "boot-code")
  const head = el("div", "boot-code-head")
  head.append(skeletonLine("sk-24"), skeletonLine("boot-code-action"))
  const body = el("div", "boot-code-body")
  const widths = index % 2 === 0 ? ["sk-88", "sk-64", "sk-72"] : ["sk-72", "sk-88", "sk-56", "sk-80"]
  for (const width of widths) body.appendChild(skeletonLine(width))
  card.append(head, body)
  row.appendChild(card)
}

function bootToolRow(row, index) {
  const card = el("div", "boot-tool")
  const head = el("div", "boot-tool-head")
  const chip = bootChip()
  head.append(skeletonLine("boot-mark"), skeletonLine("sk-32"), chip, skeletonLine("boot-time"))
  const body = el("div", "boot-tool-body")
  for (const width of index % 2 === 0 ? ["sk-88", "sk-64"] : ["sk-72", "sk-88"]) {
    const field = el("div", "boot-field")
    field.append(skeletonLine("boot-key"), skeletonLine(width))
    body.appendChild(field)
  }
  card.append(head, body)
  row.appendChild(card)
}

function bootAttachRow(row) {
  const card = el("div", "boot-attach")
  const copy = el("div", "boot-attach-copy")
  copy.append(skeletonLine("sk-72"), skeletonLine("sk-40"))
  card.append(skeletonLine("boot-thumb"), copy)
  row.appendChild(card)
}

function bootNoticeRow(row) {
  const card = el("div", "boot-notice")
  card.appendChild(skeletonLine("sk-64"))
  const copy = el("div", "boot-copy")
  copy.append(skeletonLine("sk-96"), skeletonLine("sk-72"))
  const band = el("div", "boot-band")
  const actions = el("div", "boot-band-actions")
  actions.append(skeletonLine(), skeletonLine())
  band.append(skeletonLine("boot-band-chip"), skeletonLine("boot-time"), actions)
  card.append(copy, band)
  row.appendChild(card)
}

function bootRow(index) {
  const i = Number.isFinite(Number(index)) ? Math.max(0, Math.trunc(Number(index))) : 0
  const kind = bootKindAt(i)
  const row = el("div", "boot-row")
  row.dataset.kind = kind
  if (kind === "sep") bootSepRow(row)
  else if (kind === "user") bootUserRow(row, i)
  else if (kind === "agent") bootAgentRow(row, i)
  else if (kind === "code") bootCodeRow(row, i)
  else if (kind === "tool") bootToolRow(row, i)
  else if (kind === "attach") bootAttachRow(row)
  else bootNoticeRow(row)
  return row
}

function fillBootRows(rows, height) {
  if (!rows || !(Number(height) > 0)) return
  while (rows.childElementCount < BOOT_ROW_MIN) rows.appendChild(bootRow(rows.childElementCount))
  let guard = 0
  while (rows.childElementCount < BOOT_ROW_MAX && guard < BOOT_ROW_MAX * 2) {
    const total = rows.getBoundingClientRect().height
    if (!(total > 0) || total >= height) break
    rows.appendChild(bootRow(rows.childElementCount))
    guard += 1
  }
  guard = 0
  while (rows.childElementCount > BOOT_ROW_MIN && guard < BOOT_ROW_MAX * 2) {
    const total = rows.getBoundingClientRect().height
    const last = rows.lastElementChild
    if (!last) break
    const lastRect = typeof last.getBoundingClientRect === "function" ? last.getBoundingClientRect() : { height: 0 }
    const lastHeight = lastRect.height > 0 ? lastRect.height : total / Math.max(1, rows.childElementCount)
    if (!(lastHeight > 0) || total - lastHeight < height - 1) break
    if (typeof last.remove !== "function") break
    last.remove()
    guard += 1
  }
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
  BOOT_ROW_MAX,
  bootRow,
  fillBootRows,
  fitSkeletonList,
  registerSkeletonCleanup,
  skeletonScrollParent,
  skeletonVisibleBottom,
  watchSkeletonResize,
}
