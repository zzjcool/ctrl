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

function observeStatRow(count) {
  const row = el("div", "ws-observe-stats")
  for (let index = 0; index < count; index += 1) row.appendChild(observeStatCard())
  row.appendChild(observeSkeletonLabel())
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

function fillObserveSkeleton() {
  fill(els.observeHostToday, [observeStatCard(), observeStatCard(), observeStatCard(), observeStatCard(), observeSkeletonLabel()])
  fill(els.observeChecks, [observeList(4)])
  fill(els.observeTrend, [observeList(3)])
  fill(els.observeKinds, [observeList(4)])
  fill(els.observeFunnel, [observeList(3)])
  fill(els.observeBudget, [observeBudget()])
  fill(els.observeTicks, [observeDistribution()])
  fill(els.observeSkipped, [observeList(1)])
  fill(els.observePump, [observeStatRow(2)])
  fill(els.observeHeartbeat, [observeList(1)])
  fill(els.observeLoops, [observeStatRow(3)])
  fill(els.observeClock, [observeStatRow(2), observeStatRow(2)])
  fill(els.observeSlow, [observeList(3)])
  fill(els.observeReads, [observeList(2)])
  fill(els.observeQueue, [observeList(3)])
  fill(els.observeStorage, [observeList(5)])
  fill(els.observeWorkers, [observeList(2)])
  fill(els.observeGit, [observeList(2)])
  for (const [host, size] of [[els.observeChart, "mid"], [els.observeLag, "mid"], [els.observeRing, "ring"]]) {
    fill(host, [observeChart(size)])
  }
}

export { OBSERVE_SKELETON_LABEL, fillObserveSkeleton, observeChart, observeList, observeStatRow }
