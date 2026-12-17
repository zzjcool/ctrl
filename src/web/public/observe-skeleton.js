import { els } from "./store.js"
import { el, fill } from "./web-utils.js"
import { skeletonLine } from "./skeleton.js"

const OBSERVE_SKELETON_LABEL = "正在读观测数据"

function observeSkeletonLine(extra) {
  const node = skeletonLine()
  if (extra) {
    for (const token of String(extra).split(/\s+/)) {
      if (token !== "") node.classList.add(token)
    }
  }
  return node
}

function observeSkeletonLabel() {
  return el("span", "skeleton-label", OBSERVE_SKELETON_LABEL)
}

function observeStatCard() {
  const card = el("div", "ws-observe-stat")
  card.append(
    observeSkeletonLine("ws-observe-stat-label"),
    observeSkeletonLine("ws-observe-stat-value"),
    observeSkeletonLine("ws-observe-stat-note"),
  )
  return card
}

function statCards(count) {
  const nodes = []
  for (let index = 0; index < count; index += 1) nodes.push(observeStatCard())
  nodes.push(observeSkeletonLabel())
  return nodes
}

function observeStatRow(count) {
  const row = el("div", "ws-observe-stats")
  row.append(...statCards(count))
  return row
}

function observeList(count) {
  const box = el("div", "ws-observe-list")
  for (let index = 0; index < count; index += 1) {
    const row = el("div", "ws-observe-row")
    row.append(
      observeSkeletonLine("ws-observe-row-label"),
      observeSkeletonLine("ws-observe-row-track"),
      observeSkeletonLine("ws-observe-row-value"),
    )
    box.appendChild(row)
  }
  box.appendChild(observeSkeletonLabel())
  return box
}

function observeChart(size) {
  const host = el("div", "observe-chart")
  host.dataset.size = size
  host.dataset.shape = "bars"
  host.dataset.state = "loading"
  const plot = el("div", "observe-chart-plot is-skeleton")
  const bars = el("div", "ws-observe-bars")
  for (let index = 0; index < 7; index += 1) bars.appendChild(observeSkeletonLine("ws-observe-bar"))
  const axis = el("div", "ws-observe-axis")
  axis.append(observeSkeletonLine("ws-observe-axis-line"), observeSkeletonLine("ws-observe-axis-line ws-72"))
  plot.append(bars, axis, observeSkeletonLabel())
  host.appendChild(plot)
  return host
}

function observeBudget() {
  const box = el("div", "ws-observe-budget")
  const say = el("div", "ws-observe-row")
  say.append(observeSkeletonLine("ws-observe-row-label"), observeSkeletonLine("ws-observe-row-value"))
  const meter = el("div", "ws-observe-meter")
  meter.appendChild(observeSkeletonLine("ws-observe-meter-line"))
  box.append(say, meter, observeSkeletonLabel())
  return box
}

function observeDistribution() {
  const box = el("div", "ws-observe-dist")
  const head = el("div", "ws-observe-row")
  head.append(observeSkeletonLine("ws-observe-row-label"), observeSkeletonLine("ws-observe-row-value"))
  const segments = el("div", "ws-observe-segments")
  for (let index = 0; index < 3; index += 1) segments.appendChild(observeSkeletonLine("ws-observe-segment"))
  box.append(head, segments, observeSkeletonLabel())
  return box
}

function fillHostTodaySkeleton(node) {
  if (node === null || node === undefined) return
  node.dataset.state = "loading"
  fill(node, statCards(4))
}

function fillVerdictSkeleton() {
  fill(els.observeVerdict, [observeSkeletonLine("ws-observe-badge-line"), observeSkeletonLabel()])
  fill(els.observeChecks, [observeList(4)])
  if (els.observeVerdict) els.observeVerdict.dataset.state = "loading"
  if (els.observeChecks) els.observeChecks.dataset.state = "loading"
}

function fillCostSkeleton() {
  fill(els.observeTokens, statCards(2))
  fill(els.observeHit, [observeList(1)])
  if (els.observeHit) els.observeHit.hidden = false
  fill(els.observeCost, statCards(3))
  fill(els.observeTrend, [observeList(3)])
  fill(els.observeNotes, [observeList(2)])
  for (const node of [els.observeTokens, els.observeHit, els.observeCost, els.observeTrend, els.observeNotes]) {
    if (node) node.dataset.state = "loading"
  }
}

function fillCostTrendSkeleton() {
  fill(els.observeChart, [observeChart("mid")])
  fill(els.observeKinds, [observeList(4)])
  if (els.observeChart) els.observeChart.dataset.state = "loading"
  if (els.observeKinds) els.observeKinds.dataset.state = "loading"
}

function fillSchedulerSkeleton() {
  fill(els.observeFunnel, [observeList(3)])
  if (els.observePumpFlag) {
    els.observePumpFlag.textContent = ""
    els.observePumpFlag.hidden = true
  }
  fill(els.observeBudget, [observeBudget()])
  fill(els.observeTicks, [observeDistribution()])
  fill(els.observeSkipped, [observeList(1)])
  fill(els.observePump, [observeStatRow(2)])
  fill(els.observeHeartbeat, [observeList(1)])
  fill(els.observeLoops, [observeStatRow(3)])
  fill(els.observeClock, [observeStatRow(2), observeStatRow(2)])
  for (const node of [els.observeFunnel, els.observeBudget, els.observeTicks, els.observeSkipped, els.observePump, els.observeHeartbeat, els.observeLoops, els.observeClock]) {
    if (node) node.dataset.state = "loading"
  }
}

function fillLatencySkeleton() {
  fill(els.observeLag, [observeChart("mid")])
  fill(els.observeSlow, [observeList(3)])
  fill(els.observeReads, [observeList(2)])
  for (const node of [els.observeLag, els.observeSlow, els.observeReads]) {
    if (node) node.dataset.state = "loading"
  }
}

function fillMemorySkeleton() {
  fill(els.observeRing, [observeChart("ring")])
  if (els.observeRing) els.observeRing.dataset.state = "loading"
}

function fillQueueSkeleton() {
  if (els.observeCache) {
    els.observeCache.dataset.state = "loading"
    els.observeCache.replaceChildren(observeSkeletonLine("ws-observe-cache-line"))
  }
  if (els.observeRecalc) els.observeRecalc.hidden = true
  if (els.observeQueueError) {
    els.observeQueueError.textContent = ""
    els.observeQueueError.hidden = true
  }
  fill(els.observeQueue, [observeList(3)])
  fill(els.observeStorage, [observeList(5)])
  fill(els.observeWorkers, [observeList(2)])
  fill(els.observeGit, [observeList(2)])
  for (const node of [els.observeQueue, els.observeStorage, els.observeWorkers, els.observeGit]) {
    if (node) node.dataset.state = "loading"
  }
}

function fillAnomaliesSkeleton() {
  if (els.observeWindow) {
    els.observeWindow.hidden = true
    els.observeWindow.replaceChildren()
  }
  fill(els.observeAnomalies, [observeStatRow(3)])
  if (els.observeAnomalies) els.observeAnomalies.dataset.state = "loading"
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
  fillHostTodaySkeleton(els.observeHostToday)
  for (const key of Object.keys(OBSERVE_MODULE_SKELETONS)) fillObserveModuleSkeleton(key)
}

export {
  OBSERVE_SKELETON_LABEL,
  fillHostTodaySkeleton,
  fillObserveModuleSkeleton,
  fillObserveSkeleton,
  observeChart,
  observeList,
  observeStatCard,
  observeStatRow,
}
