import { els } from "./store.js"
import { el, fill } from "./web-utils.js"
import { skeletonBox } from "./skeleton.js"

const OBSERVE_SKELETON_LABEL = "正在读观测数据"

const OBSERVE_SKELETON_ROWS = [
  [els.observeHostMachine, 3], [els.observeHostToday, 2],
  [els.observeChecks, 5], [els.observeTrend, 3], [els.observeKinds, 4], [els.observeFunnel, 3],
  [els.observeBudget, 2], [els.observeTicks, 3], [els.observeSkipped, 2], [els.observePump, 2],
  [els.observeHeartbeat, 1], [els.observeLoops, 3], [els.observeClock, 2], [els.observeSlow, 3], [els.observeReads, 2],
  [els.observeQueue, 3], [els.observeStorage, 4], [els.observeWorkers, 3], [els.observeGit, 2],
]

const OBSERVE_SKELETON_CHARTS = [[els.observeChart, "mid"], [els.observeLag, "mid"], [els.observeRing, "ring"]]

function skeletonChart(size) {
  const host = el("div", "observe-chart")
  host.dataset.size = size
  host.dataset.shape = "bars"
  const plot = el("div", "observe-chart-plot is-skeleton")
  plot.appendChild(skeletonBox(4, OBSERVE_SKELETON_LABEL))
  host.appendChild(plot)
  return host
}

function fillObserveSkeleton() {
  for (const [host, count] of OBSERVE_SKELETON_ROWS) fill(host, [skeletonBox(count, OBSERVE_SKELETON_LABEL)])
  for (const [host, size] of OBSERVE_SKELETON_CHARTS) fill(host, [skeletonChart(size)])
}

export { OBSERVE_SKELETON_LABEL, fillObserveSkeleton }
