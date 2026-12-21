import { el } from "./web-utils.js"
import { skeletonLine } from "./skeleton.js"

const WS_LABEL = "正在展开"

function wsLine(extra) {
  const bar = skeletonLine()
  if (extra) {
    for (const token of String(extra).split(/\s+/)) {
      if (token !== "") bar.classList.add(token)
    }
  }
  return bar
}

function wsLines(widths) {
  const box = el("div", "ws-lines")
  for (const width of widths) box.appendChild(wsLine(width))
  return box
}

function wsBox(className, ...children) {
  const box = el("div", className)
  box.append(...children)
  return box
}

function wsChip(extra) {
  const chip = el("span", `ws-chip${extra ? ` ${extra}` : ""}`)
  chip.appendChild(wsLine("ws-chip-line"))
  return chip
}

function wsHead() {
  const head = el("div", "ws-head")
  const back = el("span", "ws-back")
  back.appendChild(wsLine("ws-back-line"))
  head.append(back, wsLine("ws-title-line"))
  return head
}

function wsRoot(view, bodyClass, ...children) {
  const body = wsBox(`ws-body ${bodyClass}`.trim(), ...children)
  return [wsHead(), body, el("span", "skeleton-label", WS_LABEL)]
}

function wsFocusProgress() {
  const stage = el("div", "ws-progress")
  for (let index = 0; index < 4; index += 1) {
    const seg = el("span", index < 2 ? "ws-seg is-on" : "ws-seg")
    seg.appendChild(wsLine("ws-seg-line"))
    stage.append(seg)
  }
  return stage
}

function wsFocusWorkers() {
  const workers = el("div", "ws-workers")
  const strip = el("div", "ws-worker-strip")
  strip.append(wsLine("ws-worker-strip-line"))
  workers.append(strip)
  for (let index = 0; index < 2; index += 1) {
    const row = el("div", "ws-worker-row")
    row.append(el("span", "ws-worker-dot"), wsLine("ws-worker-id"), wsLine("ws-worker-task"))
    workers.append(row)
  }
  return workers
}

function wsFocusCard(index) {
  const card = el("div", "ws-focus-card")
  const head = el("div", "ws-focus-head")
  head.append(wsLine("ws-card-title"), wsChip("ws-state-chip"))
  card.append(head, wsLines(["ws-full", "ws-72"]), wsFocusProgress())
  if (index < 2) card.append(wsFocusWorkers())
  const band = el("div", "ws-focus-band")
  band.append(wsLine("ws-band-stage"), wsLine("ws-band-time"))
  const actions = el("span", "ws-focus-actions")
  actions.append(wsLine("ws-action"), wsLine("ws-action"))
  band.append(actions)
  card.append(band)
  return card
}

function focusSkeletonView() {
  const cards = wsBox("ws-focus-cards", wsFocusCard(0), wsFocusCard(1), wsFocusCard(2))
  const review = wsBox("ws-focus-cards ws-review-cards", wsFocusCard(3))
  return wsRoot("focus", "ws-focus-body", wsBox("ws-focus-form", wsLine("ws-input-line")), wsLine("ws-section-head"), cards, wsLine("ws-section-head"), review)
}

function wsMemoryRow(index) {
  const row = el("div", "ws-memory-row")
  row.dataset.pinned = index === 0 ? "true" : "false"
  const head = el("div", "ws-row-head")
  head.append(wsChip("ws-kind"), wsChip("ws-state"), wsLine("ws-time"), wsLine("ws-imp"), wsLine("ws-action"), wsLine("ws-action"))
  row.append(head, wsLines(["ws-full", "ws-72"]))
  return row
}

function wsMemoryWrites() {
  const box = el("div", "ws-writes")
  box.append(wsLine("ws-section-head"))
  for (let index = 0; index < 3; index += 1) {
    const row = el("div", "ws-write-row")
    const head = el("div", "ws-row-head")
    head.append(wsChip("ws-kind"), wsLine("ws-time"), wsLine("ws-write-target"))
    row.append(head, wsLines(["ws-72"]))
    box.append(row)
  }
  return box
}

function memorySkeletonView() {
  const tabs = el("div", "ws-tabs")
  const active = el("span", "ws-tab is-on")
  const idle = el("span", "ws-tab")
  active.append(wsLine("ws-tab-line"))
  idle.append(wsLine("ws-tab-line"))
  tabs.append(active, idle)
  const toolbar = el("div", "ws-toolbar")
  const button = wsBox("ws-button", wsLine("ws-button-line"))
  toolbar.append(button, wsLine("ws-count"))
  const search = el("div", "ws-search-row")
  const input = wsBox("ws-input", wsLine("ws-input-line"))
  const check = wsBox("ws-check", wsLine("ws-check-line"))
  const select = wsBox("ws-select", wsLine("ws-select-line"))
  search.append(input, check, select)
  const list = el("div", "ws-memory-list")
  for (let index = 0; index < 4; index += 1) list.append(wsMemoryRow(index))
  return wsRoot("memory", "ws-memory-body", tabs, toolbar, search, wsMemoryWrites(), list)
}

function wsStatCard() {
  const card = el("div", "ws-stat")
  card.append(wsLine("ws-stat-label"), wsLine("ws-stat-value"), wsLine("ws-stat-note"))
  return card
}

function wsChartBars(className) {
  const plot = el("div", `ws-chart ${className}`.trim())
  const bars = el("div", "ws-chart-bars")
  for (let index = 0; index < 6; index += 1) bars.append(wsLine("ws-chart-bar"))
  plot.append(bars, wsLines(["ws-48", "ws-72"]))
  return plot
}

function wsObserveMetric() {
  const metric = el("div", "ws-metric ws-observe-metric")
  const head = el("div", "ws-metric-head")
  head.append(wsLine("ws-metric-label"), wsLine("ws-metric-value"), wsLine("ws-metric-unit"), wsLine("ws-metric-sub"))
  metric.append(head, wsChartBars("ws-chart-mini"))
  return metric
}

function wsObserveRow() {
  const row = el("div", "ws-observe-row")
  row.append(wsLine("ws-row-label"), wsLine("ws-row-track"), wsLine("ws-row-value"))
  return row
}

function wsObserveHead(withStamp) {
  const head = el("div", "ws-card-head")
  head.appendChild(wsLine("ws-card-heading"))
  if (withStamp) head.appendChild(wsLine("ws-card-stamp"))
  return head
}

function wsObserveModule(name, withStamp) {
  const card = wsBox("ws-card ws-observe-module", wsObserveHead(withStamp))
  card.dataset.module = name
  return card
}

function wsObserveRows(count) {
  const rows = []
  for (let index = 0; index < count; index += 1) rows.push(wsObserveRow())
  return rows
}

function observeSkeletonView() {
  const host = wsObserveModule("host", true)
  host.append(wsObserveMetric(), wsObserveMetric(), wsObserveMetric(), wsBox("ws-stat-row", wsStatCard(), wsStatCard(), wsStatCard(), wsStatCard()))
  const cost = wsObserveModule("cost", false)
  cost.append(wsChartBars("ws-chart-main"), wsBox("ws-stat-row", wsStatCard(), wsStatCard()), ...wsObserveRows(3))
  const verdict = wsObserveModule("verdict", false)
  verdict.append(...wsObserveRows(4))
  const trend = wsObserveModule("trend", false)
  trend.append(wsChartBars("ws-chart-main"), ...wsObserveRows(3))
  const scheduler = wsObserveModule("scheduler", false)
  scheduler.append(...wsObserveRows(3))
  const latency = wsObserveModule("latency", false)
  latency.append(...wsObserveRows(3))
  const memory = wsObserveModule("memory", false)
  memory.append(...wsObserveRows(3))
  const queue = wsObserveModule("queue", false)
  queue.append(...wsObserveRows(3))
  const anomalies = wsObserveModule("anomalies", false)
  anomalies.append(...wsObserveRows(3))
  const modules = wsBox("ws-observe-stack", host, cost, verdict, trend, scheduler, latency, memory, queue, anomalies)
  return wsRoot("observe", "ws-observe-body", modules)
}

function wsSettingRow() {
  const row = el("div", "ws-setting-row")
  const main = el("div", "ws-setting-main")
  const head = el("div", "ws-setting-head")
  head.append(wsLine("ws-setting-label"), wsChip("ws-setting-dot"))
  const control = wsBox("ws-setting-control", wsLine("ws-input-line"))
  main.append(head, control)
  row.append(main)
  return row
}

function wsSettingGroup() {
  const group = el("div", "ws-setting-group")
  const head = el("div", "ws-setting-group-head")
  head.append(wsLine("ws-setting-group-name"), wsLine("ws-setting-group-count"), wsLine("ws-setting-group-fold"))
  group.append(head)
  for (let index = 0; index < 4; index += 1) group.append(wsSettingRow())
  return group
}

function settingsSkeletonView() {
  const search = wsBox("ws-settings-search", wsLine("ws-input-line"))
  const tools = wsBox("ws-settings-tools", wsBox("ws-button ws-settings-advanced", wsLine("ws-button-line")))
  return wsRoot("settings", "ws-settings-body", search, tools, wsSettingGroup(), wsSettingGroup())
}

function wsMetaRows() {
  const box = el("div", "ws-meta-rows")
  for (let index = 0; index < 5; index += 1) {
    const row = el("div", "ws-meta-row")
    row.append(wsLine("ws-meta-key"), wsLine(index === 1 ? "ws-72" : "ws-48"))
    box.append(row)
  }
  return box
}

function wsJobLog() {
  const card = el("div", "ws-job-tool")
  card.append(wsLine("ws-48"), wsLine("ws-full"), wsLine("ws-72"))
  const log = wsBox("ws-job-log", card)
  for (let index = 0; index < 2; index += 1) log.append(wsLines(["ws-full", "ws-72"]))
  return log
}

function jobSkeletonView() {
  const top = el("div", "ws-job-top")
  top.append(wsChip("ws-job-badge"))
  const task = wsBox("ws-job-task", wsLine("ws-full"), wsLine("ws-full"), wsLine("ws-60"))
  const loghead = el("div", "ws-job-loghead")
  loghead.append(wsLine("ws-meta-line"), wsLine("ws-action-line"))
  return wsRoot("job", "ws-detail-body ws-job-body", top, task, wsMetaRows(), loghead, wsJobLog())
}

function wsDetailSection(lines) {
  const section = el("div", "ws-detail-section")
  section.append(wsLine("ws-section-heading"), wsLines(lines))
  return section
}

function focusDetailSkeletonView() {
  const head = el("div", "ws-detail-head")
  head.append(wsChip("ws-detail-badge"), wsLine("ws-agent-link"))
  const title = wsBox("ws-detail-title", wsLine("ws-title-tall"), wsLine("ws-title-tall ws-64"))
  const summary = wsLines(["ws-full", "ws-full", "ws-72"])
  const sections = wsBox("ws-detail-sections", wsDetailSection(["ws-full", "ws-72", "ws-full", "ws-60"]), wsDetailSection(["ws-full", "ws-72"]), wsDetailSection(["ws-full", "ws-72", "ws-full"]), wsDetailSection(["ws-full", "ws-48"]))
  return wsRoot("focus-detail", "ws-detail-body", head, title, summary, sections)
}

function wsAgentRow(index) {
  const row = el("div", "ws-agent-row")
  if (index % 2 === 1) {
    const card = el("div", "ws-agent-card")
    const head = el("div", "ws-row-head")
    head.append(wsLine("ws-meta-line"), wsLine("ws-count"))
    card.append(head, wsLines(["ws-full", "ws-72"]))
    row.appendChild(card)
  } else {
    const head = el("div", "ws-row-head")
    head.append(wsLine("ws-meta-line"))
    row.append(head, wsLines(index % 4 === 0 ? ["ws-full", "ws-72"] : ["ws-full"]))
  }
  row.appendChild(wsLine("ws-agent-time"))
  return row
}

function focusAgentSkeletonView() {
  const head = el("div", "ws-agent-head")
  head.append(wsLine("ws-title-tall"), wsLine("ws-status-line"))
  const rows = el("div", "ws-agent-rows")
  for (let index = 0; index < 4; index += 1) rows.append(wsAgentRow(index))
  const composer = wsBox("ws-composer", wsLines(["ws-48"]), wsBox("ws-composer-send", wsLine("ws-button-line")))
  const layout = wsBox("ws-agent-layout", head, rows, composer)
  return wsRoot("focus-agent", "ws-agent-body", layout)
}

function rolesSkeletonView() {
  const toolbar = wsBox("ws-toolbar", wsLine("ws-count"), wsBox("ws-button", wsLine("ws-button-line")))
  const list = el("div", "ws-roles-list")
  for (let index = 0; index < 3; index += 1) {
    const card = el("div", "ws-role-card")
    card.append(wsLines(["ws-full", "ws-72"]), wsLine("ws-48"))
    list.append(card)
  }
  return wsRoot("roles", "ws-roles-body", toolbar, list)
}

function capabilitiesSkeletonView() {
  const toolbar = wsBox("ws-toolbar", wsLine("ws-count"), wsBox("ws-button", wsLine("ws-button-line")))
  const list = el("div", "ws-roles-list")
  for (let index = 0; index < 3; index += 1) {
    const card = el("div", "ws-cap-card")
    card.append(wsLines(["ws-full", "ws-72", "ws-48"]), wsChip("ws-state-chip"))
    list.append(card)
  }
  return wsRoot("capabilities", "ws-roles-body ws-capabilities-body", toolbar, list)
}

function formDetailSkeletonView(view, extraClass) {
  const head = el("div", "ws-detail-head")
  head.append(wsLine("ws-title-tall"), wsChip("ws-detail-badge"))
  const sections = wsBox(
    "ws-detail-sections",
    wsDetailSection(["ws-full", "ws-72", "ws-full", "ws-60"]),
    wsDetailSection(["ws-full", "ws-72"]),
    wsDetailSection(["ws-full", "ws-48"]),
  )
  return wsRoot(view, `ws-detail-body ${extraClass}`.trim(), head, sections)
}

function rolesDetailSkeletonView() {
  return formDetailSkeletonView("roles-detail", "ws-form-detail-body")
}

function capabilitiesDetailSkeletonView() {
  return formDetailSkeletonView("capabilities-detail", "ws-form-detail-body")
}

const WORK_SKELETON_VIEWS = {
  focus: focusSkeletonView,
  "focus-detail": focusDetailSkeletonView,
  "focus-agent": focusAgentSkeletonView,
  job: jobSkeletonView,
  memory: memorySkeletonView,
  observe: observeSkeletonView,
  roles: rolesSkeletonView,
  "roles-detail": rolesDetailSkeletonView,
  capabilities: capabilitiesSkeletonView,
  "capabilities-detail": capabilitiesDetailSkeletonView,
  settings: settingsSkeletonView,
}

function workSkeletonNodes(view) {
  const build = Object.hasOwn(WORK_SKELETON_VIEWS, view) ? WORK_SKELETON_VIEWS[view] : null
  return build === null ? null : build()
}

function renderWorkSkeleton(box, view) {
  if (!box) return false
  const nodes = workSkeletonNodes(view)
  if (nodes === null) return false
  box.dataset.view = view
  box.replaceChildren(...nodes)
  return true
}

export { renderWorkSkeleton }
