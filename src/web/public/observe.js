import { els, state } from "./store.js"
import { el, fill } from "./web-utils.js"
import { numberOf } from "./time-format.js"
import { request } from "./api.js"
import { DASH, countText, tokenText, ratioText, stampText, formatMetric, metricKindOf, metricUnitOf, metricPairText } from "./format.js"
import { levelOf, dotOf, meterBar, dataRow, statCard, fold } from "./ui.js"
import { chartBlock, flushCharts, daySpec, kindsSpec, preloadCharts } from "./charts.js"
import { readObserve } from "./observe-read.js"
import { renderMemory } from "./observe-memory.js"
import { fillObserveModuleSkeleton, fillObserveSkeleton } from "./observe-skeleton.js"
import { clearLoading } from "./skeleton.js"
import { renderLatency, renderQueue, renderAnomalies, OBSERVE_SLOW_LIMIT } from "./observe-detail.js"
import { renderScheduler, renderLoops } from "./observe-scheduler.js"
import { HOST_API, HOST_POLL_MS, hostView, readHost, renderHost, refreshHost, setHostRange, startHostLive, stopHostLive } from "./observe-host.js"
import { costChartView, renderCostChart, setCostRange, setCostSeriesHandler } from "./observe-cost-chart.js"
import { observeRangeState, renderObserveRange, setObserveRangeHandler, syncObserveRange } from "./observe-range.js"

const OFFSET_ZONE = /^[+-]\d{2}(:?\d{2}){0,2}$/
const OBSERVE_API = "/api/v1/observe"
const OBSERVE_POLL_MS = 30_000
const OBSERVE_SECTIONS_DELAY_MS = 300
const OBSERVE_LEVELS = { ok: "正常", warn: "注意", fail: "失败" }
const OBSERVE_KNOWN_BAD = "指标本身有问题"
const USAGE_PARTS = [{ tone: "a", name: "输入 prompt", field: "promptTokens" }, { tone: "b", name: "输出 completion", field: "completionTokens" }]
const HELP_LABEL = "说明"
const TOKEN_HELP_LINES = ["输入 prompt：发给模型的内容，含对话历史、指令、工具定义", "输出 completion：模型生成的内容"]
const HIT_NAME = "今日缓存命中率"
const HIT_NOTE = "输入中从服务商缓存读到的部分：不用重算，通常便宜得多"
const TREND_NAME = "词元 token"
const TREND_SLOTS = ["今天", "昨天", "近 7 天均值"]
const TREND_VERSUS = "今天 vs 7 日均值"
const TREND_VERSUS_NOTE = "输入与输出的今天、昨天与近 7 天均值，最后一列是今天占近 7 天均值的比例"
const MARGIN_NEAR = 0.2

const OBSERVE_SECTION_QUERIES = {
  verdict: "verdict",
  cost: "cost",
  scheduler: "scheduler,loops",
  latency: "latency",
  memory: "memory",
  queue: "queue",
  anomalies: "anomalies",
}
const OBSERVE_MODULE_KEYS = Object.keys(OBSERVE_SECTION_QUERIES)
const observeModules = {
  verdict: { status: "idle", hasValue: false, value: null, error: false },
  cost: { status: "idle", hasValue: false, value: null, error: false },
  scheduler: { status: "idle", hasValue: false, value: null, error: false },
  latency: { status: "idle", hasValue: false, value: null, error: false },
  memory: { status: "idle", hasValue: false, value: null, error: false },
  queue: { status: "idle", hasValue: false, value: null, error: false },
  anomalies: { status: "idle", hasValue: false, value: null, error: false },
}
const observeMeta = { generatedAt: null, days: null }
const observeView = { data: null, loaded: false, error: false }
const observeCostTrend = { range: null, days: [], kinds: [] }
const OBSERVE_ERROR_TEXT = "观测数据加载失败，请稍后重试。"
let observeGeneration = 0
let costSeriesRendered = false

function usageTitle(bucket) {
  return `${countText(bucket.calls)} 次 · 输入 ${tokenText(bucket.promptTokens)} · 输出 ${tokenText(bucket.completionTokens)} · 缓存命中 ${ratioText(cacheRate(bucket))}`
}

function statOf(name, bucket, today, note) {
  return statCard({ label: name, value: bucket === null ? DASH : countText(bucket.calls), emphasis: today, note, title: bucket === null ? undefined : usageTitle(bucket) })
}

function timezoneTag() {
  const setting = state.settings.find((entry) => entry.key === "timezone")
  const zone = setting === undefined || typeof setting.value !== "string" ? "" : setting.value.trim()
  if (zone === "" || OFFSET_ZONE.test(zone)) return ""
  try {
    const parts = new Intl.DateTimeFormat("en-US", { timeZone: zone, timeZoneName: "longOffset" }).formatToParts(new Date())
    const name = parts.find((part) => part.type === "timeZoneName")
    const offset = name === undefined ? "" : String(name.value)
    if (offset === "GMT") return "UTC+0"
    const match = /^GMT([+-])(\d{1,2})(?::(\d{2}))?$/.exec(offset)
    if (match === null) return ""
    const hour = Number(match[2])
    return match[3] === undefined || Number(match[3]) === 0 ? `UTC${match[1]}${hour}` : `UTC${match[1]}${hour}:${match[3]}`
  } catch {
    return ""
  }
}

function tokenParts(cost) {
  const bucket = cost === null ? null : cost.today
  if (bucket === null) return []
  return [
    ...USAGE_PARTS.map((part) =>
      statCard({ label: part.name, value: tokenText(bucket[part.field]), tone: part.tone, title: usageTitle(bucket) }),
    ),
    fold({ label: HELP_LABEL, className: "observe-help is-in-grid", lines: TOKEN_HELP_LINES }),
  ]
}

function cacheRate(bucket) {
  if (bucket === null) return null
  const prompt = numberOf(bucket.promptTokens)
  const cached = numberOf(bucket.cachedTokens)
  if (prompt === null || cached === null || prompt <= 0) return null
  const ratio = cached / prompt
  return ratio < 0 ? 0 : ratio > 1 ? 1 : ratio
}

function hitPercent(bucket) {
  const rate = cacheRate(bucket)
  return rate === null ? 0 : Math.round(rate * 1000) / 10
}

function hitParts(cost) {
  if (cost === null) return []
  const today = cacheRate(cost.today)
  const yesterday = cacheRate(cost.yesterday)
  const week = cacheRate(cost.avg7d)
  if (today === null && yesterday === null && week === null) return []
  const row = dataRow({
    label: HIT_NAME,
    labelSize: "long",
    value: ratioText(today),
    visual: meterBar({ percent: hitPercent(cost.today) }),
  })
  return [
    row,
    fold({
      label: HELP_LABEL,
      className: "observe-help",
      lines: [HIT_NOTE, `昨天 ${ratioText(yesterday)} · 近 7 天均值 ${ratioText(week)}`],
    }),
  ]
}

function trendValue(bucket, field) {
  return bucket === null ? null : numberOf(bucket[field])
}

function versusText(today, average) {
  const left = numberOf(today)
  const right = numberOf(average)
  if (left === null || right === null || right <= 0) return DASH
  return `${((left / right) * 100).toFixed(1)}%`
}

function trendDot() {
  const dot = el("span", "observe-trend-dot")
  dot.setAttribute("aria-hidden", "true")
  return dot
}

function trendHeadCell(name, scope, className) {
  const cell = el("th", className, name)
  cell.setAttribute("scope", scope)
  return cell
}

function trendHead() {
  const row = el("tr", "observe-trend-head")
  row.append(trendHeadCell(TREND_NAME, "col", "observe-trend-name"))
  for (const slot of TREND_SLOTS) row.append(trendHeadCell(slot, "col"))
  row.append(trendHeadCell(TREND_VERSUS, "col"))
  const head = el("thead")
  head.append(row)
  return head
}

function trendRow(part, buckets) {
  const today = trendValue(buckets.today, part.field)
  const yesterday = trendValue(buckets.yesterday, part.field)
  const average = trendValue(buckets.avg7d, part.field)
  const row = el("tr", "observe-trend-row")
  row.dataset.tone = part.tone
  const name = el("th")
  name.setAttribute("scope", "row")
  name.append(trendDot(), el("span", "observe-trend-name", part.name))
  row.append(name)
  for (const value of [today, yesterday, average]) row.append(el("td", "is-mono", tokenText(value)))
  row.append(el("td", "is-mono", versusText(today, average)))
  return row
}

function trendParts(cost) {
  if (cost === null) return []
  const buckets = { today: cost.today, yesterday: cost.yesterday, avg7d: cost.avg7d }
  if (buckets.today === null && buckets.yesterday === null && buckets.avg7d === null) return []
  const body = el("tbody")
  for (const part of USAGE_PARTS) body.append(trendRow(part, buckets))
  const table = el("table", "observe-trend-table")
  table.setAttribute("aria-label", TREND_VERSUS_NOTE)
  table.append(trendHead(), body)
  return [table]
}

function rowLevel(item) {
  if (item.breached) return "fail"
  return item.knownBad !== null ? "warn" : "ok"
}

function marginAmount(room, kind, unit) {
  if (kind === "ratio") return `${(Math.abs(room) * 100).toFixed(1)} 个百分点`
  const amount = formatMetric(Math.abs(room), kind)
  return unit === "" ? amount : `${amount} ${unit}`
}

function marginText(item) {
  const value = numberOf(item.value)
  const threshold = numberOf(item.threshold)
  if (value === null || threshold === null) return null
  const kind = metricKindOf(item.metric)
  if (threshold === 0) return `阈值就是 0，当前 ${formatMetric(value, kind)}`
  const room = item.direction === "below" ? value - threshold : threshold - value
  if (Math.abs(room) < 1e-9) return "正好在阈值上"
  if (!item.breached && room > threshold * MARGIN_NEAR) return null
  const amount = marginAmount(room, kind, metricUnitOf(item.metric))
  return room > 0 ? `余量 ${amount}` : `超出 ${amount}`
}

function checkRow(item) {
  const row = el("li", item.breached ? "observe-check is-breached" : "observe-check")
  row.dataset.metric = item.metric
  row.dataset.level = item.breached ? "breached" : "within"
  if (item.knownBad !== null) row.dataset.known = "bad"
  row.append(
    dotOf(rowLevel(item)),
    el("span", "observe-check-name", item.label),
    el("span", "observe-check-value is-mono", metricPairText(item.value, item.threshold, metricKindOf(item.metric))),
  )
  const margin = marginText(item)
  if (margin !== null) row.append(el("span", "observe-check-margin", margin))
  const lines = []
  if (item.detail !== null) lines.push(item.detail)
  if (item.since !== null) lines.push(`自 ${stampText(item.since)}`)
  if (item.knownBad !== null) lines.push(`${OBSERVE_KNOWN_BAD}：${item.knownBad}`)
  if (lines.length > 0 && (item.breached || item.knownBad !== null)) row.append(fold({ label: "展开", className: "observe-more", lines }))
  return row
}

function badgeText(verdict) {
  if (verdict === null || verdict.level === null) return DASH
  const word = OBSERVE_LEVELS[verdict.level] ?? DASH
  const breached = verdict.items.filter((item) => item.breached).length
  return breached === 0 ? word : `${word} · ${breached} 项越界`
}

function renderVerdict(verdict) {
  const level = verdict === null ? "none" : levelOf(verdict.level)
  if (els.observeVerdict) {
    els.observeVerdict.dataset.level = level
    els.observeVerdict.replaceChildren(dotOf(level), el("span", "observe-badge-text", badgeText(verdict)))
  }
  fill(els.observeChecks, verdict === null ? [] : verdict.items.map(checkRow))
}

function costTrendOf(cost) {
  if (observeCostTrend.range === observeRangeState.key) return observeCostTrend
  return { days: cost === null ? [] : cost.days, kinds: cost === null ? [] : cost.byKind }
}

function dayPart(cost) {
  const trend = costTrendOf(cost)
  if (trend.days.length === 0) return []
  return [chartBlock((width) => daySpec(trend.days, width))]
}

function kindsPart(cost) {
  const trend = costTrendOf(cost)
  if (trend.kinds.length === 0) return []
  return [chartBlock((_width, state) => kindsSpec(trend.kinds, state))]
}

function setTrendState(state) {
  for (const node of [els.observeChart, els.observeKinds]) {
    if (node) node.dataset.state = state
  }
}

function costModuleValue() {
  return observeModules.cost.hasValue ? observeModules.cost.value : null
}

function currentVerdict() {
  return observeModules.verdict.hasValue ? observeModules.verdict.value : null
}

function renderCostTrend(cost) {
  fill(els.observeChart, dayPart(cost))
  fill(els.observeKinds, kindsPart(cost))
  setTrendState("ready")
}

function renderCostTrendFailure() {
  fill(els.observeChart, [el("p", "observe-chart-note", "成本趋势加载失败")])
  fill(els.observeKinds, [])
  setTrendState("error")
}

function applyCostSeries(range, series) {
  if (range !== observeRangeState.key) return
  if (series === null) {
    const mod = observeModules.cost
    if (mod.status === "loading" || mod.status === "idle") {
      flushCharts()
      return
    }
    if (mod.status === "error") {
      renderCostTrendFailure()
      flushCharts()
      return
    }
    renderCostTrend(mod.value)
    flushCharts()
    return
  }
  costSeriesRendered = true
  observeCostTrend.range = range
  observeCostTrend.days = series.buckets.map((bucket) => ({
    date: String(bucket.label ?? ""),
    calls: bucket.calls,
    promptTokens: bucket.promptTokens,
    completionTokens: bucket.completionTokens,
    cachedTokens: bucket.cachedTokens,
  }))
  observeCostTrend.kinds = series.byKind.map((entry) => ({ ...entry, cacheHitRate: cacheRate(entry) }))
  renderCostTrend(costModuleValue())
  flushCharts()
}

function onObserveRangeChange(key) {
  observeCostTrend.range = null
  observeCostTrend.days = []
  observeCostTrend.kinds = []
  setHostRange(key, true)
  setCostRange(key, true)
  renderCostTrend(costModuleValue())
}

function renderCost(cost) {
  const trend = trendParts(cost)
  const hit = hitParts(cost)
  const note = timezoneTag() || undefined
  fill(els.observeCost, cost === null ? [] : [statOf("今天调用", cost.today, true, note), statOf("昨天调用", cost.yesterday, false, note), statOf("近 7 天日均", cost.avg7d, false)])
  fill(els.observeTokens, tokenParts(cost))
  fill(els.observeHit, hit)
  if (els.observeHit) els.observeHit.hidden = hit.length === 0
  fill(els.observeTrend, trend)
  renderCostTrend(cost)
  fill(els.observeNotes, cost === null ? [] : cost.notes.map((note) => el("li", "observe-note", note)))
  renderCostChart(els.observeCostChart, cost)
}

function moduleElements(key) {
  if (key === "verdict") return [els.observeVerdict, els.observeChecks]
  if (key === "cost") return [els.observeTokens, els.observeHit, els.observeCost, els.observeTrend, els.observeNotes]
  if (key === "scheduler") return [els.observeFunnel, els.observePumpFlag, els.observeBudget, els.observeTicks, els.observeSkipped, els.observePump, els.observeHeartbeat, els.observeLoops, els.observeClock]
  if (key === "latency") return [els.observeLag, els.observeSlow, els.observeReads]
  if (key === "memory") return [els.observeRing]
  if (key === "queue") return [els.observeCache, els.observeRecalc, els.observeQueue, els.observeStorage, els.observeWorkers, els.observeGit]
  if (key === "anomalies") return [els.observeWindow, els.observeAnomalies]
  return []
}

function setModuleState(key, state) {
  const mod = observeModules[key]
  if (mod) mod.state = state
  for (const node of moduleElements(key)) {
    if (node) node.dataset.state = state
  }
}

function fillModule(key) {
  const mod = observeModules[key]
  mod.status = "loading"
  mod.error = false
  setModuleState(key, "loading")
  if (key === "cost") {
    fillObserveModuleSkeleton("cost")
    if (!costSeriesRendered) fillObserveModuleSkeleton("costTrend")
    return
  }
  fillObserveModuleSkeleton(key)
}

function errorNote(text) {
  return el("p", "observe-chart-note", text)
}

function renderModuleFailure(key) {
  if (key === "verdict") {
    fill(els.observeVerdict, [el("span", "observe-badge-text", "判据加载失败")])
    fill(els.observeChecks, [el("li", "observe-chart-note", "判据加载失败")])
    return
  }
  if (key === "cost") {
    fill(els.observeTokens, [])
    if (els.observeHit) {
      fill(els.observeHit, [])
      els.observeHit.hidden = true
    }
    fill(els.observeCost, [errorNote("成本数据加载失败")])
    fill(els.observeTrend, [])
    fill(els.observeNotes, [])
    if (!costSeriesRendered && costChartView.error) renderCostTrendFailure()
    return
  }
  if (key === "scheduler") {
    if (els.observePumpFlag) {
      els.observePumpFlag.textContent = ""
      els.observePumpFlag.hidden = true
    }
    fill(els.observeFunnel, [])
    fill(els.observeBudget, [errorNote("预算数据加载失败")])
    fill(els.observeTicks, [])
    fill(els.observeSkipped, [])
    fill(els.observePump, [errorNote("调度数据加载失败")])
    fill(els.observeHeartbeat, [])
    fill(els.observeLoops, [])
    fill(els.observeClock, [])
    return
  }
  if (key === "latency") {
    fill(els.observeLag, [errorNote("延迟数据加载失败")])
    fill(els.observeSlow, [])
    fill(els.observeReads, [])
    return
  }
  if (key === "memory") {
    fill(els.observeRing, [errorNote("记忆数据加载失败")])
    return
  }
  if (key === "queue") {
    renderQueue(null, currentVerdict())
    if (els.observeQueueError) {
      els.observeQueueError.textContent = "队列数据加载失败"
      els.observeQueueError.hidden = false
    }
    return
  }
  if (key === "anomalies") {
    if (els.observeWindow) {
      els.observeWindow.hidden = true
      els.observeWindow.replaceChildren()
    }
    fill(els.observeAnomalies, [errorNote("异常数据加载失败")])
  }
}

function renderModuleValue(key) {
  const mod = observeModules[key]
  if (key === "verdict") renderVerdict(mod.value)
  else if (key === "cost") renderCost(mod.value)
  else if (key === "scheduler") {
    renderScheduler(mod.value.scheduler)
    renderLoops(mod.value.loops)
  } else if (key === "latency") renderLatency(mod.value, currentVerdict())
  else if (key === "memory") renderMemory(mod.value)
  else if (key === "queue") renderQueue(mod.value, currentVerdict())
  else if (key === "anomalies") renderAnomalies(mod.value)
}

function mergeObserveView(key, data) {
  const base = observeView.data !== null && typeof observeView.data === "object" ? observeView.data : {}
  const next = { ...base, generatedAt: observeMeta.generatedAt, days: observeMeta.days }
  if (key === "verdict") next.verdict = data.verdict
  else if (key === "cost") next.cost = data.cost
  else if (key === "scheduler") {
    next.scheduler = data.scheduler
    next.loops = data.loops
  } else if (key === "latency") next.latency = data.latency
  else if (key === "memory") next.memory = data.memory
  else if (key === "queue") next.queue = data.queue
  else if (key === "anomalies") next.anomalies = data.anomalies
  observeView.data = next
}

function applyModuleData(key, data) {
  const mod = observeModules[key]
  mergeObserveView(key, data)
  if (key === "verdict") {
    mod.value = data.verdict
    renderVerdict(data.verdict)
    if (observeModules.latency.hasValue) renderLatency(observeModules.latency.value, currentVerdict())
    if (observeModules.queue.hasValue) renderQueue(observeModules.queue.value, currentVerdict())
    return
  }
  if (key === "cost") {
    mod.value = data.cost
    renderCost(data.cost)
    return
  }
  if (key === "scheduler") {
    mod.value = { scheduler: data.scheduler, loops: data.loops }
    renderScheduler(data.scheduler)
    renderLoops(data.loops)
    return
  }
  if (key === "latency") {
    mod.value = data.latency
    renderLatency(data.latency, currentVerdict())
    return
  }
  if (key === "memory") {
    mod.value = data.memory
    renderMemory(data.memory)
    return
  }
  if (key === "queue") {
    mod.value = data.queue
    renderQueue(data.queue, currentVerdict())
    return
  }
  if (key === "anomalies") {
    mod.value = data.anomalies
    renderAnomalies(data.anomalies)
  }
}

function observeRetryButton() {
  const retry = el("button", "ui-retry", "重试")
  retry.type = "button"
  retry.addEventListener("click", () => {
    observeView.error = false
    for (const key of OBSERVE_MODULE_KEYS) {
      const mod = observeModules[key]
      if (!mod.hasValue) {
        mod.status = "idle"
        mod.error = false
      }
    }
    renderObserve()
    void refreshObserve(false)
  })
  return retry
}

function renderObserveLoading() {
  fillObserveSkeleton()
  for (const key of OBSERVE_MODULE_KEYS) {
    observeModules[key].status = "loading"
    observeModules[key].error = false
  }
  renderCostChart(els.observeCostChart, null)
  renderObserveChrome()
}

function observePanelNode() {
  return typeof document === "undefined" ? null : document.getElementById("observe-panel")
}

function renderObserveChrome() {
  if (els.observeStamp) {
    els.observeStamp.textContent = observeMeta.generatedAt === null ? DASH : `生成 ${stampText(observeMeta.generatedAt)} · 近 ${countText(observeMeta.days)} 天`
  }
  const allError = OBSERVE_MODULE_KEYS.every((key) => observeModules[key].status === "error")
  const allSettled = OBSERVE_MODULE_KEYS.every((key) => observeModules[key].status === "ready" || observeModules[key].status === "error")
  if (allSettled || allError) clearLoading(observePanelNode())
  observeView.loaded = allSettled && !allError
  observeView.error = allError
  if (els.observeEmpty) els.observeEmpty.hidden = true
  if (els.observeError) {
    els.observeError.hidden = !allError
    if (allError) els.observeError.replaceChildren(el("span", null, OBSERVE_ERROR_TEXT), observeRetryButton())
  }
}

function renderObserve() {
  if (!els.observeVerdict || typeof document === "undefined") return
  const idle = OBSERVE_MODULE_KEYS.every((key) => observeModules[key].status === "idle" && !observeModules[key].hasValue)
  if (idle) {
    renderObserveLoading()
    return
  }
  for (const key of OBSERVE_MODULE_KEYS) {
    const mod = observeModules[key]
    if (mod.status === "ready") {
      renderModuleValue(key)
      setModuleState(key, "ready")
    } else if (mod.status === "error") {
      if (mod.hasValue) renderModuleValue(key)
      else renderModuleFailure(key)
      setModuleState(key, "error")
    } else if (mod.hasValue) {
      renderModuleValue(key)
      setModuleState(key, "ready")
    } else {
      fillModule(key)
    }
  }
  renderObserveChrome()
  flushCharts()
}

let observeBusy = false
let observeWired = false
let observeTimer = 0
let observeDelayTimer = 0
let observeLive = false
let observeWatch = false

async function loadObserveModule(key, fresh) {
  const mod = observeModules[key]
  const generation = observeGeneration
  if (!mod.hasValue) {
    fillModule(key)
    renderObserveChrome()
  }
  const query = `?sections=${OBSERVE_SECTION_QUERIES[key]}${fresh ? "&fresh=1" : ""}`
  try {
    const payload = await request(`${OBSERVE_API}${query}`)
    if (generation !== observeGeneration) return false
    const data = readObserve(payload)
    if (data === null) throw new Error("observe payload is not an object")
    if (data.generatedAt !== null) observeMeta.generatedAt = data.generatedAt
    if (data.days !== null) observeMeta.days = data.days
    applyModuleData(key, data)
    mod.hasValue = true
    mod.status = "ready"
    mod.error = false
    setModuleState(key, "ready")
    renderObserveChrome()
    flushCharts()
    return true
  } catch {
    if (generation !== observeGeneration) return false
    mod.status = "error"
    mod.error = true
    if (mod.hasValue) renderModuleValue(key)
    else renderModuleFailure(key)
    setModuleState(key, "error")
    renderObserveChrome()
    return false
  }
}

async function refreshObserve(options) {
  if (observeBusy) return false
  observeBusy = true
  const fresh = options === true || (options !== null && typeof options === "object" && options.fresh === true)
  try {
    const results = await Promise.all(OBSERVE_MODULE_KEYS.map((key) => loadObserveModule(key, fresh)))
    return results.every((ok) => ok)
  } finally {
    observeBusy = false
  }
}

function ensureObserveWired() {
  if (observeWired || typeof document === "undefined") return
  observeWired = true
  renderObserveRange()
  syncObserveRange()
  setObserveRangeHandler(onObserveRangeChange)
  setCostSeriesHandler(applyCostSeries)
  if (els.observeRecalc && typeof els.observeRecalc.addEventListener === "function") els.observeRecalc.addEventListener("click", () => void refreshObserve({ fresh: true }))
}

setObserveRangeHandler(onObserveRangeChange)
setCostSeriesHandler(applyCostSeries)

function observeTimerStart() {
  if (!observeLive || typeof window === "undefined" || typeof window.setInterval !== "function" || observeTimer !== 0) return
  observeTimer = window.setInterval(() => {
    if (typeof document !== "undefined" && document.visibilityState === "hidden") return
    void refreshObserve(false)
  }, OBSERVE_POLL_MS)
}

function observeTimerStop() {
  const running = observeTimer !== 0
  if (running && typeof window !== "undefined" && typeof window.clearInterval === "function") {
    window.clearInterval(observeTimer)
  }
  observeTimer = 0
  return running
}

function watchObserveVisibility() {
  if (observeWatch || typeof document === "undefined" || typeof document.addEventListener !== "function") return
  observeWatch = true
  document.addEventListener("visibilitychange", () => {
    if (!observeLive) return
    if (document.visibilityState === "hidden") {
      observeTimerStop()
      return
    }
    observeTimerStart()
    void refreshObserve(false)
  })
}

export function startObserve() {
  ensureObserveWired()
  stopObserve()
  observeLive = true
  watchObserveVisibility()
  preloadCharts()
  observeTimerStart()
  startHostLive()
  renderObserve()
  if (typeof window !== "undefined" && typeof window.setTimeout === "function") {
    observeDelayTimer = window.setTimeout(() => {
      observeDelayTimer = 0
      if (!observeLive) return
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return
      void refreshObserve(false)
    }, OBSERVE_SECTIONS_DELAY_MS)
  } else {
    void refreshObserve(false)
  }
  return true
}

export function stopObserve() {
  const running = observeTimerStop()
  if (observeDelayTimer !== 0 && typeof window !== "undefined" && typeof window.clearTimeout === "function") {
    window.clearTimeout(observeDelayTimer)
  }
  observeDelayTimer = 0
  observeLive = false
  observeGeneration += 1
  stopHostLive()
  return running
}

export { OBSERVE_API, OBSERVE_POLL_MS, OBSERVE_SECTIONS_DELAY_MS, HOST_API, HOST_POLL_MS, hostView, readHost, renderHost, refreshHost, startHostLive, stopHostLive, OBSERVE_SLOW_LIMIT, observeView, observeModules, readObserve, renderObserve, refreshObserve }
