import { t } from "./i18n.js"
import { els } from "./store.js"
import { el } from "./web-utils.js"
import { skeletonLine } from "./skeleton.js"
import { clearObserveControlSkeletons, fillHostTodaySkeleton } from "./observe-skeleton.js"
import { numberOf } from "./time-format.js"
import { request } from "./api.js"
import { DASH, countText, bytesText, ratioText, stampText } from "./format.js"
import { objectOf } from "./observe-read.js"
import { trendBlock, refreshChart } from "./charts.js"
import { OBSERVE_RANGES, OBSERVE_DEFAULT_RANGE, observeRangeOf } from "./observe-range.js"
import { renderHostToday } from "./observe-host-today.js"

clearObserveControlSkeletons()
const { observeRefreshLabel, observeRefreshMs, onObserveRefreshChange } = await import("./observe-refresh.js")

const HOST_API = "/api/v1/host"
const HOST_SERIES_API = "/api/v1/metrics/series"
const HOST_DOMAIN_TICKS = 4
const HOST_DOMAIN_PAD = 0.15
const HOST_NICE_STEPS = [1, 2, 5, 10]
const HOST_RATE_HOLD = 0.5
const HOST_CPU_MEDIAN = 3
const HOST_CPU_SMOOTH = 5
const HOST_CPU_SMOOTH_MIN = 5
const HOST_GAP_BRIDGE_POINTS = 2
const HOST_GAP_BRIDGE_MS = 3_000
const HOST_BYTE_UNITS = [1024 ** 3, 1024 ** 2, 1024]
const HOST_POLL_MS = 3_000
const HOST_TREND_POINTS = 3_600
const HOST_RANGES = OBSERVE_RANGES
const HOST_DEFAULT_RANGE = OBSERVE_DEFAULT_RANGE
const hostView = { sample: null, loaded: false, error: false }
const hostTrend = { points: [], metrics: [], range: HOST_DEFAULT_RANGE, rateBounds: {}, window: null, windowRange: null, bucketMs: null, counts: null, countsLoaded: false }
let hostTodayKey = null

function hostField(source, name) {
  const value = source === null || source === undefined ? null : source[name]
  return numberOf(value)
}

function hostText(source, name) {
  const value = source === null || source === undefined ? null : source[name]
  return typeof value === "string" && value !== "" ? value : null
}

function hostRangeOf(key) {
  return observeRangeOf(key)
}

function setHostText(node, text) {
  if (node === null || node === undefined) return
  if (node.textContent !== text) node.textContent = text
}

function hostTodayKeyOf(rangeKey, source) {
  if (source === null || source === undefined) return `${rangeKey}|null`
  return [
    rangeKey,
    source.focusDone,
    source.focusDropped,
    source.focusActive,
    source.focusDispatched,
    source.workerDispatched,
    source.workerTotal,
    source.workerRunning,
    source.workerSucceeded,
    source.workerFailed,
    source.workerTimeout,
    source.workerKilled,
  ].join("|")
}

function hostWindowBounds(points, rangeKey) {
  const range = hostRangeOf(rangeKey)
  if (!Array.isArray(points) || points.length === 0) return { from: null, to: null }
  const newest = points[points.length - 1]
  const to = newest === null || newest === undefined ? Number.NaN : Date.parse(String(newest.at ?? ""))
  if (!Number.isFinite(to)) return { from: null, to: null }
  return { from: to - range.windowMs, to }
}

function hostWindowFor(points, rangeKey) {
  if (hostTrend.window !== null && hostTrend.windowRange === rangeKey) return hostTrend.window
  return hostWindowBounds(points, rangeKey)
}

function hostWindowIndexes(points, rangeKey) {
  if (!Array.isArray(points) || points.length === 0) return []
  const stored = hostTrend.window !== null && hostTrend.windowRange === rangeKey
  const window = hostWindowFor(points, rangeKey)
  if (window.to === null || window.from === null) return [points.length - 1]
  const range = hostRangeOf(rangeKey)
  const openLeft = !stored && window.to - window.from === range.windowMs
  const kept = []
  for (let index = 0; index < points.length; index += 1) {
    const point = points[index]
    if (point === null || point === undefined) continue
    const at = Date.parse(String(point.at ?? ""))
    if (!Number.isFinite(at)) continue
    if (stored ? at >= window.from && at < window.to : openLeft ? at > window.from && at <= window.to : at >= window.from && at <= window.to) kept.push(index)
  }
  return kept
}

function hostWindowPoints(points, rangeKey) {
  if (!Array.isArray(points)) return []
  return hostWindowIndexes(points, rangeKey).map((index) => points[index])
}

function rateParts(value) {
  const text = bytesText(value)
  const at = text.search(/[A-Za-z]/u)
  if (at <= 0) return [text, ""]
  return [text.slice(0, at).trim(), text.slice(at)]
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
    focusDispatched: hostField(focus, "dispatched"),
    workerDispatched: hostField(workers, "dispatched"),
    workerTotal: hostField(workers, "total"),
    workerRunning: hostField(workers, "running"),
    workerSucceeded: hostField(workers, "succeeded"),
    workerFailed: hostField(workers, "failed"),
    workerTimeout: hostField(workers, "timeout"),
    workerKilled: hostField(workers, "killed"),
  }
}

function hostValues(points, keys) {
  const out = []
  for (const point of points) {
    for (const key of keys) {
      const value = point === null || point === undefined ? null : point[key]
      if (value !== null && value !== undefined && Number.isFinite(value)) out.push(value)
    }
  }
  return out
}

function niceStep(raw) {
  if (!(raw > 0)) return 1
  const magnitude = 10 ** Math.floor(Math.log10(raw))
  const fraction = raw / magnitude
  const step = HOST_NICE_STEPS.find((value) => fraction <= value) ?? HOST_NICE_STEPS[HOST_NICE_STEPS.length - 1]
  return step * magnitude
}

function hostByteStep(span, ceiling) {
  const unit = HOST_BYTE_UNITS.find((value) => ceiling >= value) ?? 1
  return niceStep(span / unit) * unit
}

function hostMemoryPercentOf(used, total) {
  if (!Number.isFinite(used) || !Number.isFinite(total) || total <= 0) return null
  const held = used < 0 ? 0 : used > total ? total : used
  return (held / total) * 100
}

function hostMemoryPointPercent(point) {
  if (point === null || point === undefined) return null
  return hostMemoryPercentOf(point.memoryUsed, point.memoryTotal)
}

function medianOfList(list) {
  const sorted = [...list].sort((left, right) => left - right)
  const middle = sorted.length >> 1
  return sorted.length % 2 === 0 ? (sorted[middle - 1] + sorted[middle]) / 2 : sorted[middle]
}

function medianRun(values) {
  if (values.length < HOST_CPU_MEDIAN) return values.slice()
  const out = []
  for (let index = 0; index < values.length; index += 1) {
    if (index < HOST_CPU_MEDIAN - 1) {
      out.push(values[index])
      continue
    }
    out.push(medianOfList(values.slice(index - HOST_CPU_MEDIAN + 1, index + 1)))
  }
  return out
}

function averageRun(values) {
  if (values.length < HOST_CPU_SMOOTH) return values.slice()
  const out = []
  for (let index = 0; index < values.length; index += 1) {
    if (index < HOST_CPU_SMOOTH - 1) {
      out.push(values[index])
      continue
    }
    let sum = 0
    for (let cursor = index - HOST_CPU_SMOOTH + 1; cursor <= index; cursor += 1) sum += values[cursor]
    out.push(sum / HOST_CPU_SMOOTH)
  }
  return out
}

function bridgeHostShortGaps(values, times) {
  const out = values.slice()
  const stamps = Array.isArray(times) ? times : null
  let index = 0
  while (index < out.length) {
    const left = index > 0 ? out[index - 1] : null
    if (typeof out[index] === "number" && Number.isFinite(out[index])) {
      index += 1
      continue
    }
    let end = index
    while (end < out.length && !(typeof out[end] === "number" && Number.isFinite(out[end]))) end += 1
    const right = end < out.length ? out[end] : null
    const length = end - index
    const valid = typeof left === "number" && Number.isFinite(left) && typeof right === "number" && Number.isFinite(right) && length > 0 && length <= HOST_GAP_BRIDGE_POINTS
    const shortTime = stamps === null || (Number.isFinite(stamps[index - 1]) && Number.isFinite(stamps[end]) && stamps[end] - stamps[index - 1] <= HOST_GAP_BRIDGE_MS)
    if (valid && shortTime) {
      const span = length + 1
      for (let step = 1; step <= length; step += 1) out[index + step - 1] = left + ((right - left) * step) / span
    }
    index = end
  }
  return out
}

function smoothHostValues(values, times) {
  const bridged = bridgeHostShortGaps(values, times)
  const out = new Array(bridged.length)
  let run = []
  let start = 0
  const flush = () => {
    if (run.length === 0) return
    const despiked = run.length < HOST_CPU_MEDIAN ? run.slice() : medianRun(run)
    const smoothed = run.length < HOST_CPU_SMOOTH_MIN ? despiked : averageRun(despiked)
    for (let index = 0; index < smoothed.length; index += 1) out[start + index] = smoothed[index]
    run = []
  }
  for (let index = 0; index < bridged.length; index += 1) {
    const value = bridged[index]
    if (typeof value === "number" && Number.isFinite(value)) {
      if (run.length === 0) start = index
      run.push(value)
    } else {
      flush()
      out[index] = null
    }
  }
  flush()
  return out
}

function hostRateBounds(values, previous) {
  if (!Array.isArray(values) || values.length === 0) return { min: null, max: null, step: null }
  let peak = 0
  for (const value of values) {
    if (value > peak) peak = value
  }
  if (!(peak > 0)) return { min: 0, max: 1, step: 1 }
  const ceiling = peak * (1 + HOST_DOMAIN_PAD)
  const step = hostByteStep(ceiling / HOST_DOMAIN_TICKS, ceiling)
  const fresh = { min: 0, max: Math.ceil(ceiling / step) * step, step }
  if (previous === null || previous === undefined || !(previous.max > 0) || !(previous.step > 0)) return fresh
  if (fresh.max > previous.max) return fresh
  if (fresh.max === previous.max) return { min: 0, max: previous.max, step: previous.step }
  if (peak < previous.max * HOST_RATE_HOLD) return fresh
  return { min: 0, max: previous.max, step: previous.step }
}

function hostBoundsOf(spec, points) {
  if (spec.key !== "network") return spec.range(points)
  if (points.length === 0) {
    delete hostTrend.rateBounds[hostTrend.range]
    return { min: null, max: null, step: null }
  }
  const bounds = spec.range(points, hostTrend.rateBounds[hostTrend.range] ?? null)
  if (bounds.max === null) delete hostTrend.rateBounds[hostTrend.range]
  else hostTrend.rateBounds[hostTrend.range] = bounds
  return bounds
}

const HOST_METRICS = [
  {
    key: "cpu",
    label: "CPU",
    kind: "percent",
    lines: [{ name: "CPU", key: "cpu", smooth: true }],
    range: () => ({ min: 0, max: 100, step: 50 }),
    head(view) {
      const percent = view === null ? null : view.cpuPercent
      const cores = view === null ? null : view.cores
      return {
        value: percent === null ? DASH : ratioText(percent / 100),
        unit: "",
        sub: cores === null ? DASH : t("observe.0-cores", [countText(cores)]),
      }
    },
  },
  {
    key: "memory",
    get label() { return t("observe.memory") },
    kind: "percent",
    lines: [{ get name() { return t("observe.memory") }, key: "memory", pick: hostMemoryPointPercent }],
    range: () => ({ min: 0, max: 100, step: 50 }),
    head(view) {
      const used = view === null ? null : view.memoryUsed
      const total = view === null ? null : view.memoryTotal
      const percent = view === null ? null : hostMemoryPercentOf(used, total)
      return {
        value: percent === null ? DASH : `${percent.toFixed(1)}%`,
        unit: "",
        sub: used === null || total === null || total <= 0 ? DASH : `${bytesText(used)} / ${bytesText(total)}`,
      }
    },
    note(view) {
      const rss = view === null ? null : view.ctrlRss
      return rss === null ? t("observe.ctrl-itself-0", [DASH]) : t("observe.ctrl-itself-0", [bytesText(rss)])
    },
  },
  {
    key: "network",
    get label() { return t("observe.network") },
    kind: "bytes",
    lines: [
      { get name() { return t("observe.receive") }, key: "rx", smooth: true },
      { get name() { return t("observe.send") }, key: "tx", smooth: true },
    ],
    range: (points, previous) => hostRateBounds(hostValues(points, ["rx", "tx"]), previous),
    head(view) {
      const rx = view === null ? null : view.rx
      const tx = view === null ? null : view.tx
      const parts = rateParts(rx)
      return {
        value: rx === null ? DASH : parts[0],
        unit: rx === null ? "" : `${parts[1]}/s`,
        sub: tx === null ? DASH : t("observe.send-0-s", [bytesText(tx)]),
      }
    },
  },
]

function hostTimeValue(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value
  if (typeof value === "string" && value !== "") {
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return null
}

function readHostWindow(root) {
  const window = objectOf(root.window)
  const from = hostTimeValue(window === null ? root.from : window.from)
  const to = hostTimeValue(window === null ? root.to : window.to)
  if (from === null || to === null || !(to > from)) return null
  return { from, to }
}

function hostSeriesMaps(root) {
  const maps = new Map()
  if (!Array.isArray(root.series)) return maps
  for (const item of root.series) {
    const series = objectOf(item)
    if (series === null) continue
    const key = hostText(series, "key")
    if (key === null) continue
    const values = new Map()
    for (const entry of Array.isArray(series.points) ? series.points : []) {
      const point = objectOf(entry)
      if (point === null || point.ts === null || point.ts === undefined) continue
      values.set(String(point.ts), numberOf(point.value))
    }
    maps.set(key, values)
  }
  return maps
}

function hostSeriesValue(maps, key, ts) {
  const values = maps.get(key)
  if (values === undefined) return null
  return numberOf(values.get(ts))
}

function readHostSeriesPoints(root) {
  const maps = hostSeriesMaps(root)
  const buckets = Array.isArray(root.buckets) ? root.buckets : []
  const cutoff = hostTimeValue(root.generatedAt)
  const points = []
  for (const item of buckets) {
    const bucket = objectOf(item)
    if (bucket === null || bucket.ts === null || bucket.ts === undefined) continue
    const ts = String(bucket.ts)
    const rawAt = hostText(bucket, "at")
    const at = rawAt !== null ? rawAt : hostTimeValue(bucket.ts) === null ? null : new Date(hostTimeValue(bucket.ts)).toISOString()
    if (at === null) continue
    const atMs = Date.parse(at)
    if (cutoff !== null && Number.isFinite(atMs) && atMs > cutoff) continue
    points.push({
      at,
      cpu: hostSeriesValue(maps, "host.cpu.percent", ts),
      memoryUsed: hostSeriesValue(maps, "host.memory.used_bytes", ts),
      memoryTotal: hostSeriesValue(maps, "host.memory.total_bytes", ts),
      rx: hostSeriesValue(maps, "host.network.rx_bytes_per_sec", ts),
      tx: hostSeriesValue(maps, "host.network.tx_bytes_per_sec", ts),
    })
  }
  if (cutoff === null) {
    while (points.length > 0) {
      const last = points[points.length - 1]
      if (last.cpu !== null || last.memoryUsed !== null || last.memoryTotal !== null || last.rx !== null || last.tx !== null) break
      points.pop()
    }
  }
  return points
}

function readHostCounts(root) {
  const counts = objectOf(root.counts)
  if (counts === null) return null
  const focus = objectOf(counts.focus)
  const workers = objectOf(counts.workers)
  const dispatch = objectOf(counts.dispatch)
  return {
    focusDone: hostField(focus, "done"),
    focusDropped: hostField(focus, "dropped"),
    focusActive: hostField(focus, "active"),
    focusDispatched: hostField(dispatch, "focus") ?? hostField(focus, "dispatched"),
    workerDispatched: hostField(dispatch, "workers") ?? hostField(workers, "dispatched"),
    workerTotal: hostField(workers, "total"),
    workerRunning: hostField(workers, "running"),
    workerSucceeded: hostField(workers, "succeeded"),
    workerFailed: hostField(workers, "failed"),
    workerTimeout: hostField(workers, "timeout"),
    workerKilled: hostField(workers, "killed"),
  }
}

function hostSeriesQuery(rangeKey, includeHost) {
  const base = `${HOST_SERIES_API}?range=${encodeURIComponent(rangeKey)}&breakdown=none&series=host`
  return includeHost === true ? `${base}&host=1` : base
}

function applyHostSeriesPayload(root, rangeKey) {
  const points = readHostSeriesPoints(root)
  const history = new Map()
  if (points.length > 0) {
    if (hostTrend.windowRange === rangeKey && hostTrend.window !== null) {
      for (const old of hostTrend.points) {
        if (old !== null && old !== undefined && old.at !== null) history.set(old.at, old)
      }
    }
    for (const point of points) {
      if (point.at !== null) history.set(point.at, point)
    }
  }
  hostTrend.points = [...history.values()]
    .sort((left, right) => String(left.at).localeCompare(String(right.at)))
    .slice(-HOST_TREND_POINTS)
  hostTrend.window = readHostWindow(root)
  hostTrend.windowRange = hostTrend.window === null ? null : rangeKey
  hostTrend.bucketMs = numberOf(root.bucketMs)
  hostTrend.counts = readHostCounts(root)
  hostTrend.countsLoaded = hostTrend.counts !== null
  return points.length
}

async function loadHostSeries(options) {
  const opts = options === null || options === undefined ? {} : options
  const render = opts.render !== false
  const signal = opts.signal
  const rangeKey = hostTrend.range
  try {
    const payload = await request(hostSeriesQuery(rangeKey, false), signal === undefined ? undefined : { signal })
    if (signal !== undefined && signal.aborted) return 0
    if (rangeKey !== hostTrend.range) return 0
    const root = objectOf(payload)
    if (root === null || (!Array.isArray(root.series) && !Array.isArray(root.buckets))) throw new Error("metrics payload is not a series")
    const count = applyHostSeriesPayload(root, rangeKey)
    if (render) {
      renderHost(hostView.sample)
      renderHostCharts()
    }
    return count
  } catch {
    return 0
  }
}

function hostTitle(spec) {
  return `${spec.label} · ${hostRangeOf(hostTrend.range).title}`
}

function hostFrame(spec) {
  const all = Array.isArray(hostTrend.points) ? hostTrend.points : []
  const indexes = hostWindowIndexes(all, hostTrend.range)
  const points = indexes.map((index) => all[index])
  const window = hostWindowFor(all, hostTrend.range)
  if (points.length === 0) delete hostTrend.rateBounds[hostTrend.range]
  const bounds = hostBoundsOf(spec, points)
  const stamps = all.map((point) => {
    if (point === null || point === undefined) return Number.NaN
    const parsed = Date.parse(String(point.at ?? ""))
    return Number.isFinite(parsed) ? parsed : Number.NaN
  })
  const rawAll = spec.lines.map((line) =>
    all.map((point) => {
      if (point === null || point === undefined) return null
      return line.pick === undefined ? point[line.key] : line.pick(point)
    }),
  )
  const lastIndex = indexes.length === 0 ? -1 : indexes[indexes.length - 1]
  return {
    title: hostTitle(spec),
    kind: spec.kind,
    min: bounds.min,
    max: bounds.max,
    step: bounds.step,
    window,
    at: points.map((point) => point.at),
    latest: rawAll.map((values) => (lastIndex < 0 ? null : values[lastIndex])),
    lines: spec.lines.map((line, index) => {
      const smoothLine = line.smooth === true && (hostTrend.bucketMs === null || hostTrend.bucketMs <= 1_000)
      const values = smoothLine ? smoothHostValues(rawAll[index], stamps) : rawAll[index]
      return { name: line.name, values: indexes.map((position) => values[position]) }
    }),
  }
}

function setHostRange(key, force) {
  const range = hostRangeOf(key)
  if (hostTrend.range === range.key && force !== true) return range.key
  hostTrend.range = range.key
  hostTrend.window = null
  hostTrend.windowRange = null
  hostTrend.bucketMs = null
  hostTrend.rateBounds = {}
  hostTrend.counts = null
  hostTrend.countsLoaded = false
  renderHost(hostView.sample)
  renderHostCharts()
  void loadHostSeries()
  return range.key
}

function fillSkeletonLine(node) {
  node.textContent = ""
  node.replaceChildren(skeletonLine())
}

function hostPlotSkeleton(plot) {
  plot.dataset.shape = "line"
  const box = el("div", "host-chart-skeleton")
  for (let index = 0; index < 4; index += 1) box.appendChild(skeletonLine())
  plot.appendChild(box)
  return box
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
  const block = trendBlock({ title: hostTitle(spec), lines: spec.lines, read: () => hostFrame(spec) })
  const plot = block.children[0]
  hostPlotSkeleton(plot)
  if (note === null) node.append(head, block)
  else node.append(head, note, block)
  return { spec, node, value, unit, sub, note, block, plot }
}

function ensureHostMetrics() {
  if (hostTrend.metrics.length === 0) hostTrend.metrics = HOST_METRICS.map(buildHostMetric)
  return hostTrend.metrics
}

function mountHostMetrics() {
  const host = els.observeHostMachine
  if (host === null || host === undefined) return
  const all = ensureHostMetrics().map((metric) => metric.node)
  if (host.childElementCount === all.length && all.every((node, index) => host.children[index] === node)) return
  host.replaceChildren(...all)
}

function renderHost(view) {
  if (els.observeHostMachine === null || els.observeHostMachine === undefined) return
  const loading = view === null && hostView.loaded !== true && hostView.error !== true
  els.observeHostMachine.dataset.state = loading ? "loading" : hostView.error ? "error" : "ready"
  if (els.observeHostStamp !== null && els.observeHostStamp !== undefined) {
    if (loading) {
      fillSkeletonLine(els.observeHostStamp)
      els.observeHostStamp.classList.add("is-loading")
    } else {
      els.observeHostStamp.classList.remove("is-loading")
      setHostText(els.observeHostStamp, view === null || view.at === null ? DASH : `${observeRefreshLabel()} · ${stampText(view.at)}`)
    }
  }
  mountHostMetrics()
  for (const metric of hostTrend.metrics) {
    if (loading) {
      metric.node.dataset.loading = "true"
      metric.plot.classList.add("is-skeleton")
      fillSkeletonLine(metric.value)
      fillSkeletonLine(metric.unit)
      fillSkeletonLine(metric.sub)
      if (metric.note !== null) fillSkeletonLine(metric.note)
      for (const stale of metric.block.querySelectorAll(".observe-chart-note")) stale.textContent = ""
      continue
    }
    delete metric.node.dataset.loading
    metric.plot.classList.remove("is-skeleton")
    const head = metric.spec.head(view)
    setHostText(metric.value, head.value)
    setHostText(metric.unit, head.unit)
    setHostText(metric.sub, head.sub)
    if (metric.note !== null) setHostText(metric.note, metric.spec.note(view))
  }
  if (loading) {
    hostTodayKey = null
    fillHostTodaySkeleton(els.observeHostToday)
    return
  }
  if (els.observeHostToday === null || els.observeHostToday === undefined) return
  els.observeHostToday.dataset.state = hostView.error ? "error" : "ready"
  const todaySource = hostTrend.countsLoaded ? hostTrend.counts : view
  const nextTodayKey = hostTodayKeyOf(hostTrend.range, todaySource)
  if (nextTodayKey === hostTodayKey) return
  hostTodayKey = nextTodayKey
  renderHostToday(els.observeHostToday, hostTrend.range, todaySource)
}
function renderHostCharts() {
  if (hostView.loaded !== true && hostView.error !== true) return
  for (const metric of hostTrend.metrics) refreshChart(metric.block)
}

let hostBusy = false
let hostTimer = 0
let hostLive = false
let hostWatch = false
let hostGeneration = 0
let hostAbort = new AbortController()

function hostCancelInFlight() {
  hostGeneration += 1
  hostBusy = false
  hostAbort.abort()
  hostAbort = new AbortController()
}

function hostHidden() {
  return typeof document !== "undefined" && document.visibilityState === "hidden"
}

function hostTimerStart() {
  if (typeof window === "undefined" || typeof window.setInterval !== "function") return
  hostTimerStop()
  if (hostHidden()) return
  hostTimer = window.setInterval(() => void refreshHost(), observeRefreshMs())
}

function hostTimerStop() {
  if (hostTimer !== 0 && typeof window !== "undefined" && typeof window.clearInterval === "function") {
    window.clearInterval(hostTimer)
  }
  hostTimer = 0
}

function hostRefreshChanged() {
  if (!hostLive) return
  hostCancelInFlight()
  hostTimerStop()
  hostTimerStart()
  renderHost(hostView.sample)
  void refreshHost()
}

onObserveRefreshChange(hostRefreshChanged)

function watchHostVisibility() {
  if (hostWatch || typeof document === "undefined" || typeof document.addEventListener !== "function") return
  hostWatch = true
  document.addEventListener("visibilitychange", () => {
    if (!hostLive) return
    if (document.visibilityState === "hidden") {
      hostTimerStop()
      hostCancelInFlight()
      return
    }
    hostTimerStart()
    void refreshHost()
  })
}

async function refreshHost() {
  if (hostBusy) return false
  if (hostHidden()) return false
  hostBusy = true
  const generation = hostGeneration
  const signal = hostAbort.signal
  const rangeKey = hostTrend.range
  try {
    const payload = await request(hostSeriesQuery(rangeKey, true), { signal })
    if (generation !== hostGeneration || signal.aborted) return false
    const root = objectOf(payload)
    if (root === null) throw new Error("host payload is not an object")
    const view = readHost(objectOf(root.host) ?? root)
    if (view === null) throw new Error("host payload is not an object")
    if (Array.isArray(root.series) || Array.isArray(root.buckets)) applyHostSeriesPayload(root, rangeKey)
    hostView.sample = view
    hostView.loaded = true
    hostView.error = false
    renderHost(view)
    renderHostCharts()
    return true
  } catch {
    if (generation !== hostGeneration || signal.aborted) return false
    hostView.error = true
    renderHost(null)
    renderHostCharts()
    return false
  } finally {
    if (generation === hostGeneration) hostBusy = false
  }
}

function startHostLive() {
  stopHostLive()
  hostLive = true
  hostAbort = new AbortController()
  watchHostVisibility()
  hostTodayKey = null
  hostView.sample = null
  hostView.loaded = false
  hostView.error = false
  hostTrend.points = []
  hostTrend.rateBounds = {}
  hostTrend.window = null
  hostTrend.windowRange = null
  hostTrend.bucketMs = null
  hostTrend.counts = null
  hostTrend.countsLoaded = false
  ensureHostMetrics()
  mountHostMetrics()
  renderHost(null)
  renderHostCharts()
  hostTimerStart()
  void refreshHost()
}

function stopHostLive() {
  hostLive = false
  hostGeneration += 1
  hostBusy = false
  hostAbort.abort()
  hostTimerStop()
}

export { HOST_API, HOST_POLL_MS, HOST_TREND_POINTS, HOST_NICE_STEPS, HOST_RANGES, HOST_DEFAULT_RANGE, HOST_METRICS, niceStep, smoothHostValues, hostRateBounds, hostView, hostTrend, hostWindowBounds, hostWindowPoints, setHostRange, readHost, renderHost, loadHostSeries, hostFrame, refreshHost, startHostLive, stopHostLive }
