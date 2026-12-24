import { els } from "./store.js"
import { el, fill } from "./web-utils.js"
import {
  markLoading,
  skeletonLine,
  skelChart,
  skelDataRow,
  skelDistribution,
  skelFold,
  skelMetricRow,
  skelSayLine,
  skelStatCard,
  skelTileGrid,
  skelUiList,
} from "./skeleton.js"

const OBSERVE_SKELETON_LABEL = "正在读观测数据"
const OBSERVE_RANGE_SKELETON_COUNT = 6
const OBSERVE_REFRESH_SKELETON_COUNT = 4
const HOST_METRIC_SKELETONS = [
  { label: "CPU" },
  { label: "内存", note: true },
  { label: "网络", legend: ["收", "发"] },
]

function observePanelHost() {
  return typeof document === "undefined" ? null : document.getElementById("observe-panel")
}

function setState(node, state) {
  if (node) node.dataset.state = state
}

function controlPillSkeleton() {
  const pill = el("span", "observe-skeleton-pill")
  pill.setAttribute("aria-hidden", "true")
  pill.appendChild(skeletonLine())
  return pill
}

function fillControlSkeleton(host, count) {
  if (!host) return
  if (host.querySelectorAll(".observe-range-btn").length > 0) return
  const pills = []
  for (let index = 0; index < count; index += 1) pills.push(controlPillSkeleton())
  fill(host, pills)
}

function clearObserveControlSkeletons() {
  for (const host of [els.observeRange, els.observeRefresh]) {
    if (!host) continue
    if (host.querySelectorAll(".observe-range-btn").length > 0) continue
    const kept = []
    for (const child of Array.from(host.children || [])) {
      if (!(child.classList && child.classList.contains("observe-skeleton-pill"))) kept.push(child)
    }
    if (kept.length !== (host.children || []).length) host.replaceChildren(...kept)
  }
}

function hostMetricSkeleton(spec) {
  const node = el("div", "observe-metric")
  node.dataset.loading = "true"
  const head = el("div", "observe-metric-head")
  const label = el("span", "is-mono", spec.label)
  label.dataset.part = "label"
  const value = el("span", "is-mono")
  value.dataset.part = "value"
  value.appendChild(skeletonLine())
  const unit = el("span")
  unit.dataset.part = "unit"
  unit.appendChild(skeletonLine())
  const sub = el("span", "is-mono")
  sub.dataset.part = "sub"
  sub.appendChild(skeletonLine())
  head.append(label, value, unit, sub)
  node.appendChild(head)
  if (spec.note === true) {
    const note = el("span", "observe-metric-note is-mono")
    note.dataset.part = "note"
    note.appendChild(skeletonLine())
    node.appendChild(note)
  }
  const chart = skelChart({ size: "flat", shape: "line" })
  chart.classList.remove("is-skeleton")
  if (Array.isArray(spec.legend)) {
    const legend = el("div", "observe-legend")
    for (const name of spec.legend) {
      const item = el("span", "observe-legend-item")
      const swatch = el("span", "observe-legend-swatch")
      swatch.dataset.shape = "rule"
      item.append(swatch, el("span", "observe-legend-name", name))
      legend.appendChild(item)
    }
    chart.appendChild(legend)
  }
  node.appendChild(chart)
  return node
}

function fillHostMachineSkeleton() {
  const host = els.observeHostMachine
  if (!host) return false
  if (host.querySelectorAll(".observe-chart-canvas").length > 0) return false
  if (host.querySelectorAll(".observe-metric").length === 0) {
    host.replaceChildren(...HOST_METRIC_SKELETONS.map(hostMetricSkeleton))
  }
  host.dataset.state = "loading"
  return true
}

function fillHostSkeleton() {
  const staticHost = fillHostMachineSkeleton()
  if (staticHost && els.observeHostStamp) {
    els.observeHostStamp.textContent = ""
    els.observeHostStamp.replaceChildren(skeletonLine())
    els.observeHostStamp.classList.add("is-loading")
  }
  fillHostTodaySkeleton(els.observeHostToday)
}

function fillHostTodaySkeleton(node) {
  if (node === null || node === undefined) return
  node.dataset.state = "loading"
  node.dataset.columns = "2"
  if (node.classList && !node.classList.contains("ui-stat-row")) node.classList.add("ui-stat-row")
  const cards = []
  for (let index = 0; index < 4; index += 1) cards.push(skelStatCard())
  fill(node, cards)
}

function badgeSkeleton() {
  const dot = el("span", "ui-dot")
  dot.dataset.level = "none"
  dot.setAttribute("aria-hidden", "true")
  const text = el("span", "observe-badge-text")
  text.appendChild(skeletonLine())
  return [dot, text]
}

function checkSkeleton() {
  const row = el("li", "observe-check is-skeleton")
  row.dataset.level = "none"
  const dot = el("span", "ui-dot")
  dot.dataset.level = "none"
  dot.setAttribute("aria-hidden", "true")
  const name = el("span", "observe-check-name")
  name.appendChild(skeletonLine())
  const value = el("span", "observe-check-value is-mono")
  value.appendChild(skeletonLine())
  row.append(dot, name, value)
  return row
}

function fillVerdictSkeleton() {
  if (els.observeVerdict) {
    els.observeVerdict.dataset.level = "none"
    if (els.observeVerdict.classList && !els.observeVerdict.classList.contains("observe-badge")) els.observeVerdict.classList.add("observe-badge")
    setState(els.observeVerdict, "loading")
    fill(els.observeVerdict, badgeSkeleton())
  }
  if (els.observeChecks) {
    setState(els.observeChecks, "loading")
    const rows = []
    for (let index = 0; index < 4; index += 1) rows.push(checkSkeleton())
    fill(els.observeChecks, rows)
  }
}

function fillCostNotesSkeleton() {
  if (!els.observeNotes) return
  setState(els.observeNotes, "loading")
  const notes = []
  const widths = ["sk-100", "sk-72"]
  for (const width of widths) {
    const item = el("li", "observe-note is-skeleton")
    item.appendChild(skeletonLine(width))
    notes.push(item)
  }
  fill(els.observeNotes, notes)
}

function trendSkeleton() {
  const table = el("table", "observe-trend-table")
  table.setAttribute("aria-label", "今天 vs 7 日均值")
  const head = el("thead")
  const headRow = el("tr", "observe-trend-head")
  for (let index = 0; index < 5; index += 1) {
    const cell = el("th", index === 0 ? "observe-trend-name" : null)
    cell.setAttribute("scope", "col")
    cell.appendChild(skeletonLine(index === 0 ? "sk-80" : "sk-64"))
    headRow.appendChild(cell)
  }
  head.appendChild(headRow)
  const body = el("tbody")
  for (const tone of ["a", "b"]) {
    const row = el("tr", "observe-trend-row")
    row.dataset.tone = tone
    const name = el("th")
    name.setAttribute("scope", "row")
    name.appendChild(skeletonLine("sk-80"))
    row.appendChild(name)
    for (let index = 0; index < 4; index += 1) {
      const cell = el("td", "is-mono")
      cell.appendChild(skeletonLine(index === 3 ? "sk-64" : "sk-40"))
      row.appendChild(cell)
    }
    body.appendChild(row)
  }
  table.append(head, body)
  return table
}

function fillCostSkeleton() {
  if (els.observeTokens) {
    setState(els.observeTokens, "loading")
    fill(els.observeTokens, [skelStatCard(), skelStatCard()])
  }
  if (els.observeHit) {
    setState(els.observeHit, "loading")
    els.observeHit.hidden = false
    fill(els.observeHit, [skelDataRow({ labelSize: "long" }), skelFold("说明", "observe-help")])
  }
  if (els.observeCost) {
    setState(els.observeCost, "loading")
    fill(els.observeCost, [skelStatCard(), skelStatCard(), skelStatCard()])
  }
  if (els.observeTrend) {
    setState(els.observeTrend, "loading")
    fill(els.observeTrend, [trendSkeleton()])
  }
  fillCostNotesSkeleton()
}

function fillCostTrendSkeleton() {
  if (els.observeChart) {
    setState(els.observeChart, "loading")
    fill(els.observeChart, [skelChart({ size: "tall", shape: "bars", title: true, bars: 7, legend: 2 })])
  }
  if (els.observeKinds) {
    setState(els.observeKinds, "loading")
    fill(els.observeKinds, [skelChart({ size: "tall", shape: "bars", title: true, bars: 5, legend: 4 })])
  }
  fillCostNotesSkeleton()
}

function budgetSkeleton() {
  const say = el("p", "observe-budget-say is-skeleton")
  const name = el("span", "observe-budget-name")
  name.appendChild(skeletonLine())
  const sentence = el("span")
  sentence.appendChild(skeletonLine())
  say.append(name, sentence)
  const track = el("span", "ui-track is-skeleton")
  const fillNode = el("span", "ui-fill")
  track.appendChild(fillNode)
  const help = skelFold("怎么算的", "observe-help")
  return [say, track, help]
}

function heartbeatSkeleton() {
  const heart = el("div", "observe-heart is-skeleton")
  const dot = el("span", "ui-dot")
  dot.dataset.level = "none"
  dot.setAttribute("aria-hidden", "true")
  const name = el("span", "observe-heart-name")
  name.appendChild(skeletonLine())
  const value = el("span", "observe-heart-value")
  value.appendChild(skeletonLine())
  heart.append(dot, name, value)
  return heart
}

function fillSchedulerSkeleton() {
  if (els.observeFunnel) {
    setState(els.observeFunnel, "loading")
    fill(els.observeFunnel, [skelDistribution({ share: false, items: 4 })])
  }
  if (els.observePumpFlag) {
    els.observePumpFlag.textContent = ""
    els.observePumpFlag.hidden = true
  }
  if (els.observeBudget) {
    setState(els.observeBudget, "loading")
    fill(els.observeBudget, budgetSkeleton())
  }
  if (els.observeTicks) {
    setState(els.observeTicks, "loading")
    fill(els.observeTicks, [skelDistribution({ items: 5 })])
  }
  if (els.observeSkipped) {
    setState(els.observeSkipped, "loading")
    fill(els.observeSkipped, [skelDistribution({ items: 5 })])
  }
  if (els.observePump) {
    setState(els.observePump, "loading")
    fill(els.observePump, [skelSayLine(2), skelSayLine(2)])
  }
  if (els.observeHeartbeat) {
    setState(els.observeHeartbeat, "loading")
    fill(els.observeHeartbeat, [heartbeatSkeleton()])
  }
  if (els.observeLoops) {
    setState(els.observeLoops, "loading")
    fill(els.observeLoops, [skelSayLine(3), skelSayLine(3), skelSayLine(4)])
  }
  if (els.observeClock) {
    setState(els.observeClock, "loading")
    fill(els.observeClock, [skelMetricRow(5)])
  }
}

function opSkeleton() {
  const row = el("div", "observe-op is-skeleton")
  const name = el("span", "observe-op-name")
  name.appendChild(skeletonLine())
  const figures = el("span", "observe-op-figures is-mono")
  figures.appendChild(skeletonLine())
  row.append(name, figures)
  return row
}

function fillLatencySkeleton() {
  if (els.observeLag) {
    setState(els.observeLag, "loading")
    fill(els.observeLag, [
      skelChart({ size: "mid", shape: "line", title: true, bars: 4, legend: 4 }),
      skelSayLine(3),
    ])
  }
  if (els.observeSlow) {
    setState(els.observeSlow, "loading")
    fill(els.observeSlow, [skelSayLine(2), skelUiList(3, () => opSkeleton())])
  }
  if (els.observeReads) {
    setState(els.observeReads, "loading")
    fill(els.observeReads, [
      skelSayLine(2),
      skelUiList(4, (index) => skelDataRow({ size: "thin", focus: index === 1 })),
    ])
  }
}

function fillMemorySkeleton() {
  if (!els.observeRing) return
  setState(els.observeRing, "loading")
  fill(els.observeRing, [skelSayLine(4), skelSayLine(2), skelSayLine(3), skelSayLine(4)])
}

function legendSkeleton(count) {
  const legend = el("div", "observe-legend is-skeleton")
  for (let index = 0; index < count; index += 1) {
    const item = el("span", "observe-legend-item")
    item.appendChild(skeletonLine())
    legend.appendChild(item)
  }
  return legend
}

function fillQueueSkeleton() {
  if (els.observeCache) {
    setState(els.observeCache, "loading")
    const text = el("span", "observe-cache-text is-mono")
    text.appendChild(skeletonLine())
    els.observeCache.replaceChildren(text)
  }
  if (els.observeRecalc) els.observeRecalc.hidden = true
  if (els.observeQueueError) {
    els.observeQueueError.textContent = ""
    els.observeQueueError.hidden = true
  }
  if (els.observeQueue) {
    setState(els.observeQueue, "loading")
    fill(els.observeQueue, [skelDataRow(), legendSkeleton(3), skelSayLine(3)])
  }
  if (els.observeStorage) {
    setState(els.observeStorage, "loading")
    const rows = []
    for (let index = 0; index < 5; index += 1) {
      rows.push(skelDataRow({ labelSize: "mid", tone: index === 0 ? "accent" : undefined }))
    }
    fill(els.observeStorage, rows)
  }
  if (els.observeWorkers) {
    setState(els.observeWorkers, "loading")
    fill(els.observeWorkers, [skelDataRow({ labelSize: "mid" }), legendSkeleton(4), skelSayLine(4)])
  }
  if (els.observeGit) {
    setState(els.observeGit, "loading")
    fill(els.observeGit, [skelDataRow(), skelFold("分支")])
  }
}

function fillAnomaliesSkeleton() {
  if (els.observeWindow) {
    els.observeWindow.hidden = true
    els.observeWindow.replaceChildren()
  }
  if (els.observeAnomalies) {
    setState(els.observeAnomalies, "loading")
    fill(els.observeAnomalies, [skelTileGrid(11)])
  }
}

function costControlButtonSkeleton() {
  const pill = el("span", "observe-cost-btn is-skeleton")
  pill.appendChild(skeletonLine())
  return pill
}

function costChartShellSkeleton() {
  const root = el("div", "observe-cost-chart")
  const controls = el("div", "observe-cost-controls")
  const tabs = el("div", "observe-cost-tabs")
  tabs.setAttribute("role", "group")
  tabs.setAttribute("aria-label", "指标")
  for (let index = 0; index < 6; index += 1) tabs.appendChild(costControlButtonSkeleton())
  const shapes = el("div", "observe-cost-shapes")
  shapes.setAttribute("role", "group")
  shapes.setAttribute("aria-label", "图表类型")
  for (let index = 0; index < 2; index += 1) shapes.appendChild(costControlButtonSkeleton())
  const split = el("span", "observe-cost-split is-skeleton")
  split.appendChild(skeletonLine())
  controls.append(tabs, shapes, split)
  const body = el("div", "observe-cost-body")
  body.appendChild(observeChart("tall"))
  const status = el("div", "observe-cost-status")
  root.append(controls, body, status)
  return root
}

function fillCostChartSkeleton() {
  if (!els.observeCostChart) return
  setState(els.observeCostChart, "loading")
  fill(els.observeCostChart, [costChartShellSkeleton()])
}

function observeChart(size) {
  return skelChart({ size: size || "mid", shape: "bars", bars: 7 })
}

const OBSERVE_MODULE_SKELETONS = {
  verdict: fillVerdictSkeleton,
  cost: fillCostSkeleton,
  costTrend: fillCostTrendSkeleton,
  scheduler: fillSchedulerSkeleton,
  latency: fillLatencySkeleton,
  memory: fillMemorySkeleton,
  queue: fillQueueSkeleton,
  anomalies: fillAnomaliesSkeleton,
}

function fillObserveModuleSkeleton(key) {
  const build = OBSERVE_MODULE_SKELETONS[key]
  if (build === undefined) return false
  build()
  return true
}

function fillObserveSkeleton() {
  fillControlSkeleton(els.observeRange, OBSERVE_RANGE_SKELETON_COUNT)
  fillControlSkeleton(els.observeRefresh, OBSERVE_REFRESH_SKELETON_COUNT)
  fillHostSkeleton()
  for (const key of Object.keys(OBSERVE_MODULE_SKELETONS)) fillObserveModuleSkeleton(key)
  fillCostChartSkeleton()
  if (els.observeEmpty) els.observeEmpty.hidden = true
  if (els.observeError) els.observeError.hidden = true
  markLoading(observePanelHost(), OBSERVE_SKELETON_LABEL)
  return true
}

export { clearObserveControlSkeletons, fillHostTodaySkeleton, fillObserveModuleSkeleton, fillObserveSkeleton, observeChart }
