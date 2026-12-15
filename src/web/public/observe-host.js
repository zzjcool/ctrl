import { els } from "./store.js"
import { el, fill } from "./web-utils.js"
import { numberOf } from "./time-format.js"
import { request } from "./api.js"
import { DASH, countText, bytesText, stampText } from "./format.js"
import { statCard } from "./ui.js"
import { objectOf } from "./observe-read.js"
import { trendBlock, refreshChart } from "./charts.js"

const HOST_API = "/api/v1/host"
const HOST_HISTORY_API = "/api/v1/host/history"
const HOST_POLL_MS = 1_000
const HOST_TREND_POINTS = 60
const HOST_TREND_WINDOW = `近 ${HOST_TREND_POINTS} 秒`
const hostView = { sample: null, loaded: false, error: false }
const hostTrend = { points: [], metrics: [] }

function hostField(source, name) {
  const value = source === null || source === undefined ? null : source[name]
  return numberOf(value)
}

function hostText(source, name) {
  const value = source === null || source === undefined ? null : source[name]
  return typeof value === "string" && value !== "" ? value : null
}

function rateParts(value) {
  const text = bytesText(value)
  const at = text.search(/[A-Za-z]/u)
  if (at <= 0) return [text, ""]
  return [text.slice(0, at), text.slice(at)]
}

function readSample(source) {
  const sample = objectOf(source)
  const cpu = objectOf(sample === null ? null : sample.cpu)
  const memory = objectOf(sample === null ? null : sample.memory)
  const network = objectOf(sample === null ? null : sample.network)
  const process = objectOf(sample === null ? null : sample.process)
  return {
    at: hostText(sample, "at"),
    cpuPercent: hostField(cpu, "percent"),
    cores: hostField(cpu, "cores"),
    memoryPercent: hostField(memory, "percent"),
    memoryUsed: hostField(memory, "usedBytes"),
    memoryTotal: hostField(memory, "totalBytes"),
    ctrlRss: hostField(process, "rssBytes"),
    rx: hostField(network, "rxBytesPerSec"),
    tx: hostField(network, "txBytesPerSec"),
  }
}

function readHost(payload) {
  const root = objectOf(payload)
  if (root === null) return null
  const today = objectOf(root.today)
  const focus = objectOf(today === null ? null : today.focus)
  const workers = objectOf(today === null ? null : today.workers)
  return {
    ...readSample(root.sample),
    focusDone: hostField(focus, "done"),
    focusDropped: hostField(focus, "dropped"),
    focusActive: hostField(focus, "active"),
    workerTotal: hostField(workers, "total"),
    workerRunning: hostField(workers, "running"),
    workerSucceeded: hostField(workers, "succeeded"),
    workerFailed: hostField(workers, "failed"),
    workerTimeout: hostField(workers, "timeout"),
    workerKilled: hostField(workers, "killed"),
  }
}

const HOST_METRICS = [
  {
    key: "cpu",
    label: "CPU",
    title: `CPU · ${HOST_TREND_WINDOW}`,
    kind: "percent",
    lines: [{ name: "CPU", key: "cpu" }],
    min: 0,
    max: 100,
    head(view) {
      const percent = view === null ? null : view.cpuPercent
      const cores = view === null ? null : view.cores
      return {
        value: percent === null ? DASH : percent.toFixed(1),
        unit: percent === null ? "" : "%",
        sub: cores === null ? DASH : `${countText(cores)} 核`,
      }
    },
  },
  {
    key: "memory",
    label: "内存",
    title: `内存 · ${HOST_TREND_WINDOW}`,
    kind: "size",
    lines: [{ name: "内存", key: "memoryUsed" }],
    min: 0,
    maxOf: (point) => (point === null ? null : point.memoryTotal),
    head(view) {
      const used = view === null ? null : view.memoryUsed
      const total = view === null ? null : view.memoryTotal
      const percent = view === null ? null : view.memoryPercent
      return {
        value: used === null ? DASH : bytesText(used),
        unit: total === null ? "" : `/ ${bytesText(total)}`,
        sub: percent === null ? DASH : `${percent.toFixed(1)}%`,
      }
    },
    note(view) {
      const rss = view === null ? null : view.ctrlRss
      return rss === null ? `ctrl 自身 ${DASH}` : `ctrl 自身 ${bytesText(rss)}`
    },
  },
  {
    key: "network",
    label: "网络",
    title: `网络 · ${HOST_TREND_WINDOW}`,
    kind: "bytes",
    lines: [
      { name: "收", key: "rx" },
      { name: "发", key: "tx" },
    ],
    min: 0,
    head(view) {
      const rx = view === null ? null : view.rx
      const tx = view === null ? null : view.tx
      const parts = rateParts(rx)
      return {
        value: rx === null ? DASH : parts[0],
        unit: rx === null ? "" : `${parts[1]}/s`,
        sub: tx === null ? DASH : `发 ${bytesText(tx)}/s`,
      }
    },
  },
]

function hostPointOf(view) {
  return {
    at: view === null ? null : view.at,
    cpu: view === null ? null : view.cpuPercent,
    memoryUsed: view === null ? null : view.memoryUsed,
    memoryTotal: view === null ? null : view.memoryTotal,
    rx: view === null ? null : view.rx,
    tx: view === null ? null : view.tx,
  }
}

function pushHostPoint(view) {
  const point = hostPointOf(view)
  const last = hostTrend.points[hostTrend.points.length - 1]
  if (last !== undefined && point.at !== null && last.at === point.at) return hostTrend.points
  hostTrend.points.push(point)
  while (hostTrend.points.length > HOST_TREND_POINTS) hostTrend.points.shift()
  return hostTrend.points
}

function mergeHostPoints(points) {
  const seen = new Set()
  const merged = []
  for (const point of [...hostTrend.points, ...points]) {
    const key = point.at === null ? null : point.at
    if (key !== null && seen.has(key)) continue
    if (key !== null) seen.add(key)
    merged.push(point)
  }
  merged.sort((left, right) => {
    if (left.at === null) return 1
    if (right.at === null) return -1
    if (left.at === right.at) return 0
    return left.at < right.at ? -1 : 1
  })
  hostTrend.points = merged.slice(-HOST_TREND_POINTS)
  return hostTrend.points
}

async function loadHostHistory() {
  const last = hostTrend.points[hostTrend.points.length - 1]
  const lastAt = last === undefined || last.at === null ? null : Date.parse(last.at)
  const fresh = lastAt !== null && Number.isFinite(lastAt) && Date.now() - lastAt <= HOST_TREND_POINTS * HOST_POLL_MS
  if (!fresh) hostTrend.points = []
  const since = fresh ? `&since=${encodeURIComponent(last.at)}` : ""
  try {
    const payload = await request(`${HOST_HISTORY_API}?limit=${HOST_TREND_POINTS}${since}`)
    const root = objectOf(payload)
    const points = root === null || !Array.isArray(root.points) ? [] : root.points
    const views = points.map((point) => readSample(point)).filter((view) => view.at !== null)
    mergeHostPoints(views.map(hostPointOf))
    renderHostCharts()
    return views.length
  } catch {
    return 0
  }
}

function hostFrame(spec) {
  const points = hostTrend.points
  const latest = points.length === 0 ? null : points[points.length - 1]
  return {
    title: spec.title,
    kind: spec.kind,
    min: spec.min,
    max: spec.maxOf === undefined ? spec.max : spec.maxOf(latest),
    at: points.map((point) => point.at),
    lines: spec.lines.map((line) => ({ name: line.name, values: points.map((point) => point[line.key]) })),
  }
}

function buildHostMetric(spec) {
  const node = el("div", "observe-metric")
  const head = el("div", "observe-metric-head")
  const label = el("span", "is-mono", spec.label)
  label.dataset.part = "label"
  const value = el("span", "is-mono", DASH)
  value.dataset.part = "value"
  const unit = el("span", null, "")
  unit.dataset.part = "unit"
  const sub = el("span", "is-mono", DASH)
  sub.dataset.part = "sub"
  head.append(label, value, unit, sub)
  let note = null
  if (spec.note !== undefined) {
    note = el("span", "observe-metric-note is-mono", DASH)
    note.dataset.part = "note"
  }
  const block = trendBlock({ title: spec.title, lines: spec.lines, read: () => hostFrame(spec) })
  if (note === null) node.append(head, block)
  else node.append(head, note, block)
  return { spec, node, value, unit, sub, note, block }
}

function ensureHostMetrics() {
  if (hostTrend.metrics.length === 0) hostTrend.metrics = HOST_METRICS.map(buildHostMetric)
  return hostTrend.metrics
}

function mountHostMetrics() {
  const host = els.observeHostMachine
  if (host === null || host === undefined) return
  const nodes = ensureHostMetrics().map((metric) => metric.node)
  if (host.childElementCount === nodes.length && nodes.every((node, index) => host.children[index] === node)) return
  host.replaceChildren(...nodes)
}

function renderHost(view) {
  if (els.observeHostMachine === null || els.observeHostMachine === undefined) return
  if (els.observeHostStamp !== null && els.observeHostStamp !== undefined) {
    els.observeHostStamp.textContent = view === null || view.at === null ? DASH : `每秒 · ${stampText(view.at)}`
  }
  mountHostMetrics()
  for (const metric of hostTrend.metrics) {
    const head = metric.spec.head(view)
    metric.value.textContent = head.value
    metric.unit.textContent = head.unit
    metric.sub.textContent = head.sub
    if (metric.note !== null) metric.note.textContent = metric.spec.note(view)
  }
  if (els.observeHostToday === null || els.observeHostToday === undefined) return
  const dropped = view === null ? null : view.focusDropped
  const active = view === null ? null : view.focusActive
  const focusNote = dropped === null || active === null ? DASH : `dropped ${countText(dropped)} · 进行中 ${countText(active)}`
  const total = view === null ? null : view.workerTotal
  const running = view === null ? null : view.workerRunning
  const succeeded = view === null ? null : view.workerSucceeded
  const failed = view === null ? null : view.workerFailed
  const timeout = view === null ? null : view.workerTimeout
  const killed = view === null ? null : view.workerKilled
  const parts = []
  if (succeeded !== null) parts.push(`成功 ${countText(succeeded)}`)
  if (failed !== null) parts.push(`失败 ${countText(failed)}`)
  if (timeout !== null) parts.push(`超时 ${countText(timeout)}`)
  if (killed !== null && killed > 0) parts.push(`其他结束 ${countText(killed)}`)
  if (running !== null) parts.push(`在跑 ${countText(running)}`)
  const workerNote = total === 0 ? "今日无派单" : parts.length === 0 ? DASH : parts.join(" · ")
  fill(els.observeHostToday, [
    statCard({
      label: "今日 Focus 解决",
      value: countText(view === null ? null : view.focusDone),
      note: focusNote,
      emphasis: true,
    }),
    statCard({
      label: "今日 Worker 派单",
      value: countText(total),
      note: workerNote,
      emphasis: true,
    }),
  ])
}

function renderHostCharts() {
  for (const metric of hostTrend.metrics) refreshChart(metric.block)
}

let hostBusy = false
let hostTimer = 0
let hostLive = false
let hostWatch = false

function hostTimerStart() {
  if (typeof window === "undefined" || typeof window.setInterval !== "function") return
  hostTimer = window.setInterval(() => void refreshHost(), HOST_POLL_MS)
}

function hostTimerStop() {
  if (hostTimer !== 0 && typeof window !== "undefined" && typeof window.clearInterval === "function") {
    window.clearInterval(hostTimer)
  }
  hostTimer = 0
}

function watchHostVisibility() {
  if (hostWatch || typeof document === "undefined" || typeof document.addEventListener !== "function") return
  hostWatch = true
  document.addEventListener("visibilitychange", () => {
    if (!hostLive) return
    if (document.visibilityState === "hidden") {
      hostTimerStop()
      return
    }
    hostTimerStart()
    void loadHostHistory()
    void refreshHost()
  })
}

async function refreshHost() {
  if (hostBusy) return false
  hostBusy = true
  try {
    const payload = await request(HOST_API)
    const view = readHost(payload)
    if (view === null) throw new Error("host payload is not an object")
    hostView.sample = view
    hostView.loaded = true
    hostView.error = false
    pushHostPoint(view)
    renderHost(view)
    renderHostCharts()
    return true
  } catch {
    hostView.error = true
    pushHostPoint(null)
    renderHost(null)
    renderHostCharts()
    return false
  } finally {
    hostBusy = false
  }
}

function startHostLive() {
  stopHostLive()
  hostLive = true
  watchHostVisibility()
  hostTrend.points = []
  ensureHostMetrics()
  mountHostMetrics()
  renderHost(null)
  renderHostCharts()
  void loadHostHistory()
  hostTimerStart()
  void refreshHost()
}

function stopHostLive() {
  hostLive = false
  hostTimerStop()
}

export {
  HOST_API,
  HOST_HISTORY_API,
  HOST_POLL_MS,
  HOST_TREND_POINTS,
  HOST_METRICS,
  hostView,
  hostTrend,
  readSample,
  readHost,
  renderHost,
  renderHostCharts,
  hostPointOf,
  pushHostPoint,
  mergeHostPoints,
  loadHostHistory,
  hostFrame,
  refreshHost,
  startHostLive,
  stopHostLive,
}
